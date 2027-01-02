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
import android.service.voice.VoiceInteractionSession;

final class OverseerVoiceInteractionSession extends VoiceInteractionSession {
    /** Long enough to read why there is no call. */
    private static final long LAST_WORDS_MS = 5_000;
    private final Handler main = new Handler(Looper.getMainLooper());
    private AssistantPanel content;
    private AssistantScenes scenes;
    private boolean showing;
    private String ticket;
    private AssistantScreenCapture capture;
    private int shows;
    private boolean closing;
    private long shownAt;

    OverseerVoiceInteractionSession(Context context) { super(context); }

    @Override public View onCreateContentView() {
        content = new AssistantPanel(getContext(), () -> {
            // A call never goes on without something to see. Hiding makes the window small.
            if (!CallWindow.isCallRunning()) finish();
            else setSmall(true);
        }, () -> {
            AssistantVoice.end();
            finish();
        });
        content.setOnOpen(() -> setSmall(false));
        renderPersona();
        return content;
    }

    private void setSmall(boolean small) {
        CallWindow.setSmall(small);
        content.setSmall(small);
    }

    void renderPersona() {
        if (content == null) return;
        var meta = AssistantScreenPlugin.state.metadata();
        content.clearScreen.setVisibility(meta == null ? View.GONE : View.VISIBLE);
        if (meta != null) {
            var time = android.text.format.DateFormat.getTimeFormat(getContext()).format(new java.util.Date(meta.capturedAt()));
            String source = meta.protectedWindow() ? "Android hid protected content" : meta.appName();
            content.clearScreen.setText(source + " · " + time + " · Clear shared screen");
            content.clearScreen.setOnClickListener(v -> AssistantScreenPlugin.clearCapture(meta.id()));
        }
        content.persona(CallPersona.load(getContext()), VoiceCallService.connectedAt(),
            AssistantVoice.isMuted());
    }

    /** Whether the owner can see the window, as far as Android says. */
    boolean isSeen() {
        return showing && content != null && content.isDrawn() && content.getWindowVisibility() == View.VISIBLE;
    }

    @Override public void onComputeInsets(Insets insets) {
        insets.touchableInsets = Insets.TOUCHABLE_INSETS_REGION;
        insets.contentInsets.setEmpty();
        insets.touchableRegion.setEmpty();
        View painted = content == null ? null : content.painted();
        if (painted == null || !painted.isShown()) return;
        int[] xy = new int[2];
        painted.getLocationInWindow(xy);
        insets.touchableRegion.set(xy[0], xy[1], xy[0] + painted.getWidth(), xy[1] + painted.getHeight());
    }

    @Override public void onShow(Bundle args, int flags) {
        boolean returns = args != null && args.getBoolean(CallWindow.RETURNS);
        boolean pressed = args != null && args.getBoolean(CallWindow.PRESSED);
        String unlock = args == null ? null : args.getString(AssistantUnlockActivity.REQUEST);
        if (unlock != null && !AssistantUnlockActivity.claim(getContext(), unlock)) {
            finish();
            return;
        }
        // Some buttons show a normal session even while the keyguard is up.
        boolean lockedPress = !returns && !pressed && unlock == null && !AssistantVoice.unlocked(getContext());
        if (lockedPress && AssistantUnlockActivity.prompt(getContext())) {
            finish();
            return;
        }
        // AssistState has no show ID. Never associate callbacks on a re-shown session with the new
        // gesture. A second press gets a session object of its own.
        if (!returns && !lockedPress && unlock == null && ticket != null && CallWindow.renew(this)) return;
        showing = true;
        closing = false;
        shows++;
        shownAt = CallWindow.now();
        dressWindow();
        CallWindow.shown(this);
        main.removeCallbacksAndMessages(null);
        content.watchDrawing();
        content.clearControls();
        // Whoever presses the button wants to see the call.
        if (!returns) CallWindow.setSmall(false);
        content.setSmall(CallWindow.isSmall());
        renderPersona();
        if (returns) {
            follow();
            return;
        }
        if (lockedPress) {
            status().accept(AssistantVoice.UNLOCK_FIRST);
            return;
        }
        String call = args == null ? null : args.getString(CallWindow.CALL);
        if (call != null && !call.equals(AssistantVoice.runningCall())) {
            callEnded();
            return;
        }

        int disabled = getUserDisabledShowContext();
        boolean text = ((flags & SHOW_WITH_ASSIST) != 0 || pressed)
            && (Build.VERSION.SDK_INT < 37 || pressed || (flags & SHOW_WITH_ASSIST_STRUCTURE_SCREEN_CONTENT) != 0);
        boolean picture = (flags & SHOW_WITH_SCREENSHOT) != 0 || pressed;
        boolean share = unlock == null && ticket == null && (text || picture)
            && AssistantScreenPlugin.mayCapture(getContext());
        ticket = AssistantScreenPlugin.begin(share);
        if (share) capture = new AssistantScreenCapture(ticket,
            text && (disabled & SHOW_WITH_ASSIST) == 0, picture && (disabled & SHOW_WITH_SCREENSHOT) == 0);
        AssistantVoice.start(getContext(), ticket, status());
    }

