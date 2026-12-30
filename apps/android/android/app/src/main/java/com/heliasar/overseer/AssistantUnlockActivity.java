package com.heliasar.overseer;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

/** Android needs a visible activity to dismiss the keyguard. Only the assistant panel can start voice. */
public final class AssistantUnlockActivity extends Activity {
    static final String REQUEST = "com.heliasar.overseer.ASSISTANT_UNLOCK";
    private static final AssistantUnlockState state = new AssistantUnlockState();
    private final Handler main = new Handler(Looper.getMainLooper());
    private String request;
    private boolean asked;

    static boolean prompt(Context context) {
        boolean enabled = DefaultAssistantAccess.unlockToCall(context);
        String id = state.begin(enabled, CallWindow.now());
        if (id == null) return enabled;
        try {
            context.startActivity(new Intent(context, AssistantUnlockActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(REQUEST, id)
                .putExtra(CallWindow.CALL, AssistantVoice.runningCall()));
            return true;
        } catch (RuntimeException unavailable) {
            state.cancel(id);
            return false;
        }
    }

    static boolean claim(Context context, String id) {
        return state.claim(id, CallWindow.now()) && DefaultAssistantAccess.unlockToCall(context)
            && AssistantVoice.unlocked(context);
    }

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        request = getIntent().getStringExtra(REQUEST);
        long remaining = state.remaining(request, CallWindow.now());
        if (saved != null || remaining == 0) {
            cancel();
            return;
        }
        main.postDelayed(this::cancel, remaining);
    }

    @Override public void onEnterAnimationComplete() {
        super.onEnterAnimationComplete();
        // Occluding the keyguard cancels any prompt already on screen.
        if (asked || isFinishing()) return;
        asked = true;
        try {
            getSystemService(KeyguardManager.class).requestDismissKeyguard(this,
                new KeyguardManager.KeyguardDismissCallback() {
                    @Override public void onDismissCancelled() { cancel(); }
                    @Override public void onDismissError() { cancel(); }

                    @Override public void onDismissSucceeded() {
                        if (isFinishing() || !state.succeeded(request, CallWindow.now())) {
                            cancel();
                            return;
                        }
                        String id = request;
                        request = null;
                        finish();
                        CallWindow.afterUnlock(id, getIntent().getStringExtra(CallWindow.CALL));
                    }
                });
        } catch (RuntimeException unavailable) {
            cancel();
        }
    }

    private void cancel() {
        state.cancel(request);
        finish();
    }

    @Override protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        state.cancel(request);
        super.onDestroy();
    }
}
