package com.heliasar.overseer;

import java.nio.charset.StandardCharsets;
import org.junit.Test;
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
}
