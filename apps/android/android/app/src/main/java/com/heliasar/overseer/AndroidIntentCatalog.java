package com.heliasar.overseer;

import android.app.SearchManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.res.XmlResourceParser;
import android.net.Uri;
import android.provider.MediaStore;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.xmlpull.v1.XmlPullParser;
import org.xmlpull.v1.XmlPullParserException;

/** Discovers public, package-scoped operations for a named launcher-visible app. */
final class AndroidIntentCatalog {
    private static final String ANDROID = "http://schemas.android.com/apk/res/android";
    private static final int MAX_RESULTS = 32;

    record Candidate(String app, String label, String action, String description, Intent template) {
        Intent intent(String query, String mediaType, String artist) {
            Intent intent = new Intent(template);
            if (!action.equals("play_from_search") && (mediaType != null || artist != null))
                throw new IllegalArgumentException("Media arguments require media playback.");
            if (action.equals("search"))
                return intent.putExtra(SearchManager.QUERY, required(query));
            if (!action.equals("play_from_search")) {
                if (query != null) throw new IllegalArgumentException("This action takes no query.");
                return intent;
            }
            String title = required(query);
            if (artist != null && !"track".equals(mediaType))
                throw new IllegalArgumentException("An artist can qualify a track only.");
            String focus;
            if (mediaType == null)
                return intent.putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
                    .putExtra(SearchManager.QUERY, title);
            switch (mediaType) {
                case "artist" -> {
                    focus = MediaStore.Audio.Artists.ENTRY_CONTENT_TYPE;
                    intent.putExtra(MediaStore.EXTRA_MEDIA_ARTIST, title);
                }
                case "track" -> {
                    focus = "vnd.android.cursor.item/audio";
                    intent.putExtra(MediaStore.EXTRA_MEDIA_TITLE, title);
                    if (artist != null) {
                        String performer = required(artist);
                        intent.putExtra(MediaStore.EXTRA_MEDIA_ARTIST, performer);
                        title += " " + performer;
                    }
                }
                case "playlist" -> {
                    focus = MediaStore.Audio.Playlists.ENTRY_CONTENT_TYPE;
                    intent.putExtra(MediaStore.EXTRA_MEDIA_PLAYLIST, title);
                }
                default -> throw new IllegalArgumentException("Unsupported media type.");
            }
            return intent.putExtra(MediaStore.EXTRA_MEDIA_FOCUS, focus).putExtra(SearchManager.QUERY, title);
        }
    }

    private static String required(String value) {
        if (value == null || value.trim().isEmpty() || value.length() > 200)
            throw new IllegalArgumentException("Expected text of at most 200 characters.");
        return value.trim();
    }

