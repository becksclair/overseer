package com.heliasar.overseer;

import android.Manifest;
import android.animation.ValueAnimator;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.drawable.Drawable;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.animation.DecelerateInterpolator;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.splashscreen.SplashScreenViewProvider;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.JSObject;
import java.util.function.Consumer;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    private static final long LAUNCH_SYSTEM_EXIT_FADE_MS = 160;
    private static final long LAUNCH_COVER_FADE_MS = 180;
    private boolean pageReady;
    boolean dictationHoldsUpdate;
    private SplashScreenViewProvider activeSplashExit;
    private View launchFadeCover;
    private boolean creatingFromSavedState;
    /** Android may stop an activity only after the one that replaces it is on the screen. */
    private static MainActivity shown;
    private boolean deferredBackground;
    private final AssistantLaunchState assistantLaunch = new AssistantLaunchState();
    private volatile Intent pendingPhoneInboxAction;
    private final ActivityResultLauncher<Intent> screenAccess = registerForActivityResult(
        new ActivityResultContracts.StartActivityForResult(), result -> AssistantScreenPlugin.changed());
    private final ActivityResultLauncher<Intent> updateInstaller = registerForActivityResult(
        new ActivityResultContracts.StartActivityForResult(), result -> ReleaseUpdates.installerClosed(this));

    final OnBackPressedCallback viewBack = new OnBackPressedCallback(false) {
        @Override public void handleOnBackPressed() {
            bridge.triggerWindowJSEvent("overseer-back");
        }
    };

    final PhoneActions phoneActions = new PhoneActions(this);
    private final ActivityResultLauncher<String[]> locationGrant = registerForActivityResult(
        new ActivityResultContracts.RequestMultiplePermissions(), result -> phoneActions.permissionResult());
    private final ActivityResultLauncher<String> backgroundLocationGrant = registerForActivityResult(
        new ActivityResultContracts.RequestPermission(), result -> phoneActions.permissionResult());
    private final ActivityResultLauncher<String> activityRecognitionGrant = registerForActivityResult(
        new ActivityResultContracts.RequestPermission(), result -> phoneActions.motionPermissionResult());

    private Consumer<Boolean> cameraAnswer;
    private final ActivityResultLauncher<String> cameraGrant = registerForActivityResult(
        new ActivityResultContracts.RequestPermission(), granted -> {
            Consumer<Boolean> answer = cameraAnswer;
            cameraAnswer = null;
            // Android tells it just before the app is in front again, where a camera does not open yet.
            if (answer != null) Foreground.whenResumed(getLifecycle(), () -> answer.accept(granted));
        });

    /** For a camera that the assistant turns on. The button in the app asks through its plugin. */
    void requestCamera(Consumer<Boolean> answer) {
        cameraAnswer = answer;
        cameraGrant.launch(Manifest.permission.CAMERA);
    }

    void requestPhoneLocation() {
        locationGrant.launch(new String[] {Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION});
    }

    void offerBackgroundLocation() {
        CharSequence option = getPackageManager().getBackgroundPermissionOptionLabel();
        new android.app.AlertDialog.Builder(this)
            .setTitle("Location when Overseer is closed")
            .setMessage("To let your assistant check your location when you ask or a task needs it, choose "
                + option + ". Otherwise it can use the last location your phone shared.")
            .setPositiveButton("Open settings", (dialog, which) ->
                backgroundLocationGrant.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
            .setNegativeButton("No thanks", (dialog, which) -> phoneActions.permissionResult())
            .setOnCancelListener(dialog -> phoneActions.permissionResult())
            .show();
    }

    void requestActivityRecognition() {
        activityRecognitionGrant.launch(Manifest.permission.ACTIVITY_RECOGNITION);
    }

    void openUpdateInstaller(Intent intent) { updateInstaller.launch(intent); }
    void requestScreenAccess(Intent intent) { screenAccess.launch(intent); }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen splash = SplashScreen.installSplashScreen(this);
        bridgeBuilder.addWebViewListener(new WebViewListener() {
            @Override
            public void onPageStarted(WebView view) {
                viewBack.setEnabled(false);
            }

            @Override
            public void onPageLoaded(WebView view) {
                if (pageReady) return;
                // A document that failed before starting the app still needs to surface its error.
                view.evaluateJavascript("document.documentElement.hasAttribute('data-launch-pending')", pending -> {
                    if (!"true".equals(pending)) firstScreenReady();
                });
            }
        });
        getOnBackPressedDispatcher().addCallback(this, viewBack);
        CallAudioPlugin.pageGoes(null);
        registerPlugin(SecureCredentialPlugin.class);
        registerPlugin(AssistantScreenPlugin.class);
        registerPlugin(CallAudioPlugin.class);
        registerPlugin(ChatMediaPlugin.class);
        registerPlugin(LiveCameraPlugin.class);
        registerPlugin(NativeOpenAiMediaPlugin.class);
        registerPlugin(PhoneLineControlPlugin.class);
        registerPlugin(WatchUpdatePlugin.class);
        // BridgeActivity.load() dispatches getIntent() through onNewIntent() during super.onCreate().
        creatingFromSavedState = savedInstanceState != null;
        try {
            super.onCreate(savedInstanceState);
        } finally {
            creatingFromSavedState = false;
        }
        splash.setOnExitAnimationListener(provider -> {
            if (pageReady || isFinishing() || isDestroyed() || !ValueAnimator.areAnimatorsEnabled()) {
                provider.remove();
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
        boolean phoneInboxAction = PhoneInboxNotifications.ACTION_PHONE_INBOX.equals(action);
        boolean fromHistory = intent != null
            && (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        long now = SystemClock.elapsedRealtime();
        if (phoneInboxAction) {
            // Never let the bridge, assistant launch state, or history retain an inbox token.
            Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            super.onNewIntent(launcher);
            setIntent(launcher);
            if (!fromHistory && !creatingFromSavedState) {
                pendingPhoneInboxAction = intent;
                PhoneInboxNotifications.opening(this, intent);
                SecureCredentialPlugin.phoneInboxActionPending();
            }
            return;
        }
        if (Intent.ACTION_DIAL.equals(action) && !fromHistory && !creatingFromSavedState) {
            // Preserve the tel: dial target when holding ROLE_DIALER by routing to the native
            // manual dial/in-call confirmation UI (never silently discarding the phone number).
            PhoneLineCallController phoneLine = PhoneLineCallController.getInstance(getApplicationContext());
            boolean roleHeld = PhoneLineCallController.isDialerRoleHeld(getApplicationContext());
            boolean callLive = phoneLine.hasBoundCall();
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
        if (AssistantLaunchState.isAssistantAction(action)) {
            // Keep assistant intent extras out of the bridge and getIntent().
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
        return assistantLaunch.consume(expectedId, () -> assistantPreconditions(true), SystemClock.elapsedRealtime());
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

    void clearPendingPhoneInboxAction() {
        pendingPhoneInboxAction = null;
    }

    void showUpdateStatus() {
        if (!pageReady || bridge == null) return;
        String status = getSharedPreferences("release-updates", 0).getString("status", "");
        JSObject data = new JSObject();
        data.put("status", status);
        data.put("ready", ReleaseUpdates.READY.equals(status));
        bridge.triggerWindowJSEvent("overseer-update", data.toString());
    }

    void firstScreenReady() {
        if (pageReady || bridge == null) return;
        WebView view = bridge.getWebView();
        view.postVisualStateCallback(0, new WebView.VisualStateCallback() {
            @Override
            public void onComplete(long requestId) {
                if (view.isHardwareAccelerated()) {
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
        if (!BuildConfig.DEBUG) showUpdateStatus();
        cancelSystemSplashExit();
        if (bridge != null) {
            WebView view = bridge.getWebView();
            Drawable cover = view.getForeground();
            view.setForeground(null);
            if (animate && cover != null && !isFinishing() && !isDestroyed()
                    && ValueAnimator.areAnimatorsEnabled()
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
        window.getDecorView().setBackgroundColor(pageReady ? canvas : splashBg);
        // The launch screen and the call field are dark in both system modes. The page switches the
        // icons when it shows a light surface behind them.
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(false);
        // Launch and configuration changes reset icon contrast.
        // The WebView owns the background on edge-to-edge devices.
        if (pageReady && bridge != null) {
            bridge.triggerWindowJSEvent("overseer-system-bars-reset");
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        shown = this;
        CallWindow.appShown(true);
    }

    @Override
    public void onResume() {
        super.onResume();
        phoneActions.resumed = true;
        PhoneApps.appInFront(true);
        deferredBackground = false;
        AssistantLaunchState.Outcome outcome = assistantLaunch.validateForResume(
            () -> assistantPreconditions(false), SystemClock.elapsedRealtime());
        if (SecureCredentialPlugin.hasStoredEnrollment(this)) {
            HandoffWorker.sync(this);
            CalendarChanges.sync(this);
            MessageStoreChanges.resumed(this);
            PhoneReading.syncLocation(this);
        }
        SecureCredentialPlugin.foregroundChanged(true, outcome.autoStart(), outcome.autoStart() ? outcome.id() : 0L);
        phoneActions.resumeLocationIfReady();
        phoneActions.resumeMotionIfReady();
        if (!BuildConfig.DEBUG) ReleaseUpdates.resume(this, outcome.invoked());
    }

    @Override
    public void onPause() {
        if (!BuildConfig.DEBUG) ReleaseUpdates.pause(this);
        phoneActions.resumed = false;
        PhoneApps.appInFront(false);
        assistantLaunch.clear();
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
        boolean hidesApp = shown == this;
        if (deferredBackground) {
            deferredBackground = false;
            if (hidesApp) SecureCredentialPlugin.foregroundChanged(false);
        }
        if (hidesApp) {
            shown = null;
            CallWindow.appShown(false);
        }
        super.onStop();
    }

    @Override
    public void onDestroy() {
        LiveCameraPlugin.stopFromSystem("destroyed");
        pendingPhoneInboxAction = null;
        cancelSystemSplashExit();
        if (launchFadeCover != null) {
            launchFadeCover.animate().cancel();
            removeLaunchFadeCover(launchFadeCover);
        }
        phoneActions.destroy();
        // Before the bridge takes the media and the connection down with it.
        CallAudioPlugin.pageGoes(this);
        super.onDestroy();
    }
}
