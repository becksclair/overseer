package com.heliasar.overseer;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Gainmap;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.Rect;
import android.graphics.RectF;
import android.location.Location;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.face.Face;
import com.google.mlkit.vision.face.FaceDetection;
import com.google.mlkit.vision.face.FaceDetector;
import com.google.mlkit.vision.face.FaceDetectorOptions;
import com.heliasar.overseer.ExifBlock.Folder;
import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

/** Looks at pictures, cuts them, and writes them with everything that the camera noted. */
final class PhotoStills {
    /** Large enough to see eyes and focus, and far quicker than the full picture. */
    private static final int LOOK_PIXELS = 2_048;
    private static final int QUALITY = 97;
    private static final int SHARP_PIXELS = 160;
    private static final DateTimeFormatter EXIF_TIME = DateTimeFormatter.ofPattern("yyyy:MM:dd HH:mm:ss"),
        EXIF_OFFSET = DateTimeFormatter.ofPattern("xxx");

    /** An upright picture of moderate size, and who is in it. The caller recycles it. */
    record Look(Bitmap picture, List<PhotoScore.Face> faces, double sharpness) {}

    private PhotoStills() {}

    static Look look(byte[] jpeg) throws Exception {
        var size = new BitmapFactory.Options();
        size.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(jpeg, 0, jpeg.length, size);
        var smaller = new BitmapFactory.Options();
        smaller.inSampleSize = 1;
        while (Math.max(size.outWidth, size.outHeight) / (smaller.inSampleSize * 2) >= LOOK_PIXELS) smaller.inSampleSize *= 2;
        Bitmap raw = decode(jpeg, smaller);
        Bitmap upright = scaled(raw, LOOK_PIXELS, turn(jpeg));
        raw.recycle();

        var options = new FaceDetectorOptions.Builder().setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_ACCURATE)
            .setClassificationMode(FaceDetectorOptions.CLASSIFICATION_MODE_ALL).setMinFaceSize(0.03f).build();
        var faces = new ArrayList<PhotoScore.Face>();
        try (FaceDetector detector = FaceDetection.getClient(options)) {
            for (Face face : Tasks.await(detector.process(InputImage.fromBitmap(upright, 0)), 10, TimeUnit.SECONDS)) {
                Rect box = face.getBoundingBox();
                faces.add(new PhotoScore.Face(new NormalizedBox((double) box.left / upright.getWidth(),
                    (double) box.top / upright.getHeight(), (double) box.right / upright.getWidth(),
                    (double) box.bottom / upright.getHeight()),
                    less(face.getLeftEyeOpenProbability(), face.getRightEyeOpenProbability()),
                    wide(face.getSmilingProbability()), sharpness(upright, box)));
            }
        }
        List<NormalizedBox> posing = PhotoFraming.posing(faces.stream().map(PhotoScore.Face::box).toList());
        return new Look(upright, posing.stream().map(box -> faces.stream()
            .filter(face -> face.box() == box).findFirst().orElseThrow()).toList(),
            sharpness(upright, new Rect(0, 0, upright.getWidth(), upright.getHeight())));
    }

    private static Double less(Float one, Float other) {
        return one == null ? wide(other) : other == null ? wide(one) : wide(Math.min(one, other));
    }

    private static Double wide(Float value) { return value == null ? null : (double) value; }

    private static Bitmap decode(byte[] jpeg, BitmapFactory.Options options) throws IOException {
        Bitmap picture = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.length, options);
        if (picture == null) throw new IOException("The phone cannot read this picture");
        return picture;
    }

    /** How far the picture has to turn to stand upright. Some phones turn the pixels, others only note it. */
    static int turn(byte[] jpeg) throws IOException {
        Integer noted = JpegMetadata.exif(jpeg).number(Folder.IMAGE, ExifBlock.ORIENTATION);
        return noted == null ? 0 : switch (noted) {
            case 6 -> 90;
            case 3 -> 180;
            case 8 -> 270;
            default -> 0;
        };
    }

    /** An upright copy with at most this many pixels along its longer side. */
    static Bitmap scaled(Bitmap raw, int most, int turn) {
        float scale = Math.min(1, (float) most / Math.max(raw.getWidth(), raw.getHeight()));
        boolean lies = turn % 180 != 0;
        int width = Math.max(1, Math.round(scale * (lies ? raw.getHeight() : raw.getWidth())));
        int height = Math.max(1, Math.round(scale * (lies ? raw.getWidth() : raw.getHeight())));
        Matrix matrix = new Matrix();
        matrix.postTranslate(-raw.getWidth() / 2f, -raw.getHeight() / 2f);
        matrix.postRotate(turn);
        matrix.postScale(scale, scale);
        matrix.postTranslate(width / 2f, height / 2f);
        return drawn(raw, width, height, matrix);
    }

    private static Bitmap drawn(Bitmap source, int width, int height, Matrix matrix) {
        Bitmap result = source.getColorSpace() == null ? Bitmap.createBitmap(width, height, source.getConfig())
            : Bitmap.createBitmap(width, height, source.getConfig(), source.hasAlpha(), source.getColorSpace());
        var paint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.ANTI_ALIAS_FLAG | Paint.DITHER_FLAG);
        paint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.SRC));
        new Canvas(result).drawBitmap(source, matrix, paint);
        return result;
    }

    private static double sharpness(Bitmap picture, Rect part) {
        var inside = new Rect(part);
        if (!inside.intersect(0, 0, picture.getWidth(), picture.getHeight())) return 0;
        // One size for all, so that someone farther away does not count as less sharp.
        float scale = Math.min(1, (float) SHARP_PIXELS / Math.max(inside.width(), inside.height()));
        int width = Math.max(1, Math.round(inside.width() * scale)), height = Math.max(1, Math.round(inside.height() * scale));
        Bitmap small = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        new Canvas(small).drawBitmap(picture, inside, new Rect(0, 0, width, height), new Paint(Paint.FILTER_BITMAP_FLAG));
        int[] pixels = new int[width * height];
        small.getPixels(pixels, 0, width, 0, 0, width, height);
        small.recycle();
        for (int i = 0; i < pixels.length; i++) pixels[i] =
            (Color.red(pixels[i]) * 77 + Color.green(pixels[i]) * 150 + Color.blue(pixels[i]) * 29) >> 8;
        return PhotoScore.sharpness(pixels, width, height);
    }

    static byte[] jpeg(Bitmap picture, int quality) {
        var bytes = new ByteArrayOutputStream();
        picture.compress(Bitmap.CompressFormat.JPEG, quality, bytes);
        return bytes.toByteArray();
    }

    /** All faces of a burst on one sheet, a row for each picture and a column for each person. Null without faces. */
    static Bitmap sheet(List<Look> looks) {
        int people = looks.stream().mapToInt(look -> look.faces().size()).max().orElse(0);
        if (people == 0) return null;
        final int cell = Math.max(160, Math.min(320, 1_280 / people)), label = 48;
        Bitmap sheet = Bitmap.createBitmap(label + people * cell, looks.size() * cell, Bitmap.Config.ARGB_8888);
        var canvas = new Canvas(sheet);
        canvas.drawColor(Color.BLACK);
        var paint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.ANTI_ALIAS_FLAG);
        paint.setColor(Color.WHITE);
        paint.setTextSize(36);
        for (int row = 0; row < looks.size(); row++) {
            Look look = looks.get(row);
            canvas.drawText("" + (row + 1), 12, row * cell + cell / 2f + 12, paint);
            for (int column = 0; column < look.faces().size(); column++) {
                NormalizedBox box = look.faces().get(column).box();
                int width = look.picture().getWidth(), height = look.picture().getHeight();
                float x = (float) (box.xMin() + box.xMax()) / 2 * width, y = (float) (box.yMin() + box.yMax()) / 2 * height;
                float reach = (float) Math.max((box.xMax() - box.xMin()) * width, (box.yMax() - box.yMin()) * height) * 0.7f;
                var target = new RectF(label + column * cell, row * cell, label + (column + 1) * cell, (row + 1) * cell);
                canvas.save();
                canvas.clipRect(target);
                var matrix = new Matrix();
                matrix.setRectToRect(new RectF(x - reach, y - reach, x + reach, y + reach), target, Matrix.ScaleToFit.FILL);
                canvas.drawBitmap(look.picture(), matrix, paint);
                canvas.restore();
            }
        }
        return sheet;
    }

    /** The finished picture as a file, and how it was cut. */
    record Finished(File file, PhotoCrop crop, int width, int height) {}

    /**
     * Cuts and straightens a picture at its full quality, with its HDR part. The file keeps everything that the
     * original says about itself. Where nothing would change, it is the original.
     *
     * @param wanted the part to keep in the upright picture, null for all of it
     * @param degrees clockwise
     */
    static Finished finish(byte[] jpeg, NormalizedBox wanted, double degrees, List<NormalizedBox> faces, File folder)
            throws IOException {
        var size = new BitmapFactory.Options();
        size.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(jpeg, 0, jpeg.length, size);
        int turn = turn(jpeg);
        boolean lies = turn % 180 != 0;
        int width = lies ? size.outHeight : size.outWidth, height = lies ? size.outWidth : size.outHeight;
        PhotoCrop crop = PhotoCrop.fit(width, height, wanted, degrees, faces);
        File file = File.createTempFile("photo", ".jpg", folder);
        if (crop.isWhole(width, height)) {
            Files.write(file.toPath(), jpeg);
            return new Finished(file, crop, width, height);
        }

        Bitmap raw = decode(jpeg, null);
        Bitmap cut = cut(raw, turn, crop, 1);
        Gainmap light = raw.getGainmap();
        if (light != null) {
            Bitmap part = light.getGainmapContents();
            // It is smaller than the picture that it brightens.
            cut.setGainmap(new Gainmap(light, cut(part, turn, crop, (float) part.getWidth() / raw.getWidth())));
        }
        raw.recycle();
        var bytes = new ByteArrayOutputStream();
        if (!cut.compress(Bitmap.CompressFormat.JPEG, QUALITY, bytes)) throw new IOException("The phone cannot write this picture");
        Files.write(file.toPath(), JpegMetadata.carry(jpeg, bytes.toByteArray(), cut.getWidth(), cut.getHeight(),
            (old, room) -> preview(cut, old, room)));
        var finished = new Finished(file, crop, cut.getWidth(), cut.getHeight());
        cut.recycle();
        return finished;
    }

    /** As large as the old one, if it fits. */
    private static JpegMetadata.Small preview(Bitmap picture, byte[] old, int room) throws IOException {
        var size = new BitmapFactory.Options();
        size.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(old, 0, old.length, size);
        Bitmap small = scaled(picture, Math.max(size.outWidth, size.outHeight), 0);
        for (int quality = 90; quality >= 10; quality -= 20) {
            byte[] jpeg = jpeg(small, quality);
            if (jpeg.length <= room) return new JpegMetadata.Small(jpeg, small.getWidth(), small.getHeight());
        }
        throw new IOException("There is no room for the small preview");
    }

    private static Bitmap cut(Bitmap raw, int turn, PhotoCrop crop, float scale) {
        boolean lies = turn % 180 != 0;
        int width = Math.max(1, (int) Math.round(crop.width() * scale)), height = Math.max(1, (int) Math.round(crop.height() * scale));
        var matrix = new Matrix();
        matrix.postTranslate(-raw.getWidth() / 2f, -raw.getHeight() / 2f);
        matrix.postRotate(turn);
        matrix.postTranslate((lies ? raw.getHeight() : raw.getWidth()) / 2f, (lies ? raw.getWidth() : raw.getHeight()) / 2f);
        matrix.postTranslate((float) -crop.centerX() * scale, (float) -crop.centerY() * scale);
        matrix.postRotate((float) crop.degrees());
        matrix.postTranslate(width / 2f, height / 2f);
        return drawn(raw, width, height, matrix);
    }

    /** A picture as the camera made it, with the time and the place if the camera left them out. */
    static byte[] original(byte[] jpeg, long atMs, Location place) throws IOException {
        ExifBlock exif = JpegMetadata.exif(jpeg);
        ZonedDateTime at = Instant.ofEpochMilli(atMs).atZone(ZoneId.systemDefault());
        boolean needsTime = !exif.has(Folder.EXIF, ExifBlock.TAKEN), needsOffset = !exif.has(Folder.EXIF, ExifBlock.TAKEN_OFFSET);
        boolean needsPlace = place != null && !exif.hasPlace();
        if (!needsTime && !needsOffset && !needsPlace) return jpeg;
        if (needsTime) exif.text(Folder.EXIF, ExifBlock.TAKEN, EXIF_TIME.format(at));
        if (needsOffset) exif.text(Folder.EXIF, ExifBlock.TAKEN_OFFSET, EXIF_OFFSET.format(at));
        if (needsPlace) exif.place(place.getLatitude(), place.getLongitude());
        return JpegMetadata.withExif(jpeg, exif);
    }
}
