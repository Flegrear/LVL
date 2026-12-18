package io.github.flegrear.lvl

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import io.github.flegrear.lvl.comics.ExtensionHost
import io.github.flegrear.lvl.updates.AppUpdater
import java.io.File
import java.security.SecureRandom
import java.util.TimeZone
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

/**
 * Runs LVL's server (`node server.js`) while the app is in use. Node, ffmpeg and ffprobe are
 * executables packed as lib*_exec.so, which Android extracts to the native library folder:
 * the only place an app may run its own programs.
 */
class ServerService : Service(), AppUpdater.Server {
    /** Identity-bound handle for one Node process; UI references this exact child type. */
    class Child(val process: Process, val identity: ServerIdentity, val accessToken: String)
    enum class StorageFailure { FULL, CLEAR_FAILED }

    companion object {
        const val PORT = 4273
        private const val CHANNEL = "server"
        private const val ACTION_STOP = "io.github.flegrear.lvl.STOP"
        private const val ACTION_RETRY = "io.github.flegrear.lvl.RETRY"
        private const val ACTION_CLEAR_VIDEOS_RETRY = "io.github.flegrear.lvl.CLEAR_VIDEOS_RETRY"
        private const val EXTRA_CLEAR_REQUEST = "clearRequest"
        private const val MAX_LINES = 300

        @Volatile var state: String = "Starting…"
            private set
        @Volatile var running: Boolean = false
            private set
        @Volatile var storageFailure: StorageFailure? = null
            private set
        private val lines = ArrayDeque<String>()
        private val readinessLock = Object()
        private var readinessSerial = 0L
        private val clearRetrySerial = AtomicLong()
        @Volatile private var clearRetryAcknowledgement: Pair<Long, Boolean> = 0L to false
        @Volatile private var activeChild: Child? = null
        // Android can retire one Service object after another instance has
        // already begun starting. Old onDestroy callbacks must not overwrite
        // the current instance's process-wide startup status.
        @Volatile private var statusService: ServerService? = null
        // Android can create a replacement Service before the prior instance's
        // shutdown worker finishes. A process-wide gate prevents two Node children
        // even across those distinct Service objects.
        private val nodeOwnership = NodeStartupOwnership()

        fun currentChild(): Child? = activeChild?.takeIf { isCurrentChild(it) }

        fun isCurrentChild(child: Child?): Boolean =
            child != null && activeChild === child && child.process.isAlive && storageFailure == null

        private fun startup(event: String) {
            Log.i("LVL-Startup", "event=$event t_ms=${SystemClock.elapsedRealtime()}")
        }

        fun readinessRevision(): Long = synchronized(readinessLock) { readinessSerial }

        fun awaitReadinessAfter(revision: Long, timeoutMs: Long) {
            synchronized(readinessLock) {
                if (readinessSerial == revision) readinessLock.wait(timeoutMs)
            }
        }

        private fun signalReadiness() {
            synchronized(readinessLock) {
                readinessSerial += 1
                readinessLock.notifyAll()
            }
        }

        fun logTail(count: Int = 40): String = synchronized(lines) { lines.takeLast(count).joinToString("\n") }

        /** A fresh request token per Node generation; dead children cannot reuse it. */
        private fun newAccessToken(): String {
            val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
            return Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        }

        fun start(context: Context) {
            context.startForegroundService(Intent(context, ServerService::class.java))
        }

        fun clearRetryAccepted(ticket: Long): Boolean? {
            val (acknowledged, accepted) = clearRetryAcknowledgement
            return when {
                acknowledged < ticket -> null
                acknowledged == ticket -> accepted
                else -> false
            }
        }

        fun retry(context: Context, clearCachedVideos: Boolean = false): Long? {
            val action = if (clearCachedVideos) ACTION_CLEAR_VIDEOS_RETRY else ACTION_RETRY
            val ticket = if (clearCachedVideos) clearRetrySerial.incrementAndGet() else null
            val intent = Intent(context, ServerService::class.java).setAction(action)
            ticket?.let { intent.putExtra(EXTRA_CLEAR_REQUEST, it) }
            context.startForegroundService(intent)
            return ticket
        }
    }

