package com.heliasar.overseer.wear;

import android.provider.Settings;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.WearableListenerService;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/** Tells the phone which version this is and how an update is going. */
public final class WatchUpdateListener extends WearableListenerService {
    @Override public Task<byte[]> onRequest(String node, String path, byte[] data) {
        try {
            JSONObject reply;
            if (WearProtocol.WATCH.equals(path)) {
                reply = new JSONObject()
                    .put("versionCode", BuildConfig.VERSION_CODE)
                    .put("versionName", BuildConfig.VERSION_NAME)
                    .put("canInstall", getPackageManager().canRequestPackageInstalls())
                    .put("update", WatchInstaller.state(this));
            } else if (WearProtocol.DEBUGGING.equals(path)) {
                reply = new JSONObject().put("on", turnOnDebugging());
            } else if (WearProtocol.STOP_UPDATE.equals(path)) {
                WatchInstaller.stop(new String(data, StandardCharsets.UTF_8));
                reply = new JSONObject();
            } else {
                return null;
            }
            return Tasks.forResult(reply.toString().getBytes(StandardCharsets.UTF_8));
        } catch (JSONException impossible) {
            return Tasks.forException(impossible);
        }
    }

    /** Works once the phone has granted this over wireless debugging before. */
    private boolean turnOnDebugging() {
        try {
            return Settings.Global.putInt(getContentResolver(), "adb_wifi_enabled", 1);
        } catch (SecurityException notGranted) {
            return false;
        }
    }
}
