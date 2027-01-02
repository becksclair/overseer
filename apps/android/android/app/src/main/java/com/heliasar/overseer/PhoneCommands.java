package com.heliasar.overseer;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSObject;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Runs scripts in Termux, through the service that it has for other apps. What the scripts do is up to
 * the paired computer. Runs on the main looper.
 */
final class PhoneCommands {
    static final String KIND = "run_command";
    static final String TERMUX = "com.termux";
    static final String PERMISSION = TERMUX + ".permission.RUN_COMMAND";
    static final String TERMUX_API = "com.termux.api";
    static final String GET_TERMUX = "https://f-droid.org/packages/com.termux/";
    /** The last line counts, so one that is already there does no harm. */
    static final String ALLOW_EXTERNAL_APPS =
        "mkdir -p ~/.termux && printf '\\nallow-external-apps = true\\n' >> ~/.termux/termux.properties";
    private static final String SERVICE = TERMUX + ".app.RunCommandService";
    private static final String ACTION = TERMUX + ".RUN_COMMAND";
    private static final String BASH = "/data/data/" + TERMUX + "/files/usr/bin/bash";
    /** Termux names the setting when it refuses for want of it. */
    private static final String EXTERNAL_APPS = "allow-external-apps";
    /** How Termux says that a command ran, whatever its exit code. */
    private static final int RAN = -1;
    /** Beyond what the script itself waits for. Termux may have to start first. */
    static final int ANSWER_SECONDS = 12;

    /** `script` goes on by itself. What `look` prints is the answer. */
    record Command(String script, String stdin, String look, int seconds) {
        static Command parse(JSONObject action) throws JSONException {
            JSONObject start = action.optJSONObject("start");
            return new Command(start == null ? null : start.getString("script"),
                start == null ? null : start.getString("stdin"), action.getString("look"), action.getInt("seconds"));
        }
    }

    private static final String STATE = "state";
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Map<String, Consumer<Bundle>> WAITING = new HashMap<>();

    private PhoneCommands() {}

    /** Termux sends its answer here. */
    public static final class Answer extends BroadcastReceiver {
        /**
         * What tells one answer from another. Termux can still answer after Android ended this app and
         * started it again, so it has to be new across processes too.
         */
        static String name(String app) { return app + ".termux." + UUID.randomUUID(); }

        @Override public void onReceive(Context context, Intent intent) {
            Consumer<Bundle> waiting = WAITING.remove(intent.getAction());
            if (waiting != null) waiting.accept(intent.getBundleExtra("result"));
        }
    }

    private static boolean isInstalled(Context app, String name) {
        try {
            app.getPackageManager().getPackageInfo(name, 0);
            return true;
        } catch (PackageManager.NameNotFoundException absent) {
            return false;
        }
    }

    private static boolean takesCommands(Context app) {
        try {
            app.getPackageManager().getPermissionInfo(PERMISSION, 0);
            return true;
        } catch (PackageManager.NameNotFoundException absent) {
            return false;
        }
    }

    /** What is missing, as far as it shows from outside of Termux. Nothing if all of it is there. */
    static String setup(Context app) {
        if (!isInstalled(app, TERMUX)) return "noTermux";
        if (!takesCommands(app)) return "otherTermux";
        return app.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED ? null : "noPermission";
    }

    static boolean hasApi(Context app) { return isInstalled(app, TERMUX_API); }

    /** What Termux said, as the computer takes it. */
    static JSObject answer(Bundle result) {
        if (result == null) return failed("Termux gave no answer.");
        if (result.getInt("err", RAN) == RAN)
            return new JSObject().put("status", "ran").put("stdout", result.getString("stdout", ""));
        String why = result.getString("errmsg", "");
        return why.contains(EXTERNAL_APPS) ? needs("externalApps") : failed("Termux refused it: " + why);
    }

    private static SharedPreferences preferences(Context app) {
        return app.getSharedPreferences("phone-commands", Context.MODE_PRIVATE);
    }

    /**
     * What the settings show. Only Termux knows its own half. It also notifies the owner each time
     * it refuses, so it is asked only if its last answer may be out of date.
     */
    static void state(Context app, Consumer<JSObject> done) {
        Consumer<String> tell = state -> done.accept(new JSObject().put("state", state).put("api", hasApi(app)));
        String setup = setup(app);
        String known = setup == null ? preferences(app).getString(STATE, null) : setup;
        if (known != null) tell.accept(known);
        else run(app, new Command(null, null, "echo", 0), answer -> tell.accept(stateIn(answer)));
    }

    /** The owner may be changing it. */
    static void askAgain(Context app) { preferences(app).edit().remove(STATE).apply(); }

    private static String stateIn(JSObject answer) {
        return "ran".equals(answer.optString("status")) ? "ready" : answer.optString("setup", "noAnswer");
    }

    private static JSObject needs(String setup) {
        return PhoneActions.unavailable("Termux is not set up for this yet.").put("setup", setup);
    }

    private static JSObject failed(String why) { return PhoneActions.unavailable(why); }

    static void run(Context app, Command command, Consumer<JSObject> done) {
        String setup = setup(app);
        if (setup != null) {
            done.accept(needs(setup));
            return;
        }
        String id = Answer.name(app.getPackageName());
        Runnable silent = () -> {
            if (WAITING.remove(id) != null) done.accept(failed("Termux did not answer.").put("uncertain", true));
        };
        WAITING.put(id, result -> {
            MAIN.removeCallbacks(silent);
            JSObject answer = answer(result);
            preferences(app).edit().putString(STATE, stateIn(answer)).apply();
            if (!hasApi(app)) answer.put("termuxApi", false);
            done.accept(answer);
        });
        PendingIntent reply = PendingIntent.getBroadcast(app, 0, new Intent(app, Answer.class).setAction(id),
            PendingIntent.FLAG_ONE_SHOT | PendingIntent.FLAG_MUTABLE);
        try {
            if (command.script() != null) start(app, command.script(), command.stdin(), null);
            start(app, command.look(), null, reply);
            MAIN.postDelayed(silent, (command.seconds() + ANSWER_SECONDS) * 1_000L);
        } catch (RuntimeException refused) {
            WAITING.remove(id);
            done.accept(failed("Android refused it: " + refused.getMessage()));
        }
    }

    /**
     * As a foreground service, because Android starts no other kind of a Termux that has not been used
     * for a while. It is allowed from the background too, since Termux targets an early Android.
     */
    private static void start(Context app, String script, String stdin, PendingIntent reply) {
        app.startForegroundService(new Intent(ACTION).setClassName(TERMUX, SERVICE)
            .putExtra(ACTION + "_PATH", BASH)
            .putExtra(ACTION + "_ARGUMENTS", new String[]{"-c", script})
            .putExtra(ACTION + "_STDIN", stdin)
            .putExtra(ACTION + "_BACKGROUND", true)
            .putExtra(ACTION + "_PENDING_INTENT", reply));
    }
}
