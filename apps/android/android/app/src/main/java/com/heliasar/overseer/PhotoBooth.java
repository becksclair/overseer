package com.heliasar.overseer;

import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import java.io.ByteArrayInputStream;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Prepares, times and takes pictures with the live camera. The assistant directs the people and decides what
 * is a good picture. The phone measures, counts down and presses the shutter, because that cannot wait for
 * speech. Runs on the main thread.
 */
final class PhotoBooth implements LiveCameraSession.PhotoWatch {
    interface Camera {
        /**
         * Has the camera on for this call. Tells why it cannot, or null. The owner may have to allow it first,
         * and `wanted` says whether it still matters then.
         */
        void on(String sessionId, int connectionEpoch, String facing, BooleanSupplier wanted, Consumer<String> done);
        void off();
        /** Null while the camera is off. */
        LiveCameraSession session();
        LiveCameraOverlay overlay();
        void lensChanged();
    }

    /** One more picture often follows, and every change of the camera interrupts the live view. */
    private static final long READY_MS = 3 * 60_000;
    private static final long FIRST_FRAME_MS = 10_000;
    /** The exposure of a camera that was just opened needs some frames. */
    private static final int WARM_FRAMES = 3;
    private static final long NEWS_MS = 700, STILL_THERE_MS = 4_000;
    /** Another app that takes the camera just ends the frames. A burst would then wait for it without an end. */
    private static final long LOST_MS = 3_000;
    private static final long LAMP_MS = 120;
    private static final DateTimeFormatter NAME = DateTimeFormatter.ofPattern("'IMG_'yyyyMMdd_HHmmss");

    private static final class Ask {
        final PhotoRequest request;
        final boolean takes;
        private Consumer<JSObject> reply;
        PhotoPlan plan;
        int said = -1;
        boolean shot;
        private JSObject answer;

        Ask(PhoneAction action, Consumer<JSObject> reply) {
            this.request = action.photo();
            this.takes = PhotoRequest.TAKE.equals(action.kind());
            this.reply = reply;
        }

        void answer(JSObject result) {
            if (answer != null) return;
            answer = result;
            reply.accept(result);
        }

        /** The question came again over a new connection, so the answer goes there. */
        void askedAgain(Consumer<JSObject> reply) {
            this.reply = reply;
            if (answer != null) reply.accept(answer);
        }
    }

    private final Context app;
    private final Camera camera;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Runnable tick = this::tick;
    private final Runnable rest = this::rest;
    private final Runnable blind = () -> dead("The camera shows no picture. Another app may be using it.");
    private final Runnable lost =
        () -> dead("The camera stopped showing a picture, so none was taken. Another app may be using it.");
    private PhotoSounds sounds;
    private Ask active, last;
    private PhotoFraming latest, told;
    private long toldAt;
    private int frames;

    PhotoBooth(Context context, Camera camera) {
        this.app = context.getApplicationContext();
        this.camera = camera;
    }

    void run(String sessionId, int epoch, PhoneAction action, BooleanSupplier current, Consumer<JSObject> reply) {
        if (!current.getAsBoolean()) return;
        if (PhotoRequest.STOP.equals(action.kind())) {
            reply.accept(new JSObject().put("status", stop() ? "stopped" : "nothing_to_stop"));
            return;
        }
        PhotoRequest request = action.photo();
        if (request.off()) {
            camera.off();
            reply.accept(new JSObject().put("status", "camera").put("on", false));
            return;
        }
        Consumer<JSObject> there = result -> {
            if (current.getAsBoolean()) reply.accept(result);
        };
        if (last != null && last.request.upload().equals(request.upload())) {
            last.askedAgain(there);
            return;
        }
        stop();
        var ask = new Ask(action, there);
        active = last = ask;
        camera.on(sessionId, epoch, request.facing(), () -> active == ask, refusal -> {
            if (active != ask) return;
            if (refusal != null) fail(refusal);
            else prepare(ask);
        });
    }

    private void prepare(Ask ask) {
        LiveCameraSession session = camera.session();
        boolean forPhotos = ask.takes || ask.request.setUp();
        String before = session.facing();
        frames = 0;
        latest = told = null;
        try {
            session.prepare(ask.request.facing(), forPhotos ? this : null);
        } catch (Exception error) {
            fail("This camera cannot take full pictures: " + error.getMessage());
            return;
        }
        // A lens that did not open has already ended the session.
        if (active != ask) return;
        if (!session.facing().equals(before)) camera.lensChanged();
        double zoom = session.zoom(ask.request.zoom());
        main.removeCallbacks(rest);
        if (!forPhotos) {
            rest();
            end(ask, new JSObject().put("status", "camera").put("on", true)
                .put("camera", name(session)).put("zoom", PhotoFraming.two(zoom)));
            return;
        }
        if (sounds == null) sounds = new PhotoSounds();
        camera.overlay().enlarge();
        main.postDelayed(blind, FIRST_FRAME_MS);
    }

