package com.heliasar.overseer;

import android.Manifest;
import android.content.ContentUris;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageDecoder;
import android.graphics.pdf.PdfRenderer;
import android.location.Location;
import android.media.ExifInterface;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.provider.MediaStore.Files.FileColumns;
import android.util.Size;
import com.getcapacitor.JSObject;
import java.io.ByteArrayOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import okhttp3.MediaType;
import okhttp3.RequestBody;
import okhttp3.Response;
import okio.BufferedSink;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Finds and opens photos, downloads and other files for the paired computer, and saves what it
 * sends. The computer asks each time, and no copy of the list is kept there. Nothing here changes or
 * deletes a file that is on the phone.
 */
final class PhoneMedia {
    static final String SYNC = "phoneFiles";

    /** What it takes to reach the computer. A file travels as it is, not inside JSON. */
    interface Computer extends PhoneTexts.Transport {
        void upload(String path, JSONObject about, RequestBody file) throws Exception;
        /** The caller closes it. */
        Response download(String path) throws Exception;
    }

    private static final String[] COLUMNS = {
        FileColumns._ID, FileColumns.DISPLAY_NAME, FileColumns.RELATIVE_PATH, FileColumns.MIME_TYPE,
        FileColumns.SIZE, FileColumns.DATE_TAKEN, FileColumns.DATE_ADDED, FileColumns.WIDTH,
        FileColumns.HEIGHT, FileColumns.DURATION, FileColumns.ORIENTATION, FileColumns.MEDIA_TYPE,
        FileColumns.BUCKET_DISPLAY_NAME
    };
    /** Folders have no type. One that is not complete or lies in the bin is not there for the owner. */
    private static final String THERE = FileColumns.MIME_TYPE + " IS NOT NULL AND "
        + FileColumns.IS_PENDING + "=0 AND " + FileColumns.IS_TRASHED + "=0";
    private static final String VISUAL = FileColumns.MEDIA_TYPE + " IN ("
        + FileColumns.MEDIA_TYPE_IMAGE + "," + FileColumns.MEDIA_TYPE_VIDEO + ")";
    /** A page as the computer shows it. Nothing is cut, and the rest is on the next page. */
    private static final int PAGE_CHARS = 16_384;
    /** A search by place opens every picture. After this it answers with what it has. */
    private static final long PLACES_MS = 40_000;
    /** As large as the computer shows a picture to its model. */
    private static final int LOOK_PIXELS = 1_568;
    private static final int LOOK_QUALITY = 88;
    private static final Pattern VIDEO_PLACE = Pattern.compile("^([+-]\\d+(?:\\.\\d+)?)([+-]\\d+(?:\\.\\d+)?)");
    /** What Android calls these folders on every phone, whatever its language. */
    private static final String DOWNLOADS = "Download";
    private static final String SCREENSHOTS = "Screenshots";
    private static final int KEPT_ANSWERS = 32;
    private static final int ACT_SECONDS = 15;
    /** This app can run commands. An older computer takes no notice. */
    private static final String RUNS_COMMANDS = "?commands=1";

    /** With the request, the file that was saved for it. The app can end before the computer hears of it. */
    private static final String SAVED = "saved:";

    /** What was answered, in case the answer got lost. */
    private static final Map<String, JSONObject> ANSWERED = new LinkedHashMap<>() {
        @Override protected boolean removeEldestEntry(Map.Entry<String, JSONObject> eldest) {
            return size() > KEPT_ANSWERS;
        }
    };

    private static final class Failed extends Exception {
        Failed(String why) { super(why); }
    }

    private PhoneMedia() {}

    private static SharedPreferences preferences(Context app) {
        return app.getSharedPreferences("phone-files", Context.MODE_PRIVATE);
    }

