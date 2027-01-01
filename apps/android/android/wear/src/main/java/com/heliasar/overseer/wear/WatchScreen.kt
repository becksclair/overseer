package com.heliasar.overseer.wear

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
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
import android.content.res.Configuration
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import java.util.Locale
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.keepScreenOn
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.wear.compose.foundation.pager.HorizontalPager
import androidx.wear.compose.foundation.pager.PagerState
import androidx.wear.compose.foundation.requestFocusOnHierarchyActive
import androidx.wear.compose.foundation.rotary.RotaryScrollableDefaults
import androidx.wear.compose.foundation.rotary.rotaryScrollable
import androidx.wear.compose.material.HorizontalPageIndicator
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PageIndicatorState
import androidx.wear.compose.material.Text
import kotlin.math.sqrt
import kotlinx.coroutines.delay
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
    val messages: List<ChatMessage> = emptyList(),
    val loading: Boolean = false,
    val before: String? = null,
    val error: String? = null,
)

@Composable
internal fun WatchSurface(analysisMode: Boolean = false, language: String? = null, content: @Composable () -> Unit) {
    val context = LocalContext.current
    val resources = remember(context, language) {
        val configuration = Configuration(context.resources.configuration)
        configuration.setLocale(Locale.forLanguageTag(language ?: "en"))
        context.createConfigurationContext(configuration).resources
    }
    CompositionLocalProvider(LocalResources provides resources) {
        WatchBackground(analysisMode, content)
    }
}

