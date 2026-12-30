package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

/**
 * Keeps what the readiness gate says of typical phones in a file, so that the tests of the app's page
 * and of the service read real answers. With {@code WRITE_PHONE_LINE_HEALTH_SAMPLES=1} in the
 * environment it writes the file anew.
 */
public class PhoneLineHealthSamplesTest {
    private static final Path FILE = Path.of(
        "../../../../packages/protocol/src/phone-line-health-samples.json"
    );
    private static final long NOW_MS = 1_766_160_000_000L;
    private static final String LINE = PhoneLineCallController.DEVICE_ROLE_FULL_LINE;
    private static final String OWN = PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION;

    /** A phone on which everything is in order until something is taken away. */
    private static final class Phone {
        private final String role;
        private boolean isPhoneApp;
        private boolean isConnected = true;
        private long heardAtMs = NOW_MS - 1_000L;
        private String backend = PhoneLineNativeAudioCapability.BACKEND_AUTO;
        private boolean hasCallAudio = true;
        private boolean isShizukuRunning = true;
        private boolean isShizukuAllowed = true;
        private boolean hasHeadset;
        private boolean hasHeadsetService;
        private boolean hasSim = true;
        private boolean isInFlight;

        Phone(String role) {
            this.role = role;
            isPhoneApp = LINE.equals(role);
        }

        JSONObject health() throws JSONException {
            boolean isShizukuReady = isShizukuRunning && isShizukuAllowed;
            var audio = PhoneLineNativeAudioCapability.evaluate(
                new PhoneLineNativeAudioCapability.ProbeInputs(
                    false, false, hasCallAudio, hasCallAudio, isShizukuRunning, isShizukuReady, true
                ),
                backend,
                false,
                null
            );
            var checked = PhoneLineReadinessGate.evaluate(new PhoneLineReadinessGate.Inputs(
                "phone",
                role,
                OWN.equals(role),
                isPhoneApp,
                false,
                true,
                isConnected,
                heardAtMs,
                NOW_MS,
                PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
                backend,
                audio,
                hasHeadset,
                hasHeadsetService,
                isShizukuReady,
                false,
                null
            ));
            return PhoneLineReadinessGate.withoutNetwork(checked, hasSim, isInFlight).toDeviceHealthJson();
        }
    }

    private interface Change {
        void to(Phone phone);
    }

    private final JSONObject samples = new JSONObject();

    private void sample(String name, String role, Change change) throws JSONException {
        Phone phone = new Phone(role);
        change.to(phone);
        samples.put(name, phone.health());
    }

    @Test
    public void theSamplesAreWhatTheGateSays() throws Exception {
        sample("not used for calls", PhoneLineCallController.DEVICE_ROLE_DISABLED, phone -> {});

        sample("own phone", OWN, phone -> {});
        sample("own phone, away", OWN, phone -> phone.isConnected = false);
        sample("own phone, silent for long", OWN, phone -> phone.heardAtMs = NOW_MS - 3_600_000L);
        sample("own phone that is the phone app", OWN, phone -> phone.isPhoneApp = true);
        sample("own phone without Shizuku", OWN, phone -> phone.isShizukuRunning = false);
        sample("own phone without Shizuku, away", OWN, phone -> {
            phone.isShizukuRunning = false;
            phone.isConnected = false;
        });
        sample("own phone without the Shizuku permission", OWN, phone -> phone.isShizukuAllowed = false);
        sample("own phone with no sound of calls", OWN, phone -> phone.hasCallAudio = false);
        sample("own phone set to the headset", OWN, phone ->
            phone.backend = PhoneLineNativeAudioCapability.BACKEND_VOCALIS
        );
        sample("own phone without a SIM", OWN, phone -> phone.hasSim = false);
        sample("own phone in airplane mode", OWN, phone -> phone.isInFlight = true);

        sample("line", LINE, phone -> {});
        sample("line without the phone app", LINE, phone -> phone.isPhoneApp = false);
        sample("line without Shizuku", LINE, phone -> phone.isShizukuRunning = false);
        sample("line without its headset", LINE, phone ->
            phone.backend = PhoneLineNativeAudioCapability.BACKEND_VOCALIS
        );
        sample("line without its headset, away", LINE, phone -> {
            phone.backend = PhoneLineNativeAudioCapability.BACKEND_VOCALIS;
            phone.isConnected = false;
        });
        sample("line whose headset has no service", LINE, phone -> {
            phone.backend = PhoneLineNativeAudioCapability.BACKEND_VOCALIS;
            phone.hasHeadset = true;
        });

        if ("1".equals(System.getenv("WRITE_PHONE_LINE_HEALTH_SAMPLES"))) write();
        assertEquals(
            "The gate answers differently now. Write the samples anew.",
            sorted(samples),
            sorted(new JSONObject(Files.readString(FILE)))
        );
    }

    private static Object sorted(Object value) throws JSONException {
        if (value instanceof JSONArray list) {
            List<Object> all = new ArrayList<>();
            for (int i = 0; i < list.length(); i++) all.add(sorted(list.get(i)));
            return all;
        }
        if (!(value instanceof JSONObject object)) return value;
        Map<String, Object> all = new TreeMap<>();
        for (Iterator<?> keys = object.keys(); keys.hasNext();) {
            String key = (String) keys.next();
            all.put(key, sorted(object.get(key)));
        }
        return all;
    }

    private void write() throws IOException, JSONException {
        Files.writeString(FILE, samples.toString(2) + "\n");
    }
}
