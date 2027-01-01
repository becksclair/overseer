package com.heliasar.overseer.wear

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** A finished recording. The name of its file has all that sending it again needs. */
internal class Take(val file: File) {
    private val parts = file.nameWithoutExtension.split("_")
    val id get() = parts[0]
    val milliseconds get() = parts[1].toLong()
}

/**
 * One recording at a time, from the microphone to the conversation. It outlives the activity, and the
 * file stays until the phone says that the message was accepted or the owner discards it.
 */
internal class WearDictation(
    private val folder: File,
    private val recorder: Recorder,
    private val phone: Phone,
    private val now: () -> Long = SystemClock::elapsedRealtime,
) {
    interface Recorder {
        fun start(file: File, interrupted: () -> Unit)
        /** Whether the file can be played. */
        fun stop(): Boolean
        /** How loud it is, from 0 to 1. */
        fun level(): Float
    }

    interface Phone {
        /** Stays awake from here on, also once nobody sees the app. */
        fun begin()
        /** Answers with the reply of the phone, or null without one. */
        fun send(take: Take, withAudio: Boolean, answer: (JSONObject?) -> Unit)
        fun pause(milliseconds: Long, then: () -> Unit)
        /** A notice tells of a failure that nobody saw. */
        fun end(needsNotice: Boolean)
    }

    sealed interface State {
        data object Idle : State
        data class Recording(val since: Long) : State
        data class Sending(val isAgain: Boolean = false) : State
        data object Sent : State
        /** Without a reason it was not tried since the app started. */
        data class NotSent(val reason: Int? = null, val detail: String? = null) : State
        /** Nothing was recorded that can be played. */
        data object Silent : State
        data object NoMicrophone : State
    }

    var state by mutableStateOf<State>(State.Idle)
        private set
    private var take: Take? = null
    private val current = File(folder, "recording.m4a")

    init {
        folder.mkdirs()
        // Without its end, which the recorder writes last, this one cannot be played.
        current.delete()
        take = folder.listFiles()?.firstOrNull()?.let(::Take)
        if (take != null) state = State.NotSent()
    }

    fun level() = recorder.level()
    fun milliseconds(recording: State.Recording) = now() - recording.since

    fun start() {
        if (take != null || state is State.Recording) return
        state = try {
            recorder.start(current, ::interrupt)
            State.Recording(now())
        } catch (unavailable: Exception) {
            State.NoMicrophone
        }
    }

    /** Turns the microphone off and keeps what was said until the owner decides. */
    fun interrupt() = stop { state = State.NotSent() }

    fun finish() = stop(::send)

    private fun stop(next: () -> Unit) {
        val recording = state as? State.Recording ?: return
        val length = milliseconds(recording)
        val file = File(folder, "${UUID.randomUUID()}_$length.m4a")
        if (recorder.stop() && current.renameTo(file)) {
            take = Take(file)
            next()
        } else {
            current.delete()
            state = State.Silent
        }
    }

    fun send() {
        val sending = take ?: return
        if (state is State.Sending) return
        state = State.Sending()
        phone.begin()
        attempt(sending, withAudio = true, PAUSES)
    }

    /** After the first try the phone says itself whether it still needs the audio. */
    private fun attempt(sending: Take, withAudio: Boolean, pauses: List<Long>) {
        phone.send(sending, withAudio) { reply ->
            val result = reply?.optString("state")
            val refusal = reply?.optString("error")?.ifEmpty { null }
            when {
                result == "SENT" -> end(State.Sent)
                // Speech can come back empty too, so the owner decides. Another try at once would hear the same.
                result == "SILENT" -> {
                    state = State.NotSent(R.string.dictation_silent)
                    phone.end(needsNotice = false)
                }
                result == "AUDIO" && !withAudio -> attempt(sending, withAudio = true, pauses)
                refusal == null && pauses.isNotEmpty() -> {
                    state = State.Sending(isAgain = true)
                    phone.pause(pauses.first()) { attempt(sending, withAudio = false, pauses.drop(1)) }
                }
                else -> {
                    state = State.NotSent(
                        when (result) {
                            null -> R.string.phone_unavailable_detail
                            "BUSY" -> R.string.dictation_busy
                            "UNHEARD" -> R.string.dictation_no_text
                            else -> R.string.dictation_offline
                        },
                        refusal,
                    )
                    phone.end(needsNotice = true)
                }
            }
        }
    }

    private fun end(next: State) {
        clear(next)
        phone.end(needsNotice = false)
    }

    /** Ends this dictation for good, with the recording if there still is one. */
    fun discard() {
        if (state is State.Sending) return
        if (state is State.Recording) recorder.stop()
        current.delete()
        clear(State.Idle)
    }

    private fun clear(next: State) {
        take?.file?.delete()
        take = null
        state = next
    }

    companion object {
        /** Before each further try, in all a good minute. */
        private val PAUSES = listOf(1_000L, 3_000L, 8_000L, 20_000L, 40_000L)

        private var shared: WearDictation? = null
        /** The activity shows how it goes, so nothing else has to. */
        var isShown = false

        fun get(context: Context): WearDictation = shared ?: run {
            val app = context.applicationContext
            WearDictation(File(app.filesDir, "dictation"), MicrophoneRecorder(app), PairedPhone(app))
                .also { shared = it }
        }
    }
}

