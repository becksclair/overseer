package com.heliasar.overseer.wear

import com.heliasar.overseer.wear.WearDictation.State
import java.io.File
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class WearDictationTest {
    @get:Rule val folder = TemporaryFolder()

    private val sent = mutableListOf<Pair<Take, Boolean>>()
    private var answer: (JSONObject?) -> Unit = {}
    private val pauses = mutableListOf<Long>()
    private var goOn: () -> Unit = {}
    private val notices = mutableListOf<Boolean>()
    private var isPlayable = true
    private var isListening = false
    private var clock = 1_000L

    private fun dictation() = WearDictation(folder.root, object : WearDictation.Recorder {
        override fun start(file: File, interrupted: () -> Unit) {
            file.writeText("speech")
            isListening = true
        }
        override fun stop() = isPlayable.also { isListening = false }
        override fun level() = 0f
    }, object : WearDictation.Phone {
        override fun begin() {}
        override fun send(take: Take, withAudio: Boolean, answer: (JSONObject?) -> Unit) {
            sent += take to withAudio
            this@WearDictationTest.answer = answer
        }
        override fun pause(milliseconds: Long, then: () -> Unit) {
            pauses += milliseconds
            goOn = then
        }
        override fun end(needsNotice: Boolean) { notices += needsNotice }
    }, { clock })

    private fun reply(state: String) = JSONObject().put("state", state)
    private fun files() = folder.root.list()!!.toList()

    @Test fun finishingSendsTheRecordingAndKeepsItUntilItIsAccepted() {
        val dictation = dictation()
        dictation.start()
        clock += 30_000
        dictation.finish()
        assertFalse(isListening)
        assertEquals(State.Sending(), dictation.state)
        assertEquals(30_000, sent.single().first.milliseconds)
        assertEquals("speech", sent.single().first.file.readText())
        answer(reply("SENT"))
        assertEquals(State.Sent, dictation.state)
        assertEquals(emptyList<String>(), files())
        assertEquals(listOf(false), notices)
    }

    @Test fun aFailureThatPassesRecoversWithoutATapAndAsksBeforeSendingTheAudioAgain() {
        val dictation = dictation()
        dictation.start()
        dictation.finish()
        answer(null)
        assertEquals(State.Sending(isAgain = true), dictation.state)
        goOn()
        answer(reply("AUDIO"))
        answer(reply("OFFLINE"))
        goOn()
        answer(reply("SENT"))
        assertEquals(State.Sent, dictation.state)
        assertEquals(listOf(true, false, true, false), sent.map { it.second })
        assertEquals(1, sent.map { it.first.id }.toSet().size)
        assertEquals(listOf(false), notices)
    }

    @Test fun givesUpAfterGrowingPausesAndKeepsTheSameRecordingForTryAgainAlsoAfterARestart() {
        val dictation = dictation()
        dictation.start()
        dictation.finish()
        repeat(5) { answer(null); goOn() }
        answer(null)
        assertEquals(pauses.sorted().distinct(), pauses)
        assertEquals(5, pauses.size)
        assertEquals(State.NotSent(R.string.phone_unavailable_detail), dictation.state)
        assertEquals(listOf(true), notices)

        val restarted = dictation()
        assertEquals(State.NotSent(), restarted.state)
        restarted.start()
        assertFalse(isListening)
        restarted.send()
        assertEquals(1, sent.map { it.first.id }.toSet().size)
    }

    @Test fun whatNeedsTheOwnerIsNotTriedAgain() {
        val dictation = dictation()
        dictation.start()
        dictation.finish()
        answer(JSONObject().put("error", "Reconnect Overseer on your phone."))
        assertEquals("Reconnect Overseer on your phone.", (dictation.state as State.NotSent).detail)
        assertEquals(emptyList<Long>(), pauses)
    }

    @Test fun aBlankTranscriptKeepsTheRecordingForTheOwner() {
        val dictation = dictation()
        dictation.start()
        dictation.finish()
        answer(reply("SILENT"))
        assertEquals(State.NotSent(R.string.dictation_silent), dictation.state)
        assertEquals(emptyList<Long>(), pauses)
        assertEquals(listOf(false), notices)
        assertEquals(1, files().size)

        dictation.send()
        assertEquals(listOf(true, true), sent.map { it.second })
        answer(reply("SENT"))
        assertEquals(State.Sent, dictation.state)
        assertEquals(emptyList<String>(), files())
    }

    @Test fun leavingTurnsTheMicrophoneOffAndKeepsWhatWasSaidUnsent() {
        val dictation = dictation()
        dictation.start()
        dictation.interrupt()
        assertFalse(isListening)
        assertEquals(State.NotSent(), dictation.state)
        assertEquals(0, sent.size)
        assertEquals(1, files().size)
        dictation.discard()
        assertEquals(State.Idle, dictation.state)
        assertEquals(emptyList<String>(), files())
    }

    @Test fun leavingWhileItIsSentChangesNothing() {
        val dictation = dictation()
        dictation.start()
        dictation.finish()
        dictation.interrupt()
        dictation.discard()
        assertEquals(State.Sending(), dictation.state)
        answer(reply("SENT"))
        assertEquals(State.Sent, dictation.state)
    }

    @Test fun cancellingARecordingLeavesNothing() {
        val dictation = dictation()
        dictation.start()
        dictation.discard()
        assertFalse(isListening)
        assertEquals(State.Idle, dictation.state)
        assertEquals(emptyList<String>(), files())
        dictation.start()
        isPlayable = false
        dictation.finish()
        assertEquals(State.Silent, dictation.state)
        assertEquals(0, sent.size)
    }

    @Test fun onlyANewTapOpensAShortcut() {
        for (shortcut in WearShortcut.entries) {
            assertEquals(shortcut, WearShortcut.from(shortcut.action, false, false))
            assertNull(WearShortcut.from(shortcut.action, true, false))
            assertNull(WearShortcut.from(shortcut.action, false, true))
            assertFalse(WearAssistantLaunchState.isAssistantAction(shortcut.action))
        }
        assertNull(WearShortcut.from("android.intent.action.MAIN", false, false))
        assertNull(WearShortcut.from(WearAssistantHandoff.ACTION_HANDOFF, false, false))
    }
}
