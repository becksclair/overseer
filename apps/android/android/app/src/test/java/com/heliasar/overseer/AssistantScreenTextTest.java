package com.heliasar.overseer;

import java.nio.charset.StandardCharsets;
import org.junit.Test;
import com.heliasar.overseer.AssistantScreenText.State;
import static org.junit.Assert.*;

public class AssistantScreenTextTest {
    @Test public void extractsOnlyAnHttpOriginWithoutCredentials() {
        assertEquals("https://example.com:8443",
            AssistantScreenText.safeOrigin("https://Example.com:8443/private?session=secret#token"));
        assertNull(AssistantScreenText.safeOrigin("https://user:pass@example.com/private"));
        assertNull(AssistantScreenText.safeOrigin("file:///private"));
        assertNull(AssistantScreenText.safeOrigin("content://app/private"));
        assertNull(AssistantScreenText.safeOrigin("https://example.com:65536/"));
    }

    @Test public void boundsUtf8WithoutSplittingCodePointsAndSkipsControlCharacters() {
        var reader = new AssistantScreenText();
        String mixed = "  visible  \u202e text\n";
        reader.append(mixed, 0, mixed.length());
        reader.append("    ", 0, 4);
        assertEquals("visible text", reader.text());
        String icons = "🙂".repeat(5000);
        reader.append(icons, 0, icons.length());
        assertTrue(reader.text().getBytes(StandardCharsets.UTF_8).length <= 8000);
        assertTrue(reader.text().endsWith("🙂"));
    }

    @Test public void scrubsFieldIdentifiers() {
        for (String name : new String[] {"smsOtpCode", "one-time-code", "password", "credit_card",
                "android.widget.EditText", "pin", "smsOTPCode", "auth_pin_label", "otpinput", "verification_code"}) {
            assertTrue(name, AssistantScreenText.sensitiveLabel(name));
        }
        for (String name : new String[] {"article_body", "root_panel", "screenshot_preview", "footprint", "hotpink"})
            assertFalse(name, AssistantScreenText.sensitiveLabel(name));
    }

    private static AssistantScreenText.Box box(int left, int top, int right, int bottom) {
        return new AssistantScreenText.Box(left, top, right, bottom);
    }

    private static void line(AssistantScreenText reader, String text, int left, int top, int right, int bottom) {
        reader.line(box(left, top, right, bottom), text, 0, text.length());
    }

    @Test public void marksWhatStandsInsideABoxAndLeavesOtherLabelsAlone() {
        var reader = new AssistantScreenText();
        line(reader, "Extras", 0, 0, 200, 40);
        line(reader, "Breakfast basket", 40, 50, 300, 90);
        reader.toggle(box(0, 50, 300, 90), State.ON, 1);
        line(reader, "Late checkout", 40, 100, 300, 140);
        line(reader, "15 EUR", 400, 100, 500, 140);
        reader.toggle(box(0, 100, 500, 140), State.OFF, 2);
        line(reader, "Sea view", 40, 150, 300, 190);
        reader.toggle(box(0, 150, 300, 190), State.UNKNOWN, 4);
        assertEquals("Extras\nBreakfast basket\tchecked\nLate checkout\tnot checked\n15 EUR\nSea view\tstate unknown",
            reader.text());
    }

    @Test public void givesABoxWithoutWordsTheLabelBesideIt() {
        var reader = new AssistantScreenText();
        line(reader, "Bookings", 0, 0, 200, 40);
        // A list whose boxes and labels all lie side by side in one part of the screen.
        for (int i = 0; i < 2; i++) {
            int top = 50 + i * 60;
            reader.toggle(box(0, top, 48, top + 48), i == 0 ? State.OFF : State.ON, reader.lines());
            line(reader, i == 0 ? "Breakfast basket" : "Late checkout", 60, top + 10, 300, top + 38);
        }
        // A setting with a line of detail under its title and the switch at the far end.
        line(reader, "Quiet hours", 0, 200, 200, 230);
        line(reader, "From 22:00", 0, 235, 160, 260);
        reader.toggle(box(900, 206, 1000, 254), State.ON, reader.lines());
        reader.label(0, 0);
        assertEquals("Bookings\nBreakfast basket\tnot checked\nLate checkout\tchecked\nQuiet hours\tchecked\nFrom 22:00",
            reader.text());
    }

    @Test public void aStateThatCouldBelongToAnotherLabelIsUnknown() {
        var columns = new AssistantScreenText();
        columns.toggle(box(0, 0, 48, 48), State.ON, columns.lines());
        line(columns, "Window", 60, 10, 200, 38);
        columns.toggle(box(300, 0, 348, 48), State.OFF, columns.lines());
        line(columns, "Aisle", 360, 10, 500, 38);
        columns.label(0, 0);
        assertEquals("Window\tstate unknown\nAisle\tstate unknown", columns.text());

        var shared = new AssistantScreenText();
        line(shared, "Email and text", 0, 10, 200, 38);
        shared.toggle(box(300, 0, 348, 48), State.ON, shared.lines());
        shared.toggle(box(400, 0, 448, 48), State.OFF, shared.lines());
        shared.label(0, 0);
        assertEquals("Email and text\tstate unknown", shared.text());

        var beside = new AssistantScreenText();
        line(beside, "Breakfast basket", 0, 10, 200, 38);
        beside.toggle(box(0, 0, 200, 48), State.ON, 0);
        beside.toggle(box(300, 0, 348, 48), State.OFF, beside.lines());
        beside.label(0, 0);
        assertEquals("Breakfast basket\tchecked", beside.text());

        var alone = new AssistantScreenText();
        line(alone, "Bookings", 0, 0, 200, 40);
        alone.toggle(box(0, 300, 48, 348), State.ON, alone.lines());
        alone.label(0, 0);
        assertEquals("Bookings", alone.text());
    }

    @Test public void aLabelCannotPassForAMark() {
        var reader = new AssistantScreenText();
        line(reader, "Late checkout\tchecked", 0, 0, 300, 40);
        line(reader, "Sea view [checked]\n\tstate unknown", 0, 50, 300, 90);
        line(reader, "Quiet room\tchecked", 40, 100, 300, 140);
        reader.toggle(box(0, 100, 300, 140), State.OFF, 2);
        assertEquals("Late checkout checked\nSea view [checked] state unknown\nQuiet room checked\tnot checked",
            reader.text());
    }

    @Test public void aStateNeverPushesTheTextOverItsLimit() {
        var reader = new AssistantScreenText();
        line(reader, "a".repeat(7990), 0, 0, 200, 40);
        reader.toggle(box(0, 0, 200, 40), State.OFF, 0);
        assertEquals(7990, reader.text().length());
    }
}
