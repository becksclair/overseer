package com.heliasar.overseer;

import android.content.ActivityNotFoundException;
import android.net.Uri;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.PickVisualMediaRequest;
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia;
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;
import java.util.Arrays;

final class ComposerChromeClient extends BridgeWebChromeClient {
    private final ActivityResultLauncher<PickVisualMediaRequest> photos;
    private ValueCallback<Uri[]> pendingPhotos;

    ComposerChromeClient(Bridge bridge) {
        super(bridge);
        photos = bridge.registerForActivityResult(new PickMultipleVisualMedia(), uris -> {
            ValueCallback<Uri[]> callback = pendingPhotos;
            pendingPhotos = null;
            if (callback != null) callback.onReceiveValue(uris.isEmpty() ? null : uris.toArray(new Uri[0]));
        });
    }

    @Override
    public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        String[] types = params.getAcceptTypes();
        if (params.isCaptureEnabled() || params.getMode() != FileChooserParams.MODE_OPEN_MULTIPLE ||
                !Arrays.equals(types, new String[] {"image/*", "video/*"})) {
            return super.onShowFileChooser(view, callback, params);
        }

        if (pendingPhotos != null) {
            callback.onReceiveValue(null);
            return true;
        }
        pendingPhotos = callback;
        try {
            photos.launch(new PickVisualMediaRequest.Builder().setMediaType(PickVisualMedia.ImageAndVideo.INSTANCE).build());
        } catch (ActivityNotFoundException e) {
            pendingPhotos = null;
            return super.onShowFileChooser(view, callback, params);
        }
        return true;
    }
}
