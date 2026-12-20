package com.heliasar.overseer;

import android.content.Context;
import android.graphics.Rect;
import android.view.View;
import android.view.WindowManager;
import java.util.ArrayList;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.service.voice.VoiceInteractionSession;

final class OverseerVoiceInteractionSession extends VoiceInteractionSession {
    static final String HANDOFF = "com.heliasar.overseer.ASSISTANT_HANDOFF";
    static final String TICKET = "assistantTicket";
    private static final long CALLBACK_TIMEOUT_MS = 3_000;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable expire = () -> waiting = false;
    private AssistantPanel content;
    private AssistantScenes scenes;
    private boolean showing;
    private String ticket;
    private boolean waiting;

    OverseerVoiceInteractionSession(Context context) { super(context); }

    @Override public View onCreateContentView() {
        content = new AssistantPanel(getContext(), this::finish, () -> {
            AssistantVoice.end();
            finish();
        });
        return content;
    }

    @Override public void onComputeInsets(Insets insets) {
        insets.touchableInsets = Insets.TOUCHABLE_INSETS_REGION;
        insets.contentInsets.setEmpty();
        insets.touchableRegion.setEmpty();
        if (content == null || !content.panel.isShown()) return;
        int[] xy = new int[2];
        content.panel.getLocationInWindow(xy);
        insets.touchableRegion.set(xy[0], xy[1], xy[0] + content.panel.getWidth(), xy[1] + content.panel.getHeight());
    }

    @Override public void onShow(Bundle args, int flags) {
        // AssistState has no show ID. Never associate callbacks on a re-shown session
        // with the new gesture. finish() gives the next gesture a fresh session object.
        boolean capture = ticket == null && (flags & SHOW_WITH_ASSIST) != 0
            && (Build.VERSION.SDK_INT < 37 || (flags & SHOW_WITH_ASSIST_STRUCTURE_SCREEN_CONTENT) != 0)
            && (getUserDisabledShowContext() & SHOW_WITH_ASSIST) == 0
            && AssistantScreenPlugin.mayCapture(getContext());
        ticket = AssistantScreenPlugin.begin(capture);
        waiting = capture;
        showing = true;
        if (getWindow() != null && getWindow().getWindow() != null) {
            var window = getWindow().getWindow();
            window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            window.addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_SECURE);
        }
        main.removeCallbacks(expire);
        main.postDelayed(expire, CALLBACK_TIMEOUT_MS);
        String invocation = ticket;
        if (content != null) content.clearControls();
        if (capture) main.postDelayed(() -> {
            if (invocation.equals(ticket) && content != null) content.clearControls();
        }, AssistantScreenState.TTL_MS);
        AssistantVoice.start(getContext(), ticket, message -> {
            if (!showing || !invocation.equals(ticket) || content == null) return;
            content.label.setText(message);
            AssistantVoice.Binding call = AssistantVoice.binding();
            content.end.setVisibility(call != null || AssistantVoice.hasCall() ? View.VISIBLE : View.GONE);
            if (AssistantVoice.LISTENING.equals(message) && call != null && scenes == null)
                scenes = AssistantScenes.open(this, content, call, invocation);
            else if (call == null && !AssistantVoice.hasCall()) {
                if (scenes != null) scenes.hidden();
                scenes = null;
                content.items.removeAllViews();
            }
        });
    }

    @Override public void onHandleAssist(AssistState data) {
        if (Build.VERSION.SDK_INT < 31 || !waiting || !data.isFocused()) return;
        waiting = false;
        try {
            if (!AssistantScreenPlugin.state.expectsCapture(ticket, SystemClock.elapsedRealtime())
                    || !AssistantScreenPlugin.mayCapture(getContext())
                    || (getUserDisabledShowContext() & SHOW_WITH_ASSIST) != 0) return;
            var structure = data.getAssistStructure();
            var component = structure == null ? null : structure.getActivityComponent();
            if (component == null || getContext().getPackageName().equals(component.getPackageName())) return;
            ArrayList<Rect> controls = new ArrayList<>();
            String value = AssistantScreenText.read(structure, data.getAssistContent(), controls);
            if (content != null && AssistantScreenPlugin.mayCapture(getContext())) {
                String invocation = ticket;
                content.avoid(controls, () -> showing && AssistantScreenPlugin.state.mayPlace(
                    invocation, SystemClock.elapsedRealtime()) && AssistantScreenPlugin.mayCapture(getContext())
                    && (getUserDisabledShowContext() & SHOW_WITH_ASSIST) == 0);
            }
            if (value == null) return;
            String source = component.getPackageName();
            PackageManager packages = getContext().getPackageManager();
            try {
                var label = packages.getApplicationLabel(packages.getApplicationInfo(source, 0));
                if (label != null && label.length() > 0 && label.length() <= 128) source = label.toString();
            } catch (PackageManager.NameNotFoundException ignored) {
                // Android package visibility can hide the source's display label.
            }
            AssistantScreenPlugin.state.stage(ticket, source, value, SystemClock.elapsedRealtime());
            AssistantScreenPlugin.changed();
        } catch (RuntimeException malformedStructure) {
            // Assist data is optional. Never report exception details containing source app data.
        } finally {
            main.removeCallbacks(expire);
        }
    }

    @Override public void onHide() {
        showing = waiting = false;
        main.removeCallbacksAndMessages(null);
        AssistantScreenPlugin.clearCapture(ticket);
        if (scenes != null) scenes.hidden();
        scenes = null;
        if (content != null) {
            content.clearControls();
            content.items.removeAllViews();
        }
        super.onHide();
    }

    @Override public void onDestroy() {
        if (showing) onHide();
        content = null;
        super.onDestroy();
    }
}
