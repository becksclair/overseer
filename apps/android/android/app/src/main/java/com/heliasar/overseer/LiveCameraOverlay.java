package com.heliasar.overseer;

import android.app.Activity;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.camera.view.PreviewView;
import androidx.coordinatorlayout.widget.CoordinatorLayout;

/**
 * Visible on-screen live camera preview card with active indicator, lens toggle, and stop control.
 * If this view is detached or cannot be attached, the camera stops immediately.
 */
final class LiveCameraOverlay {
    interface Callbacks {
        void onFlipRequested();
        void onStopRequested();
        void onDetached();
    }

    private final FrameLayout container;
    private final PreviewView previewView;
    private final TextView badge;
    private ViewGroup parent;
    private boolean detachedNotified;

    private LiveCameraOverlay(
        FrameLayout container,
        PreviewView previewView,
        TextView badge,
        ViewGroup parent
    ) {
        this.container = container;
        this.previewView = previewView;
        this.badge = badge;
        this.parent = parent;
    }

    static LiveCameraOverlay attach(Activity activity, String initialFacing, Callbacks callbacks) {
        ViewGroup root = activity.findViewById(android.R.id.content);
        if (root == null) return null;

        float density = activity.getResources().getDisplayMetrics().density;
        int widthPx = Math.round(132 * density);
        int heightPx = Math.round(176 * density);
        int marginPx = Math.round(14 * density);
        int topMarginPx = Math.round(88 * density);
        float radiusPx = 18 * density;

        FrameLayout card = new FrameLayout(activity);
        card.setContentDescription("Live camera preview");
        card.setElevation(12 * density);
        card.setClipToOutline(true);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#181326"));
        bg.setCornerRadius(radiusPx);
        bg.setStroke(Math.round(1.5f * density), Color.parseColor("#CCFF6BA9"));
        card.setBackground(bg);

        PreviewView preview = new PreviewView(activity);
        preview.setImplementationMode(PreviewView.ImplementationMode.COMPATIBLE);
        preview.setScaleType(PreviewView.ScaleType.FILL_CENTER);
        preview.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        card.addView(preview);

        // Top active indicator pill ("LIVE · Rear" / "LIVE · Front").
        TextView badge = new TextView(activity);
        badge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        badge.setTextColor(Color.WHITE);
        badge.setPadding(
            Math.round(8 * density),
            Math.round(3 * density),
            Math.round(8 * density),
            Math.round(3 * density)
        );
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(Color.parseColor("#C81F122B"));
        pill.setCornerRadius(999 * density);
        badge.setBackground(pill);
        FrameLayout.LayoutParams badgeLp = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.TOP | Gravity.START
        );
        badgeLp.setMargins(Math.round(8 * density), Math.round(8 * density), 0, 0);
        card.addView(badge, badgeLp);

        // Bottom quick controls (Flip + Off).
        LinearLayout actions = new LinearLayout(activity);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.CENTER);
        actions.setPadding(Math.round(6 * density), Math.round(4 * density), Math.round(6 * density), Math.round(6 * density));

        TextView flipBtn = actionPill(activity, density, "Flip", Color.parseColor("#CC2A2040"));
        flipBtn.setContentDescription("Switch camera");
        flipBtn.setOnClickListener(v -> callbacks.onFlipRequested());

        TextView stopBtn = actionPill(activity, density, "Off", Color.parseColor("#CC9E204C"));
        stopBtn.setContentDescription("Turn off camera");
        stopBtn.setOnClickListener(v -> callbacks.onStopRequested());

        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        btnLp.setMargins(Math.round(3 * density), 0, Math.round(3 * density), 0);
        actions.addView(flipBtn, btnLp);
        actions.addView(stopBtn, btnLp);

        FrameLayout.LayoutParams actionsLp = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.BOTTOM
        );
        card.addView(actions, actionsLp);

        ViewGroup.LayoutParams lp;
        if (root instanceof CoordinatorLayout) {
            CoordinatorLayout.LayoutParams clp = new CoordinatorLayout.LayoutParams(widthPx, heightPx);
            clp.gravity = Gravity.TOP | Gravity.END;
            clp.setMargins(marginPx, topMarginPx, marginPx, marginPx);
            lp = clp;
        } else {
            FrameLayout.LayoutParams flp = new FrameLayout.LayoutParams(widthPx, heightPx, Gravity.TOP | Gravity.END);
            flp.setMargins(marginPx, topMarginPx, marginPx, marginPx);
            lp = flp;
        }

        LiveCameraOverlay overlay = new LiveCameraOverlay(card, preview, badge, root);
        overlay.setFacing(initialFacing, false);
        card.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View v) {}
            @Override public void onViewDetachedFromWindow(View v) {
                if (!overlay.detachedNotified) {
                    overlay.detachedNotified = true;
                    callbacks.onDetached();
                }
            }
        });
        root.addView(card, lp);
        return overlay;
    }

    private static TextView actionPill(Activity activity, float density, String label, int bgColor) {
        TextView btn = new TextView(activity);
        btn.setText(label);
        btn.setGravity(Gravity.CENTER);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        btn.setTextColor(Color.WHITE);
        btn.setClickable(true);
        btn.setFocusable(true);
        btn.setPadding(Math.round(6 * density), Math.round(5 * density), Math.round(6 * density), Math.round(5 * density));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(ColorStateList.valueOf(bgColor));
        bg.setCornerRadius(999 * density);
        btn.setBackground(bg);
        return btn;
    }

    PreviewView previewView() {
        return previewView;
    }

    void setFacing(String facing, boolean recordingTrace) {
        String side = "user".equals(facing) ? "Front" : "Rear";
        badge.setText(recordingTrace ? "● LIVE · " + side + " · Rec" : "● LIVE · " + side);
    }

    void detach() {
        detachedNotified = true;
        if (parent != null) {
            parent.removeView(container);
            parent = null;
        }
    }
}
