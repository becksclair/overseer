package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import android.app.SearchManager;
import android.content.Intent;
import android.provider.MediaStore;
import android.util.Xml;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.StringReader;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;

public class AndroidIntentCatalogTest {
    @Test
    public void searchWithTwoMatchingActivitiesTargetsTheSelectedApp() {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        String pkg = instrumentation.getContext().getPackageName();
        var choices = AndroidIntentCatalog.find(instrumentation.getTargetContext(), Map.of(pkg, "Test"), "search");
        var search = choices.stream().filter(candidate -> candidate.action().equals("search")).findFirst().orElseThrow();
        assertEquals(pkg, search.intent("hello", null, null).getComponent().getPackageName());
    }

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
    public void whatAnAppAcceptsIncludesItsOwnLinksFileTypesAndActions() throws Exception {
        String standard = "<category android:name='android.intent.category.DEFAULT'/>";
        String xml = "<manifest xmlns:android='http://schemas.android.com/apk/res/android'><application>"
            + "<activity><intent-filter><action android:name='android.intent.action.VIEW'/>" + standard
            + "<data android:scheme='music' android:host='playlist' android:pathPrefix='/mine'/>"
            + "<data android:mimeType='application/pdf'/></intent-filter>"
            + "<intent-filter><action android:name='example.TUNE'/></intent-filter></activity>"
            + "<activity android:permission='example.LOCKED'><intent-filter><action android:name='example.LOCKED'/>"
            + standard + "</intent-filter></activity>"
            + "<activity><intent-filter><action android:name='example.TIMER'/>" + standard
            + "</intent-filter></activity></application></manifest>";
        var parser = Xml.newPullParser();
        parser.setInput(new StringReader(xml));
        var accepted = AndroidIntentCatalog.accepted(parser, null, permission -> permission == null);
        assertEquals(List.of(
            new AndroidIntentCatalog.Accepted(Set.of("VIEW"), Set.of("music"), Set.of("playlist"),
                Set.of("/mine*"), Set.of("application/pdf")),
            new AndroidIntentCatalog.Accepted(Set.of("example.TIMER"), Set.of(), Set.of(), Set.of(), Set.of())
        ), accepted);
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
