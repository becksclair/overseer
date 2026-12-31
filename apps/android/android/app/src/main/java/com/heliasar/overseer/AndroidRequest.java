package com.heliasar.overseer;

import android.Manifest;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What another app should do, in Android's own terms: an action, what it is done with, and extras.
 * Android tells which apps take it, so nothing here knows any of them.
 */
record AndroidRequest(String action, String data, FileOnPhone file, String type, String app, JSONObject extras) {
    private static final Set<String> KEYS = Set.of("kind", "action", "data", "file", "type", "app", "extras");

    /** A row of the media store, and what tells whether it still is the same file. */
    record FileOnPhone(long id, String fingerprint) {
        /** From "phone-file:device/id/fingerprint". The computer sends it only to that device. */
        static FileOnPhone parse(String reference) {
            String[] parts = reference.split("/");
            if (!reference.startsWith("phone-file:") || parts.length != 3)
                throw new IllegalArgumentException("Expected a file of this phone");
            return new FileOnPhone(Long.parseLong(parts[1]), parts[2]);
        }
    }

    /** `choosing`: Android asks the owner which app they want. */
    record Target(Intent intent, String label, boolean choosing) {}

    static final class Untaken extends Exception {
        /** The apps that would take it or have a similar name, by package. */
        final Map<String, String> apps;

        Untaken(String why, Map<String, String> apps) {
            super(why);
            this.apps = apps;
        }

        JSObject result() {
            JSObject result = PhoneActions.unavailable(getMessage());
            JSONArray items = new JSONArray();
            apps.forEach((app, label) -> items.put(new JSObject().put("app", app).put("label", label)));
            return apps.isEmpty() ? result : result.put("apps", items);
        }
    }

    static AndroidRequest parse(JSONObject request) throws JSONException {
        for (var keys = request.keys(); keys.hasNext();)
            if (!KEYS.contains(keys.next())) throw new IllegalArgumentException("Unknown intent argument");
        String action = request.getString("action"), file = text(request, "file");
        return new AndroidRequest(action.contains(".") ? action : "android.intent.action." + action,
            text(request, "data"),
            file == null ? null : FileOnPhone.parse(file),
            text(request, "type"), text(request, "app"), request.optJSONObject("extras"));
    }

    private static String text(JSONObject request, String key) throws JSONException {
        return request.has(key) ? request.getString(key) : null;
    }