    /** Shows the call that runs. */
    void follow() {
        if (showing) AssistantVoice.watch(getContext(), status());
    }

    void makeSmall() {
        if (showing && !closing && content != null) content.setSmall(true);
    }

    /** Nothing runs any more. Whoever ended it may not know of this window. */
    void callEnded() {
        if (showing && !closing) status().accept(AssistantVoice.ENDED);
    }

    private void dressWindow() {
        if (getWindow() == null || getWindow().getWindow() == null) return;
        var window = getWindow().getWindow();
        window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        // The app below keeps Back, the keyboard and its own system bars while the call goes on.
        window.addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE);
    }

    private java.util.function.Consumer<String> status() {
        int show = shows;
        return message -> {
            if (!showing || show != shows || content == null) return;
            content.label.setText(message);
            boolean running = CallWindow.isCallRunning();
            AssistantVoice.Binding call = AssistantVoice.binding();
            content.end.setVisibility(running ? View.VISIBLE : View.GONE);
            renderPersona();
            if (AssistantVoice.LISTENING.equals(message) && call != null) {
                if (scenes == null || !scenes.isOf(call))
                    scenes = AssistantScenes.open(this, content, call, ticket == null ? "" : ticket);
            } else if (!running) {
                if (scenes != null) scenes.hidden();
                scenes = null;
                content.items.removeAllViews();
                content.setSmall(false);
                closing = true;
                main.postDelayed(this::finish, LAST_WORDS_MS);
            }
        };
    }

    @Override public void onHandleAssist(AssistState data) {
        if (capture == null || !capture.reading() || !data.isFocused()) return;
        try {
            if (!AssistantScreenPlugin.state.expectsCapture(ticket)
                    || !AssistantScreenPlugin.mayCapture(getContext())
                    || (getUserDisabledShowContext() & SHOW_WITH_ASSIST) != 0) return;
            var structure = data.getAssistStructure();
            var component = structure == null ? null : structure.getActivityComponent();
            if (component != null && getContext().getPackageName().equals(component.getPackageName())) {
                AssistantScreenPlugin.clearCapture(ticket);
                return;
            }
            if (structure == null) return;
            capture.protectedWindow = AssistantScreenCapture.blocked(structure);
            ArrayList<Rect> controls = new ArrayList<>();
            String value = AssistantScreenText.read(structure, data.getAssistContent(), controls);
            if (content != null && AssistantScreenPlugin.mayCapture(getContext())) {
                String invocation = ticket;
                content.avoid(controls, () -> showing && AssistantScreenPlugin.state.expectsCapture(invocation) && AssistantScreenPlugin.mayCapture(getContext())
                    && (getUserDisabledShowContext() & SHOW_WITH_ASSIST) == 0);
            }
            if (value != null) capture.text = value;
            if (component == null) return;
            String source = component.getPackageName();
            PackageManager packages = getContext().getPackageManager();
            try {
                var label = packages.getApplicationLabel(packages.getApplicationInfo(source, 0));
                if (label != null && label.length() > 0 && label.length() <= 128) source = label.toString();
            } catch (PackageManager.NameNotFoundException ignored) {
                // Android package visibility can hide the source's display label.
            }
            capture.source = source;
        } catch (RuntimeException malformedStructure) {
            // Assist data is optional. Never report exception details containing source app data.
        } finally {
            capture.read();
        }
    }

    @Override public void onHandleScreenshot(android.graphics.Bitmap screenshot) {
        if (capture == null) return;
        boolean allowed = AssistantScreenPlugin.mayCapture(getContext())
            && (getUserDisabledShowContext() & SHOW_WITH_SCREENSHOT) == 0;
        capture.picture(allowed ? screenshot : null);
    }

    @Override public void onHide() {
        showing = false;
        main.removeCallbacksAndMessages(null);
        if (scenes != null) scenes.hidden();
        scenes = null;
        if (content != null) {
            content.clearControls();
            content.items.removeAllViews();
        }
        super.onHide();
        CallWindow.hidden(this, CallWindow.now() - shownAt);
    }

    @Override public void onDestroy() {
        if (showing) onHide();
        content = null;
        super.onDestroy();
        CallWindow.destroyed(this);
    }
}
