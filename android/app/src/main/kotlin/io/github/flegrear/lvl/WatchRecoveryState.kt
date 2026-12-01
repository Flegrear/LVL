package io.github.flegrear.lvl

/**
 * Native Watch recovery state across a renderer/Node failure or Android's
 * saved-instance-state recreation. No persistent app file, bearer, or URL.
 */
internal class WatchRecoveryState(private val validate: (String) -> String?) {
    data class Snapshot(val payload: String?)

    var routePath: String? = null
        private set
    var payload: String? = null
        private set
    var retryWatch: Boolean = false
        private set

    fun recordRoute(path: String?) {
        routePath = path
        if (path != "/watch") {
            payload = null
            retryWatch = false
        }
    }

    fun receive(raw: String, currentPath: String?) {
        // An old Watch document cannot install its receipt after navigation.
        recordRoute(currentPath)
        if (currentPath != "/watch") return
        if (raw.isEmpty()) {
            payload = null
            retryWatch = false
        } else {
            payload = validate(raw)
        }
    }

    fun interrupted(navigationStarted: Boolean) {
        if (!navigationStarted || routePath == null) return
        retryWatch = routePath == "/watch"
        if (!retryWatch) payload = null
    }

    /** Null snapshot means normal Home startup, not an interrupted Watch. */
    fun snapshot(): Snapshot? =
        if (retryWatch || routePath == "/watch") Snapshot(payload) else null

    /** Only Android-supplied saved activity state may restore a prior Watch. */
    fun restore(snapshot: Snapshot?) {
        routePath = null
        payload = snapshot?.payload?.let(validate)
        retryWatch = snapshot != null
    }
}
