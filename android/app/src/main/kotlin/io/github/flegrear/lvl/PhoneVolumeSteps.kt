package io.github.flegrear.lvl

/** The hardware key owns one base-media step OR one video boost step, never both. */
internal object PhoneVolumeSteps {
    const val NORMAL = 100
    const val MAX_BOOST = 200
    private const val STEP = 5

    enum class Result { NATIVE, SYSTEM, BOOST, HOLD }
    data class Step(val result: Result, val boost: Int = NORMAL)

    fun percent(level: Int, minimum: Int, maximum: Int): Int? {
        if (minimum < 0 || minimum >= maximum || level !in minimum..maximum) return null
        val span = maximum.toLong() - minimum
        return (((level.toLong() - minimum) * NORMAL + span / 2) / span).toInt()
    }

    fun level(percent: Int, minimum: Int, maximum: Int): Int? {
        if (minimum < 0 || minimum >= maximum || percent !in 0..NORMAL) return null
        val span = maximum.toLong() - minimum
        return (minimum + (percent * span + NORMAL / 2) / NORMAL).toInt()
    }

    fun step(up: Boolean, level: Int, maximum: Int, boost: Int, muted: Boolean,
             canBoost: Boolean, pending: Boolean): Step {
        if (maximum <= 0 || level !in 0..maximum) return Step(Result.NATIVE)
        if (pending) return Step(Result.HOLD)
        val safeBoost = boost.coerceIn(NORMAL, MAX_BOOST)
        if (!up && safeBoost > NORMAL) return Step(Result.BOOST, (safeBoost - STEP).coerceAtLeast(NORMAL))
        if (up && level == maximum) {
            if (muted || !canBoost || safeBoost == MAX_BOOST) return Step(Result.HOLD)
            return Step(Result.BOOST, (safeBoost + STEP).coerceAtMost(MAX_BOOST))
        }
        return Step(Result.SYSTEM)
    }
}