@Composable
private fun WatchBackground(analysisMode: Boolean, content: @Composable () -> Unit) {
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
private fun Orb(name: String? = null) {
    Image(
        painterResource(if (name == null) R.drawable.overseer_icon else R.drawable.persona_portrait),
        contentDescription = name,
        modifier = Modifier.size(34.dp).clip(CircleShape),
    )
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
    name: String, notice: String?, showSettings: Boolean,
    onStart: () -> Unit, onSettings: () -> Unit,
    onOpenMessages: () -> Unit,
) {
    RoundColumn {
        Orb(name)
        Title(name)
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
        Orb(call.persona.name)
        if (call.analysisMode) AnalysisModeBadge()
        Title(call.persona.name)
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
    assistantName: String,
    chat: ChatUiState,
    onLoadOlder: () -> Unit,
    onRefresh: () -> Unit,
    onDictate: () -> Unit,
    dictateLabel: Int = R.string.dictate,
    state: LazyListState = rememberLazyListState(),
) {
    // LazyColumn keeps the first visible key, even when a new message arrives at the bottom.
    val latest = chat.messages.lastOrNull()?.id
    val follow = remember(latest, chat.error) { !state.canScrollBackward }
    LaunchedEffect(latest, chat.error) {
        if (follow && latest != null) state.scrollToItem(0)
    }
    LazyColumn(
        state = state,
        modifier = Modifier.fillMaxSize()
            .requestFocusOnHierarchyActive()
            .rotaryScrollable(
                RotaryScrollableDefaults.behavior(state),
                remember { FocusRequester() },
                reverseDirection = true,
            ),
        reverseLayout = true,
        contentPadding = PaddingValues(horizontal = 24.dp, vertical = 38.dp),
        verticalArrangement = Arrangement.spacedBy(7.dp, Alignment.Bottom),
    ) {
        item(key = "dictate") {
            GlassAction(stringResource(dictateLabel), onDictate, Modifier.fillMaxWidth(), iconRes = R.drawable.ic_dictate)
        }
        if (chat.error != null) {
            item(key = "retry") {
                GlassAction(stringResource(R.string.retry), onRefresh, Modifier.fillMaxWidth())
            }
            item(key = "error") { Status(chat.error) }
        }
        items(chat.messages.asReversed(), key = { it.id }) { message ->
            GlassMessageFragment(message, assistantName)
        }
        if (chat.before != null) {
            item(key = "older") {
                LaunchedEffect(chat.before) { onLoadOlder() }
                GlassAction(stringResource(R.string.load_older_messages), onLoadOlder, Modifier.fillMaxWidth())
            }
        } else if (chat.messages.isEmpty() && chat.error == null) {
            item(key = "empty") {
                if (chat.loading) GlassNoticeCard(stringResource(R.string.loading_messages))
                else GlassNoticeCard(stringResource(R.string.no_messages), stringResource(R.string.no_messages_detail))
            }
        }
    }
}

@Composable
internal fun DictationScreen(
    state: WearDictation.State,
    level: () -> Float,
    milliseconds: (WearDictation.State.Recording) -> Long,
    needsPermission: Boolean,
    onStart: () -> Unit,
    onFinish: () -> Unit,
    onSend: () -> Unit,
    onDiscard: () -> Unit,
    onSettings: () -> Unit,
) {
    // The app stops listening once it is out of sight, so the screen stays on for a pause in what is said.
    val awake = if (state is WearDictation.State.Recording) Modifier.keepScreenOn() else Modifier
    val discard = @Composable { label: Int ->
        GlassAction(stringResource(label), onDiscard, Modifier.fillMaxWidth(0.7f))
    }
    Box(awake.fillMaxSize()) {
        RoundColumn {
            when (state) {
                is WearDictation.State.Recording -> {
                    RecordingStatus { milliseconds(state) }
                    FinishButton(level, onFinish)
                    discard(R.string.cancel)
                }
                is WearDictation.State.NotSent -> {
                    Title(stringResource(if (state.reason == null) R.string.dictation_kept else R.string.dictation_failed))
                    state.reason?.let { Status(state.detail ?: stringResource(it)) }
                    Status(stringResource(R.string.dictation_saved))
                    Action(
                        stringResource(if (state.reason == null) R.string.send else R.string.retry),
                        onSend, Modifier.fillMaxWidth(), Rose,
                    )
                    discard(R.string.discard)
                }
                WearDictation.State.Silent -> {
                    Title(stringResource(R.string.dictation_silent))
                    Action(stringResource(R.string.dictate), onStart, Modifier.fillMaxWidth(), Rose)
                    discard(R.string.cancel)
                }
                is WearDictation.State.Sending, WearDictation.State.Sent -> {
                    Orb()
                    Status(stringResource(
                        if (state is WearDictation.State.Sending && state.isAgain) R.string.dictation_sending_again
                        else R.string.dictation_sending,
                    ))
                }
                WearDictation.State.Idle, WearDictation.State.NoMicrophone -> {
                    Orb()
                    if (needsPermission) {
                        Status(stringResource(R.string.mic_required))
                        Action(stringResource(R.string.app_settings), onSettings, Modifier.fillMaxWidth(), Rose)
                    } else if (state == WearDictation.State.NoMicrophone) {
                        Status(stringResource(R.string.dictation_no_microphone))
                        Action(stringResource(R.string.retry), onStart, Modifier.fillMaxWidth(), Rose)
                    }
                    discard(R.string.cancel)
                }
            }
        }
    }
}

@Composable
private fun RecordingStatus(milliseconds: () -> Long) {
    val seconds by produceState(0L) {
        while (true) {
            value = milliseconds() / 1000
            delay(200)
        }
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(Modifier.size(9.dp).clip(CircleShape).background(Color(0xFFFF5A5F)))
        Status(stringResource(R.string.dictation_recording))
    }
    Text(String.format(Locale.ROOT, "%d:%02d", seconds / 60, seconds % 60), color = Ink, fontSize = 20.sp,
        fontWeight = FontWeight.SemiBold)
}

@Composable
private fun FinishButton(level: () -> Float, onFinish: () -> Unit) {
    val label = stringResource(R.string.dictation_finish)
    val loudness = remember { Animatable(0f) }
    LaunchedEffect(Unit) {
        while (true) {
            loudness.animateTo(sqrt(level()).coerceIn(0f, 1f), tween(100))
            delay(50)
        }
    }
    Box(
        Modifier.padding(vertical = 8.dp).size(76.dp)
            .drawBehind { drawCircle(Rose.copy(alpha = 0.45f), size.minDimension / 2 + 14.dp.toPx() * loudness.value) }
            .clip(CircleShape).background(Rose).border(1.dp, Ink.copy(alpha = 0.3f), CircleShape)
            .clickable(role = Role.Button, onClick = onFinish)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Image(painterResource(R.drawable.ic_send), contentDescription = null, modifier = Modifier.size(32.dp))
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
private fun GlassMessageFragment(message: ChatMessage, assistantName: String) {
    val isUser = message.isUser
    val shape = if (isUser) UserFragmentShape else OverseerFragmentShape
    val fill = if (isUser) UserGlassFill else OverseerGlassFill
    val border = if (isUser) UserGlassBorder else OverseerGlassBorder
    val speakerColor = if (isUser) UserAccent else Accent
    val speakerLabel = if (isUser) stringResource(R.string.you) else message.speaker ?: assistantName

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
                    OverseerAvatar(assistantName)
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
private fun OverseerAvatar(assistantName: String) {
    Box(
        modifier = Modifier
            .size(22.dp)
            .clip(CircleShape)
            .background(Color(0xFF33152A))
            .border(1.dp, Accent.copy(alpha = 0.65f), CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        Image(
            painter = painterResource(R.drawable.persona_portrait),
            contentDescription = assistantName,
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
