package com.heliasar.overseer;

import android.content.Context;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.service.voice.VoiceInteractionSession;

/**
 * Keeps a running call in view. The app shows it while it is in front, and the assistant's window does
 * everywhere else. Android closes that window on Back, Home and for its own dialogs, so it comes back.
 * If there is no window, the notification of the call comes up instead. Runs on the main looper.
 */
final class CallWindow {
    /** The arguments of a window that comes back by itself, and of one for a second press of the button. */
    static final String RETURNS = "com.heliasar.overseer.CALL_WINDOW_RETURNS";
    static final String PRESSED = "com.heliasar.overseer.ASSISTANT_PRESSED";
    /** The call that a second press was for. It must not start another one if that call ends meanwhile. */
    static final String CALL = "com.heliasar.overseer.CALL";

    private static final long DRAWN_WITHIN_MS = 1_500;
    private static final int MOST_LOSSES = 4;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Runnable CHECK = CallWindow::check;

    private static OverseerVoiceInteractionService service;
    private static OverseerVoiceInteractionSession window;
    /** The last window, shown or not. It can come back even while Android has not connected the service. */
    private static OverseerVoiceInteractionSession latest;
    private static boolean appShown;
    private static boolean small;
    private static int losses;

    private CallWindow() {}

    static void serviceReady(OverseerVoiceInteractionService ready) {
        service = ready;
        refresh();
    }

    static void serviceGone(OverseerVoiceInteractionService gone) {
        if (service == gone) service = null;
    }

    static void appShown(boolean shown) {
        appShown = shown;
        losses = 0;
        refresh();
    }

    static boolean isCallRunning() { return AssistantVoice.hasCall() || CallAudioPlugin.protectsVoice(); }

    /** The app is in front and its call view is up. While it only prepares that, the window stays. */
    private static boolean isInApp() {
        return appShown && CallAudioPlugin.protectsVoice() && !NativeOpenAiMediaPlugin.isPreparing();
    }

    /** Whether the window was made small. It stays that way until they open it or the call ends. */
    static boolean isSmall() { return small; }

    static void setSmall(boolean next) { small = next; }

    /** Another app opened for the owner. The call stays in view without covering it. */
    static void makeRoom() {
        if (!isCallRunning()) return;
        small = true;
        if (window != null) window.makeSmall();
    }

    static void shown(OverseerVoiceInteractionSession session) {
        window = latest = session;
        checkSoon();
    }

    private static void checkSoon() {
        MAIN.removeCallbacks(CHECK);
        MAIN.postDelayed(CHECK, DRAWN_WITHIN_MS);
    }

    static void hidden(OverseerVoiceInteractionSession session, long visibleForMs) {
        if (window != session) return;
        window = null;
        // Something that closes the window each time it opens would keep both busy without end.
        losses = visibleForMs < DRAWN_WITHIN_MS ? losses + 1 : 0;
        refresh();
    }

    static void destroyed(OverseerVoiceInteractionSession session) {
        if (latest != session) return;
        latest = null;
        refresh();
    }

    static void afterUnlock(String id, String call) {
        if (service == null) return;
        Bundle args = new Bundle();
        args.putString(AssistantUnlockActivity.REQUEST, id);
        args.putString(CALL, call);
        show(args, 0);
    }

    /** The window that a second press needs, since Android ties the text of the screen to a new one. */
    static boolean renew(OverseerVoiceInteractionSession session) {
        if (service == null) return false;
        window = latest = null;
        session.finish();
        Bundle args = new Bundle();
        args.putBoolean(PRESSED, true);
        args.putString(CALL, AssistantVoice.runningCall());
        return show(args, VoiceInteractionSession.SHOW_WITH_ASSIST | VoiceInteractionSession.SHOW_WITH_SCREENSHOT);
    }

    /** The app's connection to the call is there again. */
    static void connected() {
        MAIN.post(() -> { if (window != null) window.follow(); });
    }

    static void screenChanged() {
        if (window != null) window.renderPersona();
    }

    static void refresh() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            MAIN.post(CallWindow::refresh);
            return;
        }
        if (window != null) window.renderPersona();
        if (!isCallRunning()) {
            small = false;
            losses = 0;
            if (window != null) window.callEnded();
            return;
        }
        if (isInApp()) {
            VoiceCallService.alert(false);
            if (window != null) window.hide();
            return;
        }
        if (window != null || !isUnlocked()) return;
        if ((latest == null && service == null) || losses >= MOST_LOSSES) {
            VoiceCallService.alert(true);
            return;
        }
        Bundle args = new Bundle();
        args.putBoolean(RETURNS, true);
        show(args, 0);
    }

    private static boolean show(Bundle args, int flags) {
        try {
            if (latest != null) latest.show(args, flags);
            else service.showSession(args, flags);
            checkSoon();
            return true;
        } catch (RuntimeException refused) {
            VoiceCallService.alert(true);
            return false;
        }
    }

    /** The window was asked for. Nobody says whether the owner sees it, so look. */
    private static void check() {
        if (!isCallRunning()) return;
        if (isInApp()) {
            // The button was pressed there. The window answers, and then leaves the call view free.
            refresh();
            return;
        }
        boolean isSeen = window != null && window.isSeen();
        if (isSeen) losses = 0;
        VoiceCallService.alert(!isSeen && isUnlocked());
    }

    private static boolean isUnlocked() {
        Context context = VoiceCallService.running();
        return context != null && AssistantVoice.unlocked(context);
    }

    static long now() { return SystemClock.elapsedRealtime(); }
}
