package io.github.flegrear.lvl.comics

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Each exact client has a serialized writer and a deadline independent of its
 * blocking output lock. A stalled write retires that transport, never another
 * generation. Cancelled watchdogs are removed by the host's scheduler.
 */
internal class HostSocketWriter(
    private val watchdog: ScheduledExecutorService,
    private val sink: (JsonObject) -> Unit,
    private val closeTransport: () -> Unit,
) {
    private val outputGate = Any()
    private val closed = AtomicBoolean(false)

    fun abort() {
        if (closed.compareAndSet(false, true)) runCatching { closeTransport() }
    }

    fun write(message: JsonObject) = writeBatch(listOf(message), 10_000L)

    fun writeBatch(messages: List<JsonObject>, timeoutMs: Long) {
        require(timeoutMs > 0)
        synchronized(outputGate) {
            if (closed.get()) throw IOException("Extension client retired")
            val armed = AtomicBoolean(true)
            val timer = try {
                watchdog.schedule({
                    if (armed.compareAndSet(true, false)) abort()
                }, timeoutMs, TimeUnit.MILLISECONDS)
            } catch (failure: RuntimeException) {
                abort()
                throw failure
            }
            try {
                for (message in messages) {
                    if (closed.get()) throw IOException("Extension client retired")
                    sink(message)
                }
            } catch (failure: Exception) {
                abort()
                throw failure
            } finally {
                armed.set(false)
                timer.cancel(false)
            }
        }
    }
}

/**
 * Connection-local reply ownership. A claimed ticket remains outstanding until
 * its write settles, and the state monitor never encloses transport I/O.
 * An expired EOF drain aborts a writing transport rather than trying to append
 * 503 frames behind a blocked or partially-written response.
 */
internal class HostResponseDrain(
    private val writer: HostSocketWriter,
    private val maximumPending: Int = 64,
) {
    init { require(maximumPending > 0) }
    class Ticket internal constructor(val id: JsonElement) {
        @Volatile var cancel: (() -> Unit)? = null
        internal var claimed = false // guarded by monitor
    }

    private val monitor = Object()
    private val pending = LinkedHashSet<Ticket>()
    private var accepting = true

    fun admit(id: JsonElement): Ticket? = synchronized(monitor) {
        if (!accepting || pending.size >= maximumPending) null
        else Ticket(id).also { pending.add(it) }
    }

    fun answer(ticket: Ticket, reply: JsonObject): Boolean {
        synchronized(monitor) {
            if (ticket !in pending || ticket.claimed) return false
            ticket.claimed = true
        }
        try { writer.write(reply) }
        finally {
            synchronized(monitor) {
                pending.remove(ticket)
                monitor.notifyAll()
            }
        }
        return true
    }

    fun finish(timeoutMs: Long, canceled: (Ticket) -> JsonObject): List<Ticket> {
        require(timeoutMs >= 0L)
        val deadline = System.nanoTime() + timeoutMs * 1_000_000L
        val (unfinished, writing) = synchronized(monitor) {
            accepting = false
            while (pending.isNotEmpty()) {
                val remaining = deadline - System.nanoTime()
                if (remaining <= 0L) break
                monitor.wait(remaining / 1_000_000L, (remaining % 1_000_000L).toInt())
            }
            val snapshot = pending.toList()
            val hasWriter = snapshot.any { it.claimed }
            pending.clear()
            snapshot to hasWriter
        }
        if (writing) {
            writer.abort()
        } else if (unfinished.isNotEmpty()) {
            // All tickets have been revoked before any timeout frames go out.
            // One bounded batch, not a fresh timeout per pending request.
            runCatching { writer.writeBatch(unfinished.map(canceled), 1_000L) }
        }
        return unfinished
    }
}

