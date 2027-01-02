package com.heliasar.overseer;

import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import android.util.Log;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.io.InputStream;
import java.io.PushbackInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/** Saves and shares the picture or video that the owner has open in the chat. */
@CapacitorPlugin(name = "ChatMedia")
public final class ChatMediaPlugin extends Plugin {
    /** Android takes names of up to 255 bytes. This leaves room for what {@link PhoneFiles} and the media store add. */
    private static final int MOST_NAME_BYTES = 225;
    private static final OkHttpClient WEB = new OkHttpClient();
    private final ExecutorService io = Executors.newCachedThreadPool();

    interface MediaUse {
        JSObject with(String title, String mime, InputStream bytes) throws Exception;
    }

    /** An answer that is not the file. The message is for the owner. */
    private static final class NotTheFile extends IOException {
        NotTheFile(String message) { super(message); }
    }

    @PluginMethod
    public void save(PluginCall call) {
        run(call, true, "Not saved.", (title, mime, bytes) -> {
            // The gallery takes only pictures and videos. A file of another type is saved all the same.
            boolean gallery = mime.startsWith("image/") || mime.startsWith("video/");
            if (mime.equals("image/heic") && title.endsWith(".jpg")) title = title.substring(0, title.length() - 4);
            PhoneFiles.save(getContext(), fileName(title, mime), mime, bytes);
            return new JSObject().put("gallery", gallery);
        });
    }

    private final Map<String, RandomAccessFile> recordings = new HashMap<>();

    @PluginMethod
    public void recordingChunk(PluginCall call) {
        io.execute(() -> {
            String id = call.getString("id");
            try {
                RandomAccessFile complete = null;
                synchronized (recordings) {
                    if (io.isShutdown()) throw new IOException("Closed");
                    if (Boolean.TRUE.equals(call.getBoolean("cancel"))) {
                        discard(id);
                    } else {
                        complete = appendRecording(id, call.getData().getLong("offset"), Base64.decode(call.getString("data"), Base64.DEFAULT),
                                Boolean.TRUE.equals(call.getBoolean("last")));
                    }
                }
                if (complete != null) {
                    try (RandomAccessFile saved = complete) {
                        saved.seek(0);
                        try (InputStream input = new FileInputStream(saved.getFD())) {
                            PhoneFiles.save(getContext(), "Phone call.mp3", "audio/mpeg", input);
                        }
                    }
                }
                call.resolve();
            } catch (Exception error) {
                synchronized (recordings) { discard(id); }
                call.reject("Could not save recording.");
            }
        });
    }

    private RandomAccessFile appendRecording(String id, long offset, byte[] bytes, boolean last) throws IOException {
        RandomAccessFile file = recordings.get(id);
        if (file == null && offset == 0) {
            File path = File.createTempFile("recording-", ".mp3", getContext().getCacheDir());
            file = new RandomAccessFile(path, "rw");
            recordings.put(id, file);
            // Android keeps the open descriptor usable and reclaims it even after a process crash.
            Files.delete(path.toPath());
        }
        if (file == null || file.getFilePointer() != offset) throw new IOException("Unexpected offset");
        file.write(bytes);
        return last ? recordings.remove(id) : null;
    }

    private void discard(String id) {
        RandomAccessFile file = recordings.remove(id);
        if (file != null) {
            try { file.close(); } catch (IOException ignored) {}
        }
    }

    @PluginMethod
    public void share(PluginCall call) {
        run(call, false, "Not shared.", (title, mime, bytes) -> {
            Intent send = shareIntent(getContext(), title, mime, bytes);
            getActivity().startActivity(Intent.createChooser(send, null));
            return new JSObject();
        });
    }

    private void run(PluginCall call, boolean gallery, String failure, MediaUse use) {
        String url = call.getString("url", "");
        String title = call.getString("title", "");
        io.execute(() -> {
            try {
                call.resolve(open(url, title, gallery, use));
            } catch (Exception error) {
                // Exception messages can contain private URLs. Only record the failure class.
                Log.w("OverseerChat", failure + " " + error.getClass().getSimpleName());
                call.reject(failure + " " + advice(error), SecureCredentialPlugin.safeCode(error));
            }
        });
    }

    static String advice(Exception error) {
        if (error instanceof NotTheFile) return error.getMessage();
        String code = SecureCredentialPlugin.safeCode(error);
        if (code.startsWith("HTTP_")) return "The file is not available (" + code.replace('_', ' ') + ").";
        return "Check the connection and the free space, then try again.";
    }

