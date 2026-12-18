package com.heliasar.overseer.wear

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeRight
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.wear.compose.foundation.pager.rememberPagerState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WatchScreenUiTest {
    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun pagerNavigatesToGlassChatScreenWithAvatarsAndLoadsOlderMessages() {
        var currentPage = 0
        var loadOlderClicks = 0
        var chat by mutableStateOf(
            ChatUiState(
                assistantName = "Kate",
                messages = listOf(
                    WearPhone.ChatMessage(
                        "m2", 12, "user",
                        "Did the release finish uploading to Vesper?",
                        "2026-12-18T07:32:00Z", false,
                    ),
                    WearPhone.ChatMessage(
                        "m3", 13, "assistant",
                        "All uploaded and verified. Mac and Android feeds are live on stable.",
                        "2026-12-18T07:32:18Z", false,
                    ),
                    WearPhone.ChatMessage(
                        "m4", 14, "user",
                        "Nice. Remind me to check the watch build later.",
                        "2026-12-18T07:33:04Z", false,
                    ),
                ),
                hasMore = true,
                scrollToLatestToken = 1,
            ),
        )

        composeRule.setContent {
            val pagerState = rememberPagerState(pageCount = { 2 })
            WatchSurface {
                WatchPager(
                    pagerState = pagerState,
                    onPageChanged = { currentPage = it },
                    primaryPage = { openMessages ->
                        ReadyScreen(
                            title = "Release Android",
                            notice = null,
                            showSettings = false,
                            onChoose = {},
                            onStart = {},
                            onSettings = {},
                            onOpenMessages = openMessages,
                        )
                    },
                    messagesPage = {
                        ChatMessagesScreen(
                            threadTitle = "Release Android",
                            chat = chat,
                            onLoadOlder = {
                                loadOlderClicks++
                                chat = chat.copy(
                                    messages = listOf(
                                        WearPhone.ChatMessage(
                                            "m0", 8, "user",
                                            "Kick off the build when ready.",
                                            "2026-12-18T07:15:00Z", false,
                                        ),
                                        WearPhone.ChatMessage(
                                            "m1", 10, "assistant",
                                            "Morning! Starting the build check now.",
                                            "2026-12-18T07:20:00Z", false,
                                        ),
                                    ) + chat.messages,
                                    hasMore = false,
                                    prependToken = chat.prependToken + 1,
                                    prependAnchorId = chat.messages.firstOrNull()?.id,
                                )
                            },
                            onRefresh = {},
                        )
                    },
                )
            }
        }

        composeRule.waitForIdle()
        composeRule.onNodeWithText("Start call").assertIsDisplayed()
        composeRule.onNodeWithText("Messages").assertIsDisplayed()

        composeRule.onNodeWithText("Messages").performClick()
        composeRule.waitForIdle()
        assertEquals(1, currentPage)
        composeRule.onNodeWithText("Nice. Remind me to check the watch build later.").assertIsDisplayed()
        composeRule.onNodeWithText("All uploaded and verified. Mac and Android feeds are live on stable.")
            .assertIsDisplayed()
        assertTrue(composeRule.onAllNodesWithContentDescription("Overseer").fetchSemanticsNodes().isNotEmpty())
        assertTrue(composeRule.onAllNodesWithContentDescription("You").fetchSemanticsNodes().isNotEmpty())

        repeat(3) {
            composeRule.onRoot().performTouchInput { swipeDown() }
            composeRule.waitForIdle()
        }
        composeRule.onNodeWithText("Load older").assertIsDisplayed()

        composeRule.onNodeWithText("Load older").performClick()
        composeRule.waitForIdle()
        assertEquals(1, loadOlderClicks)
        repeat(3) {
            composeRule.onRoot().performTouchInput { swipeDown() }
            composeRule.waitForIdle()
        }
        composeRule.onNodeWithText("Morning! Starting the build check now.").assertIsDisplayed()

        composeRule.onRoot().performTouchInput { swipeRight() }
        composeRule.waitForIdle()
        assertEquals(0, currentPage)
        composeRule.onNodeWithText("Start call").assertIsDisplayed()

        composeRule.onNodeWithText("Messages").performClick()
        composeRule.waitForIdle()
        assertEquals(1, currentPage)
        composeRule.onNodeWithText("Nice. Remind me to check the watch build later.").assertIsDisplayed()
    }
}