    /** The one app that takes it, or the choice that Android offers. */
    Target target(Context context) throws Untaken, JSONException {
        if (Intent.ACTION_CALL.equals(action)) throw callsElsewhere();
        PackageManager pm = context.getPackageManager();
        Map<String, String> named = app == null ? Map.of() : AndroidIntentCatalog.named(pm, app);
        if (app != null && named.isEmpty()) throw AndroidIntentCatalog.unknown(pm, app);

        Intent intent = intent(context);
        var able = new ArrayList<ActivityInfo>();
        var barred = new ArrayList<ComponentName>();
        boolean calls = false;
        for (String pkg : app == null ? Collections.singleton((String) null) : named.keySet()) {
            for (ResolveInfo match : matches(pm, new Intent(intent).setPackage(pkg))) {
                ActivityInfo activity = match.activityInfo;
                calls |= Manifest.permission.CALL_PHONE.equals(activity.permission);
                if (isOpen(context, activity)) able.add(activity);
                else barred.add(component(activity));
            }
        }
        if (able.isEmpty()) {
            if (calls) throw callsElsewhere();
            if (app == null) throw new Untaken("No app on this phone takes this.", Map.of());
            throw new Untaken(String.join(", ", named.values()) + " does not take this.", takers(context, intent));
        }
        ActivityInfo only = able.size() == 1 ? able.get(0) : usual(pm, intent, able);
        if (only != null) {
            String label = only.applicationInfo.loadLabel(pm).toString();
            // Music that waits for the end of a call goes by the package.
            return new Target(intent.setPackage(only.packageName).setComponent(component(only)), label, false);
        }
        if (app != null) intent.setPackage(able.get(0).packageName);
        // Android's own question also lets the owner settle it for the next time, but it leaves nobody out.
        if (barred.isEmpty() && !isShared()) return new Target(intent, null, true);
        return new Target(Intent.createChooser(intent, null)
            .putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, barred.toArray(ComponentName[]::new)), null, true);
    }

    private boolean isShared() { return Intent.ACTION_SEND.equals(action); }

    /** Overseer may place calls itself, but one that starts here would run where nobody sees it. */
    private static Untaken callsElsewhere() {
        return new Untaken("Calls are placed with the phone call tools. DIAL opens the dialler with a number.", Map.of());
    }

    /** What the owner or Android has settled on for this. Whoever shares something is always asked. */
    private ActivityInfo usual(PackageManager pm, Intent intent, List<ActivityInfo> able) {
        if (isShared()) return null;
        // Android lists what fits best first.
        if (app != null) return able.get(0);
        ResolveInfo usual = pm.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY);
        if (usual == null) return null;
        ComponentName wanted = component(usual.activityInfo);
        return able.stream().filter(activity -> component(activity).equals(wanted)).findFirst().orElse(null);
    }

    private static Map<String, String> takers(Context context, Intent intent) {
        PackageManager pm = context.getPackageManager();
        var takers = new LinkedHashMap<String, String>();
        for (ResolveInfo match : matches(pm, intent))
            if (isOpen(context, match.activityInfo))
                takers.put(match.activityInfo.packageName, match.activityInfo.applicationInfo.loadLabel(pm).toString());
        return takers;
    }

    private static List<ResolveInfo> matches(PackageManager pm, Intent intent) {
        return pm.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY);
    }

    private static ComponentName component(ActivityInfo activity) {
        return new ComponentName(activity.packageName, activity.name);
    }

    private static boolean isOpen(Context context, ActivityInfo activity) {
        return activity.exported && !activity.packageName.equals(context.getPackageName())
            && isAllowed(context, activity.permission);
    }

    static boolean isAllowed(Context context, String permission) {
        return permission == null || !Manifest.permission.CALL_PHONE.equals(permission)
            && context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private Intent intent(Context context) throws Untaken, JSONException {
        PhoneMedia.Shown shown = file == null ? null : PhoneMedia.forAnotherApp(context, file);
        if (file != null && shown == null)
            throw new Untaken("That file is gone or has changed. Look for it again with find_phone_files.", Map.of());
        return intent(shown == null ? null : shown.uri(), shown == null ? null : shown.type());
    }

    Intent intent(Uri content, String contentType) throws JSONException {
        Intent intent = new Intent(action);
        Uri uri = data == null ? null : Uri.parse(data).normalizeScheme();
        String mime = type != null ? type : contentType != null ? contentType
            : isShared() && data == null ? "text/plain" : null;
        if (content != null) {
            // Only the app that opens may read it, and only this one file.
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (isShared()) intent.putExtra(Intent.EXTRA_STREAM, content).setClipData(ClipData.newRawUri(null, content));
            else uri = content;
        }
        if (uri != null || mime != null) intent.setDataAndType(uri, mime);
        if (Intent.ACTION_VIEW.equals(action) && uri != null
                && ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme())))
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
        if (extras != null)
            for (var keys = extras.keys(); keys.hasNext();) putExtra(intent, keys.next());
        return intent;
    }

    private void putExtra(Intent intent, String key) throws JSONException {
        Object value = extras.get(key);
        if (value instanceof String text) intent.putExtra(key, text);
        else if (value instanceof Boolean isSet) intent.putExtra(key, isSet);
        else if (value instanceof Integer number) intent.putExtra(key, number);
        else if (value instanceof Long number) intent.putExtra(key, number);
        else if (value instanceof Number number) intent.putExtra(key, number.doubleValue());
        else if (value instanceof JSONArray list && list.length() > 0) {
            if (list.get(0) instanceof String) {
                String[] texts = new String[list.length()];
                for (int i = 0; i < texts.length; i++) texts[i] = list.getString(i);
                intent.putExtra(key, texts);
            } else {
                var numbers = new ArrayList<Integer>();
                for (int i = 0; i < list.length(); i++) numbers.add(list.getInt(i));
                intent.putIntegerArrayListExtra(key, numbers);
            }
        } else throw new IllegalArgumentException("Unsupported extra");
    }
}
