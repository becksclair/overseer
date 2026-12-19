package com.heliasar.overseer.wear

import android.app.KeyguardManager
import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.RemoteException
import android.os.SystemClock
import android.provider.Settings
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.speech.RecognitionService
import android.speech.SpeechRecognizer
import java.util.UUID

/**
 * In-process one-time handoff gate from [WearVoiceInteractionSession] to [WearActivity] so
 * external callers cannot spoof a system-bound voice interaction handoff via exported extras.
 */
internal class WearAssistantHandoffStore(private val ttlMillis: Long = WearAssistantLaunchState.TTL_MILLIS) {
    private val pendingTokens = LinkedHashMap<String, Long>()

    @Synchronized
    fun issue(nowMs: Long, token: String = UUID.randomUUID().toString()): String {
        prune(nowMs)
        pendingTokens[token] = nowMs
        while (pendingTokens.size > MAX_PENDING_TOKENS) {
            val oldest = pendingTokens.keys.iterator().next()
            pendingTokens.remove(oldest)
        }
        return token
    }

    @Synchronized
    fun claim(token: String?, nowMs: Long): Boolean {
        prune(nowMs)
        if (token.isNullOrEmpty()) return false
        val issuedAt = pendingTokens.remove(token) ?: return false
        val elapsed = nowMs - issuedAt
        return elapsed in 0L..ttlMillis
    }

    @Synchronized
    fun clear(token: String? = null) {
        if (token == null) {
            pendingTokens.clear()
        } else {
            pendingTokens.remove(token)
        }
    }

    private fun prune(nowMs: Long) {
        val iterator = pendingTokens.entries.iterator()
        while (iterator.hasNext()) {
            val elapsed = nowMs - iterator.next().value
            if (elapsed !in 0L..ttlMillis) iterator.remove()
        }
    }

    private companion object {
        const val MAX_PENDING_TOKENS = 8
    }
}

internal object WearAssistantHandoff {
    const val ACTION_HANDOFF = "com.heliasar.overseer.wear.ASSISTANT_HANDOFF"
    const val EXTRA_TOKEN = "assistantHandoffToken"

    val store = WearAssistantHandoffStore()

    fun isAssistantRoleHeld(context: Context): Boolean {
        val roles = context.getSystemService(RoleManager::class.java)
        if (roles != null && roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT)) {
            return roles.isRoleHeld(RoleManager.ROLE_ASSISTANT)
        }
        val configured = Settings.Secure.getString(context.contentResolver, "assistant")
            ?.takeIf { it.isNotBlank() }
            ?: Settings.Secure.getString(context.contentResolver, "voice_interaction_service")
        return configured?.let(ComponentName::unflattenFromString)?.packageName == context.packageName
    }

    fun isVoiceInteractionServiceActive(context: Context): Boolean =
        VoiceInteractionService.isActiveService(
            context,
            ComponentName(context, WearVoiceInteractionService::class.java),
        )

    fun isDirectActivityAssistAuthorized(context: Context): Boolean =
        !isVoiceInteractionServiceActive(context) && isAssistantRoleHeld(context)

    fun isUnlockedAndInteractive(context: Context): Boolean {
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        val power = context.getSystemService(PowerManager::class.java)
        return keyguard != null && !keyguard.isKeyguardLocked &&
            power != null && power.isInteractive
    }
}

/**
 * Tracks a pending Wear OS assistant launch so cold and warm invocations share one
 * single-consumption, TTL-bounded, fail-closed auto-call decision.
 */
internal class WearAssistantLaunchState(private val ttlMillis: Long = TTL_MILLIS) {
    data class Preconditions(
        val resumed: Boolean,
        val unlocked: Boolean,
        val interactive: Boolean,
        val microphoneGranted: Boolean,
        val assistantAuthorized: Boolean,
    )

    enum class Decision {
        NONE,
        START_CALL,
        WAIT_FOR_TARGET,
        MISSING_MICROPHONE,
        BLOCKED,
    }

    private var pending = false
    private var verifiedSessionHandoff = false
    private var recordedAtMs = -1L

    @Synchronized
    fun isPending(): Boolean = pending

