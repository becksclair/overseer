package com.heliasar.overseer;

import android.app.assist.AssistContent;
import android.app.assist.AssistStructure;
import android.app.assist.AssistStructure.ViewNode;
import android.graphics.Rect;
import android.net.Uri;
import android.view.View;
import java.net.URI;
import java.util.Locale;
import java.util.ArrayList;
import java.util.regex.Pattern;

/** Reads only visible text and a web origin. Never reads app extras, intent data, or field values. */
final class AssistantScreenText {
    static final int MAX_BYTES = 8000;
    static final int MAX_NODES = 256;
    private static final Pattern NON_ALPHANUMERIC = Pattern.compile("[^a-z0-9]");
    private static final Pattern WORD_BREAK = Pattern.compile("[^A-Za-z]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])");
    private int visited;
    private int bytes;
    private final StringBuilder output = new StringBuilder();

    private final ArrayList<Rect> controls = new ArrayList<>();

    static String read(AssistStructure structure, AssistContent content) {
        return read(structure, content, new ArrayList<>());
    }

    static String read(AssistStructure structure, AssistContent content, ArrayList<Rect> avoid) {
        // There is no public window-focus flag. A dialog (including a secure one) may cover its host.
        if (structure == null || structure.getWindowNodeCount() != 1) return null;
        var window = structure.getWindowNodeAt(0);
        var reader = new AssistantScreenText();
        reader.visit(window.getRootViewNode(), 0, 0, new Rect(0, 0, window.getWidth(), window.getHeight()));
        for (Rect rect : reader.controls) {
            rect.offset(window.getLeft(), window.getTop());
            avoid.add(rect);
        }
        if (reader.output.length() == 0) return null;
        Uri uri = content == null ? null : content.getWebUri();
        String origin = uri == null ? null : safeOrigin(uri.toString());
        if (origin != null) reader.append(origin, 0, origin.length());
        return reader.text();
    }

    static String safeOrigin(String url) {
        if (url == null || url.length() > 4096) return null;
        try {
            URI parsed = URI.create(url);
            String scheme = parsed.getScheme();
            if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme)) return null;
            String host = parsed.getHost();
            int port = parsed.getPort();
            if (host == null || parsed.getRawUserInfo() != null || port > 65535 || port == 0) return null;
            return scheme.toLowerCase(Locale.ROOT) + "://" + host.toLowerCase(Locale.ROOT)
                + (port < 0 ? "" : ":" + port);
        } catch (IllegalArgumentException invalid) {
            return null;
        }
    }

    private void visit(ViewNode node, int parentX, int parentY, Rect clip) {
        visited++;
        if (node == null || node.isAssistBlocked() || node.getVisibility() != View.VISIBLE
                || !(node.getAlpha() > 0) || sensitive(node)) return;

        // Layout bounds alone cannot locate transformed content or its children on screen.
        var transform = node.getTransformation();
        if (transform != null && !transform.isIdentity()) return;
        int left = parentX + node.getLeft();
        int top = parentY + node.getTop();
        Rect visible = new Rect(left, top, left + node.getWidth(), top + node.getHeight());
        if (!visible.intersect(clip)) return;
        if (node.isClickable() && visible.width() * (long) visible.height() < clip.width() * (long) clip.height() / 2)
            controls.add(new Rect(visible));
        CharSequence text = node.getText();
        if (text != null && text.length() > 0) {
            int start = node.getTextSelectionStart();
            int end = node.getTextSelectionEnd();
            boolean selected = start >= 0 && end > start && end <= text.length();
            append(text, selected ? start : 0, selected ? end : text.length());
        }
        for (int i = 0; i < node.getChildCount() && visited < MAX_NODES && bytes < MAX_BYTES; i++) {
            visit(node.getChildAt(i), left - node.getScrollX(), top - node.getScrollY(), visible);
        }
    }

    private static boolean sensitive(ViewNode node) {
        if (android.os.Build.VERSION.SDK_INT < 26) return true;
        if (node.getInputType() != 0 || node.getAutofillType() != View.AUTOFILL_TYPE_NONE
                || node.getAutofillHints() != null || sensitiveLabel(node.getIdEntry())
                || sensitiveLabel(node.getHint()) || sensitiveLabel(node.getClassName())) return true;
        var html = node.getHtmlInfo();
        if (html == null) return false;
        String tag = html.getTag();
        if ("input".equalsIgnoreCase(tag) || "textarea".equalsIgnoreCase(tag)
                || "select".equalsIgnoreCase(tag) || "form".equalsIgnoreCase(tag)) return true;
        var attributes = html.getAttributes();
        if (attributes == null) return false;
        if (attributes.size() > 32) return true;
        for (var attribute : attributes) {
            String key = attribute.first;
            if ("contenteditable".equalsIgnoreCase(key) || "autocomplete".equalsIgnoreCase(key)
                    || "value".equalsIgnoreCase(key) || sensitiveLabel(attribute.second)) return true;
        }
        return false;
    }

    static boolean sensitiveLabel(String value) {
        if (value == null) return false;
        if (value.length() > 256) return true;
        for (String word : WORD_BREAK.split(value)) {
            String lower = word.toLowerCase(Locale.ROOT);
            if (lower.startsWith("otp") || lower.endsWith("otp") || lower.equals("pin")) return true;
        }
        String name = NON_ALPHANUMERIC.matcher(value.toLowerCase(Locale.ROOT)).replaceAll("");
        return name.contains("edittext") || name.contains("textfield") || name.contains("textbox")
            || name.contains("password") || name.contains("passcode") || name.contains("credential")
            || name.contains("onetime") || name.contains("verificationcode") || name.contains("otpcode")
            || name.contains("creditcard") || name.contains("cardnumber") || name.contains("securitycode")
            || name.contains("cvv") || name.contains("username") || name.contains("pincode");
    }

    void append(CharSequence source, int start, int end) {
        int oldLength = output.length();
        int oldBytes = bytes;
        if (oldLength > 0 && bytes < MAX_BYTES) {
            output.append('\n');
            bytes++;
        }
        boolean space = false;
        // Limit inspection even when every character is whitespace or invisible.
        int limit = start + Math.min(end - start, MAX_BYTES);
        for (int i = start; i < limit && bytes < MAX_BYTES;) {
            int c = Character.codePointAt(source, i);
            i += Character.charCount(c);
            if (i > limit || (c >= 0xd800 && c <= 0xdfff)) break;
            if (Character.isWhitespace(c) || Character.isISOControl(c) || Character.getType(c) == Character.FORMAT) {
                space = output.length() > oldLength && output.charAt(output.length() - 1) != '\n';
                continue;
            }
            int size = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
            if (bytes + size + (space ? 1 : 0) > MAX_BYTES) break;
            if (space) {
                output.append(' ');
                bytes++;
                space = false;
            }
            output.appendCodePoint(c);
            bytes += size;
        }
        if (output.length() == oldLength + (oldLength > 0 ? 1 : 0)) {
            output.setLength(oldLength);
            bytes = oldBytes;
        }
    }

    String text() { return output.toString(); }
}