private class MicrophoneRecorder(private val context: Context) : WearDictation.Recorder {
    private var recorder: MediaRecorder? = null

    override fun start(file: File, interrupted: () -> Unit) {
        @Suppress("DEPRECATION")
        val next = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else MediaRecorder()
        try {
            next.setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
            next.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            next.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            next.setAudioSamplingRate(16_000)
            next.setAudioEncodingBitRate(24_000)
            next.setOutputFile(file)
            next.setOnErrorListener { _, _, _ -> interrupted() }
            next.prepare()
            next.start()
        } catch (unavailable: Exception) {
            next.release()
            throw unavailable
        }
        recorder = next
    }

    override fun stop(): Boolean {
        val ending = recorder ?: return false
        recorder = null
        return try {
            ending.stop()
            true
        } catch (nothingRecorded: RuntimeException) {
            false
        } finally {
            ending.release()
        }
    }

    override fun level() = (recorder?.maxAmplitude ?: 0) / 32_767f
}

private class PairedPhone(private val app: Context) : WearDictation.Phone {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val service = Intent(app, WearDictationService::class.java)

    override fun begin() {
        app.startForegroundService(service)
    }

    override fun send(take: Take, withAudio: Boolean, answer: (JSONObject?) -> Unit) = io.execute {
        val reply = try {
            WearPhone.dictate(app, take.id, take.milliseconds, take.file.takeIf { withAudio })
        } catch (failure: Exception) {
            Log.w("OverseerWear", "The phone did not answer the dictation", failure)
            null
        }
        main.post { answer(reply) }
    }

    override fun pause(milliseconds: Long, then: () -> Unit) {
        main.postDelayed(then, milliseconds)
    }

    override fun end(needsNotice: Boolean) {
        app.stopService(service)
        if (needsNotice && !WearDictation.isShown) WearDictationService.notifyUnsent(app)
    }
}

/** Keeps the watch awake while a recording is on its way, also once the wrist is down. */
class WearDictationService : Service() {
    private val awake by lazy {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "overseer:dictation")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(SENDING, notice(this, R.string.dictate, R.string.dictation_sending).build())
        awake.acquire(TimeUnit.MINUTES.toMillis(30))
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (awake.isHeld) awake.release()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    internal companion object {
        private const val SENDING = 42
        private const val UNSENT = 43

        private fun notice(context: Context, title: Int, text: Int): Notification.Builder {
            val channel = "dictation"
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(channel, context.getString(R.string.dictate), NotificationManager.IMPORTANCE_DEFAULT),
            )
            val open = Intent(context, WearActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            return Notification.Builder(context, channel)
                .setSmallIcon(R.drawable.ic_dictate)
                .setContentTitle(context.getString(title))
                .setContentText(context.getString(text))
                .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE))
        }

        fun notifyUnsent(context: Context) = context.getSystemService(NotificationManager::class.java)
            .notify(UNSENT, notice(context, R.string.dictation_failed, R.string.dictation_saved).setAutoCancel(true).build())

        fun clearNotice(context: Context) =
            context.getSystemService(NotificationManager::class.java).cancel(UNSENT)
    }
}
