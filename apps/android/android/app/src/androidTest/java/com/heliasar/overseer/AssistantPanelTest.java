package com.heliasar.overseer;

import static org.junit.Assert.*;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.ResultReceiver;
import android.view.View;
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
