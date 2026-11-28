package com.heliasar.overseer;

import android.content.Intent;
import android.os.RemoteException;
import android.speech.RecognitionService;
import android.speech.SpeechRecognizer;

/** Required voice service metadata on API 31+. Never advertised as a dictation provider. */
public final class OverseerRecognitionService extends RecognitionService {
    @Override protected void onStartListening(Intent intent, Callback callback) {
        try {
            callback.error(SpeechRecognizer.ERROR_CLIENT);
        } catch (RemoteException ignored) {
            // Caller has gone away.
        }
    }

    @Override protected void onStopListening(Callback callback) {}
    @Override protected void onCancel(Callback callback) {}
}