    static List<Candidate> find(Context context, String app, String query) {
        String requested = required(app);
        Set<String> terms = words(query == null ? "" : required(query));
        PackageManager pm = context.getPackageManager();
        var candidates = new ArrayList<Candidate>();
        var seen = new LinkedHashSet<String>();
        Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        for (ResolveInfo entry : pm.queryIntentActivities(launcher, 0)) {
            ApplicationInfo info = entry.activityInfo.applicationInfo;
            String pkg = info.packageName;
            String label = info.loadLabel(pm).toString();
            if ((!pkg.equalsIgnoreCase(requested) && !label.equalsIgnoreCase(requested)
                    && !entry.loadLabel(pm).toString().equalsIgnoreCase(requested)) || !seen.add(pkg)
                    || pkg.length() > 200) continue;
            if (label.isBlank()) label = pkg;
            if (label.length() > 200) label = label.substring(0, 200);
            Intent main = pm.getLaunchIntentForPackage(pkg);
            if (main != null) candidates.add(new Candidate(pkg, label, "launch", "Open the app.", main.setPackage(pkg)));
            candidates.add(new Candidate(pkg, label, "play_from_search", "Request playback by artist, track or playlist.",
                new Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).setPackage(pkg)));
            candidates.add(new Candidate(pkg, label, "search", "Search the app by text.",
                new Intent(Intent.ACTION_SEARCH).setPackage(pkg)));
            for (String link : manifestLinks(pm, info)) {
                Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(link)).addCategory(Intent.CATEGORY_BROWSABLE)
                    .setPackage(pkg);
                candidates.add(new Candidate(pkg, label, "view", "Open " + link, view));
            }
        }
        candidates.sort(Comparator.comparingInt((Candidate c) -> relevance(c, terms)).reversed());
        var supported = new ArrayList<Candidate>();
        for (Candidate candidate : candidates) {
            Intent template = candidate.template();
            for (ResolveInfo match : pm.queryIntentActivities(template, PackageManager.MATCH_DEFAULT_ONLY)) {
                ActivityInfo target = match.activityInfo;
                if (!target.exported || !candidate.app().equals(target.packageName) || (target.permission != null
                        && context.checkSelfPermission(target.permission) != PackageManager.PERMISSION_GRANTED)) continue;
                template.setClassName(target.packageName, target.name);
                supported.add(candidate);
                break;
            }
            if (supported.size() == MAX_RESULTS) break;
        }
        return supported;
    }

    private static Set<String> words(String text) {
        return new LinkedHashSet<>(Arrays.asList(text.toLowerCase(Locale.ROOT).split("[^\\p{L}\\p{N}]+")));
    }

    private static int relevance(Candidate candidate, Set<String> terms) {
        String path = candidate.template().getData() == null ? null : candidate.template().getData().getPath();
        Set<String> words = words(path == null ? candidate.action() + " " + candidate.description() : path);
        int score = 0;
        for (String term : terms) {
            if (!term.isEmpty() && (words.contains(term) || words.contains(term + "s"))) score++;
        }
        return score;
    }

    private static Set<String> manifestLinks(PackageManager pm, ApplicationInfo info) {
        // The last configuration split can shadow the base AndroidManifest.xml in the asset search path.
        ApplicationInfo base = new ApplicationInfo(info);
        base.splitSourceDirs = null;
        base.splitPublicSourceDirs = null;
        try (XmlResourceParser xml = pm.getResourcesForApplication(base).getAssets()
                .openXmlResourceParser("AndroidManifest.xml")) {
            return advertisedLinks(xml);
        } catch (IOException | XmlPullParserException | PackageManager.NameNotFoundException | SecurityException ignored) {
            // A removed or unreadable package can still have supplied independently resolvable actions.
            return Set.of();
        }
    }

    static Set<String> advertisedLinks(XmlPullParser xml) throws IOException, XmlPullParserException {
        var links = new LinkedHashSet<String>();
        int activityDepth = -1;
        for (int event; (event = xml.next()) != XmlPullParser.END_DOCUMENT;) {
            int depth = xml.getDepth();
            if (event == XmlPullParser.START_TAG) {
                String name = xml.getName();
                if ((name.equals("activity") || name.equals("activity-alias")) &&
                        !"false".equals(xml.getAttributeValue(ANDROID, "exported")) &&
                        !"false".equals(xml.getAttributeValue(ANDROID, "enabled"))) activityDepth = depth;
                if (activityDepth >= 0 && depth == activityDepth + 1 && name.equals("intent-filter"))
                    readFilter(xml, links);
            } else if (event == XmlPullParser.END_TAG && depth == activityDepth) {
                activityDepth = -1;
            }
        }
        return links;
    }

    private static void readFilter(XmlPullParser xml, Set<String> links) throws IOException, XmlPullParserException {
        boolean view = false, browsable = false, https = false;
        var hosts = new LinkedHashSet<String>();
        var paths = new LinkedHashMap<String, Set<String>>();
        int depth = xml.getDepth();
        for (int event; (event = xml.next()) != XmlResourceParser.END_DOCUMENT;) {
            if (event == XmlResourceParser.END_TAG && xml.getDepth() == depth) break;
            if (event != XmlResourceParser.START_TAG || xml.getDepth() != depth + 1) continue;
            String name = xml.getAttributeValue(ANDROID, "name");
            switch (xml.getName()) {
                case "action" -> view |= Intent.ACTION_VIEW.equals(name);
                case "category" -> browsable |= Intent.CATEGORY_BROWSABLE.equals(name);
                case "data" -> {
                    https |= "https".equals(xml.getAttributeValue(ANDROID, "scheme"));
                    String host = xml.getAttributeValue(ANDROID, "host");
                    if (host != null && !host.matches("[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*")) continue;
                    if (xml.getAttributeValue(ANDROID, "port") != null) continue;
                    if (host != null) hosts.add(host);
                    String path = xml.getAttributeValue(ANDROID, "path");
                    if (path == null) path = xml.getAttributeValue(ANDROID, "pathPrefix");
                    if (literalPath(path)) paths.computeIfAbsent(host, unused -> new LinkedHashSet<>()).add(path);
                }
            }
        }
        if (!view || !browsable || !https) return;
        for (var entry : paths.entrySet()) {
            for (String host : entry.getKey() == null ? hosts : List.of(entry.getKey())) {
                for (String path : entry.getValue()) {
                    String link = "https://" + host + path;
                    if (link.length() <= 315) links.add(link);
                }
            }
        }
    }

    private static boolean literalPath(String path) {
        if (path == null || !path.matches("/[a-zA-Z0-9_~./-]+") || path.contains("//")) return false;
        for (String segment : path.split("/"))
            if (segment.equals(".") || segment.equals("..")) return false;
        return true;
    }
}
