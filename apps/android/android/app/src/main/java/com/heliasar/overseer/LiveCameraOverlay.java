package com.heliasar.overseer;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.OvershootInterpolator;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.camera.view.PreviewView;
import androidx.coordinatorlayout.widget.CoordinatorLayout;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

/**
 * Visible on-screen live camera preview card with active indicator, lens toggle, stop control,
 * soft shadow, and drag-to-reposition with magnetic corner snapping.
 * If this view is detached or cannot be attached, the camera stops immediately.
 */
final class LiveCameraOverlay {
    interface Callbacks {
        void onFlipRequested();
        void onStopRequested();
        void onDetached();
    }

    private final DraggableOverlayCard container;
    private final PreviewView previewView;
    private final OwnerTrackView trackView;
    private final TextView badge;
    private TextView count;
    private View flash;
    private ViewGroup parent;
    private View.OnLayoutChangeListener parentLayoutListener;
    private boolean detachedNotified;

    private LiveCameraOverlay(
        DraggableOverlayCard container,
        PreviewView previewView,
        OwnerTrackView trackView,
        TextView badge,
        ViewGroup parent
    ) {
        this.container = container;
        this.previewView = previewView;
        this.trackView = trackView;
        this.badge = badge;
        this.parent = parent;
    }

    static LiveCameraOverlay attach(Activity activity, String initialFacing, Callbacks callbacks) {
        ViewGroup root = activity.findViewById(android.R.id.content);
        if (root == null) return null;

        float density = activity.getResources().getDisplayMetrics().density;
        int widthPx = Math.round(132 * density);
        int heightPx = Math.round(176 * density);
        float radiusPx = 18 * density;

        DraggableOverlayCard card = new DraggableOverlayCard(activity, root, widthPx, heightPx, density);
        card.setContentDescription("Live camera preview");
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

        OwnerTrackView trackView = new OwnerTrackView(activity, preview::getSensorToViewTransform);
        card.addView(trackView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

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
        card.setControlsContainer(actions);
        card.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) ->
            trackView.setSafeInsets(badge.getBottom(), card.getHeight() - actions.getTop())
        );

        ViewGroup.LayoutParams lp;
        if (root instanceof CoordinatorLayout) {
            CoordinatorLayout.LayoutParams clp = new CoordinatorLayout.LayoutParams(widthPx, heightPx);
            clp.gravity = Gravity.TOP | Gravity.LEFT;
            lp = clp;
        } else {
            lp = new FrameLayout.LayoutParams(widthPx, heightPx, Gravity.TOP | Gravity.LEFT);
        }

        LiveCameraOverlay overlay = new LiveCameraOverlay(card, preview, trackView, badge, root);
        overlay.addCount(activity, density);
        overlay.setFacing(initialFacing, false);
        View.OnLayoutChangeListener layoutListener = (v, l, t, r, b, ol, ot, or, ob) -> {
            if (!card.hasPlaced || l != ol || t != ot || r != or || b != ob) {
                card.positionAtSnappedCorner(false);
            }
        };
        overlay.parentLayoutListener = layoutListener;
        root.addOnLayoutChangeListener(layoutListener);

