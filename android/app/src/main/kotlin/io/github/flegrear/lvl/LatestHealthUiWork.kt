package io.github.flegrear.lvl

/**
 * One pending UI delivery per health monitor. Probe authority is updated
 * immediately on the worker; only the presentation work is coalesced.
 * A stalled main looper must not accumulate an unbounded history of probes.
 */
internal class LatestHealthUiWork<T : Any> {
    private var pending: T? = null
    private var scheduled = false

    /** True means the caller owns scheduling the next main-thread delivery. */
    @Synchronized fun offer(value: T): Boolean {
        pending = value
        if (scheduled) return false
        scheduled = true
        return true
    }

    /** At most one additional delivery can be queued while this one runs. */
    @Synchronized fun take(): T? {
        val value = pending
        pending = null
        scheduled = false
        return value
    }
}
