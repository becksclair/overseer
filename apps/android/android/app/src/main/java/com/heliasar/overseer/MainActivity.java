package com.heliasar.overseer;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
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
