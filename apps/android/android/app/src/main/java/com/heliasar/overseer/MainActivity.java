package com.heliasar.overseer;

import android.Manifest;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import android.view.Window;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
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
        registerPlugin(SecureCredentialPlugin.class);
        registerPlugin(CallAudioPlugin.class);
        registerPlugin(NativeOpenAiMediaPlugin.class);
        super.onCreate(savedInstanceState);
        if (bridge != null) {
            ChatAssetClient.install(bridge);
            bridge.getWebView().setWebChromeClient(new ComposerChromeClient(bridge));
        }
        // Apply after Capacitor queues its initial system-bar appearance.
        getWindow().getDecorView().post(this::applySystemAppearance);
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
        // Android 15+ draws the WebView behind the transparent system bars.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            window.setStatusBarColor(getColor(R.color.overseer_header));
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) window.setNavigationBarColor(canvas);
        }
        // Capacitor retains the resolved icon style when the Activity handles uiMode in place.
        boolean light = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            != Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(light);
    }

    @Override
    public void onResume() {
        super.onResume();
        phoneActions.resumed = true;
        HandoffWorker.sync(this);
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
        phoneActions.stopped();
        if (phoneActions.permissionDialog) SecureCredentialPlugin.foregroundChanged(false);
        super.onStop();
    }

    @Override
    public void onDestroy() {
        phoneActions.destroy();
        super.onDestroy();
    }
}
