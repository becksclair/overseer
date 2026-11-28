package com.heliasar.overseer;

import android.content.Context;
import android.content.Intent;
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
    private final Runnable end = this::finish;
    private String ticket;
    private boolean waiting;

    OverseerVoiceInteractionSession(Context context) { super(context); }

    @Override public void onPrepareShow(Bundle args, int flags) {
        setUiEnabled(false);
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
        try {
            // Reuse the app's normal task and its live call. startAssistantActivity creates
            // a separate assistant task even when MainActivity is singleTask.
            getContext().startActivity(new Intent(getContext(), MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).setAction(HANDOFF).putExtra(TICKET, ticket));
        } catch (RuntimeException activityUnavailable) {
            AssistantScreenPlugin.clearCapture(ticket);
            waiting = false;
        }
        main.removeCallbacks(end);
        main.postDelayed(end, waiting ? CALLBACK_TIMEOUT_MS : 0);
    }

    @Override public void onHandleAssist(AssistState data) {
        if (!waiting || !data.isFocused()) return;
        waiting = false;
        try {
            if (!AssistantScreenPlugin.state.expectsCapture(ticket, SystemClock.elapsedRealtime())
                    || !AssistantScreenPlugin.mayCapture(getContext())
                    || (getUserDisabledShowContext() & SHOW_WITH_ASSIST) != 0) return;
            var structure = data.getAssistStructure();
            var component = structure == null ? null : structure.getActivityComponent();
            if (component == null || getContext().getPackageName().equals(component.getPackageName())) return;
            String value = AssistantScreenText.read(structure, data.getAssistContent());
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
            main.removeCallbacks(end);
            finish();
        }
    }

    @Override public void onHide() {
        waiting = false;
    }

    @Override public void onDestroy() {
        waiting = false;
        main.removeCallbacks(end);
        super.onDestroy();
    }
}
