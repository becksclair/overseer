package com.heliasar.overseer;

import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;

final class Foreground {
    private Foreground() {}

    /** Runs it once, now or as soon as the screen is in front. Call it on the main thread. */
    static void whenResumed(Lifecycle screen, Runnable action) {
        screen.addObserver(new DefaultLifecycleObserver() {
            @Override public void onResume(LifecycleOwner owner) {
                screen.removeObserver(this);
                action.run();
            }
        });
    }
}
