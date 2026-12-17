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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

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
        val wasCalling = call?.phase?.let { it != WearCallService.Phase.IDLE } ?: false
        call = update
        if (update.phase == WearCallService.Phase.IDLE) {
            if (!update.error.isNullOrBlank()) notice = update.error
            if (wasCalling) refresh()
        } else {
            choosing = false
            notice = null
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        choosing = savedInstanceState?.getBoolean("choosing") ?: false
        setContent {
            val state = call
            val active = state != null && state.phase != WearCallService.Phase.IDLE
            val thread = selected
            BackHandler(enabled = !active && choosing && thread != null) { choosing = false }
            WatchSurface(analysisMode = state != null && active && state.analysisMode) {
                when {
                    state != null && active -> CallScreen(
                        state,
                        onMute = { WearCallService.setMuted(!state.muted) },
                        onEnd = WearCallService::end,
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
                    else -> ReadyScreen(
                        thread.title, notice, showPermissionSettings,
                        onChoose = { choosing = true; refresh() },
                        onStart = ::requestCall,
                        onSettings = {
                            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
                        },
                    )
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        WearCallService.observe(callListener)
        if (call?.phase == WearCallService.Phase.IDLE) refresh()
        if (hasPermission(Manifest.permission.RECORD_AUDIO) && showPermissionSettings) {
            showPermissionSettings = false
            notice = null
        }
    }

    override fun onStop() {
        WearCallService.removeListener(callListener)
        loading = false
        requestGeneration++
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
                selected = threads.firstOrNull { it.id == desiredId }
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
                    catalogError = message
                } else {
                    pageError = message
                }
            }
        }
    }

    private fun choose(thread: WearPhone.ThreadItem) {
        val node = phoneNode ?: return
        preferences.edit().putString(node, thread.id).apply()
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
