package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.app.SearchManager;
import android.content.Context;
import android.content.Intent;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

public class MusicPlaybackAccessTest {
    @Test
    public void sendsTheSelectedSearchToTheMatchingCapablePlayerOnly() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String player = context.getPackageName();
        var request = new AndroidIntentCatalog.Candidate(player, "Player", "play_from_search", "",
            new Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).setPackage(player)).intent("Song", "track", "Singer");
        var session = new MediaSession(context, "overseer-playback-test");
        var queryReceived = new CompletableFuture<String>();
        var extrasReceived = new CompletableFuture<Bundle>();
        try {
            session.setCallback(new MediaSession.Callback() {
                @Override public void onPlayFromSearch(String query, Bundle extras) {
                    queryReceived.complete(query);
                    extrasReceived.complete(extras);
                }
            }, new Handler(Looper.getMainLooper()));
            session.setActive(true);
            var controllers = List.of(session.getController());
            session.setPlaybackState(new PlaybackState.Builder().setActions(PlaybackState.ACTION_PLAY).build());
            assertFalse(MusicPlaybackAccess.sendToPlayer(request, controllers));
            session.setPlaybackState(new PlaybackState.Builder().setActions(PlaybackState.ACTION_PLAY_FROM_SEARCH).build());
            assertFalse(MusicPlaybackAccess.sendToPlayer(new Intent(request).setPackage("other.player"), controllers));
            assertFalse(MusicPlaybackAccess.sendToPlayer(new Intent(request).setAction(Intent.ACTION_SEARCH), controllers));
            assertTrue(MusicPlaybackAccess.sendToPlayer(request, controllers));
            assertEquals("Song Singer", queryReceived.get(5, TimeUnit.SECONDS));
            Bundle extras = extrasReceived.get(5, TimeUnit.SECONDS);
            assertEquals("Song Singer", extras.getString(SearchManager.QUERY));
            assertEquals("vnd.android.cursor.item/audio", extras.getString(MediaStore.EXTRA_MEDIA_FOCUS));
            assertEquals("Song", extras.getString(MediaStore.EXTRA_MEDIA_TITLE));
            assertEquals("Singer", extras.getString(MediaStore.EXTRA_MEDIA_ARTIST));
        } finally {
            session.release();
        }
    }
}
