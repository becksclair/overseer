package com.heliasar.overseer;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.function.Consumer;
import java.util.function.BooleanSupplier;
import org.json.JSONArray;
import org.json.JSONObject;

/** Only the painted panel participates in touch dispatch. Coordinates sent to other hosts are screen pixels. */
final class AssistantPanel extends FrameLayout {
    final LinearLayout panel;
    final LinearLayout items;
    final TextView label;
    final Button move;
    final Button end;
    private final int gap;
    private boolean bottom;
    private boolean manuallyMoved;
    private final ArrayList<Rect> controls = new ArrayList<>();
    private int screenWidth, screenHeight;
    private BooleanSupplier placementAllowed;

    AssistantPanel(Context context, Runnable close, Runnable hangup) {
        super(context);
        gap = Math.round(12 * getResources().getDisplayMetrics().density);
        panel = new LinearLayout(context);
        panel.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable surface = new GradientDrawable();
        surface.setColor(Color.rgb(27, 31, 40));
        surface.setCornerRadius(gap * 1.5f);
        panel.setBackground(surface);
        panel.setPadding(gap, gap / 2, gap, gap / 2);
        FrameLayout.LayoutParams placement = new FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT,
            LayoutParams.WRAP_CONTENT, Gravity.TOP);
        placement.setMargins(gap, gap, gap, gap);
        addView(panel, placement);
        var header = new LinearLayout(context);
        header.setGravity(Gravity.CENTER_VERTICAL);
        label = new TextView(context);
        label.setTextColor(Color.WHITE);
        label.setTextSize(16);
        header.addView(label, weighted());
        move = button("Move");
        move.setOnClickListener(v -> move());
        header.addView(move);
        end = button("End");
        end.setOnClickListener(v -> hangup.run());
        header.addView(end);
        Button hide = button("Hide");
        hide.setOnClickListener(v -> close.run());
        header.addView(hide);
        panel.addView(header);
        items = new LinearLayout(context);
        panel.addView(items);
        setOnApplyWindowInsetsListener((view, insets) -> {
            setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
    }

    private Button button(String text) {
        Button b = new Button(getContext(), null, android.R.attr.borderlessButtonStyle);
        b.setMinWidth(gap * 4);
        b.setMinimumWidth(gap * 4);
        b.setPadding(gap / 2, 0, gap / 2, 0);
        b.setAllCaps(false);
        b.setTextColor(Color.rgb(183, 223, 255));
        b.setText(text);
        return b;
    }

    private static LinearLayout.LayoutParams weighted() {
        return new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1);
    }

    void scene(JSONObject state, Consumer<String> select) {
        items.removeAllViews();
        JSONObject scene = state.optJSONObject("scene");
        if (scene == null) return;
        label.setText(state.optString("title"));
        JSONArray cards = scene.optJSONArray("items");
        for (int i = 0; cards != null && i < cards.length(); i++) {
            JSONObject card = cards.optJSONObject(i);
            String key = card.optString("id");
            String subtitle = card.optString("subtitle");
            Button item = button(card.optString("title") + (subtitle.isEmpty() ? "" : "\n" + subtitle));
            item.setMaxLines(4);
            item.setEllipsize(android.text.TextUtils.TruncateAt.END);
            item.setTag(key);
            item.setSelected(key.equals(scene.optString("selected")));
            if (item.isSelected()) {
                item.setBackgroundColor(Color.rgb(51, 84, 108));
                item.setTextColor(Color.WHITE);
            }
            item.setOnClickListener(v -> select.accept(key));
            items.addView(item, weighted());
        }
    }

    void interactive(boolean enabled) {
        for (int i = 0; i < items.getChildCount(); i++) items.getChildAt(i).setEnabled(enabled);
        move.setEnabled(enabled);
    }

    void avoid(ArrayList<Rect> rects, BooleanSupplier allowed) {
        placementAllowed = allowed;
        controls.clear();
        controls.addAll(rects);
        screenWidth = getResources().getDisplayMetrics().widthPixels;
        screenHeight = getResources().getDisplayMetrics().heightPixels;
        requestLayout();
    }

    void clearControls() {
        controls.clear();
        placementAllowed = null;
    }

    private void checkControls() {
        if (controls.isEmpty()) return;
        if (screenWidth != getResources().getDisplayMetrics().widthPixels ||
                screenHeight != getResources().getDisplayMetrics().heightPixels ||
                !placementAllowed.getAsBoolean()) clearControls();
    }

    int[] avoid() {
        checkControls();
        int[] result = new int[controls.size() * 4];
        int i = 0;
        for (Rect r : controls) {
            result[i++] = r.left;
            result[i++] = r.top;
            result[i++] = r.right;
            result[i++] = r.bottom;
        }
        return result;
    }

    void move() {
        manuallyMoved = true;
        bottom = !bottom;
        requestLayout();
    }

    private long overlap(int y) {
        int[] origin = new int[2];
        getLocationOnScreen(origin);
        long area = 0;
        for (Rect control : controls) {
            Rect rect = new Rect(control);
            if (rect.intersect(origin[0] + panel.getLeft(), origin[1] + y,
                    origin[0] + panel.getRight(), origin[1] + y + panel.getHeight()))
                area += (long) rect.width() * rect.height();
        }
        return area;
    }

    @Override protected void onLayout(boolean changed, int l, int t, int r, int b) {
        super.onLayout(changed, l, t, r, b);
        int top = panel.getTop();
        int lower = Math.max(top, getHeight() - getPaddingBottom() - gap - panel.getHeight());
        checkControls();
        if (!manuallyMoved && !controls.isEmpty()) bottom = overlap(lower) < overlap(top);
        if (bottom) panel.offsetTopAndBottom(lower - top);
    }

    JSONArray visibleItems() {
        JSONArray list = new JSONArray();
        for (int i = 0; i < items.getChildCount(); i++) {
            View item = items.getChildAt(i);
            Rect clip = new Rect();
            if (!item.isShown() || !item.getLocalVisibleRect(clip)) continue;
            int[] xy = new int[2];
            item.getLocationOnScreen(xy);
            clip.offset(xy[0], xy[1]);
            list.put(AssistantScenes.item((String) item.getTag(), clip.left, clip.top, clip.right, clip.bottom));
        }
        return list;
    }
}
