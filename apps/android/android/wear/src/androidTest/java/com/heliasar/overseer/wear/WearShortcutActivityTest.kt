package com.heliasar.overseer.wear

import android.Manifest
import android.content.Context
import android.content.Intent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import com.google.android.gms.tasks.Tasks
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WearShortcutActivityTest {
    @get:Rule val composeRule = createEmptyComposeRule()
    @get:Rule val folder = TemporaryFolder()

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val kate = WearPhone.Persona("phone-node-1", "Kate", "en")
    private val answers = mutableListOf<(JSONObject?) -> Unit>()
    private var recordings = 0
    private var isListening = false
    private lateinit var dictation: WearDictation

    @Before fun setUp() {
        WearCallService.end()
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        dictation = WearDictation(folder.root, object : WearDictation.Recorder {
            override fun start(file: File, interrupted: () -> Unit) {
                file.writeText("speech")
                recordings++
                isListening = true
            }
            override fun stop() = true.also { isListening = false }
            override fun level() = 0.3f
        }, object : WearDictation.Phone {
            override fun begin() {}
            override fun send(take: Take, withAudio: Boolean, answer: (JSONObject?) -> Unit) { answers += answer }
            override fun pause(milliseconds: Long, then: () -> Unit) = then()
            override fun end(isSettled: Boolean) {}
        })
        WearActivity.dictations = { dictation }
        WearActivity.connect = { Tasks.forResult(kate) }
        WearActivity.conversation = { _, _, _ ->
            Tasks.forResult(JSONObject().put("events", JSONArray()).put("through", "latest"))
        }
    }

    @After fun tearDown() {
        WearCallService.end()
        WearActivity.resetTestHooks()
    }

    private fun intent(action: String) = Intent(context, WearActivity::class.java)
        .setAction(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    private fun open(action: String = Intent.ACTION_MAIN, test: (WearActivity) -> Unit) {
        val activity = instrumentation.startActivitySync(intent(action)) as WearActivity
        try {
            test(activity)
        } finally {
            instrumentation.runOnMainSync {
                activity.finish()
                // The one after a recreation.
                ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).forEach { it.finish() }
            }
            instrumentation.waitForIdleSync()
        }
    }

    private fun leave(activity: WearActivity) {
        instrumentation.runOnMainSync { activity.moveTaskToBack(true) }
        composeRule.waitUntil(5_000) { !WearDictation.isShown }
    }

    private fun comeBack() = context.startActivity(intent(Intent.ACTION_MAIN))

    private fun tap(shortcut: WearShortcut) = context.startActivity(intent(shortcut.action))

    private fun waitFor(text: String) = composeRule.waitUntil(5_000) {
        runCatching { composeRule.onNodeWithText(text).assertIsDisplayed() }.isSuccess
    }

    private fun answer(state: String) = instrumentation.runOnMainSync {
        answers.removeAt(0)(JSONObject().put("state", state))
    }

    @Test fun messagesOpensOnItsPageFromAColdStart() = open(WearShortcut.MESSAGES.action) {
        waitFor("No messages yet")
    }

    @Test fun messagesOpensOnItsPageFromTheRunningApp() = open {
        waitFor("Start call")
        tap(WearShortcut.MESSAGES)
        waitFor("No messages yet")
    }

    @Test fun dictateRecordsAtOnceAndEndsOnTheMessages() = open(WearShortcut.DICTATE.action) {
        waitFor("Recording")
        composeRule.onNodeWithContentDescription("Finish and send").performClick()
        waitFor("Sending…")
        assertFalse(isListening)
        answer("SENT")
        waitFor("No messages yet")
        assertEquals(1, recordings)
    }

    @Test fun dictateRecordsFromTheRunningAppAndOnlyOnce() = open(WearShortcut.MESSAGES.action) { activity ->
        waitFor("No messages yet")
        tap(WearShortcut.DICTATE)
        waitFor("Recording")
        composeRule.onNodeWithText("Cancel").performClick()
        composeRule.waitUntil(5_000) { activity.isDestroyed }
        assertEquals(1, recordings)
        assertEquals(emptyList<String>(), folder.root.list()!!.toList())
    }

    @Test fun recreatingTheScreenDoesNotDictateAgain() = open(WearShortcut.DICTATE.action) { activity ->
        waitFor("Recording")
        composeRule.onNodeWithContentDescription("Finish and send").performClick()
        answer("SENT")
        waitFor("No messages yet")
        instrumentation.runOnMainSync { activity.recreate() }
        composeRule.waitUntil(5_000) { activity.isDestroyed }
        waitFor("No messages yet")
        assertEquals(1, recordings)
    }

    @Test fun leavingTurnsTheMicrophoneOffAndKeepsWhatWasSaid() = open(WearShortcut.DICTATE.action) { activity ->
        waitFor("Recording")
        leave(activity)
        assertFalse(isListening)
        comeBack()
        waitFor("Not sent yet")
        composeRule.onNodeWithText("Send").assertIsDisplayed()
        assertEquals(1, recordings)
    }

    @Test fun whatFailsAfterLeavingShowsOnReturnAndCanBeTriedAgain() = open(WearShortcut.DICTATE.action) { activity ->
        waitFor("Recording")
        composeRule.onNodeWithContentDescription("Finish and send").performClick()
        waitFor("Sending…")
        leave(activity)
        repeat(6) { answer("OFFLINE") }
        WearActivity.connect = { Tasks.forException(WearPhone.PhoneError("Open Overseer on your paired phone.")) }
        comeBack()
        waitFor("Try again")
        WearActivity.connect = { Tasks.forResult(kate) }
        composeRule.onNodeWithText("Try again").performClick()
        waitFor("Sending…")
        answer("SENT")
        waitFor("No messages yet")
    }

    @Test fun aRunningCallKeepsTheMicrophone() = open {
        waitFor("Start call")
        instrumentation.runOnMainSync { WearCallService.start(context, kate) }
        waitFor("End call")
        tap(WearShortcut.MESSAGES)
        waitFor("No messages yet")
        tap(WearShortcut.DICTATE)
        waitFor("End call")
        assertEquals(0, recordings)
        assertTrue(answers.isEmpty())
    }
}
