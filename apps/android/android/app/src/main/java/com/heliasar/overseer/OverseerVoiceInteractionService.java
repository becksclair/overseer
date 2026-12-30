package com.heliasar.overseer;

import android.content.SharedPreferences;
import android.service.voice.VoiceInteractionService;
import android.service.voice.VoiceInteractionSession;
import android.widget.Toast;

public final class OverseerVoiceInteractionService extends VoiceInteractionService
        implements SharedPreferences.OnSharedPreferenceChangeListener {
    @Override public void onReady() {
        super.onReady();
        AssistantScreenPlugin.preferences(this).registerOnSharedPreferenceChangeListener(this);
        updateDisabledContext();
        CallWindow.serviceReady(this);
    }

    @Override public void onSharedPreferenceChanged(SharedPreferences prefs, String key) {
        updateDisabledContext();
    }

    private void updateDisabledContext() {
        int flags = VoiceInteractionSession.SHOW_WITH_SCREENSHOT;
        if (!AssistantScreenPlugin.enabled(this)) flags |= VoiceInteractionSession.SHOW_WITH_ASSIST;
        setDisabledShowContext(flags);
    }

    @Override public void onLaunchVoiceAssistFromKeyguard() {
        if (!AssistantUnlockActivity.prompt(this))
            Toast.makeText(this, AssistantVoice.UNLOCK_FIRST, Toast.LENGTH_SHORT).show();
    }

    @Override public void onShutdown() {
        CallWindow.serviceGone(this);
        AssistantScreenPlugin.preferences(this).unregisterOnSharedPreferenceChangeListener(this);
        AssistantScreenPlugin.clearCapture(null);
        super.onShutdown();
    }
}
