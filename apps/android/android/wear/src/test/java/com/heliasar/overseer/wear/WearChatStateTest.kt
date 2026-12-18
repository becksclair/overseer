package com.heliasar.overseer.wear

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WearChatStateTest {
    private fun page(sessionId: String, vararg items: Triple<String, Int, String>): WearPhone.ChatPage {
        val messages = JSONArray()
        for ((id, seq, text) in items) {
            messages.put(
                JSONObject()
                    .put("id", id)
                    .put("sequence", seq)
                    .put("role", if (seq % 2 == 0) "user" else "assistant")
                    .put("text", text)
                    .put("createdAt", "2026-12-18T07:00:00Z"),
            )
        }
        return WearPhone.ChatPage(
            JSONObject()
                .put("sessionId", sessionId)
                .put("assistantName", "Kate")
                .put("messages", messages)
                .put("hasMore", false)
                .put("nextBeforeSequence", JSONObject.NULL),
        )
    }

    @Test
    fun stoppedOrCancelledInitialLoadForcesRefreshOnReentry() {
        val state = WearChatState()
        assertTrue(state.shouldLoad("s1"))

        val firstPlan = state.beginLoad("s1", null)
        assertNotNull(firstPlan)
        state.onStopped()
        assertFalse(state.ui.loading)
        assertTrue(state.shouldLoad("s1"))

        val retryPlan = state.beginLoad("s1", null)
        assertNotNull(retryPlan)
        state.onPageLoaded(page("s1", Triple("m1", 2, "Hello")), retryPlan!!)
        assertFalse(state.shouldLoad("s1"))

        state.onStopped()
        assertTrue(state.shouldLoad("s1"))
    }

    @Test
    fun refreshPreservesLiveMessagesThatArrivedWhileFetchWasInFlight() {
        val state = WearChatState()
        val plan = state.beginLoad("s1", null)
        assertNotNull(plan)

        val live = WearPhone.ChatMessage("m-live", 15, "assistant", "Live reply", "2026-12-18T07:05:00Z", false)
        assertTrue(state.onLiveMessage("s1", live))

        state.onPageLoaded(
            page("s1", Triple("m1", 10, "Earlier"), Triple("m2", 12, "Before live")),
            plan!!,
        )
        assertEquals(listOf("m1", "m2", "m-live"), state.ui.messages.map { it.id })
        assertFalse(state.shouldLoad("s1"))
    }

    @Test
    fun loadingOlderRecordsPreviousFirstMessageAsScrollAnchor() {
        val state = WearChatState()
        val initialPlan = state.beginLoad("s1", null)!!
        state.onPageLoaded(page("s1", Triple("m2", 12, "Second"), Triple("m3", 14, "Third")), initialPlan)

        val olderPlan = state.beginLoad("s1", 12)!!
        state.onPageLoaded(page("s1", Triple("m1", 10, "First")), olderPlan)
        assertEquals(listOf("m1", "m2", "m3"), state.ui.messages.map { it.id })
        assertEquals("m2", state.ui.prependAnchorId)
        assertEquals(1, state.ui.prependToken)
    }
}
