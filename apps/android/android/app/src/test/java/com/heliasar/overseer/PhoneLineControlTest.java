package com.heliasar.overseer;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Test;

public class PhoneLineControlTest {
    private static final String SESSION = "phone-line-native-abc";

    /** One WebSocket as the daemon has it. */
    private static final class Connection {
        private final Socket socket;
        private final DataInputStream input;

        Connection(Socket socket) throws IOException {
            this.socket = socket;
            input = new DataInputStream(socket.getInputStream());
        }

        void open() throws Exception {
            String key = null;
            for (String line; !(line = readLine()).isEmpty();)
                if (line.toLowerCase().startsWith("sec-websocket-key:")) key = line.substring(18).trim();
            byte[] hash = MessageDigest.getInstance("SHA-1")
                .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII));
            socket.getOutputStream().write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                + "Connection: Upgrade\r\nSec-WebSocket-Accept: " + Base64.getEncoder().encodeToString(hash)
                + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        }

        private String readLine() throws IOException {
            var line = new StringBuilder();
            for (int c; (c = input.readUnsignedByte()) != '\n';) if (c != '\r') line.append((char) c);
            return line.toString();
        }

        JSONObject read() throws Exception {
            input.readUnsignedByte();
            int length = input.readUnsignedByte() & 0x7f;
            if (length == 126) length = input.readUnsignedShort();
            byte[] mask = input.readNBytes(4);
            byte[] text = input.readNBytes(length);
            for (int i = 0; i < length; i++) text[i] ^= mask[i % 4];
            return new JSONObject(new String(text, StandardCharsets.UTF_8));
        }

        void send(JSONObject message) throws IOException {
            byte[] text = message.toString().getBytes(StandardCharsets.UTF_8);
            assertTrue(text.length < 126);
            var frame = new ByteArrayOutputStream();
            frame.write(0x81);
            frame.write(text.length);
            frame.write(text);
            socket.getOutputStream().write(frame.toByteArray());
        }
    }

    private final OkHttpClient client = new OkHttpClient();
    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    private final LinkedBlockingQueue<String> ended = new LinkedBlockingQueue<>();
    private final ServerSocket server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
    private volatile int epoch = 1;

    private final PhoneLineControl control = new PhoneLineControl(client, "inbound", new PhoneLineControl.Call() {
        @Override public Request request() {
            return PhoneLineControlTest.this.request();
        }
        @Override public boolean isUnderway() { return true; }
        @Override public void resumed(int connectionEpoch) { epoch = connectionEpoch; }
        @Override public void ended(String reason) { ended.add(reason); }
        @Override public void later(Runnable reopen, long delayMs) {
            worker.schedule(reopen, delayMs, TimeUnit.MILLISECONDS);
        }
    });

    public PhoneLineControlTest() throws IOException {
        server.setSoTimeout(30_000);
    }

    private Request request() {
        return new Request.Builder().url("ws://127.0.0.1:" + server.getLocalPort() + "/v1/control").build();
    }

    private Connection accept() throws IOException {
        Socket socket = server.accept();
        socket.setSoTimeout(30_000);
        return new Connection(socket);
    }

    /** A call that is under way. Returns the daemon's end of its connection. */
    private Connection call() throws Exception {
        var open = new CountDownLatch(1);
        assertTrue(control.opened(client.newWebSocket(request(), new WebSocketListener() {
            @Override public void onOpen(WebSocket ws, Response response) { open.countDown(); }
            @Override public void onFailure(WebSocket ws, Throwable t, Response response) { control.lost(ws, "lost"); }
        })));
        Connection first = accept();
        first.open();
        open.await();
        control.begun(SESSION, 1, true, true);
        return first;
    }

    @After public void stop() throws IOException {
        control.close();
        worker.shutdownNow();
        server.close();
        client.dispatcher().executorService().shutdownNow();
    }

    @Test public void aCallGoesOnWhenItsNewConnectionTakesLongToOpen() throws Exception {
        Connection first = call();
        control.hold(() -> false);
        control.speech(OwnerSpeech.snapshot(false, 1));
        assertEquals("quiet", first.read().getString("phase"));

        first.socket.close();
        Connection second = accept();
        // The phone reports the speech on its line all the while, and the call is put on hold and back.
        for (int i = 0; i < 3; i++) {
            control.speech(OwnerSpeech.snapshot(true, 2));
            TimeUnit.MILLISECONDS.sleep(500);
        }
        control.hold(() -> true);
        control.hold(() -> false);
        control.speech(new OwnerSpeech("end", 3, 4));
        second.open();

        JSONObject resume = second.read();
        // The daemon refuses a connection that begins with anything else.
        assertEquals("resume", resume.getString("type"));
        assertEquals(SESSION, resume.getString("sessionId"));
        control.speech(OwnerSpeech.snapshot(false, 5));
        second.send(new JSONObject().put("type", "session").put("sessionId", SESSION).put("connectionEpoch", 2));

        // How it stands now, once, and then what comes next.
        JSONObject hold = second.read();
        assertEquals("client.phone-hold", hold.getString("type"));
        assertFalse(hold.getBoolean("onHold"));
        assertEquals(2, hold.getInt("connectionEpoch"));
        JSONObject now = second.read();
        assertEquals("quiet", now.getString("phase"));
        assertEquals(2, now.getInt("connectionEpoch"));
        control.speech(new OwnerSpeech("start", 6, 7));
        assertEquals("start", second.read().getString("phase"));
        control.hold(() -> true);
        assertTrue(second.read().getBoolean("onHold"));
        assertEquals(2, epoch);
        assertTrue(ended.isEmpty());
    }

    @Test public void aHoldThatBeganWithoutAConnectionIsToldOnTheNextOne() throws Exception {
        Connection first = call();
        control.hold(() -> false);
        control.speech(OwnerSpeech.snapshot(true, 1));
        first.read();
        first.socket.close();
        Connection second = accept();
        control.hold(() -> true);
        second.open();
        assertEquals("resume", second.read().getString("type"));
        second.send(new JSONObject().put("type", "session").put("sessionId", SESSION).put("connectionEpoch", 2));
        assertTrue(second.read().getBoolean("onHold"));

        // What was heard before the hold is not told as if it were heard now.
        control.hold(() -> false);
        assertFalse(second.read().getBoolean("onHold"));
        assertTrue(ended.isEmpty());
    }

    @Test public void aCallThatTheDaemonNoLongerHasEnds() throws Exception {
        call().socket.close();
        Connection second = accept();
        second.open();
        second.read();
        second.send(new JSONObject().put("type", "error").put("error", new JSONObject().put("code", "invalid_message")));
        assertEquals("control_ws_closed", ended.poll(30, TimeUnit.SECONDS));
    }
}
