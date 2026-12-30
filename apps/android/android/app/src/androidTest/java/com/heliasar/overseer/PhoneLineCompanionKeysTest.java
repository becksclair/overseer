package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeFalse;
import static org.junit.Assume.assumeTrue;

import android.Manifest;
import android.app.AppOpsManager;
import android.app.UiAutomation;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.telecom.Call;
import android.telecom.DisconnectCause;
import android.telecom.TelecomManager;
import android.telephony.PreciseCallState;
import android.telephony.TelephonyCallback;
import android.telephony.TelephonyManager;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.FileInputStream;
import java.io.IOException;
import java.util.function.BooleanSupplier;
import org.junit.After;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Places calls on the virtual modem of a disposable emulator whose phone app is another one. Start
 * it with {@code -e phoneLineCompanion 1}.
 */
@RunWith(AndroidJUnit4.class)
public class PhoneLineCompanionKeysTest {
    private static final String NUMBER = "5550100";
    private static final String OWNERS_NUMBER = "5550101";
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final TelecomManager telecom = context.getSystemService(TelecomManager.class);

    @After
    public void hangUp() throws Exception {
        if (!asked("phoneLineCompanion")) return;
        endCall();
    }

    @Test
    public void theAssistantsCallTakesRealKeysAndTellsWhyItEnded() throws Exception {
        PhoneLineCallController line = companionPhone();
        shell("appops set " + context.getPackageName() + " MANAGE_ONGOING_CALLS allow");

        String token = line.companionCall.arm("companion-test");
        telecom.placeCall(Uri.fromParts("tel", NUMBER, null), PhoneLineCompanionCall.dialExtras(token));
        until(() -> stateIs(line, Call.STATE_ACTIVE));
        assertFalse(line.hasBoundCall());

        PhoneLineDtmfPlayer.Result keys = line.companionKeys.playDtmf("companion-test", "12#", 100, () -> false);
        assertTrue(keys.error(), keys.ok());
        assertEquals("12#", keys.digitsSent());
        assertEquals(PhoneLineDtmfPlayer.SENT_AS_NETWORK_KEY, keys.sentAs());

        assertNull(line.companionKeys.playDtmf("companion-other", "1", 100, () -> false));

        endCall();
        until(() -> stateIs(line, Call.STATE_DISCONNECTED));
        DisconnectCause cause = line.companionCallStatus().disconnectCause();
        assertNotNull(cause);
        assertEquals(DisconnectCause.LOCAL, cause.getCode());
        until(() -> line.companionKeys == null);
    }

    /** The assistant would lose her sound at once, and the other side would hear nothing. */
    @Test
    public void aNewRoleWaitsForTheEndOfTheCall() throws Exception {
        PhoneLineCallController line = companionPhone();
        line.applyRemoteDeviceRole(PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION);
        assertTrue(line.companionGuard.armOutboundCall("companion-test", NUMBER, System.currentTimeMillis()));
        try {
            line.applyRemoteDeviceRole(PhoneLineCallController.DEVICE_ROLE_DISABLED);
            assertTrue(line.getCompanionStatus().companionModeEnabled());
            assertEquals(PhoneLineCallController.DEVICE_ROLE_DISABLED, line.getCompanionStatus().waitingDeviceRole());

            line.onCallStatesSent();
            assertTrue(line.getCompanionStatus().companionModeEnabled());
        } finally {
            line.companionGuard.disarmIfCallMatches("companion-test");
        }
        line.onCallStatesSent();
        assertFalse(line.getCompanionStatus().companionModeEnabled());
        assertNull(line.getCompanionStatus().waitingDeviceRole());
    }

