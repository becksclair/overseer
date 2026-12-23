package com.heliasar.overseer;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.os.SystemClock;
import android.view.View;
import java.util.function.Supplier;

/**
 * Draws the matched owner's reticle above the live preview. This is a separate view layer: camera
 * frames, outgoing video, uploads and traces never pass through it.
 */
final class OwnerTrackView extends View {
    static final int AMBER = 0xFFFFBF47;
    private static final int INK = 0xFF1B1408;
    private static final String LABEL = "ADMIN";
    private static final float ACQUIRE_EXPANSION = 0.08f;

    private final Supplier<Matrix> sensorToView;
    private final OwnerTrackMotion motion = new OwnerTrackMotion();
    private final Runnable expire = this::invalidate;
    private final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint tab = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final float[] matrixValues = new float[9];
    private final RectF shape = new RectF();
    private final float density;
    private final float tabWidth;
    private final float tabHeight;
    private int safeTop;
    private int safeBottomInset;

    /** The supplier returns the preview's current transform, or null while it has none. */
    OwnerTrackView(Context context, Supplier<Matrix> sensorToView) {
        super(context);
        this.sensorToView = sensorToView;
        density = getResources().getDisplayMetrics().density;
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);

        line.setStyle(Paint.Style.STROKE);
        line.setStrokeWidth(1.25f * density);
        line.setStrokeCap(Paint.Cap.ROUND);
        line.setColor(AMBER);
        tab.setColor(AMBER);
        text.setColor(INK);
        text.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        text.setTextSize(7.5f * density);
        text.setLetterSpacing(0.08f);
        tabWidth = text.measureText(LABEL) + 7f * density;
        tabHeight = 11.5f * density;
    }

    /** Keeps the label clear of the card's badge and buttons, in pixels from the view edges. */
    void setSafeInsets(int top, int bottom) {
        if (safeTop == top && safeBottomInset == bottom) return;
        safeTop = top;
        safeBottomInset = bottom;
        invalidate();
    }

    void show(String trackId, float[] sensorRect, long expiresAtElapsedMs) {
        long now = SystemClock.elapsedRealtime();
        motion.show(trackId, sensorRect, expiresAtElapsedMs, now, ValueAnimator.areAnimatorsEnabled());
        removeCallbacks(expire);
        postDelayed(expire, Math.max(0L, expiresAtElapsedMs - now));
        invalidate();
    }

    void clear() {
        removeCallbacks(expire);
        motion.clear(SystemClock.elapsedRealtime());
        invalidate();
    }

    @Override protected void onDetachedFromWindow() {
        clear();
        super.onDetachedFromWindow();
    }

    @Override protected void onDraw(Canvas canvas) {
        long now = SystemClock.elapsedRealtime();
        OwnerTrackMotion.Pose pose = motion.step(now);
        if (pose == null) return;
        if (!motion.isSettled(now)) postInvalidateOnAnimation();

        Matrix transform = sensorToView.get();
        if (transform == null) return;
        transform.getValues(matrixValues);
        float[] face = OwnerTrackProjection.mapRect(matrixValues, pose.rect());
        if (!(face[2] > 0f && face[3] > 0f && face[0] < getWidth() && face[1] < getHeight())) return;

        canvas.save();
        canvas.clipRect(0, 0, getWidth(), getHeight());
        drawReticle(canvas, face, pose.acquisition());
        canvas.restore();
    }

    private void drawReticle(Canvas canvas, float[] face, float acquisition) {
        float width = face[2] - face[0];
        float height = face[3] - face[1];
        float grow = (1f - acquisition) * ACQUIRE_EXPANSION * 0.5f;
        shape.set(
            face[0] - width * grow, face[1] - height * grow,
            face[2] + width * grow, face[3] + height * grow
        );
        int alpha = Math.round(255f * acquisition);
        line.setAlpha(alpha);
        tab.setAlpha(alpha);
        text.setAlpha(alpha);

        float corner = 3f * density;
        canvas.drawRoundRect(shape, corner, corner, line);

        float centerX = shape.centerX();
        float centerY = shape.centerY();
        float arm = Math.min(5f * density, 0.12f * Math.min(width, height));
        float gap = arm * 0.35f;
        canvas.drawLine(centerX - arm, centerY, centerX - gap, centerY, line);
        canvas.drawLine(centerX + gap, centerY, centerX + arm, centerY, line);
        canvas.drawLine(centerX, centerY - arm, centerX, centerY - gap, line);
        canvas.drawLine(centerX, centerY + gap, centerX, centerY + arm, line);

        float left = tabLeft(shape.left, tabWidth, getWidth());
        float top = tabTop(shape.top, shape.bottom, tabHeight, safeTop, getHeight() - safeBottomInset);
        canvas.drawRoundRect(left, top, left + tabWidth, top + tabHeight, 2f * density, 2f * density, tab);
        float baseline = top + (tabHeight - text.ascent() - text.descent()) / 2f;
        canvas.drawText(LABEL, left + 3.5f * density, baseline, text);
    }

    static float tabLeft(float faceLeft, float tabWidth, float viewWidth) {
        return Math.max(0f, Math.min(faceLeft, viewWidth - tabWidth));
    }

    /** Prefers the top edge, then the bottom edge, then inside the frame. */
    static float tabTop(float faceTop, float faceBottom, float tabHeight, float safeTop, float safeBottom) {
        if (faceTop - tabHeight >= safeTop && faceTop <= safeBottom) return faceTop - tabHeight;
        if (faceBottom >= safeTop && faceBottom + tabHeight <= safeBottom) return faceBottom;
        return Math.max(safeTop, Math.min(faceTop, safeBottom - tabHeight));
    }
}
