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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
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
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.Text

private val Ink = Color(0xFFFFF6FB)
private val Muted = Color(0xFFDECAD7)
private val Accent = Color(0xFFE79BC3)
private val Surface = Color(0xFF251B27)
private val Rose = Color(0xFF92215E)
private val AnalysisAccent = Color(0xFF69B7E2)
private val AnalysisSurface = Color(0xFF153142)
private val AnalysisBackdrop = Color(0xFF102430)
private val Pill = RoundedCornerShape(26.dp)

@Composable
internal fun WatchSurface(analysisMode: Boolean = false, content: @Composable () -> Unit) {
    val top = if (analysisMode) AnalysisBackdrop else Color(0xFF211321)
    MaterialTheme {
        Box(Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(top, Color.Black)))) {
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
        Text(label, color = if (enabled) Ink else Muted.copy(alpha = 0.55f),
            fontSize = 14.sp, fontWeight = FontWeight.Medium, textAlign = TextAlign.Center)
    }
}

@Composable
internal fun ReadyScreen(
    title: String, notice: String?, showSettings: Boolean,
    onChoose: () -> Unit, onStart: () -> Unit, onSettings: () -> Unit,
) {
    RoundColumn {
        Orb()
        Row(
            Modifier.fillMaxWidth().clip(Pill)
                .clickable(role = Role.Button, onClickLabel = stringResource(R.string.change_thread), onClick = onChoose)
                .heightIn(min = 48.dp).padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center,
        ) {
            Title(title, Modifier.weight(1f, fill = false))
            Spacer(Modifier.width(3.dp))
            Image(painterResource(R.drawable.ic_change_thread), contentDescription = null, modifier = Modifier.size(16.dp))
        }
        notice?.let { Status(it) }
        if (showSettings) {
            Action(stringResource(R.string.app_settings), onSettings, Modifier.fillMaxWidth(), Rose)
        } else {
            Action(stringResource(R.string.start_call), onStart, Modifier.fillMaxWidth(), Rose)
        }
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
