package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeNoException;

import android.app.Activity;
import android.app.assist.AssistStructure;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Rect;
import android.os.Bundle;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeProvider;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.appcompat.widget.SwitchCompat;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.lang.reflect.Constructor;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * What Android itself writes down about real boxes and switches, as an assistant receives it.
 *
 * <p>Only Android may build an {@link AssistStructure}, so this is skipped unless it is run with
 * {@code adb shell am instrument -w --no-hidden-api-checks}.
 */
@RunWith(AndroidJUnit4.class)
public class AssistantScreenTextDeviceTest {
    private static String read(Function<Activity, View> screen) throws Exception {
        return AssistantScreenText.read(structure(screen), null);
    }

    private static AssistStructure structure(Function<Activity, View> screen) throws Exception {
        Constructor<AssistStructure> android;
        try {
            android = AssistStructure.class.getDeclaredConstructor(Activity.class, boolean.class, int.class);
        } catch (NoSuchMethodException hidden) {
            assumeNoException("Run with --no-hidden-api-checks", hidden);
            return null;
        }
        var runner = InstrumentationRegistry.getInstrumentation();
        Activity activity = runner.startActivitySync(new Intent(runner.getTargetContext(), MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
        try {
            var shown = new CountDownLatch(1);
            runner.runOnMainSync(() -> {
                View view = screen.apply(activity);
                activity.setContentView(view);
                if (!(view instanceof WebView page)) {
                    view.post(shown::countDown);
                    return;
                }
                page.getSettings().setJavaScriptEnabled(true);
                page.setWebViewClient(new WebViewClient() {
                    @Override public void onPageFinished(WebView loaded, String url) {
                        // Taps change what is ticked, and never what the page was written with.
                        loaded.evaluateJavascript("document.querySelectorAll('[data-tap]').forEach((box) => box.click())",
                            done -> loaded.postVisualStateCallback(0, new WebView.VisualStateCallback() {
                                @Override public void onComplete(long id) { shown.countDown(); }
                            }));
                    }
                });
            });
            shown.await(30, TimeUnit.SECONDS);
            var structure = new AssistStructure[1];
            runner.runOnMainSync(() -> {
                try {
                    structure[0] = android.newInstance(activity, false, 0);
                } catch (ReflectiveOperationException failed) {
                    throw new AssertionError(failed);
                }
            });
            // A page writes itself down in its own time, and Android waits for it before handing over.
            var complete = AssistStructure.class.getDeclaredMethod("waitForReady");
            complete.setAccessible(true);
            assertEquals(true, complete.invoke(structure[0]));
            return structure[0];
        } finally {
            runner.runOnMainSync(activity::finish);
        }
    }

    @Test public void androidMarksProtectedWindows() throws Exception {
        var secure = structure(activity -> {
            activity.getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
            return text(activity, "Cannot be shared");
        });
        assertTrue(AssistantScreenCapture.blocked(secure));
        assertEquals(null, AssistantScreenText.read(secure, null));
    }

    @Test public void missingPictureKeepsTextAndEndingADetachedCallClearsIt() {
        var runner = InstrumentationRegistry.getInstrumentation();
        var state = AssistantScreenPlugin.state;
        String id = state.begin(true, 1);
        try {
            assertTrue(state.claimLaunch(id, 2));
            assertTrue(state.accept(id, "call"));
            runner.runOnMainSync(() -> {
                var capture = new AssistantScreenCapture(id, true, true);
                capture.text = "Dialog";
                capture.protectedWindow = true;
                capture.read();
                capture.picture(null);
            });
            assertTrue(state.metadata().protectedWindow());
            AssistantScreenPlugin.callEnded("other");
            assertEquals("Dialog", state.read(id).text());
            AssistantScreenPlugin.callEnded("call");
            assertEquals(null, state.read(id));
        } finally {
            state.clear(id);
        }
    }

    @Test public void eitherCallbackCanComeFirstAndOnlyANewDaemonGetsThePicture() throws Exception {
        var runner = InstrumentationRegistry.getInstrumentation();
        var state = AssistantScreenPlugin.state;
        for (boolean first : new boolean[] { true, false }) {
            String id = state.begin(true, 1);
            try {
                assertTrue(state.claimLaunch(id, 2));
                assertTrue(state.accept(id, "call"));
                Bitmap screen = Bitmap.createBitmap(1080, 2400, Bitmap.Config.ARGB_8888);
                screen.eraseColor(Color.BLUE);
                runner.runOnMainSync(() -> {
                    var capture = new AssistantScreenCapture(id, true, true);
                    if (first) capture.picture(screen);
                    capture.text = "Booking";
                    capture.read();
                    if (!first) capture.picture(screen);
                });
                long until = android.os.SystemClock.elapsedRealtime() + 5000;
                while (state.metadata() == null && android.os.SystemClock.elapsedRealtime() < until)
                    Thread.sleep(10);
                var older = new org.json.JSONObject();
                assertTrue(AssistantScreenPlugin.result(older, id, "read", false));
                assertEquals("Booking", older.getString("text"));
                assertTrue(!older.has("jpeg"));
                var frame = new org.json.JSONObject();
                assertTrue(AssistantScreenPlugin.result(frame, id, "read", true));
                assertEquals(state.metadata().capturedAt(), frame.getLong("capturedAt"));
                byte[] jpeg = android.util.Base64.decode(frame.getString("jpeg"), android.util.Base64.DEFAULT);
                var decoded = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.length);
                assertEquals(screen.getWidth(), decoded.getWidth());
                assertEquals(screen.getHeight(), decoded.getHeight());
                assertTrue(Color.blue(decoded.getPixel(10, 10)) > 250);
            } finally {
                state.clear(id);
            }
        }
    }

    private static TextView text(Activity activity, String words) {
        TextView text = new TextView(activity);
        text.setText(words);
        return text;
    }

    @Test public void includesTheWholeSelectedFieldUnderADialog() throws Exception {
        String screen = read(activity -> {
            var guest = new android.widget.EditText(activity);
            guest.setText("Alex Vega");
            guest.setSelection(0, 4);
            var dialog = new android.app.Dialog(activity);
            dialog.setContentView(text(activity, "Confirm booking"));
            dialog.show();
            return guest;
        });
        assertTrue(screen, screen.contains("Alex Vega"));
        assertTrue(screen, screen.contains("Confirm booking"));
    }

    @Test public void readsBoxesAndSwitches() throws Exception {
        assertEquals("Extras\nBreakfast basket\tchecked\nLate checkout\tnot checked\nQuiet room\tchecked\nSave",
            read(activity -> {
                LinearLayout list = new LinearLayout(activity);
                list.setOrientation(LinearLayout.VERTICAL);
                list.addView(text(activity, "Extras"));
                CheckBox basket = new CheckBox(activity);
                basket.setText("Breakfast basket");
                basket.setChecked(true);
                list.addView(basket);
                SwitchCompat late = new SwitchCompat(activity);
                late.setText("Late checkout");
                list.addView(late);
                LinearLayout row = new LinearLayout(activity);
                row.addView(text(activity, "Quiet room"));
                SwitchCompat quiet = new SwitchCompat(activity);
                quiet.setChecked(true);
                row.addView(quiet);
                list.addView(row);
                Button save = new Button(activity);
                save.setText("Save");
                list.addView(save);
                return list;
            }));
    }

    /** Compose describes its screen this way: nodes that are no views, and nothing said of rows. */
    @Test public void readsBoxesThatAreNoViews() throws Exception {
        assertEquals("Extras\nBreakfast basket\tchecked\nLate checkout\tnot checked", read(activity -> new View(activity) {
            private final AccessibilityNodeProvider nodes = new AccessibilityNodeProvider() {
                @Override public AccessibilityNodeInfo createAccessibilityNodeInfo(int id) {
                    AccessibilityNodeInfo node = AccessibilityNodeInfo.obtain();
                    node.setPackageName("test");
                    node.setClassName("android.view.View");
                    node.setVisibleToUser(true);
                    int[] at = new int[2];
                    getLocationOnScreen(at);
                    if (id == HOST_VIEW_ID) {
                        node.setBoundsInScreen(new Rect(at[0], at[1], at[0] + 1000, at[1] + 1000));
                        for (int child = 1; child <= 5; child++) node.addChild(host(), child);
                        return node;
                    }
                    int row = id / 2;
                    boolean label = id % 2 == 1;
                    node.setBoundsInScreen(new Rect(at[0] + (label ? 0 : 600), at[1] + row * 150,
                        at[0] + (label ? 500 : 700), at[1] + row * 150 + 100));
                    if (label) node.setText(row == 0 ? "Extras" : row == 1 ? "Breakfast basket" : "Late checkout");
                    else {
                        node.setClickable(true);
                        node.setCheckable(true);
                        node.setChecked(row == 1);
                    }
                    return node;
                }
            };

            private View host() { return this; }

            @Override public AccessibilityNodeProvider getAccessibilityNodeProvider() { return nodes; }
            @Override public AccessibilityNodeInfo createAccessibilityNodeInfo() {
                return nodes.createAccessibilityNodeInfo(AccessibilityNodeProvider.HOST_VIEW_ID);
            }
        }));
    }

    @Test public void aPagesOwnBoxesHaveNoKnownState() throws Exception {
        assertEquals("""
            Extras
            Breakfast basket\tstate unknown
            Late checkout\tstate unknown
            Sea view\tchecked
            Garden view\tnot checked
            Some rooms\tstate unknown
            Alex Vega
            Bed linen""", read(activity -> {
                WebView page = new WebView(activity);
                page.loadDataWithBaseURL("https://booking.casatamarind.example", """
                    <h1>Extras</h1>
                    <p><input type="checkbox" id="basket" data-tap><label for="basket">Breakfast basket</label></p>
                    <p><label><input type="checkbox" checked data-tap> Late checkout</label></p>
                    <p role="switch" aria-checked="false" data-tap onclick="this.setAttribute('aria-checked', true)">Sea view</p>
                    <p><button role="checkbox" aria-checked="false" value="on"></button><span>Garden view</span></p>
                    <p role="checkbox" aria-checked="mixed">Some rooms</p>
                    <form><p><input type="text" value="Alex Vega">Bed linen</p></form>
                    """, "text/html", "utf-8", null);
                return page;
            }));
    }
}
