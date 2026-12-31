package com.heliasar.overseer.wear

import org.json.JSONArray
import org.json.JSONObject

internal data class ChatMessage(
    val id: String,
    val text: String,
    val isUser: Boolean = false,
    val speaker: String? = null,
)

/** One snapshot across every leg. Older pages and the live tail advance independent cursors. */
internal class WearChatState {
    private val events = mutableMapOf<Pair<String, Int>, JSONObject>()
    var before: String? = null
        private set
    var through: String? = null
        private set
    var messages: List<ChatMessage> = emptyList()
        private set

    fun query(older: Boolean): JSONObject = JSONObject().apply {
        if (older) put("before", checkNotNull(before)) else put("after", through)
    }

    /** True when the next page is already waiting, including a stale snapshot's replacement. */
    fun apply(page: JSONObject, older: Boolean): Boolean {
        if (page.optString("state") == "reload") {
            events.clear()
            before = null
            through = null
            messages = emptyList()
            return true
        }
        val fresh = through == null
        if (!older) through = page.getString("through")
        if (fresh || older) before = if (page.isNull("before")) null else page.getString("before")
        val incoming = page.getJSONArray("events")
        if (!fresh && incoming.length() == 0) return page.optBoolean("hasMore")
        for (array in listOfNotNull(incoming, page.optJSONArray("open"))) {
            for (i in 0 until array.length()) {
                val event = array.getJSONObject(i)
                events[event.getString("sessionId") to event.getInt("sequence")] = event
            }
        }
        // A whole request or call can stretch back into an older page. Sequence only orders its leg.
        messages = events.values.groupBy { it.getString("sessionId") }.flatMap { (session, leg) ->
            val projection = LegProjection(session)
            var time = ""
            leg.sortedBy { it.getInt("sequence") }.flatMap { event ->
                time = maxOf(time, event.getString("createdAt"))
                projection.rows(event).map { time to it }
            }
        }.sortedBy { it.first }.map { it.second }
        return page.optBoolean("hasMore")
    }
}

/** Text and inline transcripts from the same events as packages/ui/src/chat-events.ts. */
private class LegProjection(private val session: String) {
    private var active: String? = null
    private val replies = mutableMapOf<String, MutableList<String>>()
    private val quiet = mutableMapOf<String, ChatMessage>()

    fun rows(event: JSONObject): List<ChatMessage> {
        val payload = event.getJSONObject("payload")
        val type = event.getString("type")
        val id = "$session:${event.getInt("sequence")}"
        val task = event.optString("taskId").takeIf { it.isNotEmpty() }
        val owner = task ?: active.takeIf { event.optString("source") == "operator" }
        val text = payload.optString("text")
        val row = when (type) {
            "UserTurnFinal" -> ChatMessage(id, text, isUser = true)
            "TaskAccepted" -> {
                if (!payload.optBoolean("queued")) active = task
                val wake = payload.optJSONObject("wake")
                if (task != null && wake != null) {
                    quiet[task] = ChatMessage("$id:wake", wake.getString("text"), speaker = "Event · ${wake.getString("from")}")
                }
                val submission = payload.optJSONObject("submission") ?: return emptyList()
                ChatMessage(id, submission.withFiles("attachments", "filename"), isUser = true)
            }
            "TaskProgress" -> {
                if (payload.optBoolean("started")) active = task
                if (!event.getString("eventId").startsWith("event-card:")) return emptyList()
                ChatMessage(id, payload.optString("message"))
            }
            "AssistantTurnFinal" -> {
                if (owner != null && text.isNotEmpty()) replies.getOrPut(owner) { mutableListOf() }.add(text)
                if (payload.optBoolean("displayed") && event.optString("source") != "system") return emptyList()
                ChatMessage(id, text)
            }
            "TaskDisplay" -> ChatMessage(id, payload.withFiles("assets", "title"))
            "TaskQuestion", "TaskApprovalRequired" -> ChatMessage(id, payload.getString("prompt"))
            "TaskCompleted", "TaskCancelled", "TaskFailed" -> {
                if (active == task) active = null
                val parts = replies.remove(task)
                val result = when (type) {
                    "TaskFailed" -> payload.getString("message")
                    "TaskCancelled" -> payload.optString("reason")
                    else -> if (payload.isNull("summary")) "" else payload.getString("summary")
                }
                if (parts != null && (result in parts || result == parts.joinToString("\n\n"))) return emptyList()
                ChatMessage(id, result)
            }
            "SessionError" -> ChatMessage(id, payload.getString("message"))
            else -> return emptyList()
        }
        if (row.text.isBlank()) return emptyList()
        return listOfNotNull(quiet.remove(owner), row)
    }

    private fun JSONObject.withFiles(array: String, field: String): String {
        val files = optJSONArray(array) ?: JSONArray()
        return (listOf(optString("text")) + List(files.length()) { files.getJSONObject(it).optString(field) })
            .filter { it.isNotBlank() }.joinToString("\n")
    }
}