    @Synchronized
    fun recordIntent(
        action: String?,
        launchedFromHistory: Boolean,
        recreatedFromSavedState: Boolean,
        verifiedSessionHandoff: Boolean,
        unlockedAndInteractive: Boolean,
        nowMs: Long,
    ): Boolean {
        if (launchedFromHistory || recreatedFromSavedState || !unlockedAndInteractive ||
            (!verifiedSessionHandoff && !isAssistantAction(action))
        ) {
            clear()
            return false
        }
        pending = true
        this.verifiedSessionHandoff = verifiedSessionHandoff
        recordedAtMs = nowMs
        return true
    }

    @Synchronized
    fun evaluate(
        hasTarget: Boolean,
        loadingTarget: Boolean,
        callActive: Boolean,
        preconditions: () -> Preconditions,
        nowMs: Long,
    ): Decision {
        if (!pending) return Decision.NONE
        val elapsed = nowMs - recordedAtMs
        if (elapsed !in 0L..ttlMillis) {
            clear()
            return Decision.BLOCKED
        }
        if (callActive) {
            clear()
            return Decision.NONE
        }

        val current = preconditions()
        val authorized = verifiedSessionHandoff || current.assistantAuthorized
        if (!current.resumed || !current.unlocked || !current.interactive || !authorized) {
            clear()
            return Decision.BLOCKED
        }
        if (!current.microphoneGranted) {
            clear()
            return Decision.MISSING_MICROPHONE
        }

        if (loadingTarget) return Decision.WAIT_FOR_TARGET
        if (!hasTarget) {
            clear()
            return Decision.BLOCKED
        }

        clear()
        return Decision.START_CALL
    }

    @Synchronized
    fun clear() {
        pending = false
        verifiedSessionHandoff = false
        recordedAtMs = -1L
    }

    companion object {
        const val ACTION_ASSIST = "android.intent.action.ASSIST"
        const val ACTION_VOICE_COMMAND = "android.intent.action.VOICE_COMMAND"
        const val ACTION_VOICE_ASSIST = "android.intent.action.VOICE_ASSIST"
        const val TTL_MILLIS = 15_000L

        fun isAssistantAction(action: String?): Boolean =
            action == ACTION_ASSIST || action == ACTION_VOICE_COMMAND || action == ACTION_VOICE_ASSIST
    }
}

class WearVoiceInteractionService : VoiceInteractionService() {
    override fun onReady() {
        super.onReady()
        setDisabledShowContext(
            VoiceInteractionSession.SHOW_WITH_ASSIST or VoiceInteractionSession.SHOW_WITH_SCREENSHOT,
        )
    }
}

class WearVoiceInteractionSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession = WearVoiceInteractionSession(this)
}

internal class WearVoiceInteractionSession(context: Context) : VoiceInteractionSession(context) {
    private val main = Handler(Looper.getMainLooper())
    private val end = Runnable { finish() }

    override fun onPrepareShow(args: Bundle?, showFlags: Int) {
        setUiEnabled(false)
    }

    override fun onShow(args: Bundle?, showFlags: Int) {
        if (WearAssistantHandoff.isUnlockedAndInteractive(context)) {
            val token = WearAssistantHandoff.store.issue(SystemClock.elapsedRealtime())
            try {
                // Reuse WearActivity's normal task and any active call instead of creating a separate assistant task.
                context.startActivity(
                    Intent(context, WearActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        .setAction(WearAssistantHandoff.ACTION_HANDOFF)
                        .putExtra(WearAssistantHandoff.EXTRA_TOKEN, token),
                )
            } catch (_: RuntimeException) {
                WearAssistantHandoff.store.clear(token)
            }
        }
        main.removeCallbacks(end)
        main.post(end)
    }

    override fun onDestroy() {
        main.removeCallbacks(end)
        super.onDestroy()
    }
}

/** Required voice service metadata on Android. Never advertised as a dictation provider. */
class WearRecognitionService : RecognitionService() {
    override fun onStartListening(recognizerIntent: Intent?, listener: Callback?) {
        try {
            listener?.error(SpeechRecognizer.ERROR_CLIENT)
        } catch (_: RemoteException) {
            // Caller has gone away.
        }
    }

    override fun onStopListening(listener: Callback?) {}
    override fun onCancel(listener: Callback?) {}
}
