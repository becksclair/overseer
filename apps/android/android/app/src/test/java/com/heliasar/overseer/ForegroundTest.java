package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;

import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;
import androidx.lifecycle.LifecycleRegistry;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public class ForegroundTest {
    private final LifecycleRegistry screen = LifecycleRegistry.createUnsafe(new LifecycleOwner() {
        @Override public Lifecycle getLifecycle() { return screen; }
    });
    private final List<Lifecycle.State> ran = new ArrayList<>();

    /** Android 16 tells that the camera is allowed while the dialog is still going away. */
    @Test public void waitsForTheScreenAndRunsOnce() {
        screen.handleLifecycleEvent(Lifecycle.Event.ON_START);
        Foreground.whenResumed(screen, () -> ran.add(screen.getCurrentState()));
        assertEquals(List.of(), ran);
        screen.handleLifecycleEvent(Lifecycle.Event.ON_RESUME);
        screen.handleLifecycleEvent(Lifecycle.Event.ON_PAUSE);
        screen.handleLifecycleEvent(Lifecycle.Event.ON_RESUME);
        assertEquals(List.of(Lifecycle.State.RESUMED), ran);
    }

    @Test public void runsAtOnceOnAScreenThatIsInFront() {
        screen.handleLifecycleEvent(Lifecycle.Event.ON_RESUME);
        Foreground.whenResumed(screen, () -> ran.add(screen.getCurrentState()));
        assertEquals(List.of(Lifecycle.State.RESUMED), ran);
    }
}
