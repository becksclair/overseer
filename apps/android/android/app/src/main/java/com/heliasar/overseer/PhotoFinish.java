package com.heliasar.overseer;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import com.getcapacitor.JSObject;
import java.nio.file.Files;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import org.json.JSONObject;

/** Straightens and cuts a picture of this phone at its full quality, next to the original. */
final class PhotoFinish {
    private static final int SHOWN_PIXELS = 2_048;
    private static final DateTimeFormatter NAME = DateTimeFormatter.ofPattern("'IMG_'yyyyMMdd_HHmmss'.jpg'");
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();

    /** How each of the last pictures has to turn. Without it, only what is asked for is straightened. */
    private static final Map<Long, Double> STRAIGHTEN = new LinkedHashMap<>() {
        @Override protected boolean removeEldestEntry(Map.Entry<Long, Double> eldest) { return size() > 256; }
    };

    private PhotoFinish() {}

    static void remember(long id, double degrees) {
        synchronized (STRAIGHTEN) { STRAIGHTEN.put(id, degrees); }
    }

    private static double degrees(long id) {
        synchronized (STRAIGHTEN) { return STRAIGHTEN.getOrDefault(id, 0.0); }
    }

    static void run(Context app, PhoneAction action, Consumer<JSObject> reply) {
        var main = new Handler(Looper.getMainLooper());
        WORKER.execute(() -> {
            JSObject result;
            try {
                result = finish(app, action.photo());
            } catch (Exception | OutOfMemoryError error) {
                result = PhoneActions.unavailable("The phone could not finish the picture: " + error.getMessage());
            }
            JSObject answer = result;
            main.post(() -> reply.accept(answer));
        });
    }

    private static JSObject finish(Context app, PhotoRequest request) throws Exception {
        PhoneMedia.Shown original = PhoneMedia.forAnotherApp(app, request.file());
        if (original == null) return PhoneActions.unavailable("That picture is no longer on the phone.");
        if (!"image/jpeg".equals(original.type()))
            return PhoneActions.unavailable("This cuts only JPEG photos, and that file is " + original.type() + ".");
        boolean places = app.checkSelfPermission(Manifest.permission.ACCESS_MEDIA_LOCATION) == PackageManager.PERMISSION_GRANTED;
        Uri whole = places ? MediaStore.setRequireOriginal(original.uri()) : original.uri();
        byte[] jpeg;
        try (var bytes = app.getContentResolver().openInputStream(whole)) {
            jpeg = bytes.readAllBytes();
        }

        PhotoStills.Look look = PhotoStills.look(jpeg);
        look.picture().recycle();
        double degrees = request.straighten() == null ? degrees(request.file().id()) : request.straighten();
        var finished = PhotoStills.finish(jpeg, request.crop(), degrees,
            look.faces().stream().map(PhotoScore.Face::box).toList(), app.getCacheDir());
        try (var bytes = Files.newInputStream(finished.file().toPath())) {
            Uri saved = PhoneFiles.save(app, LocalDateTime.now().format(NAME), "image/jpeg", bytes, PhoneFiles.Place.CAMERA);
            show(app, request.upload(), finished.file().getPath());
            JSONObject about = PhoneMedia.saved(app, saved);
            return new JSObject().put("status", "photo").put("file", about)
                .put("straightenedDegrees", Math.round(finished.crop().degrees() * 10) / 10.0);
        } finally {
            finished.file().delete();
        }
    }

    private static void show(Context app, String upload, String path) throws Exception {
        var options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(path, options);
        options.inJustDecodeBounds = false;
        options.inSampleSize = 1;
        while (Math.max(options.outWidth, options.outHeight) / (options.inSampleSize * 2) >= SHOWN_PIXELS) options.inSampleSize *= 2;
        // A picture that stayed as it was still has its orientation only noted.
        var small = PhotoStills.scaled(BitmapFactory.decodeFile(path, options), SHOWN_PIXELS,
            PhotoStills.turn(Files.readAllBytes(java.nio.file.Path.of(path))));
        new PhotoUpload(app, upload).send("photo", PhotoStills.jpeg(small, 90));
        small.recycle();
    }
}