    private static String name(LiveCameraSession session) { return "user".equals(session.facing()) ? "front" : "rear"; }

    @Override public void onFraming(PhotoFraming framing) {
        latest = framing;
        frames++;
        long now = SystemClock.elapsedRealtime();
        if (camera.overlay() != null) camera.overlay().turnCount(framing.level());
        Ask ask = active;
        main.removeCallbacks(lost);
        if (ask != null && ask.plan != null) {
            ask.plan.seen(framing.whole(), now);
            main.postDelayed(lost, LOST_MS);
        }
        report(framing, now);
        if (ask == null || ask.plan != null || frames < WARM_FRAMES) return;

        main.removeCallbacks(blind);
        if (!ask.takes) {
            end(ask, new JSObject().put("status", "camera").put("on", true).put("framing", json(framing)));
            return;
        }
        PhotoRequest request = ask.request;
        ask.plan = new PhotoPlan(request.people(), request.settleSeconds() * 1_000L, request.countdownSeconds(),
            request.waitSeconds() * 1_000L, now);
        ask.plan.seen(framing.whole(), now);
        main.postDelayed(lost, LOST_MS);
        tick();
    }

    private static JSONObject json(PhotoFraming framing) {
        try {
            return framing.json();
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    /** She hears how they stand when it changes, and now and then that it is still so. */
    private void report(PhotoFraming framing, long now) {
        LiveCameraSession session = camera.session();
        // During the countdown nothing should make her speak.
        if (session == null || active != null && active.said >= 0) return;
        long since = now - toldAt;
        if (told != null && since < (framing.differs(told) ? NEWS_MS : STILL_THERE_MS)) return;
        told = framing;
        toldAt = now;
        SecureCredentialPlugin.reportCamera(session.sessionId(), "framing", json(framing));
    }

    private void tick() {
        Ask ask = active;
        LiveCameraSession session = camera.session();
        if (ask == null || ask.plan == null || ask.shot || session == null) return;
        long now = SystemClock.elapsedRealtime();
        PhotoPlan.Step step = ask.plan.at(now);
        switch (step.phase()) {
            case WAITING -> {}
            case COUNTING -> {
                if (step.left() != ask.said) count(ask, session, step.left());
            }
            case GAVE_UP -> {
                end(ask, new JSObject().put("status", "not_ready").put("framing", json(latest)));
                return;
            }
            case SHOOT -> {
                shoot(ask, session);
                return;
            }
        }
        main.postDelayed(tick, Math.max(5, ask.plan.nextAt(now) - now));
    }

    private void count(Ask ask, LiveCameraSession session, int left) {
        if (ask.said < 0) SecureCredentialPlugin.reportCamera(session.sessionId(), "countdown",
            new JSObject().put("seconds", left).put("framing", json(latest)));
        ask.said = left;
        camera.overlay().count(left);
        sounds.tick(left == 1);
        if (left == Math.min(2, ask.request.countdownSeconds())) session.focusOn(latest.faces());
        if (left == 1) return;
        // Not in the last second, when it would still disturb the exposure.
        session.lamp(true);
        main.postDelayed(() -> session.lamp(false), LAMP_MS);
    }

    private void shoot(Ask ask, LiveCameraSession session) {
        if (!session.canShoot()) {
            fail("The camera stopped, so no picture was taken.");
            return;
        }
        ask.shot = true;
        camera.overlay().flash();
        session.shoot(ask.request.shots(), worker, sounds::shutter, (stills, failure) -> {
            // They may move now, before the pictures are saved.
            if (!stills.isEmpty()) SecureCredentialPlugin.reportCamera(session.sessionId(), "taken",
                new JSObject().put("shots", stills.size()));
            JSObject result;
            try {
                result = stills.isEmpty() ? PhotoBooth.failed("The camera took no picture: " + failure) : keep(ask, stills);
            } catch (Exception error) {
                result = failed("The phone could not save the pictures: " + error.getMessage());
            }
            JSObject answer = result;
            main.post(() -> end(ask, answer));
        });
    }

    /** Saves the originals first, so that nothing that goes wrong later can lose them. */
    private JSObject keep(Ask ask, List<LiveCameraSession.Still> stills) throws Exception {
        String name = NAME.format(Instant.ofEpochMilli(stills.get(0).atMs()).atZone(ZoneId.systemDefault()));
        var files = new ArrayList<JSONObject>();
        for (var still : stills) {
            byte[] jpeg = PhotoStills.original(still.jpeg(), still.atMs(), still.place());
            try (var bytes = new ByteArrayInputStream(jpeg)) {
                Uri saved = PhoneFiles.save(app, name + "_" + (files.size() + 1) + ".jpg", "image/jpeg", bytes);
                JSONObject about = PhoneMedia.saved(app, saved);
                PhotoFinish.remember(about.getLong("id"), still.straighten());
                files.add(about);
            }
        }

        var looks = new ArrayList<PhotoStills.Look>();
        for (var still : stills) looks.add(PhotoStills.look(still.jpeg()));
        var upload = new PhotoUpload(app, ask.request.upload());
        for (int i = 0; i < looks.size(); i++) {
            var small = PhotoStills.scaled(looks.get(i).picture(), 1_024, 0);
            upload.send("" + (i + 1), PhotoStills.jpeg(small, 85));
            small.recycle();
        }
        var sheet = PhotoStills.sheet(looks);
        if (sheet != null) upload.send("faces", PhotoStills.jpeg(sheet, 90));

        double sharpest = looks.stream().flatMap(look -> look.faces().stream())
            .mapToDouble(PhotoScore.Face::sharpness).max().orElse(0);
        var shots = new JSONArray();
        for (int i = 0; i < looks.size(); i++) {
            var faces = new JSONArray();
            for (var face : looks.get(i).faces()) {
                List<String> cut = PhotoFraming.cutOff(face.box());
                faces.put(new JSONObject()
                    .put("x", PhotoFraming.two((face.box().xMin() + face.box().xMax()) / 2))
                    .put("y", PhotoFraming.two((face.box().yMin() + face.box().yMax()) / 2))
                    .put("faceHeight", PhotoFraming.two(PhotoFraming.height(face.box())))
                    .put("eyesOpen", face.eyesOpen() == null ? null : PhotoFraming.two(face.eyesOpen()))
                    .put("smile", face.smile() == null ? null : PhotoFraming.two(face.smile()))
                    .put("sharpness", sharpest == 0 ? null : PhotoFraming.two(face.sharpness() / sharpest))
                    .put("cutOff", cut.isEmpty() ? null : new JSONArray(cut)));
            }
            shots.put(new JSONObject().put("file", files.get(i)).put("faces", faces)
                .put("straightenDegrees", Math.round(stills.get(i).straighten() * 10) / 10.0));
        }
        int best = PhotoScore.best(looks.stream().map(PhotoStills.Look::faces).toList(),
            looks.stream().map(PhotoStills.Look::sharpness).toList());
        looks.forEach(look -> look.picture().recycle());
        return new JSObject().put("status", "photos").put("shots", shots).put("best", best + 1);
    }

    private static JSObject failed(String why) { return PhoneActions.unavailable(why); }

    private void fail(String why) {
        if (active != null && !active.shot) end(active, failed(why));
    }

    /** The next request then opens the camera anew. */
    private void dead(String why) {
        if (active == null || active.shot) return;
        fail(why);
        camera.off();
    }

    private void end(Ask ask, JSObject result) {
        ask.answer(result);
        if (active != ask) return;
        active = null;
        // The next news starts afresh.
        told = null;
        main.removeCallbacks(tick);
        main.removeCallbacks(blind);
        main.removeCallbacks(lost);
        if (camera.overlay() != null) {
            camera.overlay().count(0);
            // The finished picture appears in the conversation below.
            if (ask.shot) camera.overlay().shrink();
        }
        // Without a picture to come nobody needs directions. A request that replaces this one comes first.
        boolean goesOn = "photos".equals(result.optString("status")) || "camera".equals(result.optString("status"));
        main.removeCallbacks(rest);
        main.postDelayed(rest, goesOn ? READY_MS : 0);
    }

    /** Whether a picture was still to come. Once the shutter went, it is taken. */
    private boolean stop() {
        if (active == null || active.shot) return false;
        end(active, new JSObject().put("status", "stopped"));
        return true;
    }

    private void rest() {
        main.removeCallbacks(rest);
        if (sounds != null) sounds.release();
        sounds = null;
        if (camera.overlay() != null) camera.overlay().shrink();
        LiveCameraSession session = camera.session();
        if (session == null) return;
        try {
            session.prepare(null, null);
        } catch (Exception error) {
            camera.off();
        }
    }

    void cameraStopped(String reason) {
        main.removeCallbacks(rest);
        fail(switch (reason) {
            case "backgrounded" -> "Overseer left the screen, which turns the camera off. No picture was taken.";
            case "screen_locked" -> "The phone locked, which turns the camera off. No picture was taken.";
            case "user" -> "The owner turned the camera off. No picture was taken.";
            case "call_ended" -> "The call ended. No picture was taken.";
            default -> "The camera stopped. No picture was taken.";
        });
        if (sounds != null) sounds.release();
        sounds = null;
    }
}
