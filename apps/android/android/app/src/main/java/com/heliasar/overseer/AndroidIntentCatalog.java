package com.heliasar.overseer;

import android.app.SearchManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.res.Resources;
import android.content.res.XmlResourceParser;
import android.net.Uri;
import android.provider.MediaStore;
import com.getcapacitor.JSObject;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;
import org.json.JSONArray;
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

    private static List<ResolveInfo> launchers(PackageManager pm) {
        return pm.queryIntentActivities(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0);
    }

    private static String label(PackageManager pm, ApplicationInfo app) {
        String label = app.loadLabel(pm).toString();
        if (label.isBlank()) return app.packageName;
        return label.length() > 200 ? label.substring(0, 200) : label;
    }

    /** The labels of the apps that go by this name, by package. */
    static Map<String, String> named(PackageManager pm, String name) {
        var named = new LinkedHashMap<String, String>();
        for (ResolveInfo entry : launchers(pm)) {
            ApplicationInfo info = entry.activityInfo.applicationInfo;
            String label = label(pm, info);
            if (info.packageName.equalsIgnoreCase(name) || label.equalsIgnoreCase(name)
                    || entry.loadLabel(pm).toString().equalsIgnoreCase(name)) named.put(info.packageName, label);
        }
        return named;
    }

    /** People say "Google Drive" where the app calls itself "Drive". */
    static AndroidRequest.Untaken unknown(PackageManager pm, String name) {
        Set<String> wanted = words(name);
        var similar = new LinkedHashMap<String, String>();
        for (ResolveInfo entry : launchers(pm)) {
            ApplicationInfo info = entry.activityInfo.applicationInfo;
            String label = label(pm, info);
            if (!Collections.disjoint(wanted, words(label))) similar.put(info.packageName, label);
        }
        return new AndroidRequest.Untaken("No app on this phone has that name.", similar);
    }

    static List<Candidate> find(Context context, Map<String, String> apps, String query) {
        Set<String> terms = words(query == null ? "" : required(query));
        PackageManager pm = context.getPackageManager();
        var candidates = new ArrayList<Candidate>();
        for (var app : apps.entrySet()) {
            String pkg = app.getKey(), label = app.getValue();
            Intent main = pm.getLaunchIntentForPackage(pkg);
            if (main != null) candidates.add(new Candidate(pkg, label, "launch", "Open the app.", main.setPackage(pkg)));
            candidates.add(new Candidate(pkg, label, "play_from_search", "Request playback by artist, track or playlist.",
                new Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).setPackage(pkg)));
            candidates.add(new Candidate(pkg, label, "search", "Search the app by text.",
                new Intent(Intent.ACTION_SEARCH).setPackage(pkg)));
            for (String link : manifestLinks(pm, pkg)) {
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
        return matching(words(path == null ? candidate.action() + " " + candidate.description() : path), terms);
    }

    private static int matching(Set<String> words, Set<String> terms) {
        int score = 0;
        for (String term : terms) {
            if (!term.isEmpty() && (words.contains(term) || words.contains(term + "s"))) score++;
        }
        return score;
    }

    /** Something that is read from the manifest of an app, or `otherwise` if it cannot be read. */
    private interface Reader<T> {
        T read(XmlResourceParser xml, Resources resources) throws IOException, XmlPullParserException;
    }

    private static <T> T manifest(PackageManager pm, String pkg, T otherwise, Reader<T> reader) {
        try {
            // The last configuration split can shadow the base AndroidManifest.xml in the asset search path.
            ApplicationInfo base = new ApplicationInfo(pm.getApplicationInfo(pkg, 0));
            base.splitSourceDirs = null;
            base.splitPublicSourceDirs = null;
            Resources resources = pm.getResourcesForApplication(base);
            try (XmlResourceParser xml = resources.getAssets().openXmlResourceParser("AndroidManifest.xml")) {
                return reader.read(xml, resources);
            }
        } catch (IOException | XmlPullParserException | PackageManager.NameNotFoundException | SecurityException ignored) {
            // A removed or unreadable package can still have supplied independently resolvable actions.
            return otherwise;
        }
    }

    private static Set<String> manifestLinks(PackageManager pm, String pkg) {
        return manifest(pm, pkg, Set.of(), (xml, resources) -> advertisedLinks(xml));
    }

    /**
     * What an app takes from others, as its manifest puts it: each action goes with any of the schemes,
     * hosts, paths and types beside it. A path that ends in `*` stands for all that begin with it.
     */
    record Accepted(Set<String> actions, Set<String> schemes, Set<String> hosts, Set<String> paths, Set<String> types) {
        Accepted() {
            this(new LinkedHashSet<>(), new LinkedHashSet<>(), new LinkedHashSet<>(), new LinkedHashSet<>(), new LinkedHashSet<>());
        }

        JSObject json() {
            JSObject json = new JSObject().put("actions", new JSONArray(actions));
            if (!schemes.isEmpty()) json.put("schemes", new JSONArray(schemes));
            if (!hosts.isEmpty()) json.put("hosts", new JSONArray(hosts));
            if (!paths.isEmpty()) json.put("paths", new JSONArray(paths));
            if (!types.isEmpty()) json.put("types", new JSONArray(types));
            return json;
        }
    }

    /** What the apps accept, with what fits the query best first. */
    static List<Accepted> accepted(Context context, Set<String> apps, String query) {
        PackageManager pm = context.getPackageManager();
        var accepted = new LinkedHashSet<Accepted>();
        for (String pkg : apps)
            if (!pkg.equals(context.getPackageName()))
                accepted.addAll(manifest(pm, pkg, List.of(), (xml, resources) ->
                    accepted(xml, resources, permission -> AndroidRequest.isAllowed(context, permission))));
        Set<String> terms = words(query == null ? "" : required(query));
        var sorted = new ArrayList<>(accepted);
        sorted.sort(Comparator.comparingInt((Accepted one) -> matching(words(one.toString()), terms)).reversed());
        return sorted;
    }

    static List<Accepted> accepted(XmlPullParser xml, Resources resources, Predicate<String> allowed)
            throws IOException, XmlPullParserException {
        var accepted = new ArrayList<Accepted>();
        filters(xml, allowed, () -> {
            var one = new Accepted();
            boolean[] isDefault = {false};
            eachInFilter(xml, () -> {
                String name = value(xml, resources, "name");
                switch (xml.getName()) {
                    case "action" -> { if (name != null) one.actions().add(name.replaceFirst("^android\\.intent\\.action\\.", "")); }
                    case "category" -> isDefault[0] |= Intent.CATEGORY_DEFAULT.equals(name);
                    case "data" -> {
                        String host = value(xml, resources, "host"), port = value(xml, resources, "port");
                        add(one.schemes(), value(xml, resources, "scheme"), "");
                        add(one.hosts(), host, port == null ? "" : ":" + port);
                        add(one.paths(), value(xml, resources, "path"), "");
                        add(one.paths(), value(xml, resources, "pathPrefix"), "*");
                        add(one.paths(), value(xml, resources, "pathPattern"), "");
                        add(one.paths(), value(xml, resources, "pathAdvancedPattern"), "");
                        String suffix = value(xml, resources, "pathSuffix");
                        if (suffix != null) one.paths().add("*" + suffix);
                        add(one.types(), value(xml, resources, "mimeType"), "");
                    }
                }
            });
            // Android offers nothing else to another app.
            if (isDefault[0] && !one.actions().isEmpty()) accepted.add(one);
        });
        return accepted;
    }

    private static void add(Set<String> values, String value, String end) {
        if (value != null) values.add(value + end);
    }

    /** A manifest can name a resource instead of the words themselves. */
    private static String value(XmlPullParser xml, Resources resources, String name) {
        String value = xml.getAttributeValue(ANDROID, name);
        if (value == null || !value.startsWith("@") || resources == null || !(xml instanceof XmlResourceParser parser))
            return value;
        try {
            return resources.getString(parser.getAttributeResourceValue(ANDROID, name, 0));
        } catch (Resources.NotFoundException missing) {
            return null;
        }
    }

    private interface Step { void run() throws IOException, XmlPullParserException; }

    /** Every filter of an activity that others may start. */
    private static void filters(XmlPullParser xml, Predicate<String> allowed, Step filter)
            throws IOException, XmlPullParserException {
        int activityDepth = -1;
        for (int event; (event = xml.next()) != XmlPullParser.END_DOCUMENT;) {
            int depth = xml.getDepth();
            if (event == XmlPullParser.START_TAG) {
                String name = xml.getName();
                if ((name.equals("activity") || name.equals("activity-alias")) &&
                        !"false".equals(xml.getAttributeValue(ANDROID, "exported")) &&
                        !"false".equals(xml.getAttributeValue(ANDROID, "enabled")) &&
                        allowed.test(xml.getAttributeValue(ANDROID, "permission"))) activityDepth = depth;
                if (activityDepth >= 0 && depth == activityDepth + 1 && name.equals("intent-filter"))
                    filter.run();
            } else if (event == XmlPullParser.END_TAG && depth == activityDepth) {
                activityDepth = -1;
            }
        }
    }

    private static void eachInFilter(XmlPullParser xml, Step part) throws IOException, XmlPullParserException {
        int depth = xml.getDepth();
        for (int event; (event = xml.next()) != XmlPullParser.END_DOCUMENT;) {
            if (event == XmlPullParser.END_TAG && xml.getDepth() == depth) break;
            if (event == XmlPullParser.START_TAG && xml.getDepth() == depth + 1) part.run();
        }
    }

    static Set<String> advertisedLinks(XmlPullParser xml) throws IOException, XmlPullParserException {
        var links = new LinkedHashSet<String>();
        filters(xml, permission -> true, () -> readFilter(xml, links));
        return links;
    }

    private static void readFilter(XmlPullParser xml, Set<String> links) throws IOException, XmlPullParserException {
        var actions = new LinkedHashSet<String>();
        var categories = new LinkedHashSet<String>();
        var schemes = new LinkedHashSet<String>();
        var hosts = new LinkedHashSet<String>();
        var paths = new LinkedHashMap<String, Set<String>>();
        eachInFilter(xml, () -> {
            String name = xml.getAttributeValue(ANDROID, "name");
            switch (xml.getName()) {
                case "action" -> actions.add(name);
                case "category" -> categories.add(name);
                case "data" -> {
                    schemes.add(xml.getAttributeValue(ANDROID, "scheme"));
                    String host = xml.getAttributeValue(ANDROID, "host");
                    if (host != null && !host.matches("[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*")) return;
                    if (xml.getAttributeValue(ANDROID, "port") != null) return;
                    if (host != null) hosts.add(host);
                    String path = xml.getAttributeValue(ANDROID, "path");
                    if (path == null) path = xml.getAttributeValue(ANDROID, "pathPrefix");
                    if (literalPath(path)) paths.computeIfAbsent(host, unused -> new LinkedHashSet<>()).add(path);
                }
            }
        });
        if (!actions.contains(Intent.ACTION_VIEW) || !categories.contains(Intent.CATEGORY_BROWSABLE)
            || !schemes.contains("https")) return;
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
