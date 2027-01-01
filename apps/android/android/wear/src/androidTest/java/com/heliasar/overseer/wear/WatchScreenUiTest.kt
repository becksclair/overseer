package com.heliasar.overseer.wear

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.wear.compose.foundation.pager.rememberPagerState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WatchScreenUiTest {
    @get:Rule val composeRule = createComposeRule()

    @Test fun opensOnPersonaAndPagesBackAutomaticallyFromNewest() {
        var requests = 0
        var chat by mutableStateOf(ChatUiState(
            messages = List(6) { ChatMessage("m$it", "Turn $it", isUser = it % 2 == 0) },
            before = "older",
        ))
        composeRule.setContent {
            val pagerState = rememberPagerState(pageCount = { 2 })
            WatchSurface {
                WatchPager(pagerState, {}, { open ->
                    ReadyScreen("Kate", null, false, {}, {}, open)
                }, {
                    ChatMessagesScreen("Kate", chat, onLoadOlder = {
                        requests++
                        chat = chat.copy(messages = listOf(ChatMessage("past", "Earlier call")) + chat.messages, before = null)
                    }, onRefresh = {}, onDictate = {})
                })
            }
        }
        composeRule.onNodeWithText("Kate").assertIsDisplayed()
        composeRule.onNodeWithText("Start call").assertIsDisplayed()
        composeRule.onNodeWithText("Messages").performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Turn 5").assertIsDisplayed()
        composeRule.onAllNodesWithContentDescription("Kate").onFirst().assertIsDisplayed()
        composeRule.runOnIdle {
            chat = chat.copy(messages = chat.messages + ChatMessage("new", "Live message"))
        }
        composeRule.onNodeWithText("Live message").assertIsDisplayed()
        composeRule.runOnIdle { chat = chat.copy(error = "Lost connection") }
        composeRule.onNodeWithText("Try again").assertIsDisplayed()
        composeRule.runOnIdle {
            chat = chat.copy(error = null, messages = chat.messages + ChatMessage("after", "Back online"))
        }
        composeRule.onNodeWithText("Back online").assertIsDisplayed()
        assertEquals(0, requests)
        repeat(5) { composeRule.onRoot().performTouchInput { swipeDown() } }
        composeRule.onNodeWithText("Earlier call").assertIsDisplayed()
        assertEquals(1, requests)
        composeRule.onRoot().performTouchInput { swipeRight() }
        composeRule.onNodeWithText("Start call").assertIsDisplayed()
    }

    @Test fun rotatingUpScrollsIntoOlderHistory() {
        var requests = 0
        val chat = ChatUiState(messages = List(5) { ChatMessage("m$it", "Turn $it") }, before = "older")
        composeRule.setContent {
            WatchSurface {
                WatchPager(rememberPagerState(pageCount = { 2 }), {}, { open ->
                    ReadyScreen("Kate", null, false, {}, {}, open)
                }, {
                    ChatMessagesScreen("Kate", chat, onLoadOlder = { requests++ }, onRefresh = {}, onDictate = {})
                })
            }
        }
        composeRule.onNodeWithText("Messages").performClick()
        composeRule.onNodeWithText("Turn 4").assertIsDisplayed()
        assertEquals(0, requests)
        repeat(5) {
            composeRule.onRoot().performRotaryScrollInput { rotateToScrollVertically(-240f) }
            composeRule.mainClock.advanceTimeBy(300)
        }
        composeRule.onNodeWithText("Turn 0").assertIsDisplayed()
        assertEquals(1, requests)
    }

    @Test fun spanishCallShowsThePersonaAndAnalysisMode() {
        val state = WearCallService.State(WearCallService.Phase.ACTIVE,
            WearPhone.Persona("phone", "Marta", "es-ES"), "id", false, false, true, "")
        composeRule.setContent {
            WatchSurface(true, state.persona.language) { CallScreen(state, {}, {}) }
        }
        composeRule.onNodeWithText("Marta").assertIsDisplayed()
        composeRule.onNodeWithText("MODO DE ANÁLISIS").assertIsDisplayed()
        composeRule.onNodeWithText("Colgar").assertIsDisplayed()
    }
}
