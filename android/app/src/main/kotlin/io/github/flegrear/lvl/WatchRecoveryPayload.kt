package io.github.flegrear.lvl

import org.json.JSONObject

/** A bounded, source-identity-only receipt from the authenticated top frame.
 * It is never an authorization to acquire or navigate to an arbitrary URL.
 * The recreated page must validate the exact Library row again and await Retry.
 */
internal object WatchRecoveryPayload {
    private val strings = setOf("libraryId", "infoHash", "name", "catalogId",
        "catalogType", "seriesKey", "chapterCode", "labelCode")
    private val fields = strings + setOf("index", "length", "quality", "position")
    fun validate(raw: String): String? {
        if (raw.length !in 1..4096) return null
        return runCatching {
            val o = JSONObject(raw)
            if (o.keys().asSequence().toSet() != fields) return null
            for (key in strings) {
                val value = o.get(key)
                if (value != JSONObject.NULL && (value !is String || value.length > 1024)) return null
            }
            if ((o.opt("libraryId") as? String).isNullOrEmpty() ||
                !(o.opt("infoHash") as? String).orEmpty().matches(Regex("[a-f0-9]{40}"))) return null
            val index = (o.opt("index") as? Number)?.toDouble() ?: return null
            if (!index.isFinite() || index < 0 || index > 9_007_199_254_740_991.0 || index % 1 != 0.0) return null
            val length = o.get("length")
            if (length != JSONObject.NULL) {
                val n = (length as? Number)?.toDouble() ?: return null
                if (!n.isFinite() || n <= 0 || n > 9_007_199_254_740_991.0 || n % 1 != 0.0) return null
            }
            if (o.opt("quality") !in setOf("auto", "original", "h264")) return null
            val at = (o.opt("position") as? Number)?.toDouble() ?: return null
            if (!at.isFinite() || at < 0) return null
            o.toString()
        }.getOrNull()
    }
}