    /** Files of the chat come from the computer with the credential of this phone, as in {@link ChatAssetClient}. */
    private JSObject open(String url, String title, boolean gallery, MediaUse use) throws Exception {
        if (url.startsWith("data:")) {
            int comma = url.indexOf(";base64,");
            if (comma < 0) throw new IOException("Unknown data");
            byte[] bytes = Base64.decode(url.substring(comma + ";base64,".length()), Base64.DEFAULT);
            return use.with(title, url.substring("data:".length(), comma), new ByteArrayInputStream(bytes));
        }
        Uri uri = Uri.parse(url);
        try (Response response = ChatAssetClient.isAsset(uri) ? asset(uri, gallery) : web(url)) {
            return whole(response, title, use);
        }
    }

    private static String mime(Response response) {
        var type = response.body().contentType();
        return type == null ? "" : type.type() + "/" + type.subtype();
    }

    /** Only a whole file is used. OkHttp itself refuses one that is shorter than the length it was announced with. */
    static InputStream file(Response response) throws IOException {
        if (response.code() != 200) throw new IOException("HTTP_" + response.code());
        if (mime(response).equals("text/html"))
            throw new NotTheFile("The address gives a web page instead of the file.");
        var bytes = new PushbackInputStream(response.body().byteStream());
        int first = bytes.read();
        if (first < 0) throw new NotTheFile("The file is empty.");
        bytes.unread(first);
        return bytes;
    }

    static JSObject whole(Response response, String title, MediaUse use) throws Exception {
        InputStream bytes = file(response);
        String mime = mime(response);
        if (!mime.startsWith("image/") && !mime.startsWith("video/")) {
            // Some servers do not say what a file is. Its address often does.
            String extension = MimeTypeMap.getFileExtensionFromUrl(response.request().url().toString());
            String known = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension.toLowerCase(Locale.ROOT));
            if (known != null) mime = known;
            else if (mime.isEmpty()) mime = "application/octet-stream";
        }
        return use.with(title, mime, bytes);
    }

    private Response asset(Uri uri, boolean gallery) throws Exception {
        var path = uri.getPathSegments();
        if (path.size() != 2) throw new IOException("Invalid asset");
        var credential = (SecureCredentialPlugin) bridge.getPlugin("SecureCredential").getInstance();
        return credential.openChatAsset(path.get(0), path.get(1), gallery);
    }

    private static Response web(String url) throws IOException {
        if (!url.startsWith("https://")) throw new IOException("Unknown address");
        Response response = WEB.newCall(new Request.Builder().url(url).build()).execute();
        if (response.isSuccessful()) return response;
        response.close();
        throw new IOException("HTTP_" + response.code());
    }

    /** The receiving app gets a copy, which it can still read after this app is closed. */
    static Intent shareIntent(Context context, String title, String mime, InputStream bytes) throws IOException {
        File shared = new File(context.getCacheDir(), "shared");
        removeOld(shared);
        File folder = new File(shared, UUID.randomUUID().toString());
        Files.createDirectories(folder.toPath());
        File file = new File(folder, fileName(title, mime));
        try {
            Files.copy(bytes, file.toPath());
        } catch (IOException incomplete) {
            Files.deleteIfExists(file.toPath());
            Files.deleteIfExists(folder.toPath());
            throw incomplete;
        }

        Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", file);
        Intent send = new Intent(Intent.ACTION_SEND)
            .setType(mime)
            .putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        // The share sheet reads its preview from here.
        send.setClipData(ClipData.newUri(context.getContentResolver(), file.getName(), uri));
        return send;
    }

    private static void removeOld(File shared) {
        File[] folders = shared.listFiles();
        if (folders == null) return;
        long yesterday = System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1);
        for (File folder : folders) {
            if (folder.lastModified() > yesterday) continue;
            File[] files = folder.listFiles();
            if (files != null) for (File file : files) file.delete();
            folder.delete();
        }
    }

    /** The title as a file name that fits the type. */
    static String fileName(String title, String mime) {
        String name = title.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").strip();
        MimeTypeMap types = MimeTypeMap.getSingleton();
        int dot = name.lastIndexOf('.');
        // A long one is only the last part of a title with a dot in it.
        String extension = dot < 0 || name.length() - dot > 16 ? "" : name.substring(dot);
        // The type that stands for any file says nothing against the name.
        if (!extension.isEmpty() && mime.equals("application/octet-stream")) {
            name = name.substring(0, dot);
        } else if (!extension.isEmpty()
                && mime.equals(types.getMimeTypeFromExtension(extension.substring(1).toLowerCase(Locale.ROOT)))) {
            name = name.substring(0, dot);
        } else {
            String known = types.getExtensionFromMimeType(mime);
            extension = known == null ? "" : "." + known;
        }
        while ((name + extension).getBytes(StandardCharsets.UTF_8).length > MOST_NAME_BYTES)
            name = name.substring(0, name.offsetByCodePoints(name.length(), -1));
        return (name.isEmpty() ? "Overseer" : name) + extension;
    }

    @Override
    protected void handleOnDestroy() {
        io.shutdown();
        synchronized (recordings) {
            for (String id : recordings.keySet().toArray(new String[0])) discard(id);
        }
    }
}
