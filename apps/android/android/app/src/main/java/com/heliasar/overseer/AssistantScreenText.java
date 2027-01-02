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

/** Read the focused activity's windows separately so a dialog cannot relabel a control below it. */
final class AssistantScreenText {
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
        if (structure == null) return null;
        var windows = new ArrayList<String>();
        for (int i = 0; i < structure.getWindowNodeCount(); i++) {
            var window = structure.getWindowNodeAt(i);
            var reader = new AssistantScreenText();
            reader.visit(window.getRootViewNode(), 0, 0, new Rect(0, 0, window.getWidth(), window.getHeight()), null);
            for (Rect rect : reader.controls) {
                rect.offset(window.getLeft(), window.getTop());
                avoid.add(rect);
            }
            if (!reader.output.isEmpty()) windows.add(reader.text());
        }
        if (windows.isEmpty()) return null;
        Uri uri = content == null ? null : content.getWebUri();
        String origin = uri == null ? null : safeOrigin(uri.toString());
        if (origin != null) windows.add(origin);
        return String.join("\n\n", windows);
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

    private void visit(ViewNode node, int parentX, int parentY, Rect clip, CharSequence field) {
        if (node == null || node.isAssistBlocked() || node.getVisibility() != View.VISIBLE
                || !(node.getAlpha() > 0)) return;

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
        if ((text == null || text.length() == 0) && node.getInputType() != 0) text = node.getHint();
        // WebView also exposes a field's value through its nested text nodes.
        if (text != null && !android.text.TextUtils.equals(field, text)) line(at, text, 0, text.length());
        var html = node.getHtmlInfo();
        if (html != null && ("input".equalsIgnoreCase(html.getTag()) || "textarea".equalsIgnoreCase(html.getTag())))
            field = text;
        for (int i = 0; i < node.getChildCount(); i++)
            visit(node.getChildAt(i), left - node.getScrollX(), top - node.getScrollY(), visible, field);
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
        line.state = state;
    }

    void append(CharSequence source, int start, int end) {
        String text = source.subSequence(start, end).toString()
            .replaceAll("[\\p{javaWhitespace}\\p{Cc}\\p{Cf}]+", " ").strip();
        if (text.isEmpty()) return;
        if (!output.isEmpty()) output.append('\n');
        output.append(text);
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
