package com.heliasar.overseer;

import android.content.Context;
import java.io.IOException;
import java.util.concurrent.TimeUnit;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/** Shows the computer reduced pictures for one request. The full ones stay on the phone. */
final class PhotoUpload {
    private static final OkHttpClient HTTP = DaemonAddresses.client()
        .connectTimeout(5, TimeUnit.SECONDS).writeTimeout(20, TimeUnit.SECONDS).readTimeout(10, TimeUnit.SECONDS).build();

    private final SecureCredentialPlugin.DeviceConfig device;
    private final String upload;

    PhotoUpload(Context app, String upload) throws Exception {
        this.device = SecureCredentialPlugin.config(app);
        this.upload = upload;
    }

    /** One that does not arrive is missing from what she sees. The pictures themselves are safe. */
    void send(String name, byte[] jpeg) {
        var request = new Request.Builder()
            .url(SecureCredentialPlugin.endpointFor(device, "/v1/phone-photos/" + upload + "/" + name))
            .header("Authorization", "Bearer " + device.credential())
            .post(RequestBody.create(jpeg, MediaType.get("image/jpeg"))).build();
        for (int attempt = 0; attempt < 2; attempt++) {
            try (Response response = HTTP.newCall(request).execute()) {
                return;
            } catch (IOException dropped) {
                // A short gap in the network. Once more.
            }
        }
    }
}
