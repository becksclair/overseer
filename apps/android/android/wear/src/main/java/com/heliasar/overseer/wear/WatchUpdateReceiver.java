package com.heliasar.overseer.wear;

import android.os.PowerManager;
import android.util.Log;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.ChannelClient;
import com.google.android.gms.wearable.Wearable;
import com.google.android.gms.wearable.WearableListenerService;
import java.io.InputStream;
import java.util.concurrent.TimeUnit;

/** Takes a new version from the phone. On its own, so that the phone can ask meanwhile how it goes. */
public final class WatchUpdateReceiver extends WearableListenerService {
    /** This runs on the service's own thread. The service stays bound until it returns. */
    @Override public void onChannelOpened(ChannelClient.Channel channel) {
        if (!channel.getPath().startsWith(WearProtocol.UPDATE)) return;
        String[] update = channel.getPath().substring(WearProtocol.UPDATE.length()).split("/");
        String attempt = update[1];
        WatchInstaller.begin(this, attempt);
        ChannelClient channels = Wearable.getChannelClient(this);
        PowerManager.WakeLock awake = getSystemService(PowerManager.class)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "overseer:update");
        awake.acquire(TimeUnit.MINUTES.toMillis(20));
        try (InputStream apk = Tasks.await(channels.getInputStream(channel))) {
            WatchInstaller.install(this, attempt, apk, Long.parseLong(update[0]));
        } catch (Exception failure) {
            Log.w("OverseerWear", "Could not take the update", failure);
            WatchInstaller.failed(this, attempt, failure);
        } finally {
            channels.close(channel);
            awake.release();
        }
    }
}