    @Test
    public void onlyTheAssistantsCallIsHungUpWhileTheOwnerSpeaksOnAnotherOne() throws Exception {
        PhoneLineCallController line = companionPhone();
        shell("appops set " + context.getPackageName() + " MANAGE_ONGOING_CALLS allow");
        String token = line.companionCall.arm("companion-test");
        telecom.placeCall(Uri.fromParts("tel", NUMBER, null), PhoneLineCompanionCall.dialExtras(token));
        until(() -> stateIs(line, Call.STATE_ACTIVE));

        telecom.placeCall(Uri.fromParts("tel", OWNERS_NUMBER, null), new Bundle());
        until(() -> stateIs(line, Call.STATE_HOLDING));

        assertTrue(line.endCall("companion-test", "test", true).ok());
        until(() -> stateIs(line, Call.STATE_DISCONNECTED));
        assertEquals(
            DisconnectCause.LOCAL,
            line.companionCallStatus().disconnectCause().getCode()
        );
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();
        assertTrue(telecom.isInCall());
    }

    @Test
    public void hersIsOnHoldBehindTheOwnersCallAndHasTheLineAgainAfterIt() throws Exception {
        PhoneLineCallController line = companionPhone();
        shell("appops set " + context.getPackageName() + " MANAGE_ONGOING_CALLS allow");
        PhoneLineCompanionGuard guard = line.companionGuard;
        BooleanSupplier hasLine = () -> guard.hasLine(line.companionCall.stateOf("companion-test"));
        TelephonyManager telephony = context.getSystemService(TelephonyManager.class);
        Radio radio = new Radio(guard);
        UiAutomation shell = InstrumentationRegistry.getInstrumentation().getUiAutomation();
        shell.adoptShellPermissionIdentity(Manifest.permission.READ_PRECISE_PHONE_STATE);
        try {
            telephony.registerTelephonyCallback(Runnable::run, radio);
            // It begins with the last state, which can be the end of the call before.
            until(() -> radio.last != null);
            assertTrue(guard.armOutboundCall("companion-test", "+15550100", System.currentTimeMillis()));
            String token = line.companionCall.arm("companion-test");
            telecom.placeCall(Uri.fromParts("tel", NUMBER, null), PhoneLineCompanionCall.dialExtras(token));
            until(() -> guard.isOverseerOwnedActive() && stateIs(line, Call.STATE_ACTIVE));
            assertTrue(hasLine.getAsBoolean());

            for (int hold = 1; hold <= 2; hold++) {
                telecom.placeCall(Uri.fromParts("tel", OWNERS_NUMBER, null), new Bundle());
                until(() -> stateIs(line, Call.STATE_HOLDING) && radio.hasOwnerOnAnotherCall());
                assertFalse(hasLine.getAsBoolean());

                // The radio has nothing in front for a moment then.
                assertTrue(telecom.endCall());
                until(() -> hasLine.getAsBoolean() || stateIs(line, Call.STATE_DISCONNECTED));
                assumeFalse(
                    "The emulated modem lost the call on hold, as it does now and then",
                    stateIs(line, Call.STATE_DISCONNECTED)
                );
                assertTrue(guard.isOverseerOwnedActive());
            }
        } finally {
            guard.disarmIfCallMatches("companion-test");
            telephony.unregisterTelephonyCallback(radio);
            shell.dropShellPermissionIdentity();
        }
    }

    @Test
    public void theOwnersCallIsLeftAlone() throws Exception {
        PhoneLineCallController line = companionPhone();
        shell("appops set " + context.getPackageName() + " MANAGE_ONGOING_CALLS allow");

        // A dial request that never became a call is still waiting for its token.
        line.companionCall.arm("companion-unused");
        telecom.placeCall(Uri.fromParts("tel", NUMBER, null), new Bundle());
        until(() -> shell("dumpsys telecom").contains(PhoneLineCompanionInCallService.class.getSimpleName()));
        until(telecom::isInCall);
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();

        assertNull(line.companionKeys);
        assertNull(line.companionCallStatus());
    }

