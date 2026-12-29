package com.heliasar.overseer;

import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.ParcelFileDescriptor;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.FileInputStream;
import java.io.IOException;
import java.util.function.BooleanSupplier;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Takes over the calls and the pairing of the test app, so it runs only on a disposable emulator. */
@RunWith(AndroidJUnit4.class)
public class PhoneLineStandbyServiceTest {
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();

    @Test
    public void aLineThatIsTakenAwayAndGivenBackAtOnceStandsBy() throws Exception {
        assumeTrue("1".equals(InstrumentationRegistry.getArguments().getString("phoneLineStandby")));
        SharedPreferences pairing = context.getSharedPreferences("overseer-secure-credentials", 0);
        assertTrue(pairing.edit().putString("encrypted-device-config", "unreadable").commit());
        shell("cmd role add-role-holder android.app.role.DIALER " + context.getPackageName());
        until(() -> PhoneLineCallController.isDialerRoleHeld(context));

        PhoneLineCallController line = PhoneLineCallController.getInstance(context);
        line.applyRemoteDeviceRole(PhoneLineCallController.DEVICE_ROLE_FULL_LINE);
        until(this::standsBy);
        // On the main thread, onDestroy of the service cannot run between the two.
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
            line.applyRemoteDeviceRole(PhoneLineCallController.DEVICE_ROLE_DISABLED);
            line.applyRemoteDeviceRole(PhoneLineCallController.DEVICE_ROLE_FULL_LINE);
        });
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();
        until(this::standsBy);

        // As after a start that Android refused in the background.
        PhoneLineStandbyService.sync(context, false);
        until(() -> !standsBy());
        try (ActivityScenario<MainActivity> ignored = ActivityScenario.launch(MainActivity.class)) {
            until(this::standsBy);
        }

        line.applyRemoteDeviceRole(PhoneLineCallController.DEVICE_ROLE_DISABLED);
        until(() -> !standsBy());
    }

    private boolean standsBy() {
        return shell("dumpsys activity services " + context.getPackageName() + "/" + PhoneLineStandbyService.class.getName())
            .contains("isForeground=true");
    }

    private static void until(BooleanSupplier done) throws InterruptedException {
        for (int i = 0; i < 150 && !done.getAsBoolean(); i++) Thread.sleep(100);
        assertTrue(done.getAsBoolean());
    }

    private static String shell(String command) {
        try (FileInputStream out = new ParcelFileDescriptor.AutoCloseInputStream(
            InstrumentationRegistry.getInstrumentation().getUiAutomation().executeShellCommand(command)
        )) {
            return new String(out.readAllBytes());
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }
}