    private var process: Process? = null
    @Volatile private var starting = false
    private val lifecycle = Any()
    private var serverThread: Thread? = null
    private var recovered = false
    private var replacing = false
    private var retrying = false
    // Coalesce manual Retry requests while the previous Node worker still owns
    // startup/rollback. Only that exact worker may consume this after slot release.
    private var pendingRetry = false
    private var pendingClearCache = false
    private var clearingCache = false
    @Volatile private var destroyed = false
    private val extensionHostDelegate = lazy { ExtensionHost(this) }
    private val extensionHost by extensionHostDelegate
    private val updaterDelegate = lazy { AppUpdater(this, this) { !destroyed && statusService === this } }
    val updater by updaterDelegate

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startup("service_create")
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "LVL server", NotificationManager.IMPORTANCE_LOW))
        startForeground(1, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startup("service_start_command")
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        statusService = this
        when (intent?.action) {
            ACTION_RETRY -> retryServer()
            ACTION_CLEAR_VIDEOS_RETRY -> {
                val ticket = intent?.getLongExtra(EXTRA_CLEAR_REQUEST, 0L) ?: 0L
                if (ticket > clearRetryAcknowledgement.first && ticket <= clearRetrySerial.get()) {
                    clearRetryAcknowledgement = ticket to retryServer(clearCache = true)
                    signalReadiness()
                }
            }
            else -> launchServer()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        synchronized(lifecycle) {
            destroyed = true
            pendingRetry = false
            pendingClearCache = false
            if (activeChild?.process === process) activeChild = null
        }
        // Service.onDestroy runs on Android's main thread. The existing bounded
        // close-stdin -> wait -> destroy -> force-kill -> join protocol must run
        // off that thread. Never permit this old instance to relaunch afterward.
        thread(name = "lvl-service-stop", isDaemon = false) {
            val stopped = runCatching { stopServer() }
                .onFailure { Log.e("LVL-Server", "Service teardown failed", it) }
                .getOrDefault(false)
            if (!stopped) Log.e("LVL-Server", "Node/worker did not terminate within service stop bounds")
            runCatching { if (extensionHostDelegate.isInitialized()) extensionHost.stop() }
                .onFailure { Log.e("LVL-Server", "Extension host stop failed", it) }
            runCatching { if (updaterDelegate.isInitialized()) updater.stop() }
                .onFailure { Log.e("LVL-Server", "Update bridge stop failed", it) }
            signalReadiness()
        }
        if (statusService === this) {
            statusService = null
            running = false
            state = "Stopped"
        }
        signalReadiness()
        super.onDestroy()
    }

    private fun launchServer() {
        synchronized(lifecycle) {
            if (destroyed || statusService !== this) return
            if (replacing || process?.isAlive == true || starting) return
            starting = true
            val clearCache = pendingClearCache
            pendingClearCache = false
            clearingCache = clearCache
            state = if (clearCache) "Clearing cached videos…" else "Starting the server…"
            serverThread = thread(name = "lvl-server") { runServer(clearCache) }
        }
    }

    private fun retryServer(clearCache: Boolean = false): Boolean {
        val (target, child) = synchronized(lifecycle) {
            if (destroyed || replacing || retrying || statusService !== this) return false
            if (clearCache) {
                if (clearingCache) return true
                // Only the private, ticketed native recovery action can request
                // this cache deletion. Revoke the old child's readiness now.
                if (storageFailure == null) storageFailure = StorageFailure.FULL
                running = false
                state = "Clearing cached videos…"
                pendingClearCache = true
            }
            val target = process?.takeIf { it.isAlive }
            if (target == null) {
                // starting stays set through the exact worker's Node-slot release.
                // More taps during retirement request the same single successor.
                if (starting) pendingRetry = true
                else {
                    pendingRetry = false
                    launchServer()
                }
                return true
            }
            retrying = true
            target to activeChild?.takeIf { it.process === target }
        }
        thread(name = "lvl-server-retry") {
            try {
                if (!clearCache && child != null && runCatching { child.identity.probe(PORT) }.getOrDefault(false)
                    && isCurrentChild(child)) return@thread
                synchronized(lifecycle) {
                    if (destroyed || replacing || statusService !== this) return@thread
                    if (process !== target) {
                        // A newer live generation already fulfills this Retry.
                        // Its older probe worker must not leave a spare restart.
                        if (process?.isAlive != true) {
                            if (starting) pendingRetry = true else launchServer()
                        }
                        return@thread
                    }
                    replacing = true
                    state = "Restarting the local server…"
                }
                startup("server_retry_restart")
                val stopped = runCatching { stopServer() }
                    .onFailure { Log.e("LVL-Server", "Retry could not stop the local server", it) }
                    .getOrDefault(false)
                synchronized(lifecycle) {
                    replacing = false
                    if (!destroyed && statusService === this) {
                        if (stopped || (process?.isAlive != true && !starting)) launchServer()
                        else if (process?.isAlive != true && starting) {
                            // The old worker has not yet released its slot. Its
                            // finalizer will consume this once, after rollback.
                            pendingRetry = true
                            state = "Waiting for the previous server to finish…"
                        } else {
                            running = false
                            pendingClearCache = false
                            state = "The server couldn't restart"
                        }
                    }
                }
                signalReadiness()
            } finally {
                synchronized(lifecycle) { retrying = false }
            }
        }
        return true
    }

    // LVL's server stops when its input ends (it runs as with the Windows launcher), and is
    // asked harder only if it doesn't.
    private fun stopServer(): Boolean {
        val (current, worker) = synchronized(lifecycle) { process to serverThread }
        synchronized(lifecycle) { if (activeChild?.process === current) activeChild = null }
        signalReadiness()
        if (current != null) {
            runCatching { current.outputStream.close() }
            if (!current.waitFor(15, TimeUnit.SECONDS)) {
                current.destroy()
                if (!current.waitFor(5, TimeUnit.SECONDS)) current.destroyForcibly().waitFor(5, TimeUnit.SECONDS)
            }
        }
        if (worker != Thread.currentThread()) worker?.join(10_000)
        // An update must never swap app files while either Node or its startup/exit
        // worker can still be using them. The worker itself may call this in recovery.
        return synchronized(lifecycle) {
            process?.isAlive != true &&
                (worker == Thread.currentThread() || (serverThread?.isAlive != true && !starting))
        }
    }

    private fun restoreFailedUpdate(): Boolean {
        // Only the generation that owned startup may restore app.old. In particular,
        // a second Service denied the Node slot must not roll back the live server.
        if (!nodeOwnership.canRollBack()) return false
        if (!AppFiles.updatePending(this)) return false
        val failureState = state
        state = "Restoring the previous version…"
        val restored = runCatching { AppFiles.rollBackUpdate(this) }
            .onFailure { Log.e("LVL-Server", "Couldn't restore the previous version", it) }
            .getOrNull()
        if (restored == null) {
            state = failureState
            return false
        }
        Log.w("LVL-Server", "Updated server didn't start; restored $restored")
        runCatching { updater.onRolledBack(restored) }
            .onFailure { Log.e("LVL-Server", "Couldn't notify the updater about rollback", it) }
        // The activity is waiting for a usable server; don't report a terminal failure
        // while the restored version is about to launch.
        return true
    }

    // AppUpdater.Server
    override fun restart(change: () -> Unit) {
        synchronized(lifecycle) {
            check(!destroyed) { "The service has stopped" }
            check(!replacing) { "An update is already restarting the server" }
            check(!pendingClearCache && storageFailure == null) { "Storage recovery is pending" }
            replacing = true
            // The updater owns this stop/swap/start sequence, including rollback.
            pendingRetry = false
            state = "Updating LVL…"
        }
        try {
            check(stopServer()) { "The server hasn't stopped; the update wasn't installed" }
            // A new Service can be created after the old worker released its
            // Node slot. Reserve that same process-wide slot for the file swap.
            nodeOwnership.acquire(isStopped = { destroyed || statusService !== this },
                nowMs = { SystemClock.elapsedRealtime() })
            try {
                synchronized(lifecycle) {
                    check(!destroyed && statusService === this) { "The service has stopped" }
                    change()
                }
            } finally { nodeOwnership.release(null) }
        } finally {
            synchronized(lifecycle) { replacing = false }
            launchServer() // Won't start another Node while the previous child is alive.
        }
    }

    override fun runNode(args: List<String>, timeoutMs: Long): Pair<Int, String> {
        val node = File(applicationInfo.nativeLibraryDir, "libnode_exec.so")
        val child = ProcessBuilder(listOf(node.path) + args).directory(AppFiles.dir(this)).redirectErrorStream(true)
            .apply { environment().apply { put("HOME", filesDir.path); put("TMPDIR", File(filesDir, "tmp").apply { mkdirs() }.path) } }
            .start()
        val output = StringBuilder()
        try {
            child.outputStream.close()
            val reader = thread(name = "lvl-update-node", isDaemon = true) {
                runCatching {
                    child.inputStream.reader().use { input ->
                        val buffer = CharArray(4096)
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            synchronized(output) {
                                val keep = minOf(read, 64_000 - output.length)
                                if (keep > 0) output.append(buffer, 0, keep)
                            }
                        }
                    }
                }
            }
            val completed = awaitUpdateChild(child, timeoutMs) {
                Log.e("LVL-Updates", "Update helper still alive after termination request; retaining its owned files")
            }
            if (!completed) return -1 to "The update step took too long"
            reader.join(2000)
            if (reader.isAlive) return -1 to "The update output did not finish"
            return child.exitValue() to synchronized(output) { output.toString() }
        } finally {
            if (child.isAlive) awaitUpdateChild(child, 0L) {
                Log.e("LVL-Updates", "Retaining files until the failed update helper exits")
            }
            runCatching { child.inputStream.close() }
        }
    }

    private fun confirmWhenStable(child: Child) {
        thread(name = "lvl-authenticated-health", isDaemon = true) {
            val readiness = StartupReadiness()
            // Startup on slower phones may take time. The deadline is bounded
            // like the Activity startup wait; confirmation still needs three
            // consecutive valid proofs over at least three monotonic seconds.
            val healthDeadline = SystemClock.elapsedRealtime() + 180_000L
            while (isCurrentChild(child)) {
                val authenticated = runCatching {
                    child.identity.probe(PORT)
                }.getOrDefault(false)
                val stable = readiness.observe(
                    SystemClock.elapsedRealtime(), authenticated, isCurrentChild(child)
                )
                if (stable) {
                    synchronized(lifecycle) {
                        // A stopped/replaced generation cannot retire a newer backup.
                        if (isCurrentChild(child) && !replacing && !destroyed && statusService === this) {
                            val confirmation = runCatching {
                                AppFiles.confirmUpdate(this)
                                check(!AppFiles.updatePending(this)) {
                                    "The previous server backup still awaits confirmation"
                                }
                            }
                            if (confirmation.isFailure) {
                                Log.e("LVL-Server", "Authenticated server update confirmation failed",
                                    confirmation.exceptionOrNull())
                                // The child is healthy, but its previous version
                                // is still needed if later recovery becomes necessary.
                                state = "The server is running; update confirmation failed"
                            } else {
                                val notification = runCatching { updater.onServerStarted() }
                                if (notification.isFailure) {
                                    Log.e("LVL-Server", "Couldn't notify the updater after confirmation",
                                        notification.exceptionOrNull())
                                    state = "The server is running; update notification failed"
                                } else {
                                    state = "Server running"
                                }
                            }
                        }
                    }
                    signalReadiness()
                    return@thread
                }
                if (SystemClock.elapsedRealtime() >= healthDeadline) {
                    synchronized(lifecycle) {
                        if (isCurrentChild(child) && !replacing && !destroyed) {
                            state = "The server failed authenticated health checks"
                            // Leaving the child alive indefinitely would strand app.old
                            // after an invalid banner. Its worker performs rollback only
                            // once this exact child exits.
                            child.process.destroy()
                        }
                    }
                    signalReadiness()
                    if (child.process.isAlive && !child.process.waitFor(2, TimeUnit.SECONDS)) {
                        synchronized(lifecycle) {
                            if (isCurrentChild(child) && !replacing && !destroyed) child.process.destroyForcibly()
                        }
                    }
                    return@thread
                }
                try { Thread.sleep(450) } catch (_: InterruptedException) { return@thread }
            }
        }
    }

    private fun markStorageFailure(failure: StorageFailure) {
        synchronized(lifecycle) {
            if (destroyed || statusService !== this) return
            storageFailure = failure
            running = false
            if (!replacing) state = if (failure == StorageFailure.FULL)
                "The server has insufficient device storage" else "The server couldn't clear cached videos"
        }
        signalReadiness()
    }

    private fun runServer(clearCache: Boolean) {
        var relaunch = false
        var listening = false
        var ownedProcess: Process? = null
        var ownedChild: Child? = null
        var terminalState: String? = null
        var ownsNodeGeneration = false
        startup("server_run_begin")
        try {
            // This class-wide reservation covers recovery, spawn, rollback and
            // terminal publication, including overlapping Service instances.
            nodeOwnership.acquire(isStopped = { destroyed || statusService !== this },
                nowMs = { SystemClock.elapsedRealtime() })
            ownsNodeGeneration = true
            // A settled stage is no longer used by a helper. Retire only
            // proven abandoned stages before storage admission, without
            // touching the live app, rollback, or an in-flight updater.
            AppUpdater.recoverStages(filesDir)
            if (clearCache) {
                try {
                    StorageRecovery.clearCachedVideos(filesDir, PORT) {
                        !destroyed && statusService === this && nodeOwnership.canRollBack()
                    }
                } catch (error: Exception) {
                    Log.e("LVL-Server", "Couldn't clear cached videos", error)
                    markStorageFailure(StorageFailure.CLEAR_FAILED)
                    return
                } finally {
                    synchronized(lifecycle) { clearingCache = false }
                }
            }
            if (StorageRecovery.isLow(filesDir)) {
                markStorageFailure(StorageFailure.FULL)
                return
            }
            synchronized(lifecycle) {
                if (destroyed || statusService !== this || pendingClearCache) return
                storageFailure = null
            }
            // Once per app start: finish or undo a swap the app was closed in the middle of.
            if (!recovered) {
                AppFiles.recoverInterrupted(this)
                recovered = true
            }
            startup("app_recovery_done")
            val appDir = AppFiles.ensure(this) { state = it }
            startup("app_files_ready")
            state = "Starting the server…"
            val nativeDir = File(applicationInfo.nativeLibraryDir)
            val node = File(nativeDir, "libnode_exec.so")
            check(node.isFile) { "This build has no Node for ${android.os.Build.SUPPORTED_ABIS.firstOrNull()}" }
            val dataDir = File(filesDir, "lvl-data").apply { mkdirs() }
            // Not the cache folder: Android may clear it while a video plays.
            val tmpDir = File(filesDir, "tmp").apply { mkdirs() }
            val logFile = File(filesDir, "logs/server.log").apply { parentFile?.mkdirs() }

            // Debug builds only: extra Node flags from files/debug-node-args.txt (one per line, such
            // as --prof), for profiling the server on a test phone. Release builds never read it.
            val debuggable = (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
            val debugArgs = if (debuggable) {
                runCatching { File(filesDir, "debug-node-args.txt").readLines().map { it.trim() }.filter { it.startsWith("--") } }.getOrDefault(emptyList())
            } else emptyList()
            val builder = ProcessBuilder(listOf(node.path) + debugArgs + listOf("--require", "./android-preload.cjs", "server.js"))
                .directory(appDir).redirectErrorStream(true)
            val identity = ServerIdentity.create()
            val childAccessToken = newAccessToken()
            // Comics extensions run in this app; the server reaches them through this socket.
            val hostSocket = runCatching { extensionHost.start() }
                .onFailure { Log.e("LVL-Server", "The Comics extension host didn't start", it) }
                .getOrNull()
            // Updates: the server talks to this app as it talks to the Windows launcher.
            val updateBridge = runCatching { updater.bridge.start() }
                .onFailure { Log.e("LVL-Server", "The update bridge didn't start", it) }
                .getOrNull()
            builder.environment().apply {
                hostSocket?.let { put("LVL_EXT_HOST_SOCKET", it.absolutePath) }
                updateBridge?.let {
                    put("LANGUAGE_VIDEO_LEARNER_LAUNCHER", "1")
                    put("LANGUAGE_VIDEO_LEARNER_UPDATE_BRIDGE", it)
                }
                put("LVL_ACCESS_TOKEN", childAccessToken)
                put("LVL_ANDROID_CHILD_SECRET", identity.childEnvironmentKey)
                if (isLvlTelevision()) {
                    put("LVL_TV_EPHEMERAL_TORRENTS", "1")
                } else {
                    remove("LVL_TV_EPHEMERAL_TORRENTS")
                }
                put("PORT", PORT.toString())
                put("LANGUAGE_VIDEO_LEARNER_DATA_ROOT", dataDir.path)
                put("TMPDIR", tmpDir.path)
                put("HOME", filesDir.path)
                put("TZ", TimeZone.getDefault().id)
                File(nativeDir, "libffmpeg_exec.so").takeIf { it.isFile }?.let { put("FFMPEG_BIN", it.path) }
                File(nativeDir, "libffprobe_exec.so").takeIf { it.isFile }?.let { put("FFPROBE_BIN", it.path) }
            }
            // Spawn and publish are protected by the same lifecycle lock used
            // by onDestroy. No child may appear after teardown captured state.
            val (started, child) = synchronized(lifecycle) {
                check(!destroyed && statusService === this) {
                    "The service stopped or was replaced during server startup"
                }
                // A clear request may have arrived while app files were preparing.
                // Let the finalizer release this reservation before the successor clears.
                if (pendingClearCache) return
                val spawned = builder.start()
                nodeOwnership.register(spawned)
                // Record the exact child immediately: an exception constructing
                // its UI handle must still stop and await this Node process.
                ownedProcess = spawned
                val handle = Child(spawned, identity, childAccessToken)
                process = spawned
                activeChild = handle
                running = true
                // This authenticated child generation satisfies any manual
                // Retry queued while the worker was still preparing startup.
                pendingRetry = false
                spawned to handle
            }
            ownedChild = child
            startup("node_spawned")
            state = "Waiting for authenticated LVL health…"
            signalReadiness()
            // The banner is informational. Authentication controls both update
            // confirmation and readiness even when the banner is late or absent.
            confirmWhenStable(child)
            var log: java.io.BufferedWriter? = null
            fun disableLog(error: Exception) {
                Log.w("LVL-Server", "File logging unavailable; keeping the server output drained", error)
                val failedLog = log
                log = null
                runCatching { failedLog?.close() }
                if (StorageRecovery.isFull(error) || StorageRecovery.isLow(filesDir)) {
                    markStorageFailure(StorageFailure.FULL)
                    // Request normal shutdown; still drain stdout until the exact child exits.
                    runCatching { started.outputStream.close() }
                }
            }
            try { log = logFile.bufferedWriter() } catch (error: Exception) { disableLog(error) }
            try {
                var bufferedLines = 0
                var lastFlushAt = SystemClock.elapsedRealtime()
                started.inputStream.bufferedReader().forEachLine { line ->
                    synchronized(lines) {
                        lines.addLast(line)
                        while (lines.size > MAX_LINES) lines.removeFirst()
                    }
                    if (storageFailure == null && StorageRecovery.reportsFull(line) && StorageRecovery.isLow(filesDir)) {
                        markStorageFailure(StorageFailure.FULL)
                        runCatching { started.outputStream.close() }
                    }
                    try {
                        log?.appendLine(line)
                        bufferedLines += 1
                        val now = SystemClock.elapsedRealtime()
                        // BufferedWriter.flush forwards characters to the file,
                        // not an fd.sync. Batching reduces write/flush overhead
                        // when a burst of Node output arrives.
                        if (bufferedLines >= 32 || now - lastFlushAt >= 2_000L) {
                            log?.flush()
                            bufferedLines = 0
                            lastFlushAt = now
                        }
                    } catch (error: Exception) {
                        disableLog(error)
                    }
                    Log.i("LVL-Server", line)
                    if (!listening && line.startsWith("LVL running at")) {
                        listening = true
                        startup("server_listening")
                        signalReadiness()
                        // A banner cannot retire app.old; the authenticated
                        // stability watcher already owns that decision.
                    }
                }
            } finally {
                try { log?.close() } catch (error: Exception) { disableLog(error) }
            }
            val code = started.waitFor()
            if (StorageRecovery.isLow(filesDir)) markStorageFailure(StorageFailure.FULL)
            // An early banner followed by a crash is also a failed update.
            if (ownsNodeGeneration && !destroyed) {
                if (storageFailure == null && AppFiles.updatePending(this)) relaunch = restoreFailedUpdate()
            }
            if (!relaunch && storageFailure == null) terminalState = "The server stopped (exit $code)"
        } catch (error: Throwable) {
            Log.e("LVL-Server", "start failed", error)
            if (ownsNodeGeneration && (StorageRecovery.isFull(error) || StorageRecovery.isLow(filesDir)))
                markStorageFailure(StorageFailure.FULL)
            val child = ownedProcess
            if (child?.isAlive == true) {
                state = "Stopping the failed server…"
                runCatching { stopServer() }
                    .onFailure { Log.e("LVL-Server", "Couldn't stop the failed server", it) }
                if (child.isAlive) {
                    // Keep the exact child handle and worker ownership until it dies.
                    // This is the existing dedicated Node worker, never the UI thread.
                    state = "Waiting for the failed server to exit…"
                    Log.e("LVL-Server", "The failed server is still alive; keeping its update files")
                    while (child.isAlive) {
                        try { child.waitFor() } catch (_: InterruptedException) {
                            // A signal cannot make it safe to swap a live child's files.
                        }
                    }
                }
            }
            // ProcessBuilder failures and malformed staged assets also need rollback,
            // but only after the failed child has actually exited.
            if (ownsNodeGeneration && !destroyed) {
                if (storageFailure == null && AppFiles.updatePending(this)) relaunch = restoreFailedUpdate()
            }
            if (!relaunch) {
                terminalState = if (storageFailure != null) {
                    if (storageFailure == StorageFailure.FULL) "The server has insufficient device storage"
                    else "The server couldn't clear cached videos"
                } else if (ownsNodeGeneration) {
                    "The server couldn't start: ${error.message}"
                } else {
                    "The server couldn't start: Node ownership handoff failed (${error.message})"
                }
            }
        } finally {
            synchronized(lifecycle) {
                if (activeChild === ownedChild) activeChild = null
                if (serverThread === Thread.currentThread()) {
                    // An older worker may never erase a newer worker's process handle.
                    if (process === ownedProcess && ownedProcess?.isAlive != true) process = null
                    // Keep starting=true until after the Node reservation is
                    // released, so a concurrent Retry cannot skip its owner.
                    // Publish a terminal failure only once rollback is ruled out.
                    // During an intentional update stop, restart() owns the state.
                    if (!destroyed && statusService === this) {
                        running = isCurrentChild(activeChild)
                        if (!relaunch && !replacing && terminalState != null) state = terminalState
                    }
                }
            }
            // Keep the gate until after exact-child cleanup, rollback decisions,
            // and terminal state publication have completed.
            if (ownsNodeGeneration) nodeOwnership.release(ownedProcess)
            synchronized(lifecycle) {
                if (serverThread === Thread.currentThread()) {
                    starting = process?.isAlive == true
                    clearingCache = false
                    // One successor consumes both a successful auto-rollback and
                    // any coalesced manual Retry. Updater/teardown/newer Service
                    // ownership always wins over this retired worker.
                    val launch = ownsNodeGeneration && !destroyed && statusService === this &&
                        !replacing && process?.isAlive != true && (relaunch || pendingRetry)
                    pendingRetry = false
                    if (launch) launchServer()
                }
            }
            signalReadiness()
        }
    }

    private fun notification(): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, Intent(this, ServerService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_lvl)
            .setContentTitle("LVL is running")
            .setContentText("Your library and player are ready")
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "Stop", stop).build())
            .setOngoing(true)
            .build()
    }
}
