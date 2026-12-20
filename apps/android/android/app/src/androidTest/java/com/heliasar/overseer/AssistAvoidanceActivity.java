package com.heliasar.overseer;

import android.app.Activity;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.TextView;

/** Public synthetic surface for an opt-in assistant integration test. Lives only in the test APK. */
public final class AssistAvoidanceActivity extends Activity {
    private int taps;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout root = new FrameLayout(this);
        TextView count = new TextView(this);
        count.setText("Directions taps: 0");
        count.setTextSize(20);
        root.addView(count, new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL));
        Button button = new Button(this);
        button.setText("Directions");
        button.setAllCaps(false);
        button.setOnClickListener(v -> count.setText("Directions taps: " + ++taps));
        int height = Math.round(getResources().getDisplayMetrics().heightPixels * 0.14f);
        root.addView(button, new FrameLayout.LayoutParams(-1, height, Gravity.CENTER));
        setContentView(root);
    }
}
