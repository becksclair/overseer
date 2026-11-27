package com.heliasar.overseer;

import android.content.Intent;
import android.net.Uri;
import java.math.BigDecimal;
import java.net.URI;
import java.util.UUID;
import org.json.JSONException;
import org.json.JSONObject;

/** Device operations accepted from the authenticated control channel. */
record PhoneAction(String id, String kind, String destination, String label) {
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
            case "location" -> new PhoneAction(id, kind, null, null);
            case "open_link" -> {
                String url = action.getString("url");
                URI uri = URI.create(url);
                if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null ||
                    uri.getRawUserInfo() != null || url.length() > 8192)
                    throw new IllegalArgumentException("Expected an HTTPS link");
                yield new PhoneAction(id, kind, uri.toASCIIString(), uri.getHost());
            }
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
