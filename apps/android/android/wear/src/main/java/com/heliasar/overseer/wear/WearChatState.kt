package com.heliasar.overseer.wear

internal class WearChatState {
    var sessionId: String? = null
        private set
    var needsRefresh: Boolean = true
        private set
    var nextBeforeSequence: Int? = null
        private set
    var ui: ChatUiState = ChatUiState()
        private set

    fun shouldLoad(targetSessionId: String): Boolean {
        if (targetSessionId.isEmpty()) return false
        val switching = sessionId != targetSessionId
        val retryAfterError = ui.messages.isEmpty() && ui.error != null && !ui.loading
        return switching || needsRefresh || retryAfterError
    }

    fun reset() {
        sessionId = null
        needsRefresh = true
        nextBeforeSequence = null
        ui = ChatUiState()
    }

    fun onStopped() {
        needsRefresh = true
        ui = ui.copy(loading = false, loadingOlder = false)
    }

    fun beginLoad(targetSessionId: String, beforeSequence: Int?): LoadPlan? {
        val switching = sessionId != targetSessionId
        val loadingOlder = beforeSequence != null && !switching
        if (loadingOlder && ui.loadingOlder) return null
        if (!loadingOlder && !switching && ui.loading) return null

        val previousLatestId = if (switching) null else ui.messages.lastOrNull()?.id
        sessionId = targetSessionId
        if (switching) {
            needsRefresh = true
            nextBeforeSequence = null
            ui = ChatUiState(loading = true)
        } else {
            ui = ui.copy(
                loading = !loadingOlder,
                loadingOlder = loadingOlder,
                error = null,
            )
        }
        return LoadPlan(loadingOlder = loadingOlder, previousLatestId = previousLatestId)
    }

    fun onPageLoaded(page: WearPhone.ChatPage, plan: LoadPlan) {
        if (plan.loadingOlder) {
            val previousFirstId = ui.messages.firstOrNull()?.id
            val previousCount = ui.messages.size
            val merged = mergeMessages(page.messages, ui.messages)
            val added = (merged.size - previousCount).coerceAtLeast(0)
            nextBeforeSequence = page.nextBeforeSequence
            ui = ui.copy(
                assistantName = page.assistantName,
                messages = merged,
                loading = false,
                loadingOlder = false,
                hasMore = page.hasMore,
                error = null,
                prependToken = if (added > 0) ui.prependToken + 1 else ui.prependToken,
                prependAnchorId = if (added > 0) previousFirstId else ui.prependAnchorId,
            )
            return
        }

        val pageMaxSequence = page.messages.lastOrNull()?.sequence ?: 0
        val newerLive = ui.messages.filter { it.sequence > pageMaxSequence }
        val merged = if (newerLive.isEmpty()) page.messages else mergeMessages(page.messages, newerLive)
        val latestChanged = merged.isNotEmpty() && merged.last().id != plan.previousLatestId
        needsRefresh = false
        nextBeforeSequence = page.nextBeforeSequence
        ui = ui.copy(
            assistantName = page.assistantName,
            messages = merged,
            loading = false,
            loadingOlder = false,
            hasMore = page.hasMore,
            error = null,
            scrollToLatestToken = if (latestChanged) ui.scrollToLatestToken + 1 else ui.scrollToLatestToken,
        )
    }

    fun onLoadFailed(message: String) {
        ui = ui.copy(
            loading = false,
            loadingOlder = false,
            error = message,
        )
    }

    fun onLiveMessage(targetSessionId: String, message: WearPhone.ChatMessage): Boolean {
        if (sessionId != targetSessionId) return false
        val existing = ui.messages
        val merged = mergeMessages(existing, listOf(message))
        if (merged.size == existing.size && merged.lastOrNull()?.id == existing.lastOrNull()?.id) return false
        ui = ui.copy(
            messages = merged,
            scrollToLatestToken = ui.scrollToLatestToken + 1,
        )
        return true
    }

    internal data class LoadPlan(val loadingOlder: Boolean, val previousLatestId: String?)

    companion object {
        internal fun mergeMessages(
            first: List<WearPhone.ChatMessage>,
            second: List<WearPhone.ChatMessage>,
        ): List<WearPhone.ChatMessage> {
            val byKey = LinkedHashMap<String, WearPhone.ChatMessage>(first.size + second.size)
            for (item in first) byKey[item.id] = item
            for (item in second) byKey[item.id] = item
            return byKey.values.sortedBy { it.sequence }
        }
    }
}
