package com.heliasar.overseer;

import android.Manifest;
import android.animation.ValueAnimator;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.animation.DecelerateInterpolator;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.splashscreen.SplashScreenViewProvider;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    private static final long LAUNCH_SYSTEM_EXIT_FADE_MS = 160;
    private static final long LAUNCH_COVER_FADE_MS = 180;
    private boolean pageReady;
    private SplashScreenViewProvider activeSplashExit;
    private View launchFadeCover;
    private boolean creatingFromSavedState;
    private boolean deferredBackground;
    private final AssistantLaunchState assistantLaunch = new AssistantLaunchState();
    private String assistantTicket;
    private long acceptedScreenLaunchId;
    private volatile Intent pendingPhoneInboxAction;
    private final ActivityResultLauncher<Intent> screenAccess = registerForActivityResult(
        new ActivityResultContracts.StartActivityForResult(), result -> AssistantScreenPlugin.changed());
    private final ActivityResultLauncher<Intent> updateInstaller = registerForActivityResult(
        new ActivityResultContracts.StartActivityForResult(), result -> ReleaseUpdates.installerClosed(this));

    final PhoneActions phoneActions = new PhoneActions(this);
    private final ActivityResultLauncher<String[]> locationGrant = registerForActivityResult(
        new ActivityResultContracts.RequestMultiplePermissions(), result -> phoneActions.permissionResult());
    private final ActivityResultLauncher<String> activityRecognitionGrant = registerForActivityResult(
        new ActivityResultContracts.RequestPermission(), result -> phoneActions.motionPermissionResult());

    void requestPhoneLocation() {
        locationGrant.launch(new String[] {Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION});
    }

    void requestActivityRecognition() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            activityRecognitionGrant.launch(Manifest.permission.ACTIVITY_RECOGNITION);
        } else {
            phoneActions.motionPermissionResult();
        }
    }

    void openUpdateInstaller(Intent intent) { updateInstaller.launch(intent); }
    void requestScreenAccess(Intent intent) { screenAccess.launch(intent); }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen splash = SplashScreen.installSplashScreen(this);
        bridgeBuilder.addWebViewListener(new WebViewListener() {
            @Override
            public void onPageLoaded(WebView view) {
                if (pageReady) return;
                // A document that failed before starting the app still needs to surface its error.
                view.evaluateJavascript("document.documentElement.hasAttribute('data-launch-pending')", pending -> {
                    if (!"true".equals(pending)) firstScreenReady();
                });
            }
        });
        registerPlugin(SecureCredentialPlugin.class);
        registerPlugin(AssistantScreenPlugin.class);
        registerPlugin(CallAudioPlugin.class);
        registerPlugin(LiveCameraPlugin.class);
        registerPlugin(NativeOpenAiMediaPlugin.class);
        registerPlugin(PhoneLineControlPlugin.class);
        // BridgeActivity.load() dispatches getIntent() through onNewIntent() during super.onCreate().
        creatingFromSavedState = savedInstanceState != null;
        try {
            super.onCreate(savedInstanceState);
        } finally {
            creatingFromSavedState = false;
        }
        splash.setOnExitAnimationListener(provider -> {
            boolean animatorsEnabled =
                Build.VERSION.SDK_INT < Build.VERSION_CODES.O || ValueAnimator.areAnimatorsEnabled();
            if (pageReady || isFinishing() || isDestroyed() || !animatorsEnabled) {
                provider.remove();
                // Android 12 reapplies the activity theme immediately before/during remove().
                applySystemAppearance();
                return;
            }
            applySystemAppearance();
            activeSplashExit = provider;
            provider.getView().animate()
                .alpha(0f)
                .setDuration(LAUNCH_SYSTEM_EXIT_FADE_MS)
                .setInterpolator(new DecelerateInterpolator())
                .withLayer()
                .withEndAction(() -> finishSystemSplashExit(provider))
                .start();
        });
        if (bridge != null) {
            bridge.getWebView().setForeground(getDrawable(R.drawable.launch_window));
            ChatAssetClient.install(bridge, () -> finishLaunch(false));
            bridge.getWebView().setWebChromeClient(new ComposerChromeClient(bridge));
        }
        // Apply after Capacitor queues its initial system-bar appearance.
        getWindow().getDecorView().post(this::applySystemAppearance);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        String action = intent == null ? null : intent.getAction();
        boolean handoff = OverseerVoiceInteractionSession.HANDOFF.equals(action);
        boolean phoneInboxAction = PhoneInboxNotifications.ACTION_PHONE_INBOX.equals(action);
        boolean fromHistory = intent != null
            && (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        long now = SystemClock.elapsedRealtime();
        if (assistantTicket != null) AssistantScreenPlugin.clearCapture(assistantTicket);
        assistantTicket = null;
        acceptedScreenLaunchId = 0;
        if (phoneInboxAction) {
            // Never let the bridge, assistant launch state, or history retain an inbox token.
            Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            super.onNewIntent(launcher);
            setIntent(launcher);
            if (!fromHistory && !creatingFromSavedState) {
                pendingPhoneInboxAction = intent;
                SecureCredentialPlugin.phoneInboxActionPending();
            }
            return;
        }
        if (handoff && !fromHistory && !creatingFromSavedState) {
            String candidate = intent.getStringExtra(OverseerVoiceInteractionSession.TICKET);
            if (AssistantScreenPlugin.state.claimLaunch(candidate, now)) {
                assistantTicket = candidate;
                action = AssistantLaunchState.ACTION_ASSIST;
            }
        }
        if (Intent.ACTION_DIAL.equals(action) && !fromHistory && !creatingFromSavedState) {
            // Preserve the tel: dial target when holding ROLE_DIALER by routing to the native
            // manual dial/in-call confirmation UI (never silently discarding the phone number).
            PhoneLineCallController phoneLine = PhoneLineCallController.getInstance(getApplicationContext());
            boolean roleHeld = PhoneLineCallController.isDialerRoleHeld(getApplicationContext());
            String state = phoneLine.currentCallState().state();
            boolean callLive = phoneLine.isInCallServiceBound()
                && (PhoneLineCallState.STATE_RINGING.equals(state)
                    || PhoneLineCallState.STATE_DIALING.equals(state)
                    || PhoneLineCallState.STATE_ACTIVE.equals(state));
            if (callLive || roleHeld) {
                Intent dialUi = new Intent(this, PhoneLineInCallActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
                if (!callLive && roleHeld) {
                    android.net.Uri data = intent.getData();
                    String telNumber = (data != null && "tel".equalsIgnoreCase(data.getScheme()))
                        ? data.getSchemeSpecificPart()
                        : "";
                    dialUi.putExtra(PhoneLineInCallActivity.EXTRA_DIAL_NUMBER, telNumber != null ? telNumber.trim() : "");
                }
                startActivity(dialUi);
            }
            Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            super.onNewIntent(launcher);
            setIntent(launcher);
            return;
        }
        assistantLaunch.recordIntent(action, fromHistory, creatingFromSavedState, now);
        if (handoff || AssistantLaunchState.isAssistantAction(action)) {
            // Neither the bridge nor getIntent() should retain an assistant ticket or app extras.
            Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            super.onNewIntent(launcher);
            setIntent(launcher);
        } else {
            super.onNewIntent(intent);
        }
    }

    private boolean isUnlockedAndInteractive() {
        KeyguardManager keyguard = getSystemService(KeyguardManager.class);
        PowerManager power = getSystemService(PowerManager.class);
        return keyguard != null && !keyguard.isKeyguardLocked()
            && power != null && power.isInteractive();
    }

    private AssistantLaunchState.Preconditions assistantPreconditions(boolean requireLifecycleResumed) {
        boolean resumed = phoneActions.resumed
            && (!requireLifecycleResumed || getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED));
        boolean unlockedAndInteractive = isUnlockedAndInteractive();
        boolean enrolled = SecureCredentialPlugin.hasStoredEnrollment(this);
        boolean micGranted = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        boolean roleHeld = DefaultAssistantAccess.isAssistantRoleHeld(this);
        boolean installing = !BuildConfig.DEBUG && ReleaseUpdates.installInProgress(this);
        return new AssistantLaunchState.Preconditions(
            resumed, unlockedAndInteractive, unlockedAndInteractive, enrolled, micGranted, roleHeld, installing
        );
    }

    boolean hasPendingAssistantLaunch() {
        return assistantLaunch.isBusyForUpdates(SystemClock.elapsedRealtime());
    }

    AssistantLaunchState.Outcome consumeAssistantLaunch(Long expectedId) {
        long now = SystemClock.elapsedRealtime();
        var outcome = assistantLaunch.consume(expectedId, () -> assistantPreconditions(true), now);
        if (outcome.invoked() && assistantTicket != null) {
            if (outcome.autoStart() && AssistantScreenPlugin.state.accept(assistantTicket, now)) {
                acceptedScreenLaunchId = outcome.id();
                AssistantScreenPlugin.changed();
            } else {
                AssistantScreenPlugin.clearCapture(assistantTicket);
            }
        }
        return outcome;
    }

    String screenCaptureForLaunch(long outcomeId) {
        return outcomeId > 0 && outcomeId == acceptedScreenLaunchId ? assistantTicket : null;
    }

    JSObject consumePhoneInboxAction() {
        Intent intent = pendingPhoneInboxAction;
        if (intent == null) return null;
        if (!phoneActions.resumed
                || !getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)
                || isFinishing()
                || isDestroyed()) return null;
        pendingPhoneInboxAction = null;
        return PhoneInboxNotifications.consume(this, intent);
    }

    boolean hasPendingPhoneInboxAction() {
        return pendingPhoneInboxAction != null;
    }

    void clearPendingPhoneInboxAction() {
        pendingPhoneInboxAction = null;
    }

    void firstScreenReady() {
        if (pageReady || bridge == null) return;
        WebView view = bridge.getWebView();
        view.postVisualStateCallback(0, new WebView.VisualStateCallback() {
            @Override
            public void onComplete(long requestId) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && view.isHardwareAccelerated()) {
                    view.getViewTreeObserver().registerFrameCommitCallback(() -> finishLaunch(true));
                    view.invalidate();
                } else {
                    view.postOnAnimation(() -> finishLaunch(true));
                }
            }
        });
    }

    private void finishSystemSplashExit(SplashScreenViewProvider provider) {
        if (activeSplashExit != provider) return;
        activeSplashExit = null;
        provider.remove();
        applySystemAppearance();
    }

    private void cancelSystemSplashExit() {
        if (activeSplashExit == null) return;
        SplashScreenViewProvider provider = activeSplashExit;
        activeSplashExit = null;
        provider.getView().animate().cancel();
        provider.remove();
    }

    private void finishLaunch(boolean animate) {
        if (pageReady) return;
        pageReady = true;
        cancelSystemSplashExit();
        if (bridge != null) {
            WebView view = bridge.getWebView();
            Drawable cover = view.getForeground();
            view.setForeground(null);
            if (animate && cover != null && !isFinishing() && !isDestroyed()
                    && (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || ValueAnimator.areAnimatorsEnabled())
                    && view.getParent() instanceof ViewGroup parent) {
                View fadeCover = new View(this);
                fadeCover.setBackground(cover);
                fadeCover.setClickable(false);
                fadeCover.setFocusable(false);
                fadeCover.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
                fadeCover.setLayoutParams(new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                parent.addView(fadeCover);
                launchFadeCover = fadeCover;
                fadeCover.animate()
                    .alpha(0f)
                    .setDuration(LAUNCH_COVER_FADE_MS)
                    .setInterpolator(new DecelerateInterpolator())
                    .withLayer()
                    .withEndAction(() -> removeLaunchFadeCover(fadeCover))
                    .start();
            }
        }
        applySystemAppearance();
    }

    private void removeLaunchFadeCover(View cover) {
        if (cover.getParent() instanceof ViewGroup group) group.removeView(cover);
        if (launchFadeCover == cover) launchFadeCover = null;
    }

    @Override
    public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        applySystemAppearance();
    }

    private void applySystemAppearance() {
        int canvas = getColor(R.color.overseer_canvas);
        if (bridge != null) bridge.getWebView().setBackgroundColor(canvas);
        Window window = getWindow();
        int splashBg = getColor(R.color.overseer_splash_bg);
        int header = getColor(R.color.overseer_header);
        window.getDecorView().setBackgroundColor(pageReady ? canvas : splashBg);
        // Android 15+ draws the WebView behind the transparent system bars.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            int appNavigation = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? canvas : Color.BLACK;
            window.setStatusBarColor(pageReady ? header : splashBg);
            window.setNavigationBarColor(pageReady ? appNavigation : splashBg);
        }
        // Capacitor retains the resolved icon style when the Activity handles uiMode in place.
        boolean light = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            != Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(pageReady && light);
        bars.setAppearanceLightNavigationBars(pageReady && light);
        // Launch and configuration changes reset icon contrast to the OS theme.
        // The WebView owns the background on edge-to-edge devices.
        if (pageReady && bridge != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            bridge.triggerWindowJSEvent("overseer-system-bars-reset");
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        phoneActions.resumed = true;
        deferredBackground = false;
        AssistantLaunchState.Outcome outcome = assistantLaunch.validateForResume(
            () -> assistantPreconditions(false), SystemClock.elapsedRealtime());
        if (SecureCredentialPlugin.hasStoredEnrollment(this)) HandoffWorker.sync(this);
        SecureCredentialPlugin.foregroundChanged(true, outcome.autoStart(), outcome.autoStart() ? outcome.id() : 0L);
        phoneActions.resumeLocationIfReady();
        phoneActions.resumeMotionIfReady();
        if (!BuildConfig.DEBUG) {
            if (outcome.invoked()) ReleaseUpdates.resumeDeferred(this);
            else ReleaseUpdates.resume(this);
        }
    }

    @Override
    public void onPause() {
        if (!BuildConfig.DEBUG) ReleaseUpdates.pause(this);
        phoneActions.resumed = false;
        assistantLaunch.clear();
        if (assistantTicket != null && (acceptedScreenLaunchId == 0 || !isUnlockedAndInteractive())) {
            AssistantScreenPlugin.clearCapture(assistantTicket);
        }
        // Transient pauses (permission dialogs, warm assistant re-delivery) stay visible and never reach onStop.
        // Drop foreground immediately only when the screen turns off or locks; real backgrounding reaches onStop.
        if (isUnlockedAndInteractive()) {
            deferredBackground = true;
        } else {
            deferredBackground = false;
            LiveCameraPlugin.stopFromSystem("screen_locked");
            SecureCredentialPlugin.foregroundChanged(false);
        }
        super.onPause();
    }

    @Override
    public void onStop() {
        LiveCameraPlugin.stopFromSystem("backgrounded");
        phoneActions.stopped();
        assistantLaunch.clear();
        if (deferredBackground) {
            deferredBackground = false;
            SecureCredentialPlugin.foregroundChanged(false);
        }
        super.onStop();
    }

    @Override
    public void onDestroy() {
        LiveCameraPlugin.stopFromSystem("destroyed");
        pendingPhoneInboxAction = null;
        if (assistantTicket != null) AssistantScreenPlugin.clearCapture(assistantTicket);
        cancelSystemSplashExit();
        if (launchFadeCover != null) {
            launchFadeCover.animate().cancel();
            removeLaunchFadeCover(launchFadeCover);
        }
        phoneActions.destroy();
        super.onDestroy();
    }
}