    /**
     * Telecom offers its calls only to the services it bound for the first one, until about 2 s after
     * the last. The owner's call is still there, so that no such delay decides the result.
     */
    @Test
    public void theAssistantsCallIsHandedOverWhenTheOwnersCameFirst() throws Exception {
        PhoneLineCallController line = companionPhone();
        shell("appops set " + context.getPackageName() + " MANAGE_ONGOING_CALLS allow");
        // Otherwise the binding or the dial request of another test could stand in for this one.
        line.companionCall.disarm();
        until(() -> !isServiceBound());

        telecom.placeCall(Uri.fromParts("tel", OWNERS_NUMBER, null), new Bundle());
        // Telecom refuses a second call while this one is still dialling.
        until(() -> shell("dumpsys telecom").contains("state=ACTIVE"));

        String token = line.companionCall.arm("companion-test");
        telecom.placeCall(Uri.fromParts("tel", NUMBER, null), PhoneLineCompanionCall.dialExtras(token));
        until(() -> stateIs(line, Call.STATE_ACTIVE));

        assertTrue(line.endCall("companion-test", "test", true).ok());
        until(() -> stateIs(line, Call.STATE_DISCONNECTED));
    }

    /** Needs a running Shizuku that has granted its permission to this app. */
    @Test
    public void shizukuGivesTheAccessWithoutTheOwner() throws Exception {
        assumeTrue(asked("phoneLineShizuku"));
        PhoneLineCallController line = companionPhone();
        shell("appops set " + context.getPackageName() + " MANAGE_ONGOING_CALLS default");
        assertFalse(mayManageOngoingCalls());

        SharedPreferences pairing = context.getSharedPreferences("overseer-secure-credentials", 0);
        assertTrue(pairing.edit().putString("encrypted-device-config", "unreadable").commit());
        try {
            line.allowCompanionKeys(SecureCredentialPlugin.pairing(context));
        } finally {
            pairing.edit().clear().commit();
        }
        assertTrue(mayManageOngoingCalls());
    }

    private static final class Radio extends TelephonyCallback
            implements TelephonyCallback.PreciseCallStateListener {
        private final PhoneLineCompanionGuard guard;
        private volatile PreciseCallState last;

        Radio(PhoneLineCompanionGuard guard) {
            this.guard = guard;
        }

        @Override
        public void onPreciseCallStateChanged(PreciseCallState state) {
            guard.onPreciseCallState(
                state.getRingingCallState(),
                state.getForegroundCallState(),
                state.getBackgroundCallState(),
                System.currentTimeMillis()
            );
            last = state;
        }

        boolean hasOwnerOnAnotherCall() {
            return last.getForegroundCallState() == PreciseCallState.PRECISE_CALL_STATE_ACTIVE
                && last.getBackgroundCallState() == PreciseCallState.PRECISE_CALL_STATE_HOLDING;
        }
    }

    private PhoneLineCallController companionPhone() {
        assumeTrue(asked("phoneLineCompanion"));
        assertFalse(PhoneLineCallController.isDialerRoleHeld(context));
        assertFalse("A call from before is still there", telecom.isInCall());
        return PhoneLineCallController.getInstance(context);
    }

    private boolean mayManageOngoingCalls() {
        return context.getSystemService(AppOpsManager.class).unsafeCheckOpNoThrow(
            "android:manage_ongoing_calls", Process.myUid(), context.getPackageName()
        ) == AppOpsManager.MODE_ALLOWED;
    }

    private boolean isServiceBound() {
        String service = context.getPackageName() + "/" + PhoneLineCompanionInCallService.class.getName();
        return shell("dumpsys activity services " + service).contains("ServiceRecord{");
    }

    private static boolean stateIs(PhoneLineCallController line, int state) {
        PhoneLineCompanionCall.Status status = line.companionCallStatus();
        return status != null && status.telecomState() == state;
    }

    @SuppressWarnings("deprecation")
    private void endCall() throws InterruptedException {
        telecom.endCall();
        until(() -> !telecom.isInCall());
    }

    private static boolean asked(String argument) {
        return "1".equals(InstrumentationRegistry.getArguments().getString(argument));
    }

    private static void until(BooleanSupplier done) throws InterruptedException {
        for (int i = 0; i < 300 && !done.getAsBoolean(); i++) Thread.sleep(100);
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