    private static boolean granted(Context app, String permission) {
        return app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    /** What Android allows is shared. The owner's switch only turns it off. */
    static boolean wantsPhotos(Context app) { return preferences(app).getBoolean("photos", true); }

    static boolean wantsFiles(Context app) { return preferences(app).getBoolean("files", true); }

    static String photos(Context app) {
        return photos(wantsPhotos(app), Environment.isExternalStorageManager(),
            granted(app, Manifest.permission.READ_MEDIA_IMAGES), granted(app, Manifest.permission.READ_MEDIA_VIDEO),
            granted(app, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED));
    }

    /** All files access includes them. Android can also show only those that the owner picks. */
    static String photos(boolean wanted, boolean allFiles, boolean images, boolean videos, boolean picked) {
        if (!wanted) return "off";
        if (allFiles || images && videos) return "on";
        return images || videos || picked ? "selected" : "notAllowed";
    }

    static String files(Context app) {
        return PhoneTexts.state(wantsFiles(app), Environment.isExternalStorageManager());
    }

    /** The choice stands while Android withholds the permission, so granting it later is enough. */
    static void enable(Context app, Boolean photos, Boolean files) {
        SharedPreferences.Editor edit = preferences(app).edit().putBoolean("offered", true);
        if (photos != null) edit.putBoolean("photos", photos);
        if (files != null) edit.putBoolean("files", files);
        edit.commit();
        HandoffWorker.enqueue(app, SYNC, false);
    }

    /** True the first time that this computer could be given files. */
    static boolean offer(Context app) {
        if (preferences(app).getBoolean("offered", false)) return false;
        return preferences(app).edit().putBoolean("offered", true).commit();
    }

    /** Another computer can be offered this anew. What the owner turned off stays off. */
    static void forget(Context app) {
        SharedPreferences.Editor edit = preferences(app).edit().remove("offered");
        for (String key : preferences(app).getAll().keySet()) if (key.startsWith(SAVED)) edit.remove(key);
        edit.commit();
        synchronized (ANSWERED) { ANSWERED.clear(); }
    }

    /**
     * Tells the computer what is shared, and does what it asks for until nothing is left. One run at a
     * time: a wake that comes meanwhile waits here and finds only what this one did not get to.
     */
    static synchronized void run(Context app, BooleanSupplier current, Computer computer) throws Exception {
        boolean news = true;
        while (news && current.getAsBoolean()) {
            news = false;
            JSONArray asked = computer.send("/files" + RUNS_COMMANDS, "PUT", new JSONObject()
                .put("revision", PhoneReading.revision(app)).put("photos", photos(app))
                .put("files", files(app))).optJSONArray("asked");
            forgetSaves(app, asked);
            for (int i = 0; asked != null && i < asked.length() && current.getAsBoolean(); i++) {
                try {
                    news |= handle(app, asked.getJSONObject(i), computer);
                } catch (SecureCredentialPlugin.HttpStatusException status) {
                    // Nobody waits for this one any more, or the computer refused the answer and knows it.
                    // The others still count. Anything else is for the next attempt.
                    if (status.code != 400 && status.code != 404 && status.code != 413) throw status;
                }
            }
        }
    }

    /** Only what the computer still asks for could be saved a second time. */
    private static void forgetSaves(Context app, JSONArray asked) throws JSONException {
        var over = new HashSet<>(preferences(app).getAll().keySet());
        over.removeIf(key -> !key.startsWith(SAVED));
        for (int i = 0; asked != null && i < asked.length(); i++)
            over.remove(SAVED + asked.getJSONObject(i).getString("id"));
        if (over.isEmpty()) return;
        SharedPreferences.Editor edit = preferences(app).edit();
        over.forEach(edit::remove);
        edit.apply();
    }

    /** Returns whether this was not done before. */
    private static boolean handle(Context app, JSONObject ask, Computer computer) throws Exception {
        String id = ask.getString("id");
        JSONObject answer;
        synchronized (ANSWERED) { answer = ANSWERED.get(id); }
        boolean isNew = answer == null;
        if (isNew) {
            try {
                answer = switch (ask.getString("kind")) {
                    case "find" -> find(app, ask);
                    case "open" -> open(app, ask, computer);
                    case "save" -> save(app, ask, computer);
                    case "act" -> act(app, ask);
                    default -> throw new Failed("failed");
                };
            } catch (Failed failed) {
                answer = new JSONObject().put("kind", "failed").put("why", failed.getMessage());
            } catch (JSONException | RuntimeException broken) {
                answer = new JSONObject().put("kind", "failed").put("why", "failed");
            }
            // A file that was sent is its own answer.
            if (answer == null) return true;
            answer.put("id", id);
            synchronized (ANSWERED) { ANSWERED.put(id, answer); }
        }
        computer.send("/files/answer", "POST", answer);
        return isNew;
    }

    /** What the app does at once while it is connected. Outside a call it loses that behind another app. */
    private static JSONObject act(Context app, JSONObject ask) throws Exception {
        PhoneAction action = PhoneAction.parse(ask.getString("id"), ask.getJSONObject("action"));
        if (!PhoneApps.handles(action)) throw new Failed("failed");
        String session = ask.getString("sessionId");
        int seconds = ACT_SECONDS + (action.command() == null ? 0 : action.command().seconds());
        var done = new CompletableFuture<JSObject>();
        app.getMainExecutor().execute(() -> PhoneApps.of(app).run(
            session, AssistantVoice.runningCall(), action, () -> true, done::complete));
        try {
            return new JSONObject().put("kind", "acted").put("result", done.get(seconds, TimeUnit.SECONDS));
        } catch (TimeoutException silent) {
            throw new Failed("failed");
        }
    }

    /** What the owner's switches and Android leave to be seen. Pictures in Downloads are both. */
    static String scope(boolean photos, boolean files) {
        String others = "(NOT " + VISUAL + " OR " + FileColumns.RELATIVE_PATH + " LIKE '" + DOWNLOADS + "/%')";
        if (photos && files) return "1=1";
        return photos ? VISUAL : files ? others : "0=1";
    }

    private static String shared(Context app) {
        String photos = photos(app);
        return THERE + " AND " + scope("on".equals(photos) || "selected".equals(photos), "on".equals(files(app)));
    }

    private static Cursor query(Context app, String where, String... values) {
        Cursor rows = app.getContentResolver().query(store(), COLUMNS, where, values, null);
        if (rows == null) throw new IllegalStateException("The media store did not answer");
        return rows;
    }

    /** A file that matches, by the time that counts for this search. */
    record Found(long at, long id) {
        /** Newest first. Two can have the same time. */
        static final Comparator<Found> ORDER =
            Comparator.comparingLong(Found::at).thenComparingLong(Found::id).reversed();
    }

    private static final long FIRST_TIME = Instant.parse("0001-01-01T00:00:00Z").toEpochMilli();
    private static final long LAST_TIME = Instant.parse("9999-12-31T23:59:59Z").toEpochMilli();
    /** More seconds than any date has. In milliseconds it is 1973. */
    private static final long MOST_SECONDS = 100_000_000_000L;

    /** Nothing if the media store has none, or one that no calendar has. */
    static Long taken(long millis) {
        return millis == 0 || millis < FIRST_TIME || millis > LAST_TIME ? null : (Long) millis;
    }

    /** Android has seconds here, but some apps write milliseconds. */
    static Long added(long seconds) {
        return seconds <= 0 ? null : taken(seconds > MOST_SECONDS ? seconds : seconds * 1_000);
    }

    /** Where the time that counts is unknown, the other does. A file without either comes last. */
    static long at(boolean byAdded, long takenMillis, long addedSeconds) {
        Long taken = byAdded ? null : taken(takenMillis);
        Long at = taken == null ? added(addedSeconds) : taken;
        return at == null ? 0 : at;
    }

    private static JSONObject find(Context app, JSONObject ask) throws Exception {
        String type = ask.optString("type");
        String[] name = words(ask.optString("name"));
        String[] folder = words(ask.optString("folder"));
        boolean added = "added".equals(ask.getString("by"));
        long after = ask.optLong("after", Long.MIN_VALUE);
        long before = ask.optLong("before", Long.MAX_VALUE);

        var all = new ArrayList<Found>();
        try (Cursor rows = query(app, shared(app))) {
            while (rows.moveToNext()) {
                String path = text(rows, 2);
                if (isHidden(path + text(rows, 1)) || !isOfType(type, rows.getInt(11), text(rows, 3), path)
                        || !hasWords(name, text(rows, 1)) || !hasWords(folder, path + " " + text(rows, 12)))
                    continue;
                long at = at(added, rows.getLong(5), rows.getLong(6));
                if (at >= after && at < before) all.add(new Found(at, rows.getLong(0)));
            }
        }
        all.sort(Found.ORDER);
        JSONObject next = ask.optJSONObject("next");
        List<Found> rest = next == null ? all : after(all, new Found(next.getLong("at"), next.getLong("id")));

        JSONObject near = ask.optJSONObject("near");
        boolean places = granted(app, Manifest.permission.ACCESS_MEDIA_LOCATION);
        // No picture would show its place, so opening them all finds nothing.
        if (near != null && !places)
            return new JSONObject().put("kind", "found").put("files", new JSONArray())
                .put("left", rest.size()).put("placesHidden", true);
        long until = System.nanoTime() + PLACES_MS * 1_000_000;
        var files = new JSONArray();
        boolean visual = false;
        int room = PAGE_CHARS;
        int seen = 0;
        for (Found found : rest) {
            if (near != null && System.nanoTime() > until) break;
            JSONObject file = describe(app, found.id(), places);
            // It can be deleted meanwhile.
            boolean wanted = file != null && (near == null || isNear(file, near));
            if (wanted) {
                int size = file.toString().length();
                if (size > room && files.length() > 0) break;
                files.put(file);
                room -= size;
                visual |= isVisual(file.getString("type"));
            }
            seen++;
        }
        Found last = seen == 0 ? null : rest.get(seen - 1);
        return new JSONObject().put("kind", "found").put("files", files)
            .put("total", near == null ? all.size() : null).put("left", rest.size() - seen)
            .put("next", last == null ? null : new JSONObject().put("at", last.at()).put("id", last.id()))
            .put("placesHidden", !places && visual);
    }

    static List<Found> after(List<Found> sorted, Found place) {
        int from = 0;
        while (from < sorted.size() && Found.ORDER.compare(sorted.get(from), place) <= 0) from++;
        return sorted.subList(from, sorted.size());
    }

    private static String text(Cursor row, int column) {
        String value = row.getString(column);
        return value == null ? "" : value;
    }

    private static boolean isVisual(String type) { return type.startsWith("image/") || type.startsWith("video/"); }

    /** Caches and thumbnails of other apps, which the owner never sees. */
    static boolean isHidden(String path) { return path.startsWith(".") || path.contains("/."); }

    static boolean isOfType(String type, int media, String mime, String path) {
        boolean picture = media == FileColumns.MEDIA_TYPE_IMAGE;
        boolean video = media == FileColumns.MEDIA_TYPE_VIDEO;
        boolean audio = media == FileColumns.MEDIA_TYPE_AUDIO || mime.startsWith("audio/");
        return switch (type) {
            case "picture" -> picture;
            // Each maker has this folder somewhere else, but Android gives it its name.
            case "screenshot" -> picture
                && Arrays.stream(path.split("/")).anyMatch(SCREENSHOTS::equalsIgnoreCase);
            case "video" -> video;
            case "audio" -> audio;
            case "other" -> !picture && !video && !audio;
            default -> true;
        };
    }

    private static String[] words(String value) {
        return value.isBlank() ? new String[0] : PhoneTexts.fold(value.trim()).split("\\s+");
    }

    static boolean hasWords(String[] words, String value) {
        return words.length == 0 || Arrays.stream(words).allMatch(PhoneTexts.fold(value)::contains);
    }

    private static boolean isNear(JSONObject file, JSONObject near) throws JSONException {
        if (!file.has("latitude")) return false;
        float[] meters = new float[1];
        Location.distanceBetween(near.getDouble("latitude"), near.getDouble("longitude"),
            file.getDouble("latitude"), file.getDouble("longitude"), meters);
        return meters[0] <= near.getDouble("meters");
    }

    /** All shared files, also those that are no picture, video or sound. */
    private static Uri store() { return MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL); }

