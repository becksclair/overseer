package com.heliasar.overseer;

import android.app.assist.AssistContent;
import android.app.assist.AssistStructure;
import android.app.assist.AssistStructure.ViewNode;
import android.graphics.Rect;
import android.net.Uri;
import android.view.View;
import android.view.ViewStructure;
import java.net.URI;
import java.util.Locale;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * Reads only visible text, whether a box or switch is on, and a web origin. Never reads app extras,
 * intent data, or field values.
 *
 * <p>What stands behind a label is explained to its reader in {@code vision-lane.ts}.
 */
final class AssistantScreenText {
    static final int MAX_BYTES = 8000;
    static final int MAX_NODES = 256;
    private static final Pattern NON_ALPHANUMERIC = Pattern.compile("[^a-z0-9]");
    private static final Pattern WORD_BREAK = Pattern.compile("[^A-Za-z]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])");
    private int visited;
    private int bytes;
    private final StringBuilder output = new StringBuilder();
    private final ArrayList<Line> lines = new ArrayList<>();
    private final ArrayList<Toggle> unlabelled = new ArrayList<>();

    private final ArrayList<Rect> controls = new ArrayList<>();

    enum State {
        ON("checked"), OFF("not checked"), UNKNOWN("state unknown");

        /** Every label goes through {@link #append}, which leaves no tab in it. So no label can hold a mark. */
        final String mark;
        State(String words) { mark = "\t" + words; }
    }

    record Box(int left, int top, int right, int bottom) {
        private boolean sameRow(Box other) {
            return crosses(other) || other.crosses(this);
        }

        private boolean crosses(Box other) {
            int middle = (top + bottom) / 2;
            return middle >= other.top && middle < other.bottom;
        }

        private boolean sameColumn(Box other) { return left < other.right && other.left < right; }
    }

    private static final class Line {
        final Box at;
        final int end;
        State state;
        /** The words belong to the box or switch itself, and are not just beside it. */
        boolean own;

        Line(Box at, int end) {
            this.at = at;
            this.end = end;
        }
    }

