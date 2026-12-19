package com.heliasar.overseer.wear

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.SystemClock
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import java.util.concurrent.CopyOnWriteArrayList
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WearAssistantActivityTest {
    @get:Rule
    val composeRule = createEmptyComposeRule()

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = ApplicationProvider.getApplicationContext<android.content.Context>()
    private val startedCalls = CopyOnWriteArrayList<Triple<String, String, String>>()

    private fun threadList(): WearPhone.ThreadList {
        val payload = JSONObject()
            .put("selectedId", "thread-1")
            .put("nextCursor", "")
            .put(
                "threads",
                JSONArray().put(
                    JSONObject().put("id", "thread-1").put("title", "Morning Check-in"),
                ),
            )
        return WearPhone.ThreadList("phone-node-1", payload)
    }

    private fun withActivity(intent: Intent, block: (WearActivity) -> Unit) {
        val activity = instrumentation.startActivitySync(
            Intent(intent).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        ) as WearActivity
        try {
            block(activity)
        } finally {
            instrumentation.runOnMainSync {
                if (!activity.isFinishing) activity.finish()
            }
            instrumentation.waitForIdleSync()
        }
    }

    @Before
    fun setUp() {
        startedCalls.clear()
        WearCallService.end()
        WearAssistantHandoff.store.clear()
        context.getSharedPreferences("thread-selection", android.content.Context.MODE_PRIVATE).edit().clear().commit()
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            instrumentation.uiAutomation.grantRuntimePermission(
                context.packageName,
                Manifest.permission.RECORD_AUDIO,
            )
        }
        WearActivity.threadsLoader = { _, _, _ -> Tasks.forResult(threadList()) }
        WearActivity.callStarter = { _, nodeId, sessionId, title ->
            startedCalls.add(Triple(nodeId, sessionId, title))
        }
    }

    @After
    fun tearDown() {
        WearCallService.end()
        WearActivity.resetTestHooks()
        WearAssistantHandoff.store.clear()
    }

    @Test
    fun normalLaunchShowsReadyScreenWithoutAutoStartingCall() {
        val intent = Intent(context, WearActivity::class.java)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)

        withActivity(intent) {
            composeRule.waitUntil(5_000) {
                runCatching { composeRule.onNodeWithText("Start call").assertIsDisplayed(); true }.getOrDefault(false)
            }
            assertTrue(startedCalls.isEmpty())
        }
    }

    @Test
    fun verifiedAssistantHandoffAutoStartsCallDirectlyOnColdLaunch() {
        val token = WearAssistantHandoff.store.issue(SystemClock.elapsedRealtime())
        val intent = Intent(context, WearActivity::class.java)
            .setAction(WearAssistantHandoff.ACTION_HANDOFF)
            .putExtra(WearAssistantHandoff.EXTRA_TOKEN, token)

        withActivity(intent) {
            composeRule.waitUntil(5_000) { startedCalls.size == 1 }
            assertEquals(listOf(Triple("phone-node-1", "thread-1", "Morning Check-in")), startedCalls.toList())
        }
    }

    @Test
    fun verifiedAssistantHandoffWaitsForAsyncThreadsThenAutoStartsCall() {
        val pendingThreads = TaskCompletionSource<WearPhone.ThreadList>()
        WearActivity.threadsLoader = { _, _, _ -> pendingThreads.task }
        val token = WearAssistantHandoff.store.issue(SystemClock.elapsedRealtime())
        val intent = Intent(context, WearActivity::class.java)
            .setAction(WearAssistantHandoff.ACTION_HANDOFF)
            .putExtra(WearAssistantHandoff.EXTRA_TOKEN, token)

        withActivity(intent) {
            composeRule.waitUntil(5_000) {
                runCatching {
                    composeRule.onNodeWithText("Getting threads from phone…").assertIsDisplayed()
                    true
                }.getOrDefault(false)
            }
            assertTrue(startedCalls.isEmpty())

            pendingThreads.setResult(threadList())

            composeRule.waitUntil(5_000) { startedCalls.size == 1 }
            assertEquals(listOf(Triple("phone-node-1", "thread-1", "Morning Check-in")), startedCalls.toList())
        }
    }

    @Test
    fun warmAssistantHandoffAutoStartsCallDirectlyOnRunningActivity() {
        val launcher = Intent(context, WearActivity::class.java)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)

        withActivity(launcher) {
            composeRule.waitUntil(5_000) {
                runCatching { composeRule.onNodeWithText("Start call").assertIsDisplayed(); true }.getOrDefault(false)
            }
            assertTrue(startedCalls.isEmpty())

            val token = WearAssistantHandoff.store.issue(SystemClock.elapsedRealtime())
            context.startActivity(
                Intent(context, WearActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .setAction(WearAssistantHandoff.ACTION_HANDOFF)
                    .putExtra(WearAssistantHandoff.EXTRA_TOKEN, token),
            )

            composeRule.waitUntil(5_000) { startedCalls.size == 1 }
            assertEquals(listOf(Triple("phone-node-1", "thread-1", "Morning Check-in")), startedCalls.toList())
        }
    }

    @Test
    fun verifiedAssistantHandoffTransitionsLiveUiToConnectingCallScreen() {
        WearActivity.callStarter = WearCallService::start
        val token = WearAssistantHandoff.store.issue(SystemClock.elapsedRealtime())
        val intent = Intent(context, WearActivity::class.java)
            .setAction(WearAssistantHandoff.ACTION_HANDOFF)
            .putExtra(WearAssistantHandoff.EXTRA_TOKEN, token)

        withActivity(intent) {
            composeRule.waitUntil(5_000) {
                runCatching {
                    composeRule.onNodeWithText("Connecting…").assertIsDisplayed()
                    composeRule.onNodeWithText("End call").assertIsDisplayed()
                    true
                }.getOrDefault(false)
            }
            WearCallService.end()
        }
    }

    @Test
    fun forgedHandoffAndHistoryReplayDoNotAutoStartCall() {
        val forged = Intent(context, WearActivity::class.java)
            .setAction(WearAssistantHandoff.ACTION_HANDOFF)
            .putExtra(WearAssistantHandoff.EXTRA_TOKEN, "not-issued")

        withActivity(forged) {
            composeRule.waitUntil(5_000) {
                runCatching { composeRule.onNodeWithText("Start call").assertIsDisplayed(); true }.getOrDefault(false)
            }
            assertTrue(startedCalls.isEmpty())
        }

        val token = WearAssistantHandoff.store.issue(SystemClock.elapsedRealtime())
        val fromHistory = Intent(context, WearActivity::class.java)
            .setAction(WearAssistantHandoff.ACTION_HANDOFF)
            .putExtra(WearAssistantHandoff.EXTRA_TOKEN, token)
            .addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)

        withActivity(fromHistory) {
            composeRule.waitUntil(5_000) {
                runCatching { composeRule.onNodeWithText("Start call").assertIsDisplayed(); true }.getOrDefault(false)
            }
            assertTrue(startedCalls.isEmpty())
        }
    }

    @Test
    fun warmAssistantHandoffFromMessagesPageReturnsAndAutoStartsCall() {
        val launcher = Intent(context, WearActivity::class.java)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)

        withActivity(launcher) {
            composeRule.waitUntil(5_000) {
                runCatching { composeRule.onNodeWithText("Messages").assertIsDisplayed(); true }.getOrDefault(false)
            }
            composeRule.onNodeWithText("Messages").performClick()
            composeRule.waitUntil(5_000) {
                runCatching { composeRule.onNodeWithText("Morning Check-in").assertIsDisplayed(); true }.getOrDefault(false)
            }

            val token = WearAssistantHandoff.store.issue(SystemClock.elapsedRealtime())
            context.startActivity(
                Intent(context, WearActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .setAction(WearAssistantHandoff.ACTION_HANDOFF)
                    .putExtra(WearAssistantHandoff.EXTRA_TOKEN, token),
            )

            composeRule.waitUntil(5_000) { startedCalls.size == 1 }
            composeRule.waitUntil(5_000) {
                runCatching { composeRule.onNodeWithText("Start call").assertIsDisplayed(); true }.getOrDefault(false)
            }
            assertEquals(listOf(Triple("phone-node-1", "thread-1", "Morning Check-in")), startedCalls.toList())
        }
    }

    @Test
    fun externalAssistIntentDoesNotAutoStartWhileVoiceInteractionServiceIsActive() {
        val service = android.content.ComponentName(context, WearVoiceInteractionService::class.java)
        org.junit.Assume.assumeTrue(
            "Requires Overseer to be the active VoiceInteractionService on the device",
            android.service.voice.VoiceInteractionService.isActiveService(context, service),
        )
        val externalAssist = Intent(context, WearActivity::class.java)
            .setAction(WearAssistantLaunchState.ACTION_ASSIST)

        withActivity(externalAssist) {
            composeRule.waitUntil(5_000) {
                runCatching { composeRule.onNodeWithText("Start call").assertIsDisplayed(); true }.getOrDefault(false)
            }
            assertTrue(startedCalls.isEmpty())
        }
    }
}
