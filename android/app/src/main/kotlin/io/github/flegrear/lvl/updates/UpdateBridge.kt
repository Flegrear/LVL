package io.github.flegrear.lvl.updates

import android.util.Base64
import android.util.Log
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import io.github.flegrear.lvl.BoundedClients
import io.github.flegrear.lvl.BoundedLineReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import kotlin.concurrent.thread

/**
 * The endpoint LVL's server uses for updates, the same one the Windows launcher offers
 * (server.js, requestNativeUpdate): a loopback port and a per-launch secret, passed to the
 * server as LANGUAGE_VIDEO_LEARNER_UPDATE_BRIDGE="port:secret". Each connection sends one
 * JSON line with the secret and an action, and gets one JSON line back.
 */
class UpdateBridge(private val handle: (JsonObject) -> JsonElement) {
    companion object {
        private const val TAG = "LVL-Updates"
        private const val MAX_REQUEST = 8192
        private const val REQUEST_TIMEOUT_MS = 4000
    }

    // 32 random bytes in standard Base64: 43 characters and "=", the form server.js accepts.
    private class Generation(val socket: ServerSocket, val secret: String) {
        val clients = BoundedClients<Socket>(8)
    }
    private var server: Generation? = null

    /** Starts listening (once) and returns the value for LANGUAGE_VIDEO_LEARNER_UPDATE_BRIDGE. */
    @Synchronized
    fun start(): String {
        server?.let { return "${it.socket.localPort}:${it.secret}" }
        val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val secret = ByteArray(32).also { SecureRandom().nextBytes(it) }.let { Base64.encodeToString(it, Base64.NO_WRAP) }
        val generation = Generation(socket, secret)
        server = generation
        thread(name = "lvl-update-bridge", isDaemon = true) {
            while (!socket.isClosed) {
                val client = try { socket.accept() } catch (_: Exception) { break }
                val acceptedAt = System.nanoTime()
                if (!generation.clients.admit(client)) {
                    runCatching { client.close() }
                    continue
                }
                thread(name = "lvl-update-bridge-client", isDaemon = true) {
                    try { answer(client, generation, acceptedAt) } finally {
                        generation.clients.release(client)
                        runCatching { client.close() }
                    }
                }
            }
        }
        return "${socket.localPort}:$secret"
    }

    @Synchronized
    fun stop() {
        val owner = server ?: return
        server = null
        runCatching { owner.socket.close() }
        owner.clients.retire().forEach { runCatching { it.close() } }
    }

    private fun answer(client: Socket, owner: Generation, acceptedAt: Long) {
        fun remainingMs(): Int =
            (REQUEST_TIMEOUT_MS - (System.nanoTime() - acceptedAt) / 1_000_000L).coerceAtLeast(0L).toInt()
        client.use { socket ->
            val initialBudget = remainingMs()
            if (initialBudget <= 0) return
            socket.soTimeout = initialBudget
            val reply = try {
                val line = BoundedLineReader(socket.getInputStream(), { socket.soTimeout = it },
                    maximumBytes = MAX_REQUEST, lineTimeoutMs = initialBudget).readLine() ?: return
                val command = Json.parseToJsonElement(line) as? JsonObject ?: throw IllegalArgumentException("Invalid request")
                val sent = command["secret"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (!MessageDigest.isEqual(sent.toByteArray(), owner.secret.toByteArray())) {
                    Log.w(TAG, "Refused an update request without the right secret")
                    buildJsonObject { put("error", JsonPrimitive("Unauthorized")) }
                } else {
                    // Admission and command dispatch share the generation lock.
                    // A retired listener cannot dispatch against a new updater.
                    synchronized(this) {
                        // Parsing or waiting for another command can consume the
                        // original admission budget even after the line arrived.
                        if (remainingMs() <= 0 || server !== owner || !owner.clients.owns(client)) return
                        handle(command)
                    }
                }
            } catch (error: Exception) {
                buildJsonObject { put("error", JsonPrimitive(error.message ?: "Invalid request")) }
            }
            runCatching {
                socket.getOutputStream().apply {
                    write((reply.toString() + "\n").toByteArray())
                    flush()
                }
            }
        }
    }

}
