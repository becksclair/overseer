package com.heliasar.overseer.wear

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.wear.compose.foundation.pager.rememberPagerState
import kotlinx.coroutines.launch

class WearActivity : ComponentActivity() {
    private val preferences by lazy { getSharedPreferences("thread-selection", MODE_PRIVATE) }
    private var phoneNode by mutableStateOf<String?>(null)
    private var threads by mutableStateOf(emptyList<WearPhone.ThreadItem>())
    private var nextCursor by mutableStateOf("")
    private var selected by mutableStateOf<WearPhone.ThreadItem?>(null)
    private var call by mutableStateOf<WearCallService.State?>(null)
    private var choosing by mutableStateOf(false)
    private var catalogError by mutableStateOf<String?>(null)
    private var pageError by mutableStateOf<String?>(null)
    private var notice by mutableStateOf<String?>(null)
    private var showPermissionSettings by mutableStateOf(false)
    private var loading by mutableStateOf(false)
    private var requestGeneration = 0

    private val chat = WearChatState()
    private var chatState by mutableStateOf(chat.ui)
    private var chatGeneration = 0
    private var viewingMessages = false

    private data class CallTarget(val nodeId: String, val id: String, val title: String)
    private var permissionTarget: CallTarget? = null
    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val target = permissionTarget
        permissionTarget = null
        if (hasPermission(Manifest.permission.RECORD_AUDIO)) {
            // The dialog can outlive the screen that opened it. Never substitute another thread.
            if (target != null && currentTarget() == target) start(target)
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
                val endedNode = previous.nodeId.takeIf { it.isNotEmpty() } ?: phoneNode
                val endedSession = previous.sessionId.takeIf { it.isNotEmpty() }
                if (endedNode != null && endedSession != null && chat.sessionId == endedSession) {
                    loadMessages(endedNode, endedSession, beforeSequence = null)
                }
            }
        } else {
            choosing = false
            notice = null
        }
    }
    private val messageListener = WearCallService.MessageListener { sessionId, message ->
        if (chat.onLiveMessage(sessionId, message)) {
            chatState = chat.ui
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        choosing = savedInstanceState?.getBoolean("choosing") ?: false
        setContent {
            val state = call
            val active = state != null && state.phase != WearCallService.Phase.IDLE
            val thread = selected
            val pagerTarget = when {
                state != null && active -> CallTarget(state.nodeId, state.sessionId, state.title)
                phoneNode != null && thread != null && !choosing -> CallTarget(phoneNode!!, thread.id, thread.title)
                else -> null
            }
            val pagerState = rememberPagerState(pageCount = { 2 })
            val scope = rememberCoroutineScope()

            LaunchedEffect(pagerTarget?.id) {
                if (pagerTarget == null && pagerState.currentPage != 0) {
                    pagerState.scrollToPage(0)
                } else if (pagerTarget != null && pagerState.currentPage == 1) {
                    ensureMessagesLoaded(pagerTarget.nodeId, pagerTarget.id)
                }
            }

            BackHandler(enabled = pagerTarget != null && pagerState.currentPage > 0) {
                scope.launch { pagerState.animateScrollToPage(0) }
            }
            BackHandler(enabled = !active && choosing && thread != null) { choosing = false }

            WatchSurface(analysisMode = state != null && active && state.analysisMode) {
                when {
                    state != null && active -> WatchPager(
                        pagerState = pagerState,
                        onPageChanged = { page ->
                            viewingMessages = page == 1
                            if (page == 1) ensureMessagesLoaded(state.nodeId, state.sessionId)
                        },
                        primaryPage = {
                            CallScreen(
                                state,
                                onMute = { WearCallService.setMuted(!state.muted) },
                                onEnd = WearCallService::end,
                            )
                        },
                        messagesPage = {
                            ChatMessagesScreen(
                                threadTitle = state.title,
                                chat = chatState,
                                onLoadOlder = { loadOlderMessages(state.nodeId, state.sessionId) },
                                onRefresh = { loadMessages(state.nodeId, state.sessionId, beforeSequence = null) },
                            )
                        },
                    )
                    catalogError != null -> MessageScreen(
                        R.string.phone_unavailable, catalogError, R.string.retry, ::refresh,
                    )
                    phoneNode == null -> MessageScreen(R.string.find_threads)
                    threads.isEmpty() && nextCursor.isEmpty() -> MessageScreen(
                        R.string.no_threads, getString(R.string.no_threads_detail), R.string.refresh, ::refresh,
                    )
                    choosing || thread == null -> ThreadPicker(
                        threads, thread?.id, loading, nextCursor.isNotEmpty(), pageError,
                        onChoose = ::choose, onOlder = { loadPage(nextCursor) }, onRefresh = ::refresh,
                    )
                    else -> {
                        val node = phoneNode!!
                        WatchPager(
                            pagerState = pagerState,
                            onPageChanged = { page ->
                                viewingMessages = page == 1
                                if (page == 1) ensureMessagesLoaded(node, thread.id)
                            },
                            primaryPage = { openMessages ->
                                ReadyScreen(
                                    thread.title, notice, showPermissionSettings,
                                    onChoose = { choosing = true; refresh() },
                                    onStart = ::requestCall,
                                    onSettings = {
                                        startActivity(
                                            Intent(
                                                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                                Uri.fromParts("package", packageName, null),
                                            ),
                                        )
                                    },
                                    onOpenMessages = openMessages,
                                )
                            },
                            messagesPage = {
                                ChatMessagesScreen(
                                    threadTitle = thread.title,
                                    chat = chatState,
                                    onLoadOlder = { loadOlderMessages(node, thread.id) },
                                    onRefresh = { loadMessages(node, thread.id, beforeSequence = null) },
                                )
                            },
                        )
                    }
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        WearCallService.observe(callListener)
        WearCallService.observeMessages(messageListener)
        if (call?.phase == WearCallService.Phase.IDLE) refresh()
        if (viewingMessages) {
            val active = call?.takeIf { it.phase != WearCallService.Phase.IDLE }
            val node = active?.nodeId?.takeIf { it.isNotEmpty() } ?: phoneNode
            val sessionId = active?.sessionId?.takeIf { it.isNotEmpty() } ?: selected?.id
            if (node != null && sessionId != null) {
                loadMessages(node, sessionId, beforeSequence = null)
            }
        }
        if (hasPermission(Manifest.permission.RECORD_AUDIO) && showPermissionSettings) {
            showPermissionSettings = false
            notice = null
        }
    }

    override fun onStop() {
        WearCallService.removeListener(callListener)
        WearCallService.removeMessageListener(messageListener)
        loading = false
        requestGeneration++
        chatGeneration++
        chat.onStopped()
        chatState = chat.ui
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean("choosing", choosing)
    }

    private fun refresh() = loadPage("")

    private fun loadPage(cursor: String) {
        if (loading) return
        loading = true
        catalogError = null
        pageError = null
        val generation = ++requestGeneration
        val page = if (cursor.isEmpty()) WearPhone.threads(this)
            else WearPhone.threads(this, checkNotNull(phoneNode), cursor)
        page.addOnCompleteListener { task ->
            if (generation != requestGeneration) return@addOnCompleteListener
            loading = false
            if (task.isSuccessful) {
                val result = task.result
                phoneNode = result.nodeId
                threads = if (cursor.isEmpty()) result.threads else (threads + result.threads).distinctBy { it.id }
                nextCursor = result.nextCursor.takeUnless { it == cursor }.orEmpty()
                val pinnedId = preferences.getString(result.nodeId, null)
                val desiredId = pinnedId ?: if (cursor.isEmpty()) result.selectedId else selected?.id
                val previousSelectedId = selected?.id
                selected = threads.firstOrNull { it.id == desiredId }
                if (selected?.id != previousSelectedId && chat.sessionId != selected?.id) {
                    resetChat()
                }
                // Restore a wrist-selected thread even when it has moved beyond the first page.
                if (pinnedId != null && selected == null) {
                    if (result.nextCursor.isEmpty()) preferences.edit().remove(result.nodeId).apply()
                    else if (!choosing && nextCursor.isNotEmpty()) loadPage(nextCursor)
                }
            } else {
                val message = task.exception?.localizedMessage ?: getString(R.string.phone_unavailable_detail)
                if (cursor.isEmpty()) {
                    phoneNode = null
                    threads = emptyList()
                    selected = null
                    nextCursor = ""
                    resetChat()
                    catalogError = message
                } else {
                    pageError = message
                }
            }
        }
    }

    private fun resetChat() {
        chatGeneration++
        chat.reset()
        chatState = chat.ui
    }

    private fun ensureMessagesLoaded(nodeId: String, sessionId: String) {
        if (nodeId.isEmpty() || !chat.shouldLoad(sessionId)) return
        loadMessages(nodeId, sessionId, beforeSequence = null)
    }

    private fun loadOlderMessages(nodeId: String, sessionId: String) {
        val cursor = chat.nextBeforeSequence ?: return
        if (chatState.loading || chatState.loadingOlder) return
        loadMessages(nodeId, sessionId, beforeSequence = cursor)
    }

    private fun loadMessages(nodeId: String, sessionId: String, beforeSequence: Int?) {
        val plan = chat.beginLoad(sessionId, beforeSequence) ?: return
        val generation = ++chatGeneration
        chatState = chat.ui

        WearPhone.messages(this, nodeId, sessionId, beforeSequence).addOnCompleteListener { task ->
            if (generation != chatGeneration) return@addOnCompleteListener
            if (task.isSuccessful) {
                chat.onPageLoaded(task.result, plan)
            } else {
                val message = task.exception?.localizedMessage ?: getString(R.string.messages_unavailable)
                chat.onLoadFailed(message)
            }
            chatState = chat.ui
        }
    }

    private fun choose(thread: WearPhone.ThreadItem) {
        val node = phoneNode ?: return
        preferences.edit().putString(node, thread.id).apply()
        if (selected?.id != thread.id) resetChat()
        selected = thread
        choosing = false
        notice = null
        showPermissionSettings = false
    }

    private fun currentTarget(): CallTarget? {
        val node = phoneNode ?: return null
        val thread = selected ?: return null
        return CallTarget(node, thread.id, thread.title)
    }

    private fun requestCall() {
        val target = currentTarget() ?: return
        if (call?.phase != WearCallService.Phase.IDLE) return
        val needed = mutableListOf<String>()
        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) needed += Manifest.permission.RECORD_AUDIO
        // The ongoing notification lets the wearer return to a background call; it is optional.
        if (Build.VERSION.SDK_INT >= 33 && !hasPermission(Manifest.permission.POST_NOTIFICATIONS) &&
            !preferences.getBoolean("asked-for-notifications", false)) {
            needed += Manifest.permission.POST_NOTIFICATIONS
            preferences.edit().putBoolean("asked-for-notifications", true).apply()
        }
        if (needed.isEmpty()) {
            start(target)
        } else {
            permissionTarget = target
            permissions.launch(needed.toTypedArray())
        }
    }

    private fun hasPermission(permission: String) =
        checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun start(target: CallTarget) {
        notice = null
        showPermissionSettings = false
        preferences.edit().putString(target.nodeId, target.id).apply()
        WearCallService.start(this, target.nodeId, target.id, target.title)
    }
}
