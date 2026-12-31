package com.heliasar.overseer;

import static org.junit.Assert.*;

import android.content.SharedPreferences;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.lang.reflect.Proxy;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.junit.After;
import org.junit.Test;

public class AddressesTest {
    private static final String DAEMON = "X-Overseer: 1\r\n";

    /** One address. It answers with `status`, hangs up on what it got with 0, or is switched off. */
    private static final class Address implements AutoCloseable {
        final AtomicInteger requests = new AtomicInteger();
        volatile String lastPath;
        volatile int status = 200;
        volatile String headers = DAEMON;
        volatile String body = "";
        private final int port;
        private ServerSocket server;

        Address() throws IOException {
            server = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
            port = server.getLocalPort();
            serve(server);
        }

        HttpUrl url() {
            return HttpUrl.get("http://127.0.0.1:" + port + "/");
        }

        void on() throws IOException {
            server = new ServerSocket(port, 8, InetAddress.getByName("127.0.0.1"));
            serve(server);
        }

        void off() throws IOException {
            server.close();
        }

        @Override public void close() throws IOException {
            off();
        }

        private void serve(ServerSocket listening) {
            Thread thread = new Thread(() -> {
                while (!listening.isClosed()) {
                    try (var socket = listening.accept()) {
                        var input = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
                        lastPath = input.readLine().split(" ")[1];
                        int length = 0;
                        for (String line; !(line = input.readLine()).isEmpty();)
                            if (line.toLowerCase().startsWith("content-length:"))
                                length = Integer.parseInt(line.substring(15).trim());
                        for (int i = 0; i < length; i++) input.read();
                        requests.incrementAndGet();
                        if (status == 0) continue;
                        socket.getOutputStream().write(("HTTP/1.1 " + status + " Test\r\n" + headers
                            + "Content-Length: " + body.length() + "\r\nConnection: close\r\n\r\n" + body).getBytes(StandardCharsets.US_ASCII));
                    } catch (IOException closed) {
                        // Switched off, or the client left.
                    }
                }
            });
            thread.setDaemon(true);
            thread.start();
        }
    }

    private final Address first;
    private final Address second;
    private final AtomicLong now = new AtomicLong();
    private final Addresses addresses;
    private final OkHttpClient client;

    public AddressesTest() throws IOException {
        first = new Address();
        second = new Address();
        // The phone was paired with the second one, and heard later that it should prefer the first.
        addresses = new Addresses(new Addresses.Service() {
            @Override public HttpUrl home(HttpUrl url) { return second.url(); }
            @Override public List<HttpUrl> known(HttpUrl home) { return List.of(first.url(), second.url()); }
            @Override public boolean isOwn(HttpUrl home, Response response) {
                return response.isSuccessful() || response.header("X-Overseer") != null;
            }
        }, now::get);
        client = addresses.client().retryOnConnectionFailure(false).build();
    }

    @After public void stop() throws IOException {
        first.close();
        second.close();
    }

    private int send(String method) throws IOException {
        RequestBody body = "GET".equals(method) ? null : RequestBody.create("{}", MediaType.get("application/json"));
        Request request = new Request.Builder().url(second.url() + "v1/thing?a=b%26c").method(method, body).build();
        try (Response response = client.newCall(request).execute()) {
            return response.code();
        }
    }

    private void expect(int atFirst, int atSecond) {
        assertEquals(atFirst, first.requests.getAndSet(0));
        assertEquals(atSecond, second.requests.getAndSet(0));
    }

    @Test public void thePreferredAddressIsUsedAndTheOtherOneWhileItIsAway() throws Exception {
        assertEquals(200, send("POST"));
        assertEquals("/v1/thing?a=b%26c", first.lastPath);
        expect(1, 0);

        first.off();
        assertEquals(200, send("POST"));
        assertEquals("/v1/thing?a=b%26c", second.lastPath);
        expect(0, 1);

        // It is back. What works stays in use until the network changes or some time has passed.
        first.on();
        send("GET");
        expect(0, 1);
        addresses.startOver();
        send("GET");
        expect(1, 0);

        first.off();
        send("GET");
        first.on();
        now.addAndGet(Addresses.STAY_MILLIS);
        send("GET");
        expect(1, 1);
    }

    @Test public void anAnswerFromInFrontOfTheDaemonCountsAsNoAnswer() throws Exception {
        first.headers = "";
        // The tunnel is down, nobody serves that name, a proxy turned it away.
        for (int status : new int[] {530, 404, 403}) {
            addresses.startOver();
            first.status = status;
            assertEquals(200, send("POST"));
            expect(1, 1);
            assertEquals(200, send("POST"));
            expect(0, 1);
        }
    }

    /** What the app keeps of the addresses, in memory. */
    private static SharedPreferences kept() {
        Map<String, Object> values = new HashMap<>();
        var editor = new SharedPreferences.Editor[1];
        editor[0] = (SharedPreferences.Editor) Proxy.newProxyInstance(AddressesTest.class.getClassLoader(),
            new Class<?>[] {SharedPreferences.Editor.class}, (self, method, args) -> {
                if (method.getName().equals("clear")) values.clear();
                if (method.getName().equals("putString")) values.put((String) args[0], args[1]);
                return method.getName().equals("apply") ? null : editor[0];
            });
        return (SharedPreferences) Proxy.newProxyInstance(AddressesTest.class.getClassLoader(),
            new Class<?>[] {SharedPreferences.class}, (self, method, args) -> switch (method.getName()) {
                case "getString" -> values.getOrDefault((String) args[0], args[1]);
                case "contains" -> values.containsKey((String) args[0]);
                default -> editor[0];
            });
    }

