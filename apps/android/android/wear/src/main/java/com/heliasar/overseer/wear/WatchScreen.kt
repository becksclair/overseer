package com.heliasar.overseer.wear

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.items
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.foundation.pager.HorizontalPager
import androidx.wear.compose.foundation.pager.PagerState
import androidx.wear.compose.foundation.pager.rememberPagerState
import androidx.wear.compose.material.HorizontalPageIndicator
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PageIndicatorState
import androidx.wear.compose.material.Text
import kotlinx.coroutines.launch

private val Ink = Color(0xFFFFF6FB)
private val Muted = Color(0xFFDECAD7)
private val Accent = Color(0xFFE79BC3)
private val UserAccent = Color(0xFFC9D6FF)
private val Surface = Color(0xFF251B27)
private val Rose = Color(0xFF92215E)
private val AnalysisAccent = Color(0xFF69B7E2)
private val AnalysisSurface = Color(0xFF153142)
private val AnalysisBackdrop = Color(0xFF102430)
private val Pill = RoundedCornerShape(26.dp)
private val OverseerFragmentShape = RoundedCornerShape(topStart = 6.dp, topEnd = 18.dp, bottomEnd = 18.dp, bottomStart = 16.dp)
private val UserFragmentShape = RoundedCornerShape(topStart = 18.dp, topEnd = 6.dp, bottomEnd = 16.dp, bottomStart = 18.dp)
private val NeutralFragmentShape = RoundedCornerShape(18.dp)

private val OverseerGlassFill = Brush.linearGradient(
    colors = listOf(Color(0x42F4A5CF), Color(0x26822A5D), Color(0x201E1326)),
)
private val OverseerGlassBorder = Brush.linearGradient(
    colors = listOf(Color(0x80FFE6F4), Color(0x38E79BC3), Color(0x1CFFFFFF)),
)
private val UserGlassFill = Brush.linearGradient(
    colors = listOf(Color(0x3EB8CAFF), Color(0x24485691), Color(0x1E181B30)),
)
private val UserGlassBorder = Brush.linearGradient(
    colors = listOf(Color(0x78EEF3FF), Color(0x36A7BAFF), Color(0x1CFFFFFF)),
)
private val NeutralGlassFill = Brush.linearGradient(
    colors = listOf(Color(0x30FFFFFF), Color(0x16FFFFFF)),
)
private val NeutralGlassBorder = Brush.linearGradient(
    colors = listOf(Color(0x52FFFFFF), Color(0x1AFFFFFF)),
)
private val UserAvatarFill = Brush.linearGradient(
    colors = listOf(Color(0xFF6274B8), Color(0xFF2F3559)),
)

internal data class ChatUiState(
    val assistantName: String = "Overseer",
    val messages: List<WearPhone.ChatMessage> = emptyList(),
    val loading: Boolean = false,
    val loadingOlder: Boolean = false,
    val hasMore: Boolean = false,
    val error: String? = null,
    val scrollToLatestToken: Int = 0,
    val prependToken: Int = 0,
    val prependAnchorId: String? = null,
)

@Composable
internal fun WatchSurface(analysisMode: Boolean = false, content: @Composable () -> Unit) {
    val top = if (analysisMode) AnalysisBackdrop else Color(0xFF211321)
    val glowPrimary = if (analysisMode) Color(0x3469B7E2) else Color(0x38D95FA0)
    val glowSecondary = if (analysisMode) Color(0x28356E96) else Color(0x2E6E46B8)
    MaterialTheme {
        Box(
            Modifier.fillMaxSize()
                .background(Brush.verticalGradient(listOf(top, Color.Black)))
                .drawBehind {
                    drawCircle(
                        brush = Brush.radialGradient(
                            colors = listOf(glowPrimary, Color.Transparent),
                            center = Offset(size.width * 0.85f, size.height * 0.16f),
                            radius = size.minDimension * 0.62f,
                        ),
                        radius = size.minDimension * 0.62f,
                        center = Offset(size.width * 0.85f, size.height * 0.16f),
                    )
                    drawCircle(
                        brush = Brush.radialGradient(
                            colors = listOf(glowSecondary, Color.Transparent),
                            center = Offset(size.width * 0.14f, size.height * 0.84f),
                            radius = size.minDimension * 0.58f,
                        ),
                        radius = size.minDimension * 0.58f,
                        center = Offset(size.width * 0.14f, size.height * 0.84f),
                    )
                },
        ) {
            content()
        }
    }
}

