package com.heliasar.overseer;

import android.content.Intent;
import android.net.Uri;
import java.math.BigDecimal;
import java.net.URI;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import org.json.JSONException;
import org.json.JSONObject;

/** Device operations accepted from the authenticated control channel. */
record PhoneAction(String id, String kind, String destination, String label, IntentRequest intentRequest,
        PhoneCommands.Command command, PhotoRequest photo) {
    private PhoneAction(String id, String kind, String destination, String label) {
        this(id, kind, destination, label, null);
    }

    PhoneAction(String id, String kind, String destination, String label, IntentRequest intentRequest) {
        this(id, kind, destination, label, intentRequest, null, null);
    }

    /** Either an action that was discovered before, or one in Android's own terms. */
    record IntentRequest(String app, String candidateId, String query, String mediaType, String artist,
            AndroidRequest android) {
        private IntentRequest(String app, String candidateId, String query, String mediaType, String artist) {
            this(app, candidateId, query, mediaType, artist, null);
        }

        private static final Set<String> FIND_KEYS = Set.of("kind", "app", "query");
        private static final Set<String> RUN_KEYS = Set.of("kind", "candidateId", "query", "mediaType", "artist");

        static IntentRequest parse(String kind, JSONObject action) throws JSONException {
            boolean find = "find_intents".equals(kind);
            if (!find && action.has("action"))
                return new IntentRequest(null, null, null, null, null, AndroidRequest.parse(action));
            var allowed = find ? FIND_KEYS : RUN_KEYS;
            for (var keys = action.keys(); keys.hasNext();)
                if (!allowed.contains(keys.next())) throw new IllegalArgumentException("Unknown intent argument");
            String query = text(action, "query");
            if (find) {
                String app = text(action, "app");
                if (app == null) throw new IllegalArgumentException("Expected an app name");
                return new IntentRequest(app, null, query, null, null);
            }
            String candidateId = text(action, "candidateId");
            if (!validId(candidateId)) throw new IllegalArgumentException("Expected a discovered intent ID");
            String mediaType = text(action, "mediaType"), artist = text(action, "artist");
            if (mediaType != null && (query == null ||
                !("artist".equals(mediaType) || "track".equals(mediaType) || "playlist".equals(mediaType))))
                throw new IllegalArgumentException("Expected a named artist, track or playlist");
            if (artist != null && !"track".equals(mediaType))
                throw new IllegalArgumentException("An artist qualifier applies only to a track");
            // Discovery stores canonical lowercase UUID keys.
            return new IntentRequest(null, candidateId.toLowerCase(Locale.ROOT), query, mediaType, artist);
        }

        private static String text(JSONObject action, String key) {
            if (!action.has(key)) return null;
            if (!(action.opt(key) instanceof String value) || value.trim().isEmpty() || value.length() > 200)
                throw new IllegalArgumentException("Invalid " + key);
            return value.trim();
        }
    }

    static boolean validId(String id) {
        if (id == null || id.length() != 36) return false;
        try {
            return UUID.fromString(id).toString().equalsIgnoreCase(id);
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    static PhoneAction parse(JSONObject frame) throws JSONException {
        return parse(frame.getString("requestId"), frame.getJSONObject("action"));
    }

    static PhoneAction parse(String id, JSONObject action) throws JSONException {
        if (!validId(id))
            throw new IllegalArgumentException("Invalid request ID");
        String kind = action.getString("kind");
        return switch (kind) {
            case "location", "local_context" -> new PhoneAction(id, kind, null, null);
            case "open_link" -> {
                String url = action.getString("url");
                URI uri = URI.create(url);
                String scheme = uri.getScheme();
                if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme) || uri.getHost() == null ||
                    uri.getRawUserInfo() != null || url.length() > 8192)
                    throw new IllegalArgumentException("Expected an HTTP or HTTPS link");
                yield new PhoneAction(id, kind, uri.toASCIIString(), uri.getHost());
            }
            case "cancel_after_call_playback" -> {
                if (action.length() != 1) throw new IllegalArgumentException("Cancellation takes no arguments");
                yield new PhoneAction(id, kind, null, null);
            }
            case "find_intents", "run_intent" ->
                new PhoneAction(id, kind, null, null, IntentRequest.parse(kind, action));
            case PhoneCommands.KIND ->
                new PhoneAction(id, kind, null, null, null, PhoneCommands.Command.parse(action), null);
            case PhotoRequest.USE, PhotoRequest.TAKE, PhotoRequest.STOP, PhotoRequest.FINISH ->
                new PhoneAction(id, kind, null, null, null, null, PhotoRequest.parse(action));
            case "walk_to" -> {
                if (!(action.get("latitude") instanceof Number latitude) ||
                    !(action.get("longitude") instanceof Number longitude))
                    throw new IllegalArgumentException("Expected destination coordinates");
                double lat = latitude.doubleValue(), lon = longitude.doubleValue();
                if (!Double.isFinite(lat) || Math.abs(lat) > 90 || !Double.isFinite(lon) || Math.abs(lon) > 180)
                    throw new IllegalArgumentException("Invalid destination coordinates");
                String label = action.getString("label").trim();
                if (label.isEmpty() || label.length() > 256)
                    throw new IllegalArgumentException("Invalid destination name");
                yield new PhoneAction(id, kind, plain(lat) + "," + plain(lon), label);
            }
            default -> throw new IllegalArgumentException("Unknown phone action");
        };
    }

    /** Double.toString switches to scientific notation below 1e-3, which Maps cannot read. */
    private static String plain(double degrees) {
        return BigDecimal.valueOf(degrees).stripTrailingZeros().toPlainString();
    }

    String mapsUri() { return "google.navigation:q=" + destination + "&mode=w"; }
    String webUri() {
        return "walk_to".equals(kind)
            ? "https://www.google.com/maps/dir/?api=1&destination=" + destination + "&travelmode=walking&dir_action=navigate"
            : destination;
    }

    Intent webIntent() {
        return new Intent(Intent.ACTION_VIEW, Uri.parse(webUri())).addCategory(Intent.CATEGORY_BROWSABLE);
    }

    Intent mapsIntent() {
        return mapsIntent(mapsUri());
    }

    static Intent mapsIntent(String uri) {
        return new Intent(Intent.ACTION_VIEW, Uri.parse(uri)).setPackage("com.google.android.apps.maps");
    }
}
