package com.heliasar.overseer.wear

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class WearChatStateTest {
    private fun event(session: String, n: Int, at: Int, type: String, payload: String) = JSONObject()
        .put("sessionId", session).put("sequence", n).put("eventId", "e$n")
        .put("createdAt", "2026-12-18T07:00:0${at}Z").put("type", type)
        .put("payload", JSONObject(payload)).put("taskId", "task")

    private fun page(through: String, vararg events: JSONObject) =
        JSONObject().put("through", through).put("events", JSONArray(events.toList()))

    @Test fun historyAndUpdatesAcrossLegsKeepTheirOwnPositionsAndDeduplicateOpenTasks() {
        val chat = WearChatState()
        assertEquals(0, chat.query(false).length())
        val owner = event("phone", 90, 2, "UserTurnFinal", """{"text":"On the call"}""")
        chat.apply(page("now", owner).put("before", "older").put("open", JSONArray().put(owner)), false)
        assertEquals("now", chat.query(false).getString("after"))
        assertTrue(chat.apply(page("new", event("desktop", 1, 3, "AssistantTurnFinal", """{"text":"Elsewhere"}"""))
            .put("hasMore", true), false))
        assertEquals("older", chat.query(true).getString("before"))
        chat.apply(page("past", event("old", 1, 1, "TaskAccepted", """{"submission":{"text":"Hello"}}""")), true)
        assertEquals("new", chat.through)
        assertNull(chat.before)
        assertEquals(listOf("Hello", "On the call", "Elsewhere"), chat.messages.map { it.text })
        assertTrue(chat.apply(JSONObject().put("state", "reload"), false))
        assertTrue(chat.messages.isEmpty())
        assertNull(chat.through)
    }

    @Test fun silentEventsStayInvisibleAndAnUnpromptedMessageShowsItsSourceOnce() {
        val chat = WearChatState()
        val wake = """{"wake":{"from":"Calendar","text":"Lunch"}}"""
        chat.apply(page("a", event("old", 1, 1, "TaskAccepted", wake),
            event("old", 2, 2, "TaskCompleted", """{"isSilent":true}"""),
            event("new", 1, 3, "TaskAccepted", wake)), false)
        assertTrue(chat.messages.isEmpty())
        chat.apply(page("b", event("new", 2, 4, "AssistantTurnFinal", """{"text":"Leave now"}"""),
            event("new", 3, 5, "TaskCompleted", """{"summary":"Leave now"}""")), false)
        assertEquals(listOf("Lunch", "Leave now"), chat.messages.map { it.text })
        assertEquals("Event · Calendar", chat.messages.first().speaker)
    }

    @Test fun keepsDisplayedReportsAndFullTextWithoutEchoingTheSpokenCopy() {
        val chat = WearChatState()
        val text = "Sí ".repeat(100_000)
        chat.apply(page("a", event("watch", 1, 1, "TaskDisplay", """{"text":"$text"}"""),
            event("watch", 2, 2, "AssistantTurnFinal", """{"displayed":true,"text":"$text"}"""),
            event("watch", 3, 3, "AssistantTurnFinal", """{"displayed":true,"text":"Report"}""")
                .put("source", "system")), false)
        assertEquals(listOf(text, "Report"), chat.messages.map { it.text })
    }
}
