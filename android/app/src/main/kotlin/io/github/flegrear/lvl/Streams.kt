package io.github.flegrear.lvl

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.IdentityHashMap

/**
 * Reads at most [limit] bytes (fewer at the end of the stream). InputStream.readNBytes does
 * the same but only exists from Android 13, and LVL runs on Android 12.
 */
fun InputStream.readAtMost(limit: Int): ByteArray {
    val out = ByteArrayOutputStream(minOf(limit, 1 shl 16))
    val buffer = ByteArray(1 shl 16)
    while (out.size() < limit) {
        val read = read(buffer, 0, minOf(buffer.size, limit - out.size()))
        if (read < 0) break
        out.write(buffer, 0, read)
    }
    return out.toByteArray()
}

/** One listener generation's bounded, identity-based client admission. */
internal class BoundedClients<T : Any>(private val limit: Int) {
    init { require(limit > 0) }
    private val clients = IdentityHashMap<T, Unit>()
    private var closed = false
    @Synchronized fun admit(client: T): Boolean {
        if (closed || clients.size >= limit || clients.containsKey(client)) return false
        clients[client] = Unit
        return true
    }
    @Synchronized fun owns(client: T): Boolean = !closed && clients.containsKey(client)
    @Synchronized fun release(client: T) { clients.remove(client) }
    @Synchronized fun retire(): List<T> {
        closed = true
        return clients.keys.toList().also { clients.clear() }
    }
}

/**
 * Byte-bounded UTF-8 line reader with a monotonic whole-line deadline.
 * Persistent protocols may wait for the first byte; once a line begins, a
 * trickle of bytes cannot extend its deadline. Keep unread bytes for next line.
 */
internal class BoundedLineReader(
    private val input: InputStream,
    private val setTimeoutMs: (Int) -> Unit,
    private val maximumBytes: Int,
    private val lineTimeoutMs: Int,
    private val idleTimeoutMs: Int = lineTimeoutMs,
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    init { require(maximumBytes > 0 && lineTimeoutMs > 0 && idleTimeoutMs >= 0) }
    private val buffer = ByteArray(minOf(maximumBytes + 1, 8192))
    private var position = 0
    private var length = 0
    fun readLine(): String? {
        val out = ByteArrayOutputStream(minOf(maximumBytes, 8192))
        var deadline = if (idleTimeoutMs == 0) null else nowMs() + idleTimeoutMs
        while (true) {
            val remaining = deadline?.minus(nowMs())
            if (remaining != null && remaining <= 0) throw IOException("Request deadline exceeded")
            if (position >= length) {
                setTimeoutMs(remaining?.coerceAtMost(Int.MAX_VALUE.toLong())?.toInt() ?: 0)
                length = input.read(buffer)
                position = 0
                if (length < 0) {
                    if (out.size() != 0) throw IOException("Incomplete request")
                    return null
                }
                if (length == 0) continue
            }
            if (deadline != null && nowMs() >= deadline) throw IOException("Request deadline exceeded")
            if (out.size() == 0 && idleTimeoutMs == 0) deadline = nowMs() + lineTimeoutMs
            val next = buffer[position++].toInt() and 0xff
            if (next == 10) {
                return Charsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(out.toByteArray())).toString().removeSuffix("\r")
            }
            if (out.size() >= maximumBytes) throw IOException("Request too large")
            out.write(next)
        }
    }
}
