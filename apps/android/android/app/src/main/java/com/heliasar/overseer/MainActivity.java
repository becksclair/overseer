package com.heliasar.overseer;

import android.content.Intent;
import android.os.Bundle;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private final ActivityResultLauncher<Intent> updateInstaller = registerForActivityResult(
        new ActivityResultContracts.StartActivityForResult(), result -> ReleaseUpdates.installerClosed(this));

    void openUpdateInstaller(Intent intent) { updateInstaller.launch(intent); }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SecureCredentialPlugin.class);
        registerPlugin(CallAudioPlugin.class);
        registerPlugin(NativeOpenAiMediaPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onResume() {
        super.onResume();
        SecureCredentialPlugin.foregroundChanged(true);
        if (!BuildConfig.DEBUG) ReleaseUpdates.resume(this);
    }

    @Override
    public void onPause() {
        if (!BuildConfig.DEBUG) ReleaseUpdates.pause(this);
        SecureCredentialPlugin.foregroundChanged(false);
        super.onPause();
    }
}