    private static Uri uri(long id) { return ContentUris.withAppendedId(store(), id); }

    /** Nothing if it is gone or not shared. */
    private static JSONObject describe(Context app, long id, boolean places) throws JSONException {
        JSONObject file;
        try (Cursor row = query(app, shared(app) + " AND " + FileColumns._ID + "=?", "" + id)) {
            if (!row.moveToFirst()) return null;
            file = describe(row);
        }
        String type = file.getString("type");
        float[] place = places && isVisual(type) ? place(app, id, type) : null;
        if (place != null) file.put("latitude", place[0]).put("longitude", place[1]);
        return file;
    }

    /** What another app needs to open a file of this phone. */
    record Shown(Uri uri, String type) {}

    /**
     * The owner asked for this one to be opened, so their switches for what the computer sees do not
     * count. Nothing if it is gone, or if its row holds another file now.
     */
    static Shown forAnotherApp(Context app, AndroidRequest.FileOnPhone wanted) throws JSONException {
        try (Cursor row = query(app, THERE + " AND " + FileColumns._ID + "=?", "" + wanted.id())) {
            if (!row.moveToFirst()) return null;
            JSONObject file = describe(row);
            if (!fingerprint(file.getString("name"), file.getLong("bytes"), file.optString("addedAt", null))
                .equals(wanted.fingerprint())) return null;
            // Galleries know their own collection better than the one of all files.
            Uri store = switch (row.getInt(11)) {
                case FileColumns.MEDIA_TYPE_IMAGE -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                case FileColumns.MEDIA_TYPE_VIDEO -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
                case FileColumns.MEDIA_TYPE_AUDIO -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
                default -> store();
            };
            return new Shown(ContentUris.withAppendedId(store, wanted.id()), file.getString("type"));
        }
    }

