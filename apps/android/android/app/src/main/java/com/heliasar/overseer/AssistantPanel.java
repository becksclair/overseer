package com.heliasar.overseer;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.SystemClock;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewOutlineProvider;
import android.widget.Button;
import android.widget.Chronometer;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.function.Consumer;
import java.util.function.BooleanSupplier;
import org.json.JSONArray;
import org.json.JSONObject;

/** Only the painted panel participates in touch dispatch. Coordinates sent to other hosts are screen pixels. */
final class AssistantPanel extends FrameLayout {
    private static final int SURFACE = Color.rgb(27, 31, 40);
    private static final int QUIET = Color.rgb(196, 201, 212);

    final LinearLayout panel;
    final LinearLayout items;
    final TextView label;
    final Button move;
    final Button end;
    final Button clearScreen;
    private final Button hide;
    private final ImageButton stop;
    /** What stays of the window when the owner hides it during a call: a way back and a way to hang up. */
    private final LinearLayout pill;
    private final ImageView face;
    private final ImageView pillFace;
    private final TextView name;
    private final Chronometer time;
    private Runnable open = () -> {};
    private boolean isSmall;
    private boolean drawn;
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
        surface.setColor(SURFACE);
        surface.setCornerRadius(gap * 1.5f);
        panel.setBackground(surface);
        panel.setPadding(gap, gap / 2, gap, gap / 2);
        FrameLayout.LayoutParams placement = new FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT,
            LayoutParams.WRAP_CONTENT, Gravity.TOP);
        placement.setMargins(gap, gap, gap, gap);
        addView(panel, placement);
        var header = new LinearLayout(context);
        header.setGravity(Gravity.CENTER_VERTICAL);
        face = portrait(gap * 3);
        header.addView(face);
        var words = new LinearLayout(context);
        words.setOrientation(LinearLayout.VERTICAL);
        words.setPadding(gap * 3 / 4, 0, 0, 0);
        var who = new LinearLayout(context);
        who.setGravity(Gravity.CENTER_VERTICAL);
        name = new TextView(context);
        name.setTextColor(Color.WHITE);
        name.setTextSize(16);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        name.setMaxLines(1);
        name.setEllipsize(TextUtils.TruncateAt.END);
        who.addView(name);
        time = new Chronometer(context);
        time.setTextColor(QUIET);
        time.setTextSize(13);
        time.setPadding(gap / 2, 0, 0, 0);
        time.setVisibility(GONE);
        who.addView(time);
        words.addView(who);
        label = new TextView(context);
        label.setTextColor(QUIET);
        label.setTextSize(13);
        words.addView(label);
        header.addView(words, weighted());
        move = button("Move");
        move.setOnClickListener(v -> move());
        header.addView(move);
        end = button("End");
        end.setTextColor(Color.rgb(255, 180, 171));
        end.setOnClickListener(v -> hangup.run());
        header.addView(end);
        hide = button("Hide");
        hide.setOnClickListener(v -> close.run());
        header.addView(hide);
        panel.addView(header);
        clearScreen = button("Clear shared screen");
        clearScreen.setVisibility(GONE);
        panel.addView(clearScreen);
        items = new LinearLayout(context);
        panel.addView(items);

        pill = new LinearLayout(context);
        pill.setGravity(Gravity.CENTER_VERTICAL);
        GradientDrawable round = new GradientDrawable();
        round.setColor(SURFACE);
        round.setCornerRadius(gap * 3);
        pill.setBackground(round);
        pill.setPadding(gap / 2, gap / 2, gap / 2, gap / 2);
        pillFace = portrait(gap * 4);
        pillFace.setOnClickListener(v -> open.run());
        pillFace.setOnTouchListener(new Drag());
        pill.addView(pillFace);
        stop = new ImageButton(context);
        stop.setImageResource(R.drawable.ic_end_call);
        stop.setContentDescription("End call");
        GradientDrawable red = new GradientDrawable();
        red.setShape(GradientDrawable.OVAL);
        red.setColor(Color.rgb(186, 26, 26));
        stop.setBackground(red);
        stop.setOnClickListener(v -> hangup.run());
        LinearLayout.LayoutParams beside = new LinearLayout.LayoutParams(gap * 4, gap * 4);
        beside.setMarginStart(gap / 2);
        pill.addView(stop, beside);
        pill.setVisibility(GONE);
        // The middle of the right edge covers the least: titles are above and shutters below.
        FrameLayout.LayoutParams corner = new FrameLayout.LayoutParams(LayoutParams.WRAP_CONTENT,
            LayoutParams.WRAP_CONTENT, Gravity.END | Gravity.CENTER_VERTICAL);
        corner.setMargins(gap, gap, gap, gap);
        addView(pill, corner);
        setOnApplyWindowInsetsListener((view, insets) -> {
            setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
    }

    private ImageView portrait(int size) {
        ImageView view = new ImageView(getContext());
        view.setLayoutParams(new LinearLayout.LayoutParams(size, size));
        view.setScaleType(ImageView.ScaleType.CENTER_CROP);
        view.setOutlineProvider(new ViewOutlineProvider() {
            @Override public void getOutline(View shown, Outline outline) {
                outline.setOval(0, 0, shown.getWidth(), shown.getHeight());
            }
        });
        view.setClipToOutline(true);
        return view;
    }

    void setOnOpen(Runnable next) { open = next; }

    /** Who is on the call, and since when. The time is 0 until the voice has answered. */
    void persona(CallPersona persona, long connectedAt, boolean muted) {
        var language = persona.language();
        move.setText(language.text("Move", "Mover", "Sposta"));
        end.setText(language.text("End", "Colgar", "Termina"));
        hide.setText(language.text("Hide", "Ocultar", "Nascondi"));
        stop.setContentDescription(language.text("End call", "Colgar", "Riaggancia"));
        name.setText(persona.name());
        for (ImageView view : new ImageView[] {face, pillFace}) {
            if (persona.hasPortrait()) view.setImageBitmap(CallPersona.portrait(getContext()));
            else view.setImageResource(R.drawable.ic_voice_call);
        }
        pillFace.setContentDescription(language.text(
            "Show the call with ", "Ver la llamada con ", "Mostra la chiamata con "
        ) + persona.name());
        time.setVisibility(connectedAt == 0 ? GONE : VISIBLE);
        time.setFormat(muted ? language.text("%s · Muted", "%s · Micro silenciado", "%s · Microfono spento") : null);
        if (connectedAt == 0) time.stop();
        else {
            time.setBase(SystemClock.elapsedRealtime() - (System.currentTimeMillis() - connectedAt));
            time.start();
        }
    }

    void setSmall(boolean small) {
        isSmall = small;
        panel.setVisibility(small ? GONE : VISIBLE);
        pill.setVisibility(small ? VISIBLE : GONE);
    }

    /** The part that takes touches. Everything else belongs to the app below. */
    View painted() { return isSmall ? pill : panel; }

    void watchDrawing() {
        drawn = false;
        invalidate();
    }

    boolean isDrawn() { return drawn && painted().isShown() && painted().getHeight() > 0; }

    @Override protected void dispatchDraw(Canvas canvas) {
        super.dispatchDraw(canvas);
        drawn = true;
    }

    /** Moves the small window out of the way. A touch that does not move opens it. */
    private final class Drag implements OnTouchListener {
        private final int slop = ViewConfiguration.get(getContext()).getScaledTouchSlop();
        private float fromX, fromY, startX, startY;
        private boolean moved;

        @Override public boolean onTouch(View view, MotionEvent event) {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN -> {
                    fromX = event.getRawX();
                    fromY = event.getRawY();
                    startX = pill.getTranslationX();
                    startY = pill.getTranslationY();
                    moved = false;
                }
                case MotionEvent.ACTION_MOVE -> {
                    float x = event.getRawX() - fromX, y = event.getRawY() - fromY;
                    if (Math.hypot(x, y) > slop) moved = true;
                    if (moved) place(startX + x, startY + y);
                }
                case MotionEvent.ACTION_UP -> {
                    if (!moved) view.performClick();
                }
                default -> {}
            }
            return true;
        }
    }

    private void place(float x, float y) {
        pill.setTranslationX(x);
        pill.setTranslationY(y);
        keepInside();
        // The part of the screen that takes touches moves along.
        requestLayout();
    }

    private void keepInside() {
        float x = pill.getTranslationX(), y = pill.getTranslationY();
        pill.setTranslationX(within(x, getPaddingLeft() + gap, getWidth() - getPaddingRight() - gap, pill.getLeft(), pill.getWidth()));
        pill.setTranslationY(within(y, getPaddingTop() + gap, getHeight() - getPaddingBottom() - gap, pill.getTop(), pill.getHeight()));
    }

    private static float within(float moved, int first, int last, int at, int size) {
        return Math.max(first - at, Math.min(Math.max(first, last - size) - at, moved));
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
        // A rotation must not leave the small window outside the screen.
        if (isSmall) keepInside();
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
