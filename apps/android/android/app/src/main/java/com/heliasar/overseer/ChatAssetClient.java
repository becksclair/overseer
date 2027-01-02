package com.heliasar.overseer;

import android.net.Uri;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/** The enrolled native client streams exact session assets into the drawer. */
final class ChatAssetClient extends BridgeWebViewClient {
    private static final String HOST = "overseer-assets.invalid";
    private final SecureCredentialPlugin credential;
    private final boolean isolated;
    private final Runnable onDocumentError;

    private ChatAssetClient(Bridge bridge, boolean isolated, Runnable onDocumentError) {
        super(bridge);
        credential = (SecureCredentialPlugin) bridge.getPlugin("SecureCredential").getInstance();
        this.isolated = isolated;
        this.onDocumentError = onDocumentError;
    }

    static void install(Bridge bridge, Runnable onDocumentError) {
        // JavascriptInterface objects are visible in child frames, even across origins.
        // Keep Capacitor's origin-scoped, main-frame-only WebMessage listener for the app.
        boolean isolated = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
            && !bridge.getConfig().isUsingLegacyBridge();
        if (isolated) {
            WebView view = bridge.getWebView();
            for (String name : List.of("androidBridge", "CapacitorCookiesAndroidInterface",
                    "CapacitorHttpAndroidInterface"))
                view.removeJavascriptInterface(name);
        }
        bridge.setWebViewClient(new ChatAssetClient(bridge, isolated, onDocumentError));
    }

    @Override
    public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        super.onReceivedError(view, request, error);
        if (request.isForMainFrame()) onDocumentError.run();
    }

    static boolean isAsset(Uri uri) {
        return "https".equals(uri.getScheme()) && HOST.equals(uri.getEncodedAuthority());
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        if (isAsset(request.getUrl())) return request.isForMainFrame();
        if (!request.isForMainFrame()) return true;
        return super.shouldOverrideUrlLoading(view, request);
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (!isAsset(uri)) return super.shouldInterceptRequest(view, request);
        List<String> path = uri.getPathSegments();
        if (!request.isForMainFrame() && "GET".equals(request.getMethod()) && path.size() == 2 &&
                path.get(1).matches("[a-zA-Z0-9_-]+")) {
            try {
                return credential.chatAsset(path.get(0), path.get(1),
                    uri.getBooleanQueryParameter("original", false) ? null : request.getRequestHeaders(), isolated);
            } catch (Exception error) {
                // Exception messages can contain private URLs. Only record the failure class.
                android.util.Log.w("OverseerChat", "Asset unavailable: " + error.getClass().getSimpleName());
            }
        }
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
            Map.of("Cache-Control", "no-store"), new ByteArrayInputStream("This attachment is unavailable. Reopen the conversation to retry.".getBytes(StandardCharsets.UTF_8)));
    }
}