    private String refusal(OkHttpClient daemon, Address paired) {
        var device = new SecureCredentialPlugin.DeviceConfig(paired.url().toString(), "device", "Phone", "credential");
        return SecureCredentialPlugin.safeCode(assertThrows(IOException.class, () -> SecureCredentialPlugin.executeRequest(
            daemon, device, "/v1/conversation", "GET", null, null)));
    }

    /** The app forgets the pairing and what was not sent when the daemon answers 401 or 403. */
    @Test public void onlyTheDaemonCanSayThatThisPhoneWasRemoved() throws Exception {
        SharedPreferences kept = kept();
        OkHttpClient daemon = DaemonAddresses.over(() -> kept, now::get).client().retryOnConnectionFailure(false).build();

        // An older daemon does not sign, and its refusals count as before.
        second.headers = "";
        second.status = 403;
        assertEquals("HTTP_403", refusal(daemon, second));

        // This one signs, and has only the address of the pairing.
        second.headers = DAEMON;
        assertEquals("HTTP_403", refusal(daemon, second));
        for (int status : new int[] {401, 403}) {
            second.status = status;
            second.headers = "";
            assertEquals("TRANSPORT_ERROR", refusal(daemon, second));
            second.headers = DAEMON;
            assertEquals("HTTP_" + status, refusal(daemon, second));
        }

        // It named its public address, where a proxy refuses while the other one is away.
        second.headers = DAEMON + "X-Overseer-Addresses: " + first.url() + " " + second.url() + "\r\n";
        assertEquals("HTTP_403", refusal(daemon, second));
        second.off();
        first.status = 403;
        first.headers = "";
        assertEquals("TRANSPORT_ERROR", refusal(daemon, second));
        first.headers = DAEMON;
        assertEquals("HTTP_403", refusal(daemon, second));
    }

    @Test public void theHealthOfTheDaemonIsReadWhereItAnswers() throws Exception {
        second.off();
        first.body = "{\"ok\":true}";
        var device = new SecureCredentialPlugin.DeviceConfig(second.url().toString(), "device", "Phone", "credential");
        assertTrue(SecureCredentialPlugin.readHealth(client, device).getBoolean("ok"));
        assertEquals("/health", first.lastPath);
        assertEquals(2_000, SecureCredentialPlugin.Clients.HEALTH.connectTimeoutMillis());
        assertEquals(2_000, SecureCredentialPlugin.Clients.HEALTH.readTimeoutMillis());
    }

    @Test public void aRefusalOfTheDaemonIsItsAnswer() throws Exception {
        for (int status : new int[] {401, 404, 409, 503}) {
            first.status = status;
            assertEquals(status, send("GET"));
            assertEquals(status, send("POST"));
            expect(2, 0);
        }
    }

    @Test public void whatMayHaveArrivedIsNotSentTwice() throws Exception {
        for (int status : new int[] {0, 502, 524}) {
            addresses.startOver();
            first.status = status;
            first.headers = "";
            assertThrows(IOException.class, () -> send("POST"));
            expect(1, 0);
            // The next one goes where it works, and a read is simply repeated.
            assertEquals(200, send("POST"));
            expect(0, 1);
            addresses.startOver();
            assertEquals(200, send("GET"));
            expect(1, 1);
        }
    }

    @Test public void bothAwayThenOneBack() throws Exception {
        first.off();
        second.off();
        assertThrows(IOException.class, () -> send("GET"));
        assertThrows(IOException.class, () -> send("POST"));
        first.on();
        assertEquals(200, send("POST"));
        expect(1, 0);
    }

    @Test public void thePairedAddressIsKeptAsTheLastResort() {
        HttpUrl paired = HttpUrl.get("https://computer.example.ts.net:8443/");
        HttpUrl internet = HttpUrl.get("https://overseer.example.com/");
        assertEquals(List.of(paired), DaemonAddresses.withHome("", paired));
        assertEquals(List.of(internet, paired), DaemonAddresses.withHome(internet.toString(), paired));
        assertEquals(List.of(internet, paired), DaemonAddresses.withHome(internet + " " + paired, paired));
        assertEquals(List.of(paired, internet), DaemonAddresses.withHome(paired + " " + internet, paired));
    }

    @Test public void theFilesOfAReleaseHaveTheSameNamesAtBothAddresses() {
        HttpUrl home = HttpUrl.get("https://computer.example.ts.net/overseer/updates/");
        HttpUrl internet = HttpUrl.get("https://downloads.example.com/");
        assertEquals("https://downloads.example.com/releases/v2.0.0/Overseer-2.0.0.apk.blocks",
            Addresses.moved(home.resolve("releases/v2.0.0/Overseer-2.0.0.apk.blocks"), home, internet).toString());
        assertEquals("https://downloads.example.com/stable/android.json",
            Addresses.moved(home.resolve("stable/android.json"), home, internet).toString());
    }
}
