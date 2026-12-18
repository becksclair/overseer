package com.heliasar.overseer;

import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Normalizes and validates caller IDs, outbound dial targets, and DTMF sequences.
 *
 * Strictly rejects MMI/USSD symbols ('*', '#'), SIP URIs, letters, control characters,
 * and private/withheld caller labels so caller IDs are either strict E.164 or null.
 */
final class PhoneLineNumberNormalizer {
    private static final Pattern STRICT_E164 = Pattern.compile("^\\+[1-9]\\d{6,14}$");
    private static final Pattern DTMF_SEQUENCE = Pattern.compile("^[0-9*#,wW]{1,32}$");

    private PhoneLineNumberNormalizer() {}

    /**
     * Normalizes a raw cellular handle or phone number into strict E.164 ({@code +[1-9]\d{6,14}}).
     * Strips optional {@code tel:} prefixes and RFC 3966 URI parameters (e.g. {@code ;cpc=ordinary}).
     * Returns {@code null} for withheld, private, restricted, malformed, or non-E.164 values.
     */
    static String normalizeE164(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;

        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (lower.startsWith("tel:")) {
            trimmed = trimmed.substring(4).trim();
            lower = trimmed.toLowerCase(Locale.ROOT);
        }
        int semicolon = trimmed.indexOf(';');
        if (semicolon >= 0) {
            trimmed = trimmed.substring(0, semicolon).trim();
            lower = trimmed.toLowerCase(Locale.ROOT);
        }
        if (trimmed.isEmpty() || lower.startsWith("sip:") || lower.contains("@")) return null;
        if ("unknown".equals(lower)
                || "private".equals(lower)
                || "anonymous".equals(lower)
                || "restricted".equals(lower)
                || "payphone".equals(lower)
                || "unavailable".equals(lower)) {
            return null;
        }

        StringBuilder out = new StringBuilder(trimmed.length());
        boolean hasPlus = false;
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (ch == '+') {
                if (out.length() > 0 || hasPlus) return null;
                hasPlus = true;
                out.append(ch);
            } else if (ch >= '0' && ch <= '9') {
                out.append(ch);
            } else if (ch == ' ' || ch == '-' || ch == '(' || ch == ')' || ch == '.') {
                // Visual separator.
            } else {
                return null;
            }
        }

        String candidate = out.toString();
        if (!hasPlus && candidate.startsWith("00") && candidate.length() > 2) {
            candidate = "+" + candidate.substring(2);
        }
        return STRICT_E164.matcher(candidate).matches() ? candidate : null;
    }

    /**
     * Validates an outbound call target for {@code TelecomManager.placeCall}.
     * Requires a leading {@code +} (strict E.164 after stripping visual separators) and rejects
     * {@code tel:} prefixes, {@code 00} prefixes, RFC 3966 URI parameters, MMI/USSD, or SIP targets.
     */
    static String normalizeDialableTarget(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || !trimmed.startsWith("+") || trimmed.indexOf(';') >= 0) {
            return null;
        }
        return normalizeE164(trimmed);
    }

    static boolean isValidDtmfSequence(String digits) {
        return digits != null && DTMF_SEQUENCE.matcher(digits).matches();
    }
}
