package com.heliasar.overseer;

import android.telephony.PhoneNumberUtils;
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
    private static final Pattern ISO_COUNTRY_CODE = Pattern.compile("^[A-Za-z]{2}$");
    private static final int MIN_DOMESTIC_DIGITS = 4;

    @FunctionalInterface
    interface DomesticE164Formatter {
        String formatToE164(String localDigits, String countryIso);
    }

    private PhoneLineNumberNormalizer() {}

    /**
     * Normalizes a Telephony/SIM country ISO string (including comma-separated multi-SIM values
     * such as {@code "es,"}) into a strict uppercase ISO-3166-1 alpha-2 code, or {@code null}.
     */
    static String normalizeCountryIso(String rawIso) {
        if (rawIso == null) return null;
        String[] parts = rawIso.split(",");
        for (String part : parts) {
            String trimmed = part.trim();
            if (ISO_COUNTRY_CODE.matcher(trimmed).matches()) {
                return trimmed.toUpperCase(Locale.ROOT);
            }
        }
        return null;
    }

    /**
     * Normalizes a raw cellular handle or phone number into strict E.164 ({@code +[1-9]\d{6,14}}).
     * Strips optional {@code tel:} prefixes and RFC 3966 URI parameters (e.g. {@code ;cpc=ordinary}).
     * Returns {@code null} for withheld, private, restricted, malformed, or non-E.164 values.
     */
    static String normalizeE164(String raw) {
        return normalizeE164(raw, null, null);
    }

    /**
     * Normalizes a raw cellular handle into strict E.164, using Android's
     * {@link PhoneNumberUtils#formatNumberToE164(String, String)} when a carrier delivers a
     * domestic caller ID without a leading country code and a valid SIM/network ISO is known.
     */
    static String normalizeE164(String raw, String defaultCountryIso) {
        return normalizeE164(raw, defaultCountryIso, PhoneLineNumberNormalizer::formatWithAndroidPhoneNumberUtils);
    }

    static String normalizeE164(
        String raw,
        String defaultCountryIso,
        DomesticE164Formatter domesticFormatter
    ) {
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
        if (hasPlus) {
            return STRICT_E164.matcher(candidate).matches() ? candidate : null;
        }
        if (candidate.startsWith("00") && candidate.length() > 2) {
            String international = "+" + candidate.substring(2);
            return STRICT_E164.matcher(international).matches() ? international : null;
        }

        String countryIso = normalizeCountryIso(defaultCountryIso);
        if (countryIso == null || domesticFormatter == null || candidate.length() < MIN_DOMESTIC_DIGITS) {
            return null;
        }
        String formatted = domesticFormatter.formatToE164(candidate, countryIso);
        if (formatted == null) return null;
        String normalizedFormatted = formatted.trim();
        return STRICT_E164.matcher(normalizedFormatted).matches() ? normalizedFormatted : null;
    }

    private static String formatWithAndroidPhoneNumberUtils(String localDigits, String countryIso) {
        try {
            return PhoneNumberUtils.formatNumberToE164(localDigits, countryIso);
        } catch (RuntimeException | LinkageError ignored) {
            return null;
        }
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
