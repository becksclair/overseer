package com.heliasar.overseer;

import static org.junit.Assert.*;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.ResultReceiver;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Chronometer;
import android.widget.FrameLayout;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.ArrayList;
import java.util.Collections;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class AssistantPanelTest {
    @Test public void frameworkReplyCanCrossPackages() {
        AtomicInteger code = new AtomicInteger();
        ResultReceiver reply = AssistantScenes.frameworkReceiver(new ResultReceiver(null) {
            @Override protected void onReceiveResult(int value, Bundle ignored) { code.set(value); }
        });
        assertSame(ResultReceiver.class, reply.getClass());
        reply.send(2, Bundle.EMPTY);
        assertEquals(2, code.get());
    }

    @Test public void hidingACallLeavesItsPortraitAndAWayToEndIt() {
        var runner = InstrumentationRegistry.getInstrumentation();
        runner.runOnMainSync(() -> {
            AtomicInteger opened = new AtomicInteger(), ended = new AtomicInteger();
            AssistantPanel view = new AssistantPanel(runner.getTargetContext(), () -> {}, ended::incrementAndGet);
            view.setOnOpen(opened::incrementAndGet);
            view.persona(new CallPersona("kate", "Kate"), System.currentTimeMillis(), false);
            FrameLayout root = new FrameLayout(view.getContext());
            root.addView(view);
            layout(root, 1080, 2400);
            assertSame(view.panel, view.painted());

            view.setSmall(true);
            layout(root, 1080, 2400);
            View small = view.painted();
            assertNotSame(view.panel, small);
            assertEquals(View.GONE, view.panel.getVisibility());
            assertInside(small, 1080, 2400);

            View face = described(small, "Show the call with Kate"), stop = described(small, "End call");
            touch(face, MotionEvent.ACTION_DOWN, 0, 0);
            touch(face, MotionEvent.ACTION_UP, 0, 0);
            assertEquals(1, opened.get());
            stop.performClick();
            assertEquals(1, ended.get());

            // Dragged far beyond the edge, it stops there. It is not opened by that.
            touch(face, MotionEvent.ACTION_DOWN, 0, 0);
            touch(face, MotionEvent.ACTION_MOVE, -9_000, -9_000);
            touch(face, MotionEvent.ACTION_UP, -9_000, -9_000);
            assertEquals(1, opened.get());
            assertInside(small, 1080, 2400);
            assertTrue(small.getX() < 200 && small.getY() < 200);

            touch(face, MotionEvent.ACTION_DOWN, 0, 0);
            touch(face, MotionEvent.ACTION_MOVE, 0, 9_000);
            touch(face, MotionEvent.ACTION_UP, 0, 9_000);
            layout(root, 2400, 1080);
            assertInside(small, 2400, 1080);
        });
    }

    @Test public void theWindowSaysWhoIsOnTheCallHowLongAndWhetherTheyHearTheOwner() {
        var runner = InstrumentationRegistry.getInstrumentation();
        runner.runOnMainSync(() -> {
            AssistantPanel view = new AssistantPanel(runner.getTargetContext(), () -> {}, () -> {});
            view.persona(new CallPersona("sky", "Sky"), 0, false);
            Chronometer time = find(view, Chronometer.class);
            assertEquals(View.GONE, time.getVisibility());

            view.persona(new CallPersona("sky", "Sky"), System.currentTimeMillis() - 3_600_000, true);
            assertEquals(View.VISIBLE, time.getVisibility());
            assertTrue(time.getText().toString(), time.getText().toString().matches("1:00:\\d\\d · Muted"));
            view.persona(new CallPersona("sky", "Sky"), System.currentTimeMillis() - 3_600_000, false);
            assertFalse(time.getText().toString().contains("Muted"));
        });
    }

    private static void layout(View root, int width, int height) {
        root.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY));
        root.layout(0, 0, width, height);
    }

    private static void touch(View view, int action, float x, float y) {
        MotionEvent event = MotionEvent.obtain(0, 0, action, x, y, 0);
        view.dispatchTouchEvent(event);
        event.recycle();
    }

    private static void assertInside(View view, int width, int height) {
        assertTrue(view.getWidth() > 0 && view.getX() >= 0 && view.getY() >= 0);
        assertTrue(view.getX() + view.getWidth() <= width && view.getY() + view.getHeight() <= height);
    }

    private static View described(View root, String description) {
        ArrayList<View> found = new ArrayList<>();
        root.findViewsWithText(found, description, View.FIND_VIEWS_WITH_CONTENT_DESCRIPTION);
        assertEquals(description, 1, found.size());
        return found.get(0);
    }

    private static <T extends View> T find(View root, Class<T> kind) {
        if (kind.isInstance(root)) return kind.cast(root);
        if (root instanceof ViewGroup group)
            for (int i = 0; i < group.getChildCount(); i++) {
                T found = find(group.getChildAt(i), kind);
                if (found != null) return found;
            }
        return null;
    }

    @Test public void placementAvoidsVisibleControlsAndHonorsExplicitMove() {
        var runner = InstrumentationRegistry.getInstrumentation();
        runner.runOnMainSync(() -> {
            AssistantPanel view = new AssistantPanel(runner.getTargetContext(), () -> {}, () -> {});
            FrameLayout root = new FrameLayout(view.getContext());
            root.addView(view);
            Runnable layout = () -> {
                root.measure(View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(2400, View.MeasureSpec.EXACTLY));
                root.layout(0, 0, 1080, 2400);
            };
            var controls = new ArrayList<>(Collections.singletonList(new Rect(0, 0, 1080, 600)));
            view.avoid(controls, () -> false);
            layout.run();
            assertTrue(view.panel.getTop() < 600);
            assertEquals(0, view.avoid().length);
            view.avoid(controls, () -> true);
            layout.run();
            assertTrue(view.panel.getTop() >= 600);
            var selected = new java.util.concurrent.atomic.AtomicReference<String>();
            var scene = new com.getcapacitor.JSObject()
                .put("selected", "a")
                .put("items", new org.json.JSONArray()
                    .put(new com.getcapacitor.JSObject().put("id", "a").put("title", "One"))
                    .put(new com.getcapacitor.JSObject().put("id", "b").put("title", "Two")));
            view.scene(new com.getcapacitor.JSObject().put("scene", scene), selected::set);
            layout.run();
            View first = view.items.getChildAt(0);
            assertTrue(first.isSelected());
            int before = view.panel.getTop();
            view.move.performClick();
            layout.run();
            assertTrue(view.panel.getTop() < before);
            assertSame(first, view.items.getChildAt(0));
            assertTrue(first.isSelected());
            assertNull(selected.get());
            view.items.getChildAt(1).performClick();
            assertEquals("b", selected.get());
        });
    }
}
