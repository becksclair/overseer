package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

public class EnrollmentPayloadTest {
    private static final String TICKET = "abcdefghijklmnopqrstuvwxyzABCDEFGH12345678";

    @Test
    public void acceptsExactCanonicalPayload() throws Exception {
        EnrollmentPayload.Value value = EnrollmentPayload.parse(
            "{\"version\":1,\"origin\":\"https://overseer.example.ts:18787/\",\"displayName\":\"Bex phone\",\"ticket\":\"" + TICKET + "\",\"expiresAt\":\"2026-07-29T17:00:00.000Z\"}",
            1_753_806_000_000L
        );
        assertEquals("https://overseer.example.ts:18787/", value.origin());
        assertEquals("Bex phone", value.displayName());
    }

    @Test
    public void acceptsWrappedTicketWithoutChangingTheExpiryCheck() throws Exception {
        String raw = """
            {"version":1,"origin":"https://example.test/","displayName":"Phone",
             "ticket":"%s","expiresAt":"2026-07-29T17:00:00.000Z"}
            """.formatted(TICKET.substring(0, 20) + "\r\n" + TICKET.substring(20));
        assertEquals(TICKET, EnrollmentPayload.parse(raw, 0).ticket());
        assertThrows(EnrollmentPayload.Expired.class, () -> EnrollmentPayload.parse(raw, Long.MAX_VALUE));
    }

    @Test
    public void rejectsExpiredNonHttpsAndExtraFields() {
        assertThrows(IllegalArgumentException.class, () -> EnrollmentPayload.parse(
            "{\"version\":1,\"origin\":\"http://overseer.example.ts/\",\"displayName\":\"Phone\",\"ticket\":\"" + TICKET + "\",\"expiresAt\":\"2026-07-29T17:00:00.000Z\"}",
            1_753_806_000_000L
        ));
        assertThrows(IllegalArgumentException.class, () -> EnrollmentPayload.parse(
            "{\"version\":1,\"origin\":\"https://overseer.example.ts/\",\"displayName\":\"Phone\",\"ticket\":\"" + TICKET + "\",\"expiresAt\":\"2020-01-01T00:00:00.000Z\"}",
            1_753_806_000_000L
        ));
        assertThrows(IllegalArgumentException.class, () -> EnrollmentPayload.parse(
            "{\"version\":1,\"origin\":\"https://overseer.example.ts/\",\"displayName\":\"Phone\",\"ticket\":\"" + TICKET + "\",\"expiresAt\":\"2026-07-29T17:00:00.000Z\",\"extra\":true}",
            1_753_806_000_000L
        ));
    }
}
