package com.heliasar.overseer;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.os.SystemClock;
import android.view.View;
import java.util.function.Supplier;

/**
 * Draws the matched owner's reticle above the live preview. This is a separate view layer: camera
 * frames, outgoing video, uploads and traces never pass through it.
 */
final class OwnerTrackView extends View {
    static final int YELLOW = 0xFFD8D44F;
    private static final int WHITE = 0xFFF4F4F4;
    private static final float ACQUIRE_EXPANSION = 0.08f;

    private final Supplier<Matrix> sensorToView;
    private final OwnerTrackMotion motion = new OwnerTrackMotion();
    private final Runnable expire = this::invalidate;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path reticle = new Path();
    private final Path label = OwnerReticle.labelPath();
    private final float[] matrixValues = new float[9];
    private final float density;
    /** The size the reticle is drawn at. Following a face only moves the finished drawing. */
    private float side;
    private int labelSpot;
    private final float[] square = new float[3];
    private final float[] place = new float[2];
    private String shownTrackId;
    private int safeTop;
    private int safeBottomInset;

    /** The supplier returns the preview's current transform, or null while it has none. */
    OwnerTrackView(Context context, Supplier<Matrix> sensorToView) {
        super(context);
        this.sensorToView = sensorToView;
        density = getResources().getDisplayMetrics().density;
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);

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
        if (!trackId.equals(shownTrackId)) {
            side = 0f;
            labelSpot = OwnerReticle.NOWHERE;
        }
        shownTrackId = trackId;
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
        float middleX = (face[0] + face[2]) / 2f;
        float middleY = (face[1] + face[3]) / 2f;
        if (!(middleX >= 0f && middleY >= 0f && middleX <= getWidth() && middleY <= getHeight())) return;

        canvas.save();
        canvas.clipRect(0, 0, getWidth(), getHeight());
        drawReticle(canvas, face, pose.acquisition());
        canvas.restore();
    }

    private void drawReticle(Canvas canvas, float[] face, float acquisition) {
        canvas.scale(density, density);
        for (int i = 0; i < face.length; i++) face[i] /= density;
        float width = getWidth() / density;
        float height = getHeight() / density;
        OwnerReticle.square(face, width, height, side, square);
        if (square[2] != side) {
            side = square[2];
            OwnerReticle.draw(reticle, side);
        }
        labelSpot = OwnerReticle.label(
            square, width, safeTop / density, height - safeBottomInset / density, labelSpot, place
        );
        float scale = OwnerReticle.labelScale(side);

        canvas.save();
        float grow = 1f + (1f - acquisition) * ACQUIRE_EXPANSION;
        canvas.scale(grow, grow, square[0] + side / 2f, square[1] + side / 2f);
        canvas.translate(square[0], square[1]);
        // The dark edge keeps the drawing readable on a bright picture.
        paint(Paint.Style.STROKE, 1f, 0xFF000000, 0.55f * acquisition);
        canvas.drawPath(reticle, paint);
        paint(Paint.Style.FILL, 0f, YELLOW, acquisition);
        canvas.drawPath(reticle, paint);
        canvas.restore();

        canvas.translate(place[0], place[1]);
        canvas.scale(scale, scale);
        paint(Paint.Style.STROKE, 7.6f, 0xFF000000, 0.75f * acquisition);
        canvas.drawPath(label, paint);
        paint(Paint.Style.STROKE, 4.6f, WHITE, acquisition);
        canvas.drawPath(label, paint);
    }

    private void paint(Paint.Style style, float strokeWidth, int color, float opacity) {
        paint.setStyle(style);
        paint.setStrokeWidth(strokeWidth);
        paint.setColor(color);
        paint.setAlpha(Math.round(255f * opacity));
    }
}
