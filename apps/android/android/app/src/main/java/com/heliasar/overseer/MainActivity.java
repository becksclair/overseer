package com.heliasar.overseer;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SecureCredentialPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onResume() {
        super.onResume();
        SecureCredentialPlugin.foregroundChanged(true);
    }

    @Override
    public void onPause() {
        SecureCredentialPlugin.foregroundChanged(false);
        super.onPause();
    }

    @Override
    public void onDestroy() {
        SecureCredentialPlugin.shutdownCurrent();
        super.onDestroy();
    }
}
