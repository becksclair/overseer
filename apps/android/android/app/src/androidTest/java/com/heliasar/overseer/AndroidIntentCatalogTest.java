package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import android.app.SearchManager;
import android.content.Intent;
import android.provider.MediaStore;
import android.util.Xml;
import java.io.StringReader;
import java.util.Set;
import org.junit.Test;

public class AndroidIntentCatalogTest {
    @Test
    public void discoverableLinksRequireTheSameActivityFilterAndConcreteHostAndPath() throws Exception {
        String filter = """
            <intent-filter><action android:name="android.intent.action.VIEW"/>
              <category android:name="android.intent.category.BROWSABLE"/><data android:scheme="https"/>
              <data android:host="example.net" android:pathPrefix="/my-collection/tracks"/>
              <data android:host="example.org" android:path="/library"/>
              <data android:host="*.example.com" android:path="/invalid"/>
              <data android:host="example.net" android:path="/a/../b"/>
              <data android:host="example.net" android:pathPattern="/items/.*"/>
            </intent-filter>
            """;
        String xml = "<manifest xmlns:android='http://schemas.android.com/apk/res/android'><application>"
            + "<activity>" + filter + filter.replace("https", "http").replace("/library", "/http-only") + "</activity>"
            + "<activity android:exported='false'>" + filter.replace("/library", "/private") + "</activity>"
            + "<service>" + filter.replace("/library", "/service") + "</service></application></manifest>";
        var parser = Xml.newPullParser();
        parser.setInput(new StringReader(xml));
        assertEquals(Set.of("https://example.net/my-collection/tracks", "https://example.org/library"),
            AndroidIntentCatalog.advertisedLinks(parser));
    }

    @Test
    public void playbackUsesTypedSearchWithoutCarryingArgumentsAcrossRequests() {
        var candidate = new AndroidIntentCatalog.Candidate("example.player", "Player", "play_from_search", "",
            new Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).setPackage("example.player"));
        Intent track = candidate.intent("Song", "track", "Singer");
        assertEquals("Song", track.getStringExtra(MediaStore.EXTRA_MEDIA_TITLE));
        assertEquals("Singer", track.getStringExtra(MediaStore.EXTRA_MEDIA_ARTIST));
        assertEquals("Song Singer", track.getStringExtra(SearchManager.QUERY));
        Intent playlist = candidate.intent("Mix", "playlist", null);
        assertEquals(MediaStore.Audio.Playlists.ENTRY_CONTENT_TYPE, playlist.getStringExtra(MediaStore.EXTRA_MEDIA_FOCUS));
        assertEquals("Mix", playlist.getStringExtra(MediaStore.EXTRA_MEDIA_PLAYLIST));
        assertNull(playlist.getStringExtra(MediaStore.EXTRA_MEDIA_ARTIST));
        assertThrows(IllegalArgumentException.class, () -> candidate.intent("Mix", "playlist", "Singer"));
        assertThrows(IllegalArgumentException.class, () -> candidate.intent("Song", "unknown", null));
        var view = new AndroidIntentCatalog.Candidate("example.player", "Player", "view", "", new Intent(Intent.ACTION_VIEW));
        assertThrows(IllegalArgumentException.class, () -> view.intent("https://elsewhere", null, null));
    }
}
