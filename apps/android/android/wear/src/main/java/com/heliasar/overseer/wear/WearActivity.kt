package com.heliasar.overseer.wear

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.wear.compose.foundation.pager.rememberPagerState
import com.google.android.gms.tasks.Task
import kotlinx.coroutines.launch
import org.json.JSONObject

class WearActivity : ComponentActivity() {
    private val preferences by lazy { getSharedPreferences("wear-permissions", MODE_PRIVATE) }
    /** Of the assistant, kept for a start without the phone. */
    private var language: String?
        get() = preferences.getString("language", null)
        set(value) = preferences.edit().putString("language", value).apply()
    private var persona by mutableStateOf<WearPhone.Persona?>(null)
    private var call by mutableStateOf<WearCallService.State?>(null)
    private var connectionError by mutableStateOf<String?>(null)
    private var notice by mutableStateOf<String?>(null)
    private var showPermissionSettings by mutableStateOf(false)
    private var loading = false
    private var requestGeneration = 0

    private var chat = WearChatState()
    private var chatState by mutableStateOf(ChatUiState())
    private var chatGeneration = 0
    private var viewingMessages = false
    private var reading = false
    private var olderRequested = false
    private val main = Handler(Looper.getMainLooper())
    private val checkUpdates = Runnable { loadMessages() }

    private val assistantLaunch = WearAssistantLaunchState()
    /** The page that a launch or a sent message asks for, until it shows. */
    private class PageRequest(val page: Int)
    private var pageRequest by mutableStateOf<PageRequest?>(null)
    private var resumed = false

    private lateinit var dictation: WearDictation
    /** Until the activity is in front, which the microphone needs. */
    private var shortcut: WearShortcut? = null
    private var dictating by mutableStateOf(false)
    /** Asked for on the watch face, so that is where cancelling leads back to. */
    private var dictatingFromFace = false
    /** The recording starts as the activity comes back. */
    private val dictationPermissions =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {}