        card.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View v) {
                card.positionAtSnappedCorner(false);
            }
            @Override public void onViewDetachedFromWindow(View v) {
                if (overlay.parent != null && overlay.parentLayoutListener != null) {
                    overlay.parent.removeOnLayoutChangeListener(overlay.parentLayoutListener);
                    overlay.parentLayoutListener = null;
                }
                if (!overlay.detachedNotified) {
                    overlay.detachedNotified = true;
                    callbacks.onDetached();
                }
            }
        });
        root.addView(card, lp);
        card.positionAtSnappedCorner(false);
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

    void showOwnerTrack(OwnerTrackGate.Decision track) {
        trackView.show(track.trackId(), track.sensorRect(), track.expiresAtElapsedMs());
    }

    void clearOwnerTrack() {
        trackView.clear();
    }

    private void addCount(Activity activity, float density) {
        // Under the badge and the buttons, which stay in reach.
        int front = container.indexOfChild(badge);
        flash = new View(activity);
        flash.setBackgroundColor(Color.WHITE);
        flash.setAlpha(0f);
        container.addView(flash, front, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        count = new TextView(activity);
        count.setTextColor(Color.WHITE);
        count.setTextSize(TypedValue.COMPLEX_UNIT_SP, 190f);
        count.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        count.setShadowLayer(18 * density, 0, 2 * density, Color.parseColor("#B3000000"));
        count.setGravity(Gravity.CENTER);
        count.setVisibility(View.GONE);
        container.addView(count, front + 1, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    /** As large as the screen allows in the shape of the picture, and the screen stays on for people who stand back. */
    void enlarge() {
        container.setKeepScreenOn(true);
        container.enlarge(true);
    }

    void shrink() {
        container.setKeepScreenOn(false);
        container.enlarge(false);
    }

    /** The seconds to go. Zero hides them. */
    void count(int left) {
        count.setVisibility(left > 0 ? View.VISIBLE : View.GONE);
        if (left <= 0) return;
        count.setText(String.valueOf(left));
        count.setScaleX(1.25f);
        count.setScaleY(1.25f);
        count.animate().scaleX(1f).scaleY(1f).setDuration(260L).setInterpolator(new DecelerateInterpolator()).start();
    }

    /** The screen can stay in portrait while the phone lies on its side. The number stands upright for the people. */
    void turnCount(PhotoLevel level) {
        int screen = container.getDisplay() == null ? 0 : container.getDisplay().getRotation();
        int turns = level == null ? 0 : Math.floorMod(level.surfaceRotation() - screen, 4);
        count.setRotation(turns * 90f);
    }

    void flash() {
        count(0);
        flash.animate().cancel();
        flash.setAlpha(0.9f);
        flash.animate().alpha(0f).setDuration(350L).start();
    }

    void detach() {
        detachedNotified = true;
        clearOwnerTrack();
        container.cancelDrag();
        if (parent != null) {
            if (parentLayoutListener != null) {
                parent.removeOnLayoutChangeListener(parentLayoutListener);
                parentLayoutListener = null;
            }
            parent.removeView(container);
            parent = null;
        }
    }

    private static final class DraggableOverlayCard extends FrameLayout {
        private static final float LIFTED_SCALE = 1.03f;
        private static final long SNAP_DURATION_MS = 360L;

        private final ViewGroup host;
        private final int smallWidthPx;
        private final int smallHeightPx;
        private int cardWidthPx;
        private int cardHeightPx;
        private boolean enlarged;
        private final float horizontalMarginPx;
        private final float topMarginPx;
        private final float bottomMarginPx;
        private final float rubberBandLimitPx;
        private final float restingElevationPx;
        private final float liftedElevationPx;
        private final int touchSlop;

        private View controlsContainer;
        private LiveCameraOverlaySnap.Corner snappedCorner = LiveCameraOverlaySnap.Corner.TOP_RIGHT;
        private VelocityTracker velocityTracker;
        private boolean hasPlaced;
        private boolean dragging;
        private boolean ignoreGesture;
        private float downRawX;
        private float downRawY;
        private float startX;
        private float startY;

        DraggableOverlayCard(
            Context context,
            ViewGroup host,
            int cardWidthPx,
            int cardHeightPx,
            float density
        ) {
            super(context);
            this.host = host;
            this.smallWidthPx = this.cardWidthPx = cardWidthPx;
            this.smallHeightPx = this.cardHeightPx = cardHeightPx;
            this.horizontalMarginPx = 14f * density;
            this.topMarginPx = 64f * density;
            this.bottomMarginPx = 92f * density;
            this.rubberBandLimitPx = 24f * density;
            this.restingElevationPx = 14f * density;
            this.liftedElevationPx = 22f * density;
            this.touchSlop = ViewConfiguration.get(context).getScaledTouchSlop();

            setElevation(restingElevationPx);
            int shadowTint = Color.rgb(0x0B, 0x07, 0x16);
            setOutlineAmbientShadowColor(shadowTint);
            setOutlineSpotShadowColor(shadowTint);
        }

        void enlarge(boolean next) {
            enlarged = next;
            resize();
            positionAtSnappedCorner(false);
        }

        /** The controls of the call keep their place above and below. */
        private void resize() {
            int width = smallWidthPx, height = smallHeightPx;
            if (enlarged && host.getWidth() > 0) {
                WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(host);
                Insets bars = insets == null ? Insets.NONE
                    : insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
                float roomX = host.getWidth() - bars.left - bars.right - 2 * horizontalMarginPx;
                float roomY = host.getHeight() - bars.top - bars.bottom - topMarginPx - bottomMarginPx;
                // The camera sees 4:3, upright or lying like the screen.
                float shape = host.getWidth() > host.getHeight() ? 4f / 3 : 3f / 4;
                width = Math.max(width, Math.round(Math.min(roomX, roomY * shape)));
                height = Math.round(width / shape);
            }
            if (width == cardWidthPx && height == cardHeightPx) return;
            cardWidthPx = width;
            cardHeightPx = height;
            ViewGroup.LayoutParams size = getLayoutParams();
            size.width = width;
            size.height = height;
            setLayoutParams(size);
        }

        void setControlsContainer(View controlsContainer) {
            this.controlsContainer = controlsContainer;
        }

        void cancelDrag() {
            animate().cancel();
            dragging = false;
            recycleVelocityTracker();
        }

        void positionAtSnappedCorner(boolean animated) {
            if (dragging || host.getWidth() <= 0 || host.getHeight() <= 0) return;
            hasPlaced = true;
            resize();
            LiveCameraOverlaySnap.Bounds bounds = currentSnapBounds();
            LiveCameraOverlaySnap.Point target = LiveCameraOverlaySnap.originFor(snappedCorner, bounds);
            if (animated) {
                animate()
                    .x(target.x)
                    .y(target.y)
                    .scaleX(1f)
                    .scaleY(1f)
                    .setDuration(SNAP_DURATION_MS)
                    .setInterpolator(new OvershootInterpolator(0.85f))
                    .start();
                setElevation(restingElevationPx);
            } else {
                animate().cancel();
                setX(target.x);
                setY(target.y);
                setScaleX(1f);
                setScaleY(1f);
                setElevation(restingElevationPx);
            }
        }

        @Override
        public boolean onInterceptTouchEvent(MotionEvent ev) {
            switch (ev.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    ignoreGesture = isTouchInsideControls(ev.getX(), ev.getY());
                    if (ignoreGesture) return false;
                    downRawX = ev.getRawX();
                    downRawY = ev.getRawY();
                    startX = getX();
                    startY = getY();
                    dragging = false;
                    resetVelocityTracker(ev);
                    return false;
                case MotionEvent.ACTION_MOVE:
                    if (ignoreGesture) return false;
                    trackMotion(ev);
                    float dx = ev.getRawX() - downRawX;
                    float dy = ev.getRawY() - downRawY;
                    if (Math.hypot(dx, dy) > touchSlop) {
                        beginDrag(ev.getRawX(), ev.getRawY());
                        return true;
                    }
                    return false;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    ignoreGesture = false;
                    recycleVelocityTracker();
                    return false;
                default:
                    return false;
            }
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override
        public boolean onTouchEvent(MotionEvent ev) {
            if (ignoreGesture) return false;
            switch (ev.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downRawX = ev.getRawX();
                    downRawY = ev.getRawY();
                    startX = getX();
                    startY = getY();
                    if (velocityTracker == null) resetVelocityTracker(ev);
                    return true;
                case MotionEvent.ACTION_MOVE:
                    trackMotion(ev);
                    float dx = ev.getRawX() - downRawX;
                    float dy = ev.getRawY() - downRawY;
                    if (!dragging && Math.hypot(dx, dy) > touchSlop) {
                        beginDrag(ev.getRawX(), ev.getRawY());
                    }
                    if (dragging) {
                        float dragDx = ev.getRawX() - downRawX;
                        float dragDy = ev.getRawY() - downRawY;
                        LiveCameraOverlaySnap.Bounds bounds = currentSnapBounds();
                        LiveCameraOverlaySnap.Point clamped = LiveCameraOverlaySnap.clampedDragOrigin(
                            startX + dragDx,
                            startY + dragDy,
                            host.getWidth(),
                            host.getHeight(),
                            cardWidthPx,
                            cardHeightPx,
                            bounds,
                            rubberBandLimitPx
                        );
                        setX(clamped.x);
                        setY(clamped.y);
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    if (dragging) {
                        finishDrag(ev.getActionMasked() == MotionEvent.ACTION_UP);
                    } else {
                        recycleVelocityTracker();
                    }
                    return true;
                default:
                    return super.onTouchEvent(ev);
            }
        }

        @Override
        protected void onDetachedFromWindow() {
            cancelDrag();
            super.onDetachedFromWindow();
        }

        private void beginDrag(float rawX, float rawY) {
            dragging = true;
            animate().cancel();
            downRawX = rawX;
            downRawY = rawY;
            startX = getX();
            startY = getY();
            if (getParent() != null) {
                getParent().requestDisallowInterceptTouchEvent(true);
            }
            setElevation(liftedElevationPx);
            animate()
                .scaleX(LIFTED_SCALE)
                .scaleY(LIFTED_SCALE)
                .setDuration(140L)
                .setInterpolator(new DecelerateInterpolator())
                .start();
        }

        private void finishDrag(boolean useVelocity) {
            dragging = false;
            float vx = 0f;
            float vy = 0f;
            if (useVelocity && velocityTracker != null) {
                velocityTracker.computeCurrentVelocity(1000);
                vx = velocityTracker.getXVelocity();
                vy = velocityTracker.getYVelocity();
            }
            recycleVelocityTracker();
            LiveCameraOverlaySnap.Bounds bounds = currentSnapBounds();
            snappedCorner = LiveCameraOverlaySnap.targetCorner(getX(), getY(), vx, vy, bounds);
            positionAtSnappedCorner(true);
        }

        private boolean isTouchInsideControls(float x, float y) {
            if (controlsContainer == null) return false;
            return x >= controlsContainer.getLeft()
                && x <= controlsContainer.getRight()
                && y >= controlsContainer.getTop()
                && y <= controlsContainer.getBottom();
        }

        private LiveCameraOverlaySnap.Bounds currentSnapBounds() {
            WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(host);
            Insets bars = insets != null
                ? insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout())
                : Insets.NONE;
            float fallbackTop = bars.top > 0 ? topMarginPx : topMarginPx + 24f * getResources().getDisplayMetrics().density;
            return LiveCameraOverlaySnap.snapBounds(
                host.getWidth(),
                host.getHeight(),
                cardWidthPx,
                cardHeightPx,
                bars.left,
                bars.top,
                bars.right,
                bars.bottom,
                horizontalMarginPx,
                fallbackTop,
                bottomMarginPx
            );
        }

        private void resetVelocityTracker(MotionEvent ev) {
            recycleVelocityTracker();
            velocityTracker = VelocityTracker.obtain();
            trackMotion(ev);
        }

        private void trackMotion(MotionEvent ev) {
            if (velocityTracker == null) return;
            MotionEvent screenEvent = MotionEvent.obtain(ev);
            screenEvent.setLocation(ev.getRawX(), ev.getRawY());
            velocityTracker.addMovement(screenEvent);
            screenEvent.recycle();
        }

        private void recycleVelocityTracker() {
            if (velocityTracker != null) {
                velocityTracker.recycle();
                velocityTracker = null;
            }
        }
    }
}