    private record Toggle(Box at, State state) {}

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
        Box at = new Box(visible.left, visible.top, visible.right, visible.bottom);
        int firstLine = lines.size();
        int firstToggle = unlabelled.size();
        CharSequence text = node.getText();
        if (text != null && text.length() > 0) {
            int start = node.getTextSelectionStart();
            int end = node.getTextSelectionEnd();
            boolean selected = start >= 0 && end > start && end <= text.length();
            line(at, text, selected ? start : 0, selected ? end : text.length());
        }
        for (int i = 0; i < node.getChildCount() && visited < MAX_NODES && bytes < MAX_BYTES; i++) {
            visit(node.getChildAt(i), left - node.getScrollX(), top - node.getScrollY(), visible);
        }
        State state = state(node);
        if (state != null) toggle(at, state, firstLine);
        label(firstLine, firstToggle);
    }

    /** Whether a box or switch is on. Null for anything that is neither. */
    private static State state(ViewNode node) {
        if (node.isCheckable()) {
            // Material's plain buttons and cards call themselves checkable too, but show no box.
            String kind = node.getClassName();
            boolean box = kind != null && kind.startsWith("android.widget.") && !kind.equals("android.widget.Button");
            // Compose names its switches and rows only as views.
            if (!box && !("android.view.View".equals(kind) && node.isClickable())) return null;
            return node.isChecked() ? State.ON : State.OFF;
        }
        var html = node.getHtmlInfo();
        if (html == null) return null;
        // A page's own box gives only how it was first loaded. That does not follow a tap.
        if (htmlBox(html)) return State.UNKNOWN;
        return switch (attribute(html, "aria-checked")) {
            case "true" -> State.ON;
            case "false" -> State.OFF;
            case "" -> null;
            default -> State.UNKNOWN;
        };
    }

    private static boolean htmlBox(ViewStructure.HtmlInfo html) {
        String type = attribute(html, "type");
        return "input".equalsIgnoreCase(html.getTag())
            && ("checkbox".equalsIgnoreCase(type) || "radio".equalsIgnoreCase(type));
    }

    private static String attribute(ViewStructure.HtmlInfo html, String name) {
        var attributes = html.getAttributes();
        if (attributes != null) for (var attribute : attributes)
            if (name.equalsIgnoreCase(attribute.first) && attribute.second != null) return attribute.second;
        return "";
    }

    private static boolean sensitive(ViewNode node) {
        if (android.os.Build.VERSION.SDK_INT < 26) return true;
        if (node.getInputType() != 0 || node.getAutofillType() != View.AUTOFILL_TYPE_NONE
                || node.getAutofillHints() != null || sensitiveLabel(node.getIdEntry())
                || sensitiveLabel(node.getHint()) || sensitiveLabel(node.getClassName())) return true;
        var html = node.getHtmlInfo();
        if (html == null) return false;
        // The text of a box is its label. Any other field's is what was typed or chosen in it.
        String tag = html.getTag();
        if (!htmlBox(html) && ("input".equalsIgnoreCase(tag) || "textarea".equalsIgnoreCase(tag)
                || "select".equalsIgnoreCase(tag) || "form".equalsIgnoreCase(tag))) return true;
        var attributes = html.getAttributes();
        if (attributes == null) return false;
        if (attributes.size() > 32) return true;
        boolean box = htmlBox(html) || !attribute(html, "aria-checked").isEmpty();
        for (var attribute : attributes) {
            String key = attribute.first;
            if ("contenteditable".equalsIgnoreCase(key) || "autocomplete".equalsIgnoreCase(key)
                    || (!box && "value".equalsIgnoreCase(key)) || sensitiveLabel(attribute.second)) return true;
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

    void line(Box at, CharSequence source, int start, int end) {
        int before = output.length();
        append(source, start, end);
        if (output.length() > before) lines.add(new Line(at, output.length()));
    }

    /** A box or switch. What was written since {@code firstLine} stands inside it. */
    void toggle(Box at, State state, int firstLine) {
        if (firstLine == lines.size()) {
            unlabelled.add(new Toggle(at, state));
            return;
        }
        Line line = lines.get(firstLine);
        if (line.own) return;
        line.own = true;
        mark(line, state);
    }

    /**
     * Gives each box or switch without words of its own the label beside it, from the smallest part
     * of the screen that has one. Where that could be more than one label, or the label could be
     * another box's, the state is not known.
     */
    void label(int firstLine, int firstToggle) {
        for (int i = firstToggle; i < unlabelled.size();) {
            Toggle toggle = unlabelled.get(i);
            var row = new ArrayList<Line>();
            Line top = null;
            boolean clear = true;
            for (Line line : lines.subList(firstLine, lines.size())) {
                if (!line.at.sameRow(toggle.at)) continue;
                clear &= top == null || line.at.sameColumn(top.at);
                if (top == null || line.at.top < top.at.top) top = line;
                row.add(line);
            }
            if (row.isEmpty()) {
                i++;
                continue;
            }
            unlabelled.remove(i);
            for (Line line : clear ? List.of(top) : row) {
                if (!line.own) mark(line, clear && (line.state == null || line.state == toggle.state)
                    ? toggle.state : State.UNKNOWN);
            }
        }
    }

    private void mark(Line line, State state) {
        if (line.state != null) bytes -= line.state.mark.length();
        boolean fits = bytes + state.mark.length() <= MAX_BYTES;
        line.state = fits ? state : null;
        if (fits) bytes += state.mark.length();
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

    int lines() { return lines.size(); }

    String text() {
        StringBuilder text = new StringBuilder(output);
        for (int i = lines.size() - 1; i >= 0; i--) {
            Line line = lines.get(i);
            if (line.state != null) text.insert(line.end, line.state.mark);
        }
        return text.toString();
    }
}