    private var permissionTarget: WearPhone.Persona? = null
    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val target = permissionTarget
        permissionTarget = null
        if (hasPermission(Manifest.permission.RECORD_AUDIO)) {
            if (target != null && persona == target) start(target)
        } else {
            notice = getString(R.string.mic_required)
            showPermissionSettings = !shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)
        }
    }
    private val callListener = WearCallService.Listener { update ->
        val previous = call
        val wasCalling = previous?.phase?.let { it != WearCallService.Phase.IDLE } ?: false
        call = update
        if (update.phase == WearCallService.Phase.IDLE) {
            if (!update.error.isNullOrBlank()) notice = update.error
            if (wasCalling) {
                refresh()
                showUnsent()
            }
        } else {
            stopDictating()
            assistantLaunch.clear()
            notice = null
            persona = update.persona
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        dictation = dictations(this)
        dictating = dictation.state != WearDictation.State.Idle
        handleLaunchIntent(intent, recreatedFromSavedState = savedInstanceState != null)
        setContent {
            val state = call
            val active = state != null && state.phase != WearCallService.Phase.IDLE
            val assistant = persona
            val pagerState = rememberPagerState(initialPage = pageRequest?.page ?: 0, pageCount = { 2 })
            val messagesState = rememberLazyListState()
            val scope = rememberCoroutineScope()

            val request = pageRequest
            LaunchedEffect(request) {
                if (request == null) return@LaunchedEffect
                if (request.page == 1) messagesState.requestScrollToItem(0)
                pagerState.scrollToPage(request.page)
                if (pageRequest === request) pageRequest = null
            }
            LaunchedEffect(dictation.state) {
                if (dictation.state == WearDictation.State.Sent) {
                    dictation.discard()
                    if (dictating) pageRequest = PageRequest(1)
                    dictating = false
                    // The phone was out of reach when the app opened, and no longer is.
                    if (persona == null) refresh()
                }
            }

            BackHandler(enabled = pagerState.currentPage > 0) {
                scope.launch { pagerState.animateScrollToPage(0) }
            }
            BackHandler(enabled = dictating, onBack = ::leaveDictation)
            WatchSurface(analysisMode = active && state.analysisMode, language = assistant?.language ?: language) {
                when {
                    dictating -> DictationScreen(
                        dictation.state,
                        level = dictation::level,
                        milliseconds = dictation::milliseconds,
                        needsPermission = !hasPermission(Manifest.permission.RECORD_AUDIO),
                        onStart = dictation::start,
                        onFinish = dictation::finish,
                        onSend = dictation::send,
                        onDiscard = { dictation.discard(); leaveDictation() },
                        onSettings = ::openSettings,
                    )
                    assistant != null -> WatchPager(
                        pagerState = pagerState,
                        onPageChanged = { page ->
                            if (pageRequest.let { it != null && it.page != page }) return@WatchPager
                            viewingMessages = page == 1
                            if (viewingMessages) {
                                assistantLaunch.clear()
                                loadMessages()
                            } else main.removeCallbacks(checkUpdates)
                        },
                        primaryPage = { openMessages ->
                            if (active) {
                                CallScreen(
                                    state,
                                    onMute = { WearCallService.setMuted(!state.muted) },
                                    onEnd = WearCallService::end,
                                )
                            } else {
                                ReadyScreen(
                                    assistant.name, notice, showPermissionSettings,
                                    onStart = ::requestCall,
                                    onSettings = ::openSettings,
                                    onOpenMessages = openMessages,
                                )
                            }
                        },
                        messagesPage = {
                            ChatMessagesScreen(
                                assistant.name, chatState,
                                onLoadOlder = { loadMessages(older = true) },
                                onRefresh = { loadMessages() },
                                onDictate = { dictate(fromFace = false) },
                                dictateLabel = if (dictation.state is WearDictation.State.NotSent)
                                    R.string.dictation_kept else R.string.dictate,
                                state = messagesState,
                            )
                        },
                    )
                    connectionError != null -> MessageScreen(
                        R.string.phone_unavailable, connectionError, R.string.retry, ::refresh,
                    )
                    else -> MessageScreen(R.string.connecting_phone)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleLaunchIntent(intent, recreatedFromSavedState = false)
    }

    override fun onStart() {
        super.onStart()
        WearDictation.isShown = true
        WearDictationService.clearNotice(this)
        showUnsent()
        WearCallService.observe(callListener)
        if (call?.phase == WearCallService.Phase.IDLE && !loading) refresh()
        else if (viewingMessages) main.post(checkUpdates)
        if (hasPermission(Manifest.permission.RECORD_AUDIO) && showPermissionSettings) {
            showPermissionSettings = false
            notice = null
        }
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        if (assistantLaunch.isPending() && call?.phase == WearCallService.Phase.IDLE &&
            persona == null && !loading) {
            refresh()
        }
        maybeStartAssistantCall(requireLifecycleResumed = false)
        val asked = shortcut
        shortcut = null
        if (asked == WearShortcut.DICTATE) dictate(fromFace = true)
        else if (asked == WearShortcut.MESSAGES) {
            stopDictating()
            pageRequest = PageRequest(1)
        // The questions of Android are answered, and the microphone is allowed.
        } else if (dictating && dictation.state == WearDictation.State.Idle &&
            hasPermission(Manifest.permission.RECORD_AUDIO)) dictation.start()
    }

    override fun onPause() {
        resumed = false
        assistantLaunch.clear()
        super.onPause()
    }

    override fun onStop() {
        assistantLaunch.clear()
        pageRequest = null
        // Nobody sees any more that it listens. What was said stays.
        dictation.interrupt()
        WearDictation.isShown = false
        WearCallService.removeListener(callListener)
        loading = false
        requestGeneration++
        stopReading()
        super.onStop()
    }

    private fun dictate(fromFace: Boolean) {
        if (call?.phase != WearCallService.Phase.IDLE) {
            pageRequest = PageRequest(0)
            return
        }
        dictatingFromFace = fromFace
        dictating = true
        viewingMessages = false
        main.removeCallbacks(checkUpdates)
        val needed = neededPermissions()
        if (needed.isEmpty()) dictation.start() else dictationPermissions.launch(needed)
    }

    /** On a return and after a call. Otherwise the messages have a button for it, so it covers nothing. */
    private fun showUnsent() {
        if (dictation.state is WearDictation.State.NotSent) dictating = true
    }

    /** Something else takes the screen. */
    private fun stopDictating() {
        dictation.interrupt()
        dictating = false
    }

    /** Going back from a running recording asks first what to do with it. */
    private fun leaveDictation() {
        if (dictation.state is WearDictation.State.Recording) return dictation.interrupt()
        if (dictatingFromFace) finish()
        dictating = false
    }

    private fun openSettings() = startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        Uri.fromParts("package", packageName, null)))

    private fun refresh() {
        if (loading) return
        loading = true
        connectionError = null
        val generation = ++requestGeneration
        connect(this).addOnCompleteListener { task ->
            if (generation != requestGeneration) return@addOnCompleteListener
            loading = false
            if (call?.phase != WearCallService.Phase.IDLE) return@addOnCompleteListener
            if (task.isSuccessful) {
                if (persona?.nodeId != task.result.nodeId) resetChat()
                persona = task.result
                language = task.result.language
                if (viewingMessages) loadMessages()
            } else {
                persona = null
                resetChat()
                connectionError = task.exception?.localizedMessage ?: getString(R.string.phone_unavailable_detail)
            }
            if (resumed) maybeStartAssistantCall(requireLifecycleResumed = true)
        }
    }

    private fun stopReading() {
        main.removeCallbacks(checkUpdates)
        chatGeneration++
        reading = false
        olderRequested = false
        chatState = chatState.copy(loading = false)
    }

    private fun resetChat() {
        stopReading()
        chat = WearChatState()
        chatState = ChatUiState()
    }

    // One in-flight page per watch. An older-page request during a live check gets the next turn.
    private fun loadMessages(older: Boolean = false) {
        val node = persona?.nodeId ?: return
        if (!viewingMessages || !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return
        if (older && chat.before != null) olderRequested = true
        if (reading) return
        main.removeCallbacks(checkUpdates)
        val history = olderRequested && chat.before != null
        olderRequested = false
        reading = true
        val generation = chatGeneration
        if (chat.through == null) chatState = chatState.copy(loading = true, error = null)
        conversation(this, node, chat.query(history)).addOnCompleteListener { task ->
            if (generation != chatGeneration) return@addOnCompleteListener
            reading = false
            val more = if (task.isSuccessful) {
                val more = chat.apply(task.result, history)
                chatState = ChatUiState(messages = chat.messages, before = chat.before, loading = chat.through == null)
                more
            } else {
                chatState = chatState.copy(loading = false,
                    error = task.exception?.localizedMessage ?: getString(R.string.messages_unavailable))
                false
            }
            if (viewingMessages) main.postDelayed(checkUpdates, if (more || olderRequested) 0 else 2000)
        }
    }

    private fun requestCall() {
        assistantLaunch.clear()
        val target = persona ?: return
        if (call?.phase != WearCallService.Phase.IDLE) return
        val needed = neededPermissions()
        if (needed.isEmpty()) {
            start(target)
        } else {
            permissionTarget = target
            permissions.launch(needed)
        }
    }

    private fun neededPermissions(): Array<String> {
        val needed = mutableListOf<String>()
        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) needed += Manifest.permission.RECORD_AUDIO
        // Notifications lead back to a background call and tell of a dictation that did not go out. They are optional.
        if (Build.VERSION.SDK_INT >= 33 && !hasPermission(Manifest.permission.POST_NOTIFICATIONS) &&
            !preferences.getBoolean("asked-for-notifications", false)) {
            needed += Manifest.permission.POST_NOTIFICATIONS
            preferences.edit().putBoolean("asked-for-notifications", true).apply()
        }
        return needed.toTypedArray()
    }

    private fun hasPermission(permission: String) =
        checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun start(target: WearPhone.Persona) {
        notice = null
        showPermissionSettings = false
        callStarter(this, target)
    }

    private fun handleLaunchIntent(intent: Intent?, recreatedFromSavedState: Boolean) {
        val action = intent?.action
        val fromHistory = intent != null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
        val now = SystemClock.elapsedRealtime()
        val isHandoff = action == WearAssistantHandoff.ACTION_HANDOFF
        val unlockedAndInteractive = WearAssistantHandoff.isUnlockedAndInteractive(this)
        val verifiedHandoff = isHandoff && !fromHistory && !recreatedFromSavedState && unlockedAndInteractive &&
            WearAssistantHandoff.store.claim(intent.getStringExtra(WearAssistantHandoff.EXTRA_TOKEN), now)
        val accepted = assistantLaunch.recordIntent(
            action = action,
            launchedFromHistory = fromHistory,
            recreatedFromSavedState = recreatedFromSavedState,
            verifiedSessionHandoff = verifiedHandoff,
            unlockedAndInteractive = unlockedAndInteractive,
            nowMs = now,
        )
        if (accepted && (verifiedHandoff || WearAssistantHandoff.isDirectActivityAssistAuthorized(this))) {
            viewingMessages = false
            stopDictating()
            pageRequest = PageRequest(0)
        }
        shortcut = WearShortcut.from(action, fromHistory, recreatedFromSavedState)
        if (isHandoff || shortcut != null || WearAssistantLaunchState.isAssistantAction(action)) {
            setIntent(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER))
        } else if (intent != null) {
            setIntent(intent)
        }
    }

    private fun maybeStartAssistantCall(requireLifecycleResumed: Boolean) {
        if (!assistantLaunch.isPending()) return
        val target = persona
        val callActive = call?.phase != WearCallService.Phase.IDLE
        val decision = assistantLaunch.evaluate(
            hasTarget = target != null,
            loadingTarget = loading,
            callActive = callActive,
            preconditions = {
                val unlockedAndInteractive = WearAssistantHandoff.isUnlockedAndInteractive(this)
                WearAssistantLaunchState.Preconditions(
                    resumed = resumed && (!requireLifecycleResumed || lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)),
                    unlocked = unlockedAndInteractive,
                    interactive = unlockedAndInteractive,
                    microphoneGranted = hasPermission(Manifest.permission.RECORD_AUDIO),
                    assistantAuthorized = WearAssistantHandoff.isDirectActivityAssistAuthorized(this),
                )
            },
            nowMs = SystemClock.elapsedRealtime(),
        )
        when (decision) {
            WearAssistantLaunchState.Decision.START_CALL -> if (target != null) start(target)
            WearAssistantLaunchState.Decision.MISSING_MICROPHONE -> notice = getString(R.string.mic_required)
            WearAssistantLaunchState.Decision.WAIT_FOR_TARGET,
            WearAssistantLaunchState.Decision.NONE,
            WearAssistantLaunchState.Decision.BLOCKED -> Unit
        }
    }

    internal companion object {
        internal var connect: (Context) -> Task<WearPhone.Persona> = WearPhone::connect
        internal var conversation: (Context, String, JSONObject) -> Task<JSONObject> = WearPhone::conversation
        internal var callStarter: (Context, WearPhone.Persona) -> Unit = WearCallService::start

        internal var dictations: (Context) -> WearDictation = WearDictation::get

        internal fun resetTestHooks() {
            dictations = WearDictation::get
            connect = WearPhone::connect
            conversation = WearPhone::conversation
            callStarter = WearCallService::start
        }
    }
}
