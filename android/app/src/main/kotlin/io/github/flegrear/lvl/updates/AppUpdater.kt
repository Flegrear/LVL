package io.github.flegrear.lvl.updates

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.util.Log
import io.github.flegrear.lvl.AppFiles
import io.github.flegrear.lvl.UpdateStaging
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * LVL's updates in the Android app, answering LVL's server like the Windows launcher does
 * (status, settings, check, install; see backend/app-updates/update-policy.js). The server
 * decides when to check and when to install; this class finds, downloads and installs:
 * - a patch: android/update-apply.mjs builds the new version in app.next, then the server
 *   restarts on it (ServerService rolls back if it doesn't start);
 * - a new APK: Android's installer, which asks the user to confirm, so it never installs
 *   automatically (autoInstall: false).
 */
class AppUpdater(private val context: Context, private val server: Server,
                 private val serviceCurrent: () -> Boolean = { true }) {
    interface Server {
        /** Runs Node in the app folder; returns or throws only after the exact child exits. */
        fun runNode(args: List<String>, timeoutMs: Long): Pair<Int, String>
        /** Stops LVL's server, runs [change] while it is stopped, and starts it again. */
        fun restart(change: () -> Unit)
    }

    companion object {
        private const val TAG = "LVL-Updates"
        private const val MAX_PATCH = 256L * 1024 * 1024
        private const val MAX_APK = 400L * 1024 * 1024
        private const val AUTO_RETRY_MS = 6 * 60 * 60_000L
        // All Service instances in the app process share the same settings and
        // PackageInstaller journal. A retired executor may still be unwinding.
        private val lock = Any()
        private var currentOwner: Any? = null
        private var activeInstall: Any? = null

        /** Startup may recover proven abandoned staging even when it is low on space. */
        internal fun recoverStages(root: File) = synchronized(lock) {
            if (activeInstall == null) UpdateStaging.recover(root)
        }
    }

    private val owner = Any()
    private fun ownsLocked() = currentOwner === owner && serviceCurrent()
    private fun requireOwnerLocked() { check(ownsLocked()) { "The updater has stopped" } }
    private fun requireOwner() = synchronized(lock) { requireOwnerLocked() }
    private val work = Executors.newSingleThreadExecutor { Thread(it, "lvl-updates").apply { isDaemon = true } }
    private val settingsFile = File(context.filesDir, "update-settings.json")
    private val http = OkHttpClient.Builder().connectTimeout(20, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build()
    private val feed: ReleaseFeed = debugFeed() ?: ReleaseFeed(http)
    val bridge = UpdateBridge(::handle)

    private var automatic = false
    private var lastCheckedAt: String? = null
    private var failedVersion: String? = null
    private var failedAt = 0L
    private var available: Release? = null
    private var checking = false
    private var downloading = false
    private var installing: String? = null
    private var pendingApkSessionId: Int? = null
    private var pendingApkVersion: String? = null
    /** Keep a terminal APK error visible through background availability checks. */
    private var terminalApkFailureVersion: String? = null
    private var error: String? = null
    private var noticePending = false
    private var bytes = 0L
    // Durable identity is generated before network I/O; the same UUID becomes
    // the PackageInstaller journal owner. Only its one-way public digest goes
    // over the browser/server status bridge.
    private var ownedAttemptId: String? = null
    private var ownedAttemptVersion: String? = null
    private var ownedAttemptFailure: String? = null

    private fun publicAttemptId(id: String): String {
        val bytes = MessageDigest.getInstance("SHA-256")
            .digest("lvl-public-update-attempt-v1:$id".toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }
    }

    init {
        synchronized(lock) {
            check(serviceCurrent()) { "The service has stopped" }
            currentOwner = owner
            load()
            ApkInstall.onResult = ::onApkResult
            restoreApkStateLocked()
            recoverStages(context.filesDir)
            runCatching { ApkInstall.remindPending(context) }
                .onFailure { Log.w(TAG, "Couldn't offer Android's pending installation", it) }
        }
    }

    /** Recover the private journal even when Android created only the receiver. */
    private fun restoreApkStateLocked(): ApkInstall.Attempt? {
        val attempt = ApkInstall.reconcile(context) ?: return null
        // A failed older journal can remain until the new retry has passed
        // download verification. It cannot own the current retry's status.
        if (ownedAttemptId != null && attempt.id != ownedAttemptId) return null
        pendingApkSessionId = attempt.sessionId.takeIf { attempt.pending }
        pendingApkVersion = attempt.version.takeIf { attempt.pending }
        if (attempt.failed) {
            terminalApkFailureVersion = attempt.version
            error = attempt.message ?: "Android couldn't confirm this update"
        } else if (attempt.phase == "confirmed") {
            pendingApkSessionId = null
            pendingApkVersion = null
            terminalApkFailureVersion = null
            error = null
        }
        return attempt
    }

    fun installedVersion(): String = AppFiles.installedVersion(context) ?: AppFiles.stagedManifest(context).version

    // Debug builds can read a local release feed (android/tools/update-feed.mjs), named in
    // filesDir/debug-update-feed.txt; release builds always use GitHub.
    private fun debugFeed(): ReleaseFeed? {
        if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return null
        val base = runCatching { File(context.filesDir, "debug-update-feed.txt").readText().trim() }.getOrNull() ?: return null
        if (!Regex("^http://127\\.0\\.0\\.1:\\d{2,5}/$").matches(base)) return null
        Log.w(TAG, "Using the local release feed at $base")
        return ReleaseFeed(http, "${base}releases", "${base}download/")
    }

    private fun abi(): String = when (val name = File(context.applicationInfo.nativeLibraryDir).name) {
        "arm64", "arm64-v8a" -> "arm64"
        else -> name
    }

    fun handle(command: JsonObject): JsonElement = when (command["action"]?.jsonPrimitive?.contentOrNull) {
        "status" -> status()
        "settings" -> {
            val wanted = command["automatic"]?.jsonPrimitive?.booleanOrNull
            val days = command["intervalDays"]?.jsonPrimitive?.intOrNull
            // The supported automatic cadence is one day across native and
            // the server's persisted Boolean preference. Discovery-only browser
            // notifications are separate and never grant installation authority.
            // Older 7/30 inputs never represented a durable native preference.
            if (wanted == null || days != 1) failure("Invalid update preferences")
            else {
                val turnedOn = synchronized(lock) {
                    if (!ownsLocked()) return failure("The updater has stopped")
                    (!automatic && wanted).also { automatic = wanted; save() }
                }
                if (turnedOn) startCheck(false)
                status()
            }
        }
        "check" -> { startCheck(command["apply"]?.jsonPrimitive?.booleanOrNull == true); status() }
        "install" -> if (startInstall(auto = command["auto"]?.jsonPrimitive?.booleanOrNull == true,
                source = if (command["auto"]?.jsonPrimitive?.booleanOrNull == true) "bridge-auto" else "bridge-install")) status()
            else failure("No verified LVL update is ready, or an update is already in progress")
        else -> failure("Unknown updater action")
    }

    private fun failure(message: String) = buildJsonObject { put("error", message) }

    fun status(): JsonObject = synchronized(lock) {
        if (!ownsLocked()) return@synchronized failure("The updater has stopped")
        // Reconcile the durable package/session journal before presenting
        // in-memory failure flags left by a terminated installer process.
        val attempt = restoreApkStateLocked()
        val next = available
        val ownerId = attempt?.id ?: ownedAttemptId
        val ownerVersion = attempt?.version ?: ownedAttemptVersion
        val publicId = ownerId?.takeIf { next == null || next.version == ownerVersion }?.let(::publicAttemptId)
        val failedAttempt = attempt?.takeIf { it.failed && (next == null || next.version == it.version) }
        val apkError = failedAttempt?.message ?: failedAttempt?.let { "Android couldn't confirm this update" }
        buildJsonObject {
            put("installed", true)
            put("enabled", true)
            put("automatic", automatic)
            put("intervalDays", 1)
            put("lastCheckedAt", lastCheckedAt)
            put("installedVersion", installedVersion())
            put("available", next != null)
            put("availableVersion", next?.version)
            put("attemptId", publicId)
            put("checking", checking)
            put("downloading", downloading)
            put("error", when {
                attempt?.phase == "confirmed" || attempt?.pending == true -> null
                apkError != null -> apkError
                else -> if (next == null || next.version == ownedAttemptVersion)
                    ownedAttemptFailure ?: error else error
            })
            put("apkInstall", attempt?.let {
                buildJsonObject {
                    put("version", it.version)
                    put("attemptId", publicAttemptId(it.id))
                    put("sessionId", it.sessionId)
                    put("phase", it.phase)
                    put("inProgress", it.pending)
                    put("pendingConfirmation", it.awaitingConfirmation)
                    put("createdAtMillis", it.createdAtMillis)
                    if (it.lastStatusCode != null) put("lastStatusCode", it.lastStatusCode)
                    else put("lastStatusCode", JsonNull)
                    put("timeline", buildJsonArray { it.timeline.forEach { event -> add(JsonPrimitive(event)) } })
                    put("message", it.message)
                }
            } ?: JsonNull)
            put("notice", next?.let { buildJsonObject { put("message", "LVL ${it.version} is available") } } ?: JsonNull)
            put("noticePending", noticePending)
            if (next != null) {
                put("availableAsset", buildJsonObject {
                    put("version", next.version)
                    put("releaseTag", next.releaseTag)
                    put("assetName", next.asset)
                    put("sha256", next.payloadSha256)
                    if (next.payloadSha256 != null) put("size", next.size)
                    else put("size", JsonNull)
                    put("kind", if (next.patch) "patch" else "installer")
                    put("identity", next.payloadSha256?.let { "sha256:$it" })
                })
                put("availableSize", buildJsonObject { put("bytes", next.size); put("kind", if (next.patch) "patch" else "installer") })
                put("autoInstall", next.patch)
            }
            if (downloading && next != null) {
                put("download", buildJsonObject {
                    put("bytes", bytes)
                    put("attemptId", publicId)
                    put("assetIdentity", next.payloadSha256?.let { "sha256:$it" })
                    if (next.size > 0) put("total", next.size) else put("total", JsonNull)
                    put("kind", if (next.patch) "patch" else "installer")
                })
            }
        }
    }

    private fun startCheck(apply: Boolean) {
        synchronized(lock) {
            if (!ownsLocked()) return
            if (checking || downloading) return
            checking = true
            if (terminalApkFailureVersion == null) error = null
            work.execute {
              if (!synchronized(lock) { ownsLocked() }) return@execute
              val found = runCatching { feed.find(installedVersion(), abi()) }
              synchronized(lock) {
                if (!ownsLocked()) return@execute
                checking = false
                lastCheckedAt = Instant.now().toString()
                found.onSuccess { release ->
                    if (release != null && release.version != available?.version) noticePending = true
                    if (terminalApkFailureVersion != null && release?.version != terminalApkFailureVersion) {
                        terminalApkFailureVersion = null
                        error = null
                    }
                    if (release?.version != ownedAttemptVersion) ownedAttemptFailure = null
                    available = release
                }.onFailure {
                    if (terminalApkFailureVersion == null) error = it.message ?: "The update check failed"
                    else Log.w(TAG, "Update check failed while prior APK error is retained", it)
                }
                save()
              }
              found.getOrNull()?.let { Log.i(TAG, "LVL ${it.version} is available (${if (it.patch) "patch" else "app"} ${it.asset})") }
              if (apply && found.getOrNull() != null) startInstall(auto = false, source = "check-apply")
            }
        }
    }

    private fun startInstall(auto: Boolean, source: String): Boolean {
        synchronized(lock) {
            if (!ownsLocked() || activeInstall != null) return false
            val release = available ?: return false
            if (restoreApkStateLocked()?.pending == true) return false
            if (checking || downloading || installing != null || pendingApkSessionId != null) return false
            // A new app version asks the user to confirm, so it waits for Install.
            if (auto && !release.patch) return false
            if (auto && release.version == failedVersion && System.currentTimeMillis() - failedAt < AUTO_RETRY_MS) return false
            if (release.patch && !UpdateStaging.canPrepare(context.filesDir)) {
                error = "Previous update staging could not be safely retired"
                return false
            }
            downloading = true
            error = null
            terminalApkFailureVersion = null
            bytes = 0
            noticePending = false
            val previousId = ownedAttemptId
            val previousVersion = ownedAttemptVersion
            val previousFailure = ownedAttemptFailure
            val id = UUID.randomUUID().toString()
            ownedAttemptId = id
            ownedAttemptVersion = release.version
            ownedAttemptFailure = null
            if (!save()) {
                ownedAttemptId = previousId
                ownedAttemptVersion = previousVersion
                ownedAttemptFailure = previousFailure
                downloading = false
                error = "Couldn't record this update attempt"
                return false
            }
            activeInstall = owner
            Log.i(TAG, "Accepted LVL ${release.version} update request, source=$source, kind=${if (release.patch) "patch" else "apk"}")
            work.execute {
                try { downloadAndInstall(release, id) }
                finally { synchronized(lock) { if (activeInstall === owner) activeInstall = null } }
            }
        }
        return true
    }

    private fun downloadAndInstall(release: Release, attemptId: String) {
        // Inside TMPDIR, so LVL's server can also see the download (update-policy.js).
        val folder = File(context.filesDir, "tmp/LVL-update-" + UUID.randomUUID().toString().replace("-", ""))
        try {
            requireOwner()
            folder.mkdirs()
            val expected = ReleaseFeed.sha256For(feed.readSums(release), release.asset)
                ?: throw IOException("The release has no checksum for ${release.asset}")
            val file = File(folder, release.asset)
            requireOwner()
            feed.download(release, file, if (release.patch) MAX_PATCH else MAX_APK) { done -> synchronized(lock) { bytes = done } }
            if (ReleaseFeed.sha256(file) != expected) throw IOException("The download didn't match the release checksum")
            requireOwner()
            if (release.patch) installPatch(release, file, expected, attemptId) else installApk(release, file, attemptId)
        } catch (failure: Exception) {
            Log.w(TAG, "Update to ${release.version} failed", failure)
            synchronized(lock) {
                if (!ownsLocked()) return
                error = failure.message ?: "The update failed"
                ownedAttemptFailure = error?.take(180)
                save()
                if (!release.patch) terminalApkFailureVersion = release.version
                downloading = false
                installing = null
                pendingApkSessionId = null
                pendingApkVersion = null
            }
        } finally {
            // Only this invocation's uniquely named updater download is ours.
            // Never clear other app caches, media, or historical QA profiles.
            if (folder.exists() && !folder.deleteRecursively())
                Log.w(TAG, "Could not fully remove LVL ${release.version}'s temporary update download")
        }
    }

    private fun installPatch(release: Release, zip: File, sha256: String, attemptId: String) {
        val app = AppFiles.dir(context)
        val prepared = File(context.filesDir, "app.next-$attemptId")
        check(UpdateStaging.fresh(prepared)) { "This update's staging folder already exists" }
        try {
            requireOwner()
            val (code, output) = try {
                server.runNode(listOf(
                    "android/update-apply.mjs", "--app", app.path, "--next", prepared.path,
                    "--zip", zip.path, "--zip-sha256", sha256, "--from", installedVersion(), "--to", release.version,
                ), timeoutMs = 180_000)
            } finally {
                // runNode's exact-child exit contract is the only authority
                // to retire this stage after failure or process recreation.
                UpdateStaging.markSettled(prepared)
            }
            val result = output.lineSequence().mapNotNull { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }.lastOrNull()
            if (code != 0 || result?.get("ok")?.jsonPrimitive?.booleanOrNull != true) {
                throw IOException(result?.get("error")?.jsonPrimitive?.contentOrNull ?: "The update couldn't be prepared (exit $code)")
            }
            Log.i(TAG, "Prepared LVL ${release.version}: $result")
            synchronized(lock) {
                requireOwnerLocked()
                downloading = false
                installing = release.version
            }
            Thread.sleep(1500)
            requireOwner()
            server.restart {
                synchronized(lock) {
                    requireOwnerLocked()
                    if (!AppFiles.swapInUpdate(context, prepared)) throw IOException("The new version couldn't be put in place")
                }
            }
        } finally {
            // A current install reservation excludes recovery until the last
            // use of its settled stage, even if this Service was replaced.
            if (!UpdateStaging.retireSettled(prepared))
                Log.w(TAG, "Update stage retained without safe retirement proof")
        }
    }

    private fun installApk(release: Release, apk: File, attemptId: String) {
        val manager = context.packageManager
        val info = manager.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNING_CERTIFICATES)
            ?: throw IOException("The download isn't an Android app")
        if (info.packageName != context.packageName) throw IOException("The download is another app (${info.packageName})")
        val installedCode = manager.getPackageInfo(context.packageName, 0).longVersionCode
        if (info.longVersionCode <= installedCode) throw IOException("The download isn't newer than this app")
        if (release.versionCode != null && (info.longVersionCode != release.versionCode || info.versionName != release.version))
            throw IOException("The Android app version differs from the release manifest")
        val ours = manager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo
        val theirs = info.signingInfo
        val signers = { signing: android.content.pm.SigningInfo? ->
            ((signing?.apkContentsSigners ?: emptyArray()) + (signing?.signingCertificateHistory ?: emptyArray())).map { it.toCharsString() }.toSet()
        }
        if (signers(ours).intersect(signers(theirs)).isEmpty()) throw IOException("The download isn't signed with LVL's key")
        synchronized(lock) { bytes = release.size }
        val measuredFree = ApkInstall.availableBytes(context)
        Log.i(TAG, "APK install preflight for LVL ${release.version}: apkBytes=${apk.length()}, dataAvailableBytes=$measuredFree; Android installation overhead is unknown")
        if (measuredFree != null && measuredFree < apk.length()) {
            throw IOException("There isn't enough space to stage this APK (APK ${apk.length()} bytes, /data available $measuredFree bytes); Android may require more")
        }
        ApkInstall.install(context, apk, release.version, info.longVersionCode, { id ->
            synchronized(lock) {
                pendingApkSessionId = id
                pendingApkVersion = release.version
                downloading = false
            }
        }, ownedAttemptId = attemptId, withOwner = { action ->
            synchronized(lock) { requireOwnerLocked(); action() }
        })
        Log.i(TAG, "Handed LVL ${release.version} to Android's installer, session=${synchronized(lock) { pendingApkSessionId }}")
        // Android may legitimately wait beyond 15 minutes for user action.
        // Journal status and the package/session reconciliation own the result.
    }

    private fun onApkResult(sessionId: Int, installed: Boolean, message: String?) {
        synchronized(lock) {
            if (!ownsLocked()) return
            val durable = restoreApkStateLocked()
            if (sessionId < 0 || sessionId != durable?.sessionId) {
                Log.w(TAG, "Ignored unrelated/stale APK install result for session $sessionId")
                return
            }
            val version = durable.version
            Log.i(TAG, "LVL $version install session $sessionId completed: ${if (installed) "success" else "failure"}")
            pendingApkSessionId = null
            pendingApkVersion = null
            downloading = false
            if (durable.failed) {
                error = durable.message ?: message ?: "Android couldn't install the update"
                terminalApkFailureVersion = version
            } else if (durable.phase == "confirmed") {
                error = null
                terminalApkFailureVersion = null
                if (available?.version == version) {
                    available = null
                    noticePending = false
                }
            }
        }
    }

    /** ServerService: the server is listening. After an update, its version is now installed. */
    fun onServerStarted() {
        synchronized(lock) {
            if (!ownsLocked()) return
            val version = installing ?: return
            if (installedVersion() == version) {
                Log.i(TAG, "LVL $version is installed")
                available = null
                error = null
            }
            installing = null
        }
    }

    /** ServerService: the updated version didn't start, so the previous one is back. */
    fun onRolledBack(restored: String?) {
        synchronized(lock) {
            if (!ownsLocked()) return
            val version = installing ?: available?.version ?: "The update"
            error = "LVL $version didn't start, so LVL went back to ${restored ?: "the previous version"}."
            failedVersion = version
            failedAt = System.currentTimeMillis()
            installing = null
            save()
        }
    }

    private fun load() {
        val saved = runCatching { Json.parseToJsonElement(settingsFile.readText()) as JsonObject }.getOrNull() ?: return
        automatic = saved["automatic"]?.jsonPrimitive?.booleanOrNull ?: false
        lastCheckedAt = saved["lastCheckedAt"]?.jsonPrimitive?.contentOrNull
        failedVersion = saved["failedVersion"]?.jsonPrimitive?.contentOrNull
        failedAt = saved["failedAt"]?.jsonPrimitive?.longOrNull ?: 0L
        ownedAttemptId = saved["ownedAttemptId"]?.jsonPrimitive?.contentOrNull
            ?.takeIf { runCatching { UUID.fromString(it).toString() == it }.getOrDefault(false) }
        ownedAttemptVersion = saved["ownedAttemptVersion"]?.jsonPrimitive?.contentOrNull
            ?.takeIf { Regex("^\\d+\\.\\d+\\.\\d+$").matches(it) }
        ownedAttemptFailure = saved["ownedAttemptFailure"]?.jsonPrimitive?.contentOrNull?.take(180)
    }

    private fun save(): Boolean {
        if (!ownsLocked()) return false
        return runCatching {
            val temp = File(settingsFile.path + ".tmp")
            temp.writeText(buildJsonObject {
                put("automatic", automatic)
                put("lastCheckedAt", lastCheckedAt)
                put("failedVersion", failedVersion)
                put("failedAt", failedAt)
                put("ownedAttemptId", ownedAttemptId)
                put("ownedAttemptVersion", ownedAttemptVersion)
                put("ownedAttemptFailure", ownedAttemptFailure)
            }.toString())
            Files.move(temp.toPath(), settingsFile.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        }.onFailure { Log.w(TAG, "Couldn't save the update settings", it) }.isSuccess
    }

    fun stop() {
        synchronized(lock) {
            if (currentOwner === owner) {
                currentOwner = null
                ApkInstall.onResult = null
            }
            // Drain already queued work so it can release its exact install
            // reservation. Retired tasks cannot publish or start an install.
            work.shutdown()
        }
        bridge.stop()
        http.dispatcher.cancelAll()
    }
}
