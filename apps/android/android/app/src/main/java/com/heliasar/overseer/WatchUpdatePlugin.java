package com.heliasar.overseer;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.provider.Settings;
import android.view.WindowManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONException;

/** The watch page of the settings. */
@CapacitorPlugin(name = "WatchUpdate")
public final class WatchUpdatePlugin extends Plugin {
    private WatchUpdate update;

    @Override public void load() {
        update = WatchUpdate.of(getContext());
        update.listen(this::changed);
    }

    @Override protected void handleOnDestroy() {
        update.listen(() -> {});
    }

    private void changed() {
        JSObject state = state();
        getActivity().runOnUiThread(() -> {
            // A phone that goes to sleep would hold up the transfer.
            if (update.isBusy()) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            notifyListeners("changed", state);
        });
    }

    private JSObject state() {
        try {
            return JSObject.fromJSONObject(update.state());
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    /** Also asks the watch anew. What it says follows as a change. */
    @PluginMethod public void look(PluginCall call) {
        update.look();
        call.resolve(state());
    }

    @PluginMethod public void start(PluginCall call) {
        update.start();
        call.resolve();
    }

    @PluginMethod public void cancel(PluginCall call) {
        update.cancel();
        call.resolve();
    }

    @PluginMethod public void next(PluginCall call) {
        update.next();
        call.resolve();
    }

    @PluginMethod public void back(PluginCall call) {
        update.back();
        call.resolve();
    }

    @PluginMethod public void enterCode(PluginCall call) {
        update.enter(call.getString("code", ""));
        call.resolve();
    }

    /** Apps may not switch it on, only show where. The first of these that the phone has is the closest. */
    @PluginMethod public void openHotspotSettings(PluginCall call) {
        for (String screen : new String[] {
            "com.android.settings.WIFI_TETHER_SETTINGS", "android.settings.TETHER_SETTINGS",
            Settings.ACTION_WIRELESS_SETTINGS,
        }) {
            try {
                getActivity().startActivity(new Intent(screen));
                call.resolve();
                return;
            } catch (ActivityNotFoundException | SecurityException missing) {
                // The next one is a step further away.
            }
        }
        call.reject("Android has no hotspot settings here.");
    }
}
