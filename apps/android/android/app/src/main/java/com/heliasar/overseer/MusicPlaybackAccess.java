package com.heliasar.overseer;

import android.app.Activity;
import android.app.NotificationManager;
import android.app.SearchManager;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import android.os.Build;
import android.provider.MediaStore;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import androidx.core.app.NotificationManagerCompat;
import java.util.List;

/** Identifies the user-granted listener to Android’s media session manager. */
public final class MusicPlaybackAccess extends NotificationListenerService {
    private static ComponentName component(Context context) {
        return new ComponentName(context, MusicPlaybackAccess.class);
    }

    static boolean enabled(Context context) {
        if (Build.VERSION.SDK_INT >= 27) {
            return context.getSystemService(NotificationManager.class)
                .isNotificationListenerAccessGranted(component(context));
        }
        return NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.getPackageName());
    }

    static boolean openSettings(Activity activity) {
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                activity.startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
                    .putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, component(activity).flattenToString()));
                return true;
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // Some devices expose only the list of notification listeners.
            }
        }
        try {
            activity.startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS));
            return true;
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            return false;
        }
    }

    static boolean playFromSearch(Context context, Intent destination) {
        if (!enabled(context)) return false;
        try {
            var sessions = context.getSystemService(MediaSessionManager.class);
            return sendToPlayer(destination, sessions.getActiveSessions(component(context)));
        } catch (SecurityException revoked) {
            return false;
        }
    }

    static boolean sendToPlayer(Intent destination, List<MediaController> sessions) {
        String player = destination.getPackage();
        String query = destination.getStringExtra(SearchManager.QUERY);
        if (player == null || !MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH.equals(destination.getAction())
                || query == null || query.isBlank()) return false;
        for (var controller : sessions) {
            if (!player.equals(controller.getPackageName())) continue;
            PlaybackState state = controller.getPlaybackState();
            if (state == null || (state.getActions() & PlaybackState.ACTION_PLAY_FROM_SEARCH) == 0) continue;
            controller.getTransportControls().playFromSearch(query, destination.getExtras());
            return true;
        }
        return false;
    }
}
