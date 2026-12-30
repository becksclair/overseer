package com.heliasar.overseer;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Bundle;

/** Android needs a visible activity to dismiss the keyguard. Only the assistant panel can start voice. */
public final class AssistantUnlockActivity extends Activity {
    static final String REQUEST = "com.heliasar.overseer.ASSISTANT_UNLOCK";
    private static final AssistantUnlockState state = new AssistantUnlockState();
    private final BroadcastReceiver screen = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) cancel();
            else finishIfUnlocked();
        }
    };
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
        IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        filter.addAction(Intent.ACTION_USER_PRESENT);
        registerReceiver(screen, filter, RECEIVER_NOT_EXPORTED);
        if (saved != null || !state.open(request, CallWindow.now())) {
            cancel();
        }
    }

    @Override public void onEnterAnimationComplete() {
        super.onEnterAnimationComplete();
        // Occluding the keyguard cancels any prompt already on screen.
        if (asked || isFinishing() || finishIfUnlocked()) return;
        asked = true;
        try {
            getSystemService(KeyguardManager.class).requestDismissKeyguard(this,
                new KeyguardManager.KeyguardDismissCallback() {
                    @Override public void onDismissCancelled() { cancel(); }
                    @Override public void onDismissError() {
                        if (!finishIfUnlocked()) cancel();
                    }
                    @Override public void onDismissSucceeded() { finishIfUnlocked(); }
                });
        } catch (RuntimeException unavailable) {
            cancel();
        }
    }

    // A fingerprint can beat the dismissal request. Android may report an error or no callback.
    private boolean finishIfUnlocked() {
        if (isFinishing() || !state.unlocked(request, AssistantVoice.unlocked(this), CallWindow.now())) return false;
        String id = request;
        request = null;
        finish();
        CallWindow.afterUnlock(id, getIntent().getStringExtra(CallWindow.CALL));
        return true;
    }

    private void cancel() {
        state.cancel(request);
        finish();
    }

    @Override protected void onDestroy() {
        unregisterReceiver(screen);
        state.cancel(request);
        super.onDestroy();
    }
}
