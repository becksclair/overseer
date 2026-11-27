package com.heliasar.overseer;

import android.Manifest;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.Window;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    private boolean pageReady;
    private final ActivityResultLauncher<Intent> updateInstaller = registerForActivityResult(
        new ActivityResultContracts.StartActivityForResult(), result -> ReleaseUpdates.installerClosed(this));

    final PhoneActions phoneActions = new PhoneActions(this);
    private final ActivityResultLauncher<String[]> locationGrant = registerForActivityResult(
        new ActivityResultContracts.RequestMultiplePermissions(), result -> phoneActions.permissionResult());

    void requestPhoneLocation() {
        locationGrant.launch(new String[] {Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION});
    }

    void openUpdateInstaller(Intent intent) { updateInstaller.launch(intent); }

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

            @Override
            public void onReceivedError(WebView view) {
                finishLaunch();
            }
        });
        registerPlugin(SecureCredentialPlugin.class);
        registerPlugin(CallAudioPlugin.class);
        registerPlugin(NativeOpenAiMediaPlugin.class);
        super.onCreate(savedInstanceState);
        splash.setOnExitAnimationListener(provider -> {
            provider.remove();
            // Android 12 reapplies the activity theme immediately before this callback.
            applySystemAppearance();
        });
        if (bridge != null) {
            bridge.getWebView().setForeground(getDrawable(R.drawable.launch_window));
            ChatAssetClient.install(bridge);
            bridge.getWebView().setWebChromeClient(new ComposerChromeClient(bridge));
        }
        // Apply after Capacitor queues its initial system-bar appearance.
        getWindow().getDecorView().post(this::applySystemAppearance);
    }

    void firstScreenReady() {
        if (pageReady || bridge == null) return;
        WebView view = bridge.getWebView();
        view.postVisualStateCallback(0, new WebView.VisualStateCallback() {
            @Override
            public void onComplete(long requestId) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && view.isHardwareAccelerated()) {
                    view.getViewTreeObserver().registerFrameCommitCallback(MainActivity.this::finishLaunch);
                    view.invalidate();
                } else {
                    view.postOnAnimation(MainActivity.this::finishLaunch);
                }
            }
        });
    }

    private void finishLaunch() {
        if (pageReady) return;
        pageReady = true;
        if (bridge != null) bridge.getWebView().setForeground(null);
        applySystemAppearance();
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
        int plum = getColor(R.color.overseer_header);
        window.getDecorView().setBackgroundColor(pageReady ? canvas : plum);
        // Android 15+ draws the WebView behind the transparent system bars.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            int appNavigation = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? canvas : Color.BLACK;
            window.setStatusBarColor(plum);
            window.setNavigationBarColor(pageReady ? appNavigation : plum);
        }
        // Capacitor retains the resolved icon style when the Activity handles uiMode in place.
        boolean light = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            != Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(pageReady && light);
    }

    @Override
    public void onResume() {
        super.onResume();
        phoneActions.resumed = true;
        if (SecureCredentialPlugin.hasStoredEnrollment(this)) HandoffWorker.sync(this);
        SecureCredentialPlugin.foregroundChanged(true);
        phoneActions.resumeLocationIfReady();
        if (!BuildConfig.DEBUG) ReleaseUpdates.resume(this);
    }

    @Override
    public void onPause() {
        if (!BuildConfig.DEBUG) ReleaseUpdates.pause(this);
        phoneActions.resumed = false;
        // The permission sheet temporarily pauses the Activity. A real background transition still reaches onStop.
        if (!phoneActions.permissionDialog) SecureCredentialPlugin.foregroundChanged(false);
        super.onPause();
    }

    @Override
    public void onStop() {
        if (phoneActions.permissionDialog) SecureCredentialPlugin.foregroundChanged(false);
        super.onStop();
    }

    @Override
    public void onDestroy() {
        phoneActions.destroy();
        super.onDestroy();
    }
}
