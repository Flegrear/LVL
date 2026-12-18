package io.github.flegrear.lvl

import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.SystemClock
import android.view.KeyEvent
import org.json.JSONObject

/** Short-lived phone Watch key owner. No microphone, hidden audio APIs or settings writes. */
internal class PhoneVolumeKeys(
    private val audio: AudioManager,
    private val main: Handler,
    private val activePlayback: () -> Playback?,
    private val send: (JSONObject) -> Unit,
) {
    private data class Stream(val level: Int, val min: Int, val max: Int, val muted: Boolean)
    private data class Pending(val owner: Int, val before: Int, val expires: Long)
    private val captured = mutableSetOf<Int>()
    private val media = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build()
    private var pending: Pending? = null
    private var lastOwner = 0
    private var lastBoost = PhoneVolumeSteps.NORMAL
    private var monitoring = false
    private var listening = false
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) = onDeviceChange()
        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) = onDeviceChange()
    }
    private val guard = Runnable {
        monitoring = false
        val p = activePlayback()
        val s = speakerStream()
        if (p == null || !p.playing || s == null || p.volumeOwner != lastOwner || p.volumeMuted || s.level < s.max) {
            reset()
            if (p != null) refresh()
        } else if (lastBoost > PhoneVolumeSteps.NORMAL || pending != null) {
            val request = pending
            if (request != null && SystemClock.uptimeMillis() > request.expires) reset()
            else watchActiveBoost()
        }
    }

    fun listen(enable: Boolean) {
        if (listening == enable) return
        listening = enable
        if (enable) runCatching { audio.registerAudioDeviceCallback(devices, main) }
        else {
            runCatching { audio.unregisterAudioDeviceCallback(devices) }
            captured.clear()
            reset()
        }
    }

    private fun onDeviceChange() {
        val speaker = speakerStream()
        if ((lastBoost > PhoneVolumeSteps.NORMAL || pending != null) && speaker == null) reset()
        val p = activePlayback() ?: return
        if (p.volumeWatch && p.volumeOwner > 0) publish(p, show = false, dismiss = speaker == null)
    }

    // A routed speaker must be positively identified. Unknown/fixed routes, calls,
    // earbuds, USB, cast and Bluetooth keep Android's unmodified handling, including
    // its normal warnings. API 31/32 cannot identify this route with the public API.
    private fun speakerStream(allowMuted: Boolean = false): Stream? = runCatching {
        if (Build.VERSION.SDK_INT < 33 || audio.mode != AudioManager.MODE_NORMAL || audio.isVolumeFixed) return null
        val routes = audio.getAudioDevicesForAttributes(media)
        if (routes.isEmpty() || routes.any { it.type != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }) return null
        val attached = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        if (attached.any { it.type !in setOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
                AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, AudioDeviceInfo.TYPE_TELEPHONY) }) return null
        val stream = readMediaStream()
        stream?.takeIf { allowMuted || !it.muted }
    }.getOrNull()

    private fun readMediaStream(): Stream? = runCatching {
        val stream = AudioManager.STREAM_MUSIC
        val min = audio.getStreamMinVolume(stream)
        val max = audio.getStreamMaxVolume(stream)
        val level = audio.getStreamVolume(stream)
        val muted = audio.isStreamMute(stream)
        if (PhoneVolumeSteps.percent(level, min, max) == null) null else Stream(level, min, max, muted)
    }.getOrNull()

    private fun publish(p: Playback, show: Boolean, target: Int? = null, clearBoost: Boolean = false,
                        dismiss: Boolean = false, confirmed: Stream? = speakerStream(allowMuted = true)) {
        val stream = confirmed ?: readMediaStream()
        val percent = stream?.let { PhoneVolumeSteps.percent(it.level, it.min, it.max) }
        send(JSONObject().put("owner", p.volumeOwner)
            .put("mediaPercent", percent ?: JSONObject.NULL).put("show", show)
            .put("adjustable", confirmed != null && !confirmed.muted && !p.volumeMuted)
            .put("nativeMuted", stream?.muted ?: true).put("muted", p.volumeMuted)
            .put("target", target ?: JSONObject.NULL).put("clearBoost", clearBoost).put("dismiss", dismiss))
    }

    fun refresh() {
        val p = activePlayback() ?: return
        if (p.volumeWatch && p.volumeOwner > 0) publish(p, show = false)
    }

    // Only the current authenticated foreground phone player gets a write.
    // The slider may ask for a normal step; Android reads it back, and an
    // unsafe, muted or unverified route never receives a setStreamVolume call.
    fun slider(owner: Int, percent: Int) {
        val p = activePlayback() ?: return
        if (!p.volumeWatch || owner <= 0 || owner != p.volumeOwner) return
        if (percent == -1) { publish(p, show = false); return }
        val stream = speakerStream()
        if (stream == null || p.volumeMuted) { publish(p, show = false); return }
        val level = PhoneVolumeSteps.level(percent, stream.min, stream.max) ?: return
        val clear = lastBoost > PhoneVolumeSteps.NORMAL || pending != null
        if (clear) { reset(); lastOwner = owner }
        runCatching {
            if (level != stream.level) audio.setStreamVolume(AudioManager.STREAM_MUSIC, level, 0)
        }
        publish(p, show = true, clearBoost = clear)
    }

    fun playback(p: Playback) {
        val changed = p.volumeOwner != lastOwner
        if (!p.volumeWatch || p.volumeOwner <= 0 || (lastOwner != 0 && changed) ||
            ((!p.playing || p.volumeMuted || !p.volumeCanBoost) &&
                (lastBoost > PhoneVolumeSteps.NORMAL || pending != null))) reset()
        if (!p.volumeWatch || p.volumeOwner <= 0) return
        lastOwner = p.volumeOwner
        val value = if (p.playing && !p.volumeMuted && p.volumeCanBoost)
            p.volumeBoost.coerceIn(PhoneVolumeSteps.NORMAL, PhoneVolumeSteps.MAX_BOOST) else PhoneVolumeSteps.NORMAL
        val request = pending
        if (request != null && (request.owner != p.volumeOwner || request.before != value || !p.volumeCanBoost)) pending = null
        lastBoost = value
        if (lastBoost > PhoneVolumeSteps.NORMAL || pending != null) watchActiveBoost()
        if (changed) refresh()
    }

    private fun watchActiveBoost() {
        if (!monitoring) {
            monitoring = true
            main.postDelayed(guard, 220L)
        }
    }

    fun reset() {
        main.removeCallbacks(guard)
        monitoring = false
        if (lastOwner > 0 && (lastBoost > PhoneVolumeSteps.NORMAL || pending != null))
            send(JSONObject().put("owner", lastOwner).put("reset", true))
        pending = null
        lastBoost = PhoneVolumeSteps.NORMAL
        lastOwner = 0
    }

    fun dispatch(event: KeyEvent): Boolean {
        val code = event.keyCode
        if (code != KeyEvent.KEYCODE_VOLUME_UP && code != KeyEvent.KEYCODE_VOLUME_DOWN) return false
        if (event.action == KeyEvent.ACTION_UP) return captured.remove(code)
        if (event.action != KeyEvent.ACTION_DOWN || event.isCanceled) return false
        val p = activePlayback() ?: return false
        if (!p.volumeWatch || p.volumeOwner <= 0) return false
        val stream = speakerStream() ?: run {
            // Hand the key back to Android, not to two volume overlays.
            reset()
            publish(p, show = false, dismiss = true)
            return false
        }
        val mayBoost = p.playing && p.volumeCanBoost && !p.volumeMuted
        if (p.volumeOwner != lastOwner || ((!mayBoost || stream.level < stream.max) && (lastBoost > PhoneVolumeSteps.NORMAL || pending != null))) {
            reset()
            lastOwner = p.volumeOwner
        }
        val up = code == KeyEvent.KEYCODE_VOLUME_UP
        // A system step never converts to boost in the same event. A denied
        // raise below max stays below max and cannot turn into web gain.
        val next = PhoneVolumeSteps.step(up, stream.level, stream.max, lastBoost, p.volumeMuted,
            mayBoost, pending != null)
        var observed = stream
        var target: Int? = null
        when (next.result) {
            PhoneVolumeSteps.Result.NATIVE -> return false
            PhoneVolumeSteps.Result.SYSTEM -> {
                val direction = if (up) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER
                try {
                    audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, direction, 0)
                } catch (_: SecurityException) {
                    return false
                }
                val current = speakerStream(allowMuted = true)
                if (current == null) {
                    reset()
                    publish(p, show = false, dismiss = true)
                    captured.add(code)
                    return true
                }
                observed = current
            }
            PhoneVolumeSteps.Result.BOOST -> {
                target = next.boost
                pending = Pending(p.volumeOwner, lastBoost, SystemClock.uptimeMillis() + 750L)
                watchActiveBoost()
            }
            PhoneVolumeSteps.Result.HOLD -> Unit
        }
        publish(p, show = true, target = target, confirmed = observed)
        captured.add(code)
        return true
    }
}