    /** As `fingerprintOf` on the computer makes it, from the same JSON. */
    static String fingerprint(String name, long bytes, String addedAt) {
        var json = new StringBuilder("[\"");
        for (char letter : name.toCharArray()) {
            if (letter == '"' || letter == '\\') json.append('\\').append(letter);
            else json.append(letter);
        }
        json.append("\",").append(bytes).append(',').append(addedAt == null ? "null" : '"' + addedAt + '"').append(']');
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(json.toString().getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(hash).substring(0, 12);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static String iso(Long millis) { return millis == null ? null : Instant.ofEpochMilli(millis).toString(); }

    private static JSONObject describe(Cursor row) throws JSONException {
        boolean turned = row.getInt(10) % 180 != 0;
        String folder = text(row, 2);
        return new JSONObject().put("id", row.getLong(0)).put("name", text(row, 1))
            .put("folder", folder.endsWith("/") ? folder.substring(0, folder.length() - 1) : folder)
            .put("type", text(row, 3)).put("bytes", Math.max(0, row.getLong(4)))
            // Putting null adds nothing, which means unknown.
            .put("takenAt", iso(taken(row.getLong(5)))).put("addedAt", iso(added(row.getLong(6))))
            .put("width", positive(row.getInt(turned ? 8 : 7))).put("height", positive(row.getInt(turned ? 7 : 8)))
            .put("seconds", row.getLong(9) > 0 ? row.getLong(9) / 1_000.0 : null);
    }

    private static Integer positive(int value) { return value > 0 ? value : null; }

    /** Android takes the place out of a picture unless the app asks for the original. */
    private static float[] place(Context app, long id, String type) {
        try (ParcelFileDescriptor file = app.getContentResolver()
                .openFileDescriptor(MediaStore.setRequireOriginal(uri(id)), "r")) {
            if (type.startsWith("image/")) {
                float[] place = new float[2];
                return new ExifInterface(file.getFileDescriptor()).getLatLong(place)
                    && Float.isFinite(place[0]) && Float.isFinite(place[1]) ? place : null;
            }
            try (MediaMetadataRetriever video = new MediaMetadataRetriever()) {
                video.setDataSource(file.getFileDescriptor());
                return videoPlace(video.extractMetadata(MediaMetadataRetriever.METADATA_KEY_LOCATION));
            }
        } catch (IOException | RuntimeException unknown) {
            return null;
        }
    }

    static float[] videoPlace(String value) {
        Matcher place = VIDEO_PLACE.matcher(value == null ? "" : value);
        return place.find()
            ? new float[] {Float.parseFloat(place.group(1)), Float.parseFloat(place.group(2))} : null;
    }

    /** Sends the file, or a picture of it to look at. Its bytes are the answer. */
    private static JSONObject open(Context app, JSONObject ask, Computer computer) throws Exception {
        long id = ask.getLong("file");
        JSONObject file = describe(app, id, granted(app, Manifest.permission.ACCESS_MEDIA_LOCATION));
        if (file == null) throw new Failed("gone");
        String type = file.getString("type");
        boolean whole = ask.getBoolean("whole");
        JSONObject about = new JSONObject().put("file", file);
        RequestBody body;
        try {
            if (!whole && type.startsWith("image/")) {
                body = jpeg(picture(app, id));
                about.put("shown", "picture");
            } else if (!whole && type.startsWith("video/")) {
                body = jpeg(app.getContentResolver().loadThumbnail(uri(id), new Size(LOOK_PIXELS, LOOK_PIXELS), null));
                about.put("shown", "still");
            } else if (!whole && ask.has("page")) {
                if (!"application/pdf".equals(type)) throw new Failed("noPage");
                body = jpeg(page(app, id, ask.getInt("page") - 1, about));
                about.put("shown", "page");
            } else {
                if (!whole && type.startsWith("audio/")) throw new Failed("sound");
                body = content(app, uri(id), null);
                if (body.contentLength() > ask.getLong("limit")) throw new Failed("tooLarge");
                if (!whole && !"application/pdf".equals(type) && !isText(app, id)) throw new Failed("noText");
                about.put("shown", "whole");
            }
        } catch (IOException | RuntimeException broken) {
            throw new Failed("unreadable");
        }
        MediaType sent = body.contentType();
        about.put("mime", sent == null ? type : sent.toString());
        try {
            computer.upload("/files/" + ask.getString("id"), about, body);
        } catch (SecureCredentialPlugin.HttpStatusException status) {
            if (status.code == 413) throw new Failed("tooLarge");
            throw status;
        }
        return null;
    }

    private static Bitmap picture(Context app, long id) throws IOException {
        return ImageDecoder.decodeBitmap(ImageDecoder.createSource(app.getContentResolver(), uri(id)),
            (decoder, info, source) -> {
                decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                Size size = info.getSize();
                double scale = (double) LOOK_PIXELS / Math.max(size.getWidth(), size.getHeight());
                if (scale < 1) decoder.setTargetSize(Math.max(1, (int) Math.round(size.getWidth() * scale)),
                    Math.max(1, (int) Math.round(size.getHeight() * scale)));
            });
    }

    private static Bitmap page(Context app, long id, int page, JSONObject about) throws Exception {
        try (ParcelFileDescriptor file = app.getContentResolver().openFileDescriptor(uri(id), "r");
                PdfRenderer pdf = new PdfRenderer(file)) {
            about.put("pages", pdf.getPageCount());
            if (page >= pdf.getPageCount()) throw new Failed("noPage");
            try (PdfRenderer.Page shown = pdf.openPage(page)) {
                double scale = (double) LOOK_PIXELS / Math.max(shown.getWidth(), shown.getHeight());
                Bitmap bitmap = Bitmap.createBitmap(Math.max(1, (int) (shown.getWidth() * scale)),
                    Math.max(1, (int) (shown.getHeight() * scale)), Bitmap.Config.ARGB_8888);
                bitmap.eraseColor(Color.WHITE);
                shown.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                return bitmap;
            }
        }
    }

    /** On white, because a JPEG shows what is transparent as black. */
    private static RequestBody jpeg(Bitmap bitmap) {
        Bitmap flat = Bitmap.createBitmap(bitmap.getWidth(), bitmap.getHeight(), Bitmap.Config.ARGB_8888);
        flat.eraseColor(Color.WHITE);
        new Canvas(flat).drawBitmap(bitmap, 0, 0, null);
        var bytes = new ByteArrayOutputStream();
        flat.compress(Bitmap.CompressFormat.JPEG, LOOK_QUALITY, bytes);
        return RequestBody.create(bytes.toByteArray(), MediaType.get("image/jpeg"));
    }

    /** Looks at the start, so that an archive is not sent only to find that it holds no words. */
    private static boolean isText(Context app, long id) throws IOException {
        try (InputStream file = app.getContentResolver().openInputStream(uri(id))) {
            if (file == null) throw new IOException("The file did not open");
            return isText(file.readNBytes(8_192));
        }
    }

    static boolean isText(byte[] start) {
        if (start.length > 1 && start[0] == (byte) 0xff && start[1] == (byte) 0xfe) return true;
        for (byte value : start) if (value == 0) return false;
        return true;
    }

    /** Goes by the file itself. The size in the media store can be from before it changed. */
    static RequestBody content(Context app, Uri source, java.util.function.BiConsumer<Long, Long> progress)
            throws IOException {
        long length;
        try (AssetFileDescriptor file = app.getContentResolver().openAssetFileDescriptor(source, "r")) {
            if (file == null) throw new IOException("The file did not open");
            length = file.getLength();
        }
        return new RequestBody() {
            @Override public MediaType contentType() { return null; }
            @Override public long contentLength() { return length; }
            @Override public void writeTo(BufferedSink sink) throws IOException {
                try (InputStream file = app.getContentResolver().openInputStream(source)) {
                    if (file == null) throw new IOException("The file did not open");
                    byte[] block = new byte[64 * 1024];
                    long sent = 0, next = 0;
                    for (int n; (n = file.read(block)) != -1;) {
                        sink.write(block, 0, n);
                        sent += n;
                        if (progress != null && (sent >= next || sent == length)) {
                            progress.accept(sent, length);
                            next = sent + Math.max(256 * 1024, length / 100);
                        }
                    }
                    if (length >= 0 && length != sent) throw new IOException("The file changed during upload");
                }
            }
        };
    }

    /** Answers only once the media store has the whole file. */
    private static JSONObject save(Context app, JSONObject ask, Computer computer) throws Exception {
        String key = SAVED + ask.getString("id");
        long saved = preferences(app).getLong(key, -1);
        long same = saved < 0 ? same(app, ask) : -1;
        if (same >= 0) saved = same;
        if (saved < 0) {
            saved = ContentUris.parseId(download(app, ask, computer));
            preferences(app).edit().putLong(key, saved).commit();
        }
        JSONObject file = own(app, saved);
        if (file == null) throw new Failed("notSaved");
        JSONObject answer = new JSONObject().put("kind", "saved").put("file", file);
        return same < 0 ? answer : answer.put("wasThere", true);
    }

    /** Its own file is there for the app whatever the owner shares. */
    private static JSONObject own(Context app, long id) throws JSONException {
        try (Cursor row = query(app, FileColumns._ID + "=?", "" + id)) {
            return row.moveToFirst() ? describe(row) : null;
        }
    }

    /** A file that this app just saved, as the computer knows files of the phone. */
    static JSONObject saved(Context app, Uri file) throws IOException, JSONException {
        JSONObject saved = own(app, ContentUris.parseId(file));
        if (saved == null) throw new IOException("The phone did not keep the file");
        return saved;
    }

    /**
     * The file with the same content that is where this one is to go, or -1. An older computer does not say
     * what the content is. What the app may not see is not found, but all that it saved itself is.
     */
    private static long same(Context app, JSONObject ask) throws JSONException {
        String sha256 = ask.optString("sha256");
        String mime = ask.getString("mime");
        String folder = PhoneFiles.folder(mime, place(ask, mime));
        if (sha256.isEmpty() || folder == null) return -1;
        try (Cursor rows = query(app, THERE + " AND " + FileColumns.RELATIVE_PATH + "=? AND " + FileColumns.SIZE + "=?",
                folder + "/", "" + ask.getLong("bytes"))) {
            while (rows.moveToNext()) {
                try (InputStream file = app.getContentResolver().openInputStream(uri(rows.getLong(0)))) {
                    if (file != null && sha256.equals(sha256(file))) return rows.getLong(0);
                } catch (IOException | RuntimeException unreadable) {
                    // It cannot be told whether this is the same, so it is not.
                }
            }
        }
        return -1;
    }

    private static PhoneFiles.Place place(JSONObject ask, String mime) {
        return switch (ask.optString("place")) {
            case "gallery" -> PhoneFiles.Place.GALLERY;
            case "" -> PhoneFiles.usual(mime);
            default -> PhoneFiles.Place.DOWNLOADS;
        };
    }

    static String sha256(InputStream file) throws IOException {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] block = new byte[1 << 16];
            for (int read = file.read(block); read >= 0; read = file.read(block)) digest.update(block, 0, read);
            return HexFormat.of().formatHex(digest.digest());
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    /** Ends only after this many bytes. Fewer or more are not the file that was sent. */
    static final class Exactly extends FilterInputStream {
        private long left;

        Exactly(InputStream bytes, long length) {
            super(bytes);
            left = length;
        }

        @Override public int read() throws IOException {
            int value = in.read();
            count(value < 0 ? -1 : 1);
            return value;
        }

        @Override public int read(byte[] block, int offset, int length) throws IOException {
            int read = in.read(block, offset, length);
            count(read);
            return read;
        }

        private void count(int read) throws IOException {
            if (read > 0) left -= read;
            if (left < 0 || read < 0 && left > 0) throw new IOException("Not the whole file");
        }
    }

    private static Uri download(Context app, JSONObject ask, Computer computer) throws Exception {
        String mime = ask.getString("mime");
        String name = ChatMediaPlugin.fileName(ask.getString("name"), mime);
        try (Response response = computer.download("/files/" + ask.getString("id"))) {
            try {
                InputStream bytes = new Exactly(ChatMediaPlugin.file(response), ask.getLong("bytes"));
                return PhoneFiles.save(app, name, mime, bytes, place(ask, mime));
            } catch (IOException incomplete) {
                throw new Failed("notSaved");
            }
        }
    }
}
