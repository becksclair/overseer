package com.heliasar.overseer;

import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertNotNull;

import android.graphics.drawable.Drawable;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.runner.lifecycle.ActivityLifecycleCallback;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class LaunchResourceErrorTest {
    @Test
    public void onlyDocumentFailureRemovesCoverBeforeFirstScreen() throws InterruptedException {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        var failures = new CountDownLatch(2);
        var requests = new WebResourceRequest[2];
        var errors = new WebResourceError[2];
        instrumentation.runOnMainSync(() -> {
            WebView probe = new WebView(instrumentation.getTargetContext());
            probe.setWebViewClient(new WebViewClient() {
                @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                    int index = request.isForMainFrame() ? 1 : 0;
                    requests[index] = request;
                    errors[index] = error;
                    failures.countDown();
                    if (request.isForMainFrame()) view.post(view::destroy);
                    else view.post(() -> view.loadUrl("https://127.0.0.1:1/document"));
                }
            });
            probe.loadDataWithBaseURL("https://localhost/", "<img src='https://127.0.0.1:1/image.png'>", "text/html", "UTF-8", null);
        });
        assertTrue("WebView must report both failures", failures.await(10, TimeUnit.SECONDS));
        AtomicReference<Drawable> initial = new AtomicReference<>();
        AtomicReference<Drawable> afterImage = new AtomicReference<>();
        AtomicReference<Drawable> afterDocument = new AtomicReference<>();
        ActivityLifecycleCallback callback = (activity, stage) -> {
            if (stage != Stage.CREATED || !(activity instanceof MainActivity main)) return;
            WebView view = main.getBridge().getWebView();
            WebViewClient client = main.getBridge().getWebViewClient();
            initial.set(view.getForeground());
            client.onReceivedError(view, requests[0], errors[0]);
            afterImage.set(view.getForeground());
            client.onReceivedError(view, requests[1], errors[1]);
            afterDocument.set(view.getForeground());
        };
        var monitor = ActivityLifecycleMonitorRegistry.getInstance();
        monitor.addLifecycleCallback(callback);
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            assertNotNull(initial.get());
            assertSame("an image failure must keep the launch cover", initial.get(), afterImage.get());
            assertNull("a failed document must be visible", afterDocument.get());
        } finally {
            monitor.removeLifecycleCallback(callback);
        }
    }
}