@Composable
private fun RoundColumn(content: @Composable ColumnScope.() -> Unit) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        Column(
            modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                .heightIn(min = maxHeight).padding(horizontal = maxWidth * 0.12f, vertical = 18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterVertically),
            content = content,
        )
    }
}

@Composable
private fun Orb() {
    Image(painterResource(R.drawable.overseer_icon), contentDescription = null, modifier = Modifier.size(34.dp))
}

@Composable
private fun Title(text: String, modifier: Modifier = Modifier, maxLines: Int = Int.MAX_VALUE) {
    Text(
        text, modifier.semantics { heading() }, color = Ink, fontSize = 17.sp,
        fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center,
        maxLines = maxLines, overflow = TextOverflow.Ellipsis,
    )
}

@Composable
private fun Status(text: String) {
    Text(
        text, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        color = Muted, fontSize = 13.sp, textAlign = TextAlign.Center,
    )
}

@Composable
private fun Action(
    label: String, onClick: () -> Unit, modifier: Modifier = Modifier,
    color: Color = Surface, enabled: Boolean = true,
) {
    Box(
        modifier.clip(Pill).background(color).border(1.dp, Ink.copy(alpha = 0.13f), Pill)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp).padding(horizontal = 8.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label, color = if (enabled) Ink else Muted.copy(alpha = 0.55f),
            fontSize = 14.sp, fontWeight = FontWeight.Medium, textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun GlassAction(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    iconRes: Int? = null,
) {
    Row(
        modifier = modifier
            .clip(Pill)
            .background(NeutralGlassFill)
            .border(1.dp, NeutralGlassBorder, Pill)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 40.dp)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        if (iconRes != null) {
            Image(
                painterResource(iconRes),
                contentDescription = null,
                modifier = Modifier.size(15.dp),
            )
        }
        Text(
            label,
            color = if (enabled) Ink else Muted.copy(alpha = 0.55f),
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun WatchPager(
    pagerState: PagerState,
    onPageChanged: (Int) -> Unit,
    primaryPage: @Composable (onOpenMessages: () -> Unit) -> Unit,
    messagesPage: @Composable () -> Unit,
) {
    val scope = rememberCoroutineScope()
    LaunchedEffect(pagerState.currentPage) {
        onPageChanged(pagerState.currentPage)
    }
    val indicatorState = remember(pagerState) {
        object : PageIndicatorState {
            override val pageOffset: Float get() = pagerState.currentPageOffsetFraction
            override val selectedPage: Int get() = pagerState.currentPage
            override val pageCount: Int get() = pagerState.pageCount
        }
    }
    Box(Modifier.fillMaxSize()) {
        HorizontalPager(state = pagerState, modifier = Modifier.fillMaxSize()) { page ->
            if (page == 0) {
                primaryPage { scope.launch { pagerState.animateScrollToPage(1) } }
            } else {
                messagesPage()
            }
        }
        Box(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .height(22.dp)
                .background(Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = 0.72f)))),
        )
        HorizontalPageIndicator(
            pageIndicatorState = indicatorState,
            modifier = Modifier.padding(6.dp),
            selectedColor = Accent,
            unselectedColor = Ink.copy(alpha = 0.28f),
            indicatorSize = 5.dp,
            spacing = 4.dp,
        )
    }
}

@Composable
internal fun ReadyScreen(
    title: String, notice: String?, showSettings: Boolean,
    onChoose: () -> Unit, onStart: () -> Unit, onSettings: () -> Unit,
    onOpenMessages: () -> Unit,
) {
    RoundColumn {
        Orb()
        Row(
            Modifier.fillMaxWidth().clip(Pill)
                .clickable(role = Role.Button, onClickLabel = stringResource(R.string.change_thread), onClick = onChoose)
                .heightIn(min = 44.dp).padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center,
        ) {
            Title(title, Modifier.weight(1f, fill = false), maxLines = 2)
            Spacer(Modifier.width(3.dp))
            Image(painterResource(R.drawable.ic_change_thread), contentDescription = null, modifier = Modifier.size(16.dp))
        }
        notice?.let { Status(it) }
        if (showSettings) {
            Action(stringResource(R.string.app_settings), onSettings, Modifier.fillMaxWidth(), Rose)
        } else {
            Action(stringResource(R.string.start_call), onStart, Modifier.fillMaxWidth(), Rose)
        }
        GlassAction(
            label = stringResource(R.string.messages),
            onClick = onOpenMessages,
            modifier = Modifier.fillMaxWidth(),
            iconRes = R.drawable.ic_chat_messages,
        )
    }
}

@Composable
private fun AnalysisModeBadge() {
    Row(
        modifier = Modifier.clip(Pill)
            .background(AnalysisSurface)
            .border(1.dp, AnalysisAccent.copy(alpha = 0.65f), Pill)
            .padding(horizontal = 9.dp, vertical = 3.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(Modifier.size(6.dp).clip(CircleShape).background(AnalysisAccent))
        Text(
            stringResource(R.string.analysis_mode).uppercase(),
            color = Ink,
            fontSize = 10.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = 0.8.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun CallScreen(call: WearCallService.State, onMute: () -> Unit, onEnd: () -> Unit) {
    val connected = call.phase == WearCallService.Phase.ACTIVE
    RoundColumn {
        Orb()
        if (call.analysisMode) AnalysisModeBadge()
        Title(call.title, maxLines = 2)
        Status(stringResource(when {
            !connected -> R.string.connecting
            call.interrupted -> R.string.audio_paused
            call.muted -> R.string.muted
            else -> R.string.listening
        }))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Action(
                stringResource(if (call.muted) R.string.unmute else R.string.mute),
                onMute, Modifier.weight(1f), enabled = connected,
            )
            Action(stringResource(R.string.end_call), onEnd, Modifier.weight(1f), Rose)
        }
    }
}

@Composable
internal fun ChatMessagesScreen(
    threadTitle: String,
    chat: ChatUiState,
    onLoadOlder: () -> Unit,
    onRefresh: () -> Unit,
) {
    val state = rememberScalingLazyListState(initialCenterItemIndex = 0)
    val prefixCount = 1 + if (chat.hasMore) 1 else 0
    var handledPrependToken by remember { mutableIntStateOf(chat.prependToken) }

    LaunchedEffect(chat.scrollToLatestToken) {
        if (chat.scrollToLatestToken > 0 && chat.messages.isNotEmpty()) {
            state.scrollToItem(prefixCount + chat.messages.lastIndex)
        }
    }
    LaunchedEffect(chat.prependToken) {
        if (chat.prependToken != handledPrependToken) {
            handledPrependToken = chat.prependToken
            val anchorIndex = chat.prependAnchorId?.let { id ->
                chat.messages.indexOfFirst { it.id == id }
            } ?: -1
            if (anchorIndex >= 0) {
                state.scrollToItem(prefixCount + anchorIndex)
            }
        }
    }

    ScalingLazyColumn(
        state = state,
        modifier = Modifier.fillMaxSize(),
        autoCentering = null,
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 28.dp, bottom = 36.dp),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        item(key = "header") {
            Text(
                text = threadTitle,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 2.dp)
                    .semantics { heading() },
                color = Muted,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                textAlign = TextAlign.Center,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        if (chat.hasMore) {
            item(key = "load-older") {
                GlassAction(
                    label = stringResource(R.string.load_older_messages),
                    onClick = onLoadOlder,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !chat.loadingOlder && !chat.loading,
                )
            }
        }

        when {
            chat.loading && chat.messages.isEmpty() -> {
                item(key = "loading") {
                    GlassNoticeCard(title = stringResource(R.string.loading_messages))
                }
            }
            chat.error != null && chat.messages.isEmpty() -> {
                item(key = "error") {
                    GlassNoticeCard(
                        title = stringResource(R.string.messages_unavailable),
                        detail = chat.error,
                    )
                }
                item(key = "retry") {
                    GlassAction(
                        label = stringResource(R.string.retry),
                        onClick = onRefresh,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
            chat.messages.isEmpty() -> {
                item(key = "empty") {
                    GlassNoticeCard(
                        title = stringResource(R.string.no_messages),
                        detail = stringResource(R.string.no_messages_detail),
                    )
                }
                item(key = "refresh-empty") {
                    GlassAction(
                        label = stringResource(R.string.refresh_messages),
                        onClick = onRefresh,
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !chat.loading,
                    )
                }
            }
            else -> {
                items(chat.messages, key = { it.id }) { message ->
                    GlassMessageFragment(message = message, assistantName = chat.assistantName)
                }
                if (chat.error != null) {
                    item(key = "inline-error") { Status(chat.error) }
                }
                item(key = "refresh") {
                    GlassAction(
                        label = stringResource(R.string.refresh_messages),
                        onClick = onRefresh,
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !chat.loading && !chat.loadingOlder,
                    )
                }
            }
        }
    }
}

@Composable
private fun GlassNoticeCard(title: String, detail: String? = null) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(NeutralFragmentShape)
            .background(NeutralGlassFill)
            .border(1.dp, NeutralGlassBorder, NeutralFragmentShape)
            .padding(horizontal = 12.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = title,
            color = Ink,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
        )
        if (!detail.isNullOrBlank()) {
            Text(
                text = detail,
                color = Muted,
                fontSize = 12.sp,
                textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
private fun GlassMessageFragment(message: WearPhone.ChatMessage, assistantName: String) {
    val isUser = message.isUser()
    val shape = if (isUser) UserFragmentShape else OverseerFragmentShape
    val fill = if (isUser) UserGlassFill else OverseerGlassFill
    val border = if (isUser) UserGlassBorder else OverseerGlassBorder
    val speakerColor = if (isUser) UserAccent else Accent
    val speakerLabel = if (isUser) stringResource(R.string.you) else assistantName

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = if (isUser) 10.dp else 0.dp, end = if (isUser) 0.dp else 10.dp)
            .clip(shape)
            .background(fill)
            .drawBehind {
                drawLine(
                    brush = Brush.horizontalGradient(
                        listOf(Color.Transparent, Color.White.copy(alpha = 0.28f), Color.Transparent),
                    ),
                    start = Offset(size.width * 0.12f, 1f),
                    end = Offset(size.width * 0.88f, 1f),
                    strokeWidth = 1.5f,
                )
            }
            .border(1.dp, border, shape)
            .padding(horizontal = 10.dp, vertical = 8.dp),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
            ) {
                if (isUser) {
                    Text(
                        text = speakerLabel,
                        color = speakerColor,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.width(6.dp))
                    UserAvatar()
                } else {
                    OverseerAvatar()
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = speakerLabel,
                        color = speakerColor,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Spacer(Modifier.height(5.dp))
            Text(
                text = message.text,
                color = Ink,
                fontSize = 13.sp,
                lineHeight = 17.sp,
                textAlign = TextAlign.Start,
            )
        }
    }
}

@Composable
private fun OverseerAvatar() {
    Box(
        modifier = Modifier
            .size(22.dp)
            .clip(CircleShape)
            .background(Color(0xFF33152A))
            .border(1.dp, Accent.copy(alpha = 0.65f), CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Image(
            painter = painterResource(R.drawable.overseer_icon),
            contentDescription = stringResource(R.string.overseer_avatar),
            modifier = Modifier.size(18.dp).clip(CircleShape),
        )
    }
}

@Composable
private fun UserAvatar() {
    Box(
        modifier = Modifier
            .size(22.dp)
            .clip(CircleShape)
            .background(UserAvatarFill)
            .border(1.dp, UserAccent.copy(alpha = 0.65f), CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Image(
            painter = painterResource(R.drawable.ic_user_avatar),
            contentDescription = stringResource(R.string.user_avatar),
            modifier = Modifier.size(14.dp),
        )
    }
}

@Composable
internal fun MessageScreen(title: Int, detail: String? = null, action: Int? = null, onClick: () -> Unit = {}) {
    RoundColumn {
        Orb()
        Title(stringResource(title))
        detail?.let { Status(it) }
        if (action != null) Action(stringResource(action), onClick, Modifier.fillMaxWidth())
    }
}

@Composable
internal fun ThreadPicker(
    threads: List<WearPhone.ThreadItem>, selectedId: String?, loading: Boolean, hasOlder: Boolean,
    error: String?, onChoose: (WearPhone.ThreadItem) -> Unit, onOlder: () -> Unit, onRefresh: () -> Unit,
) {
    val state = rememberScalingLazyListState(initialCenterItemIndex = 0)
    ScalingLazyColumn(
        state = state, modifier = Modifier.fillMaxSize(), autoCentering = null,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 28.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        item { Title(stringResource(R.string.threads), Modifier.padding(bottom = 4.dp)) }
        items(threads, key = { it.id }) { thread ->
            val current = thread.id == selectedId
            val color = if (current) Accent else Ink
            Box(
                Modifier.fillMaxWidth().clip(Pill).background(Surface)
                    .semantics { selected = current }.clickable(role = Role.Button) { onChoose(thread) }
                    .heightIn(min = 48.dp).padding(horizontal = 14.dp, vertical = 7.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                Text(thread.title, color = color, fontSize = 15.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
            }
        }
        if (error != null) item { Status(error) }
        if (hasOlder) item {
            Action(stringResource(R.string.load_older), onOlder, Modifier.fillMaxWidth(), enabled = !loading)
        }
        item { Action(stringResource(R.string.refresh), onRefresh, Modifier.fillMaxWidth(), enabled = !loading) }
    }
}
