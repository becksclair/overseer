package com.heliasar.overseer;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.SSLException;
import javax.net.ssl.SSLSocket;

/** Runs commands on a paired device through wireless debugging, one after another. */
final class AdbClient implements Closeable {
    private static final int CNXN = command("CNXN");
    private static final int STLS = command("STLS");
    private static final int AUTH = command("AUTH");
    private static final int OPEN = command("OPEN");
    private static final int OKAY = command("OKAY");
    private static final int WRTE = command("WRTE");
    private static final int CLSE = command("CLSE");
    private static final int VERSION = 0x01000001;
    private static final int TLS_VERSION = 0x01000000;
    private static final int MAX_DATA = 256 * 1024;
    private static final int ANSWER_TIMEOUT = 15_000;
    /** Installing compiles the app, which takes a watch a while. */
    private static final int COMMAND_TIMEOUT = 4 * 60_000;

    /** The device does not know this phone's key. */
    static final class NotPaired extends IOException {
        NotPaired(Exception cause) { super("Not paired", cause); }
    }

    interface Progress {
        void report(long bytes) throws IOException;
    }

    private record Message(int command, int first, int second, byte[] data) {}

    private Socket socket;
    private DataInputStream in;
    private OutputStream out;
    private int maxData = MAX_DATA;
    private int lastStream;

    private AdbClient(Socket socket) throws IOException {
        use(socket);
    }

    static AdbClient connect(InetSocketAddress address, AdbIdentity identity) throws Exception {
        Socket tcp = new Socket();
        AdbClient client = null;
        try {
            tcp.connect(address, 5_000);
            tcp.setTcpNoDelay(true);
            tcp.setSoTimeout(ANSWER_TIMEOUT);
            client = new AdbClient(tcp);
            client.greet(address, identity);
            client.socket.setSoTimeout(COMMAND_TIMEOUT);
            return client;
        } catch (Exception failure) {
            if (client != null) client.close();
            tcp.close();
            throw failure;
        }
    }

    private void use(Socket next) throws IOException {
        socket = next;
        in = new DataInputStream(next.getInputStream());
        out = next.getOutputStream();
    }

    private void greet(InetSocketAddress address, AdbIdentity identity) throws Exception {
        send(CNXN, VERSION, MAX_DATA, "host::features=cmd".getBytes(StandardCharsets.UTF_8));
        Message answer = receive();
        if (answer.command == STLS) {
            send(STLS, TLS_VERSION, 0, new byte[0]);
            SSLSocket tls = (SSLSocket) identity.tls().getSocketFactory()
                .createSocket(socket, address.getHostString(), address.getPort(), true);
            try {
                tls.startHandshake();
                use(tls);
                // With TLS 1.3 a refused key only shows with the first answer.
                answer = receive();
            } catch (SSLException | EOFException refused) {
                throw new NotPaired(refused);
            }
        }
        if (answer.command == AUTH) throw new NotPaired(null);
        if (answer.command != CNXN) throw new IOException("Unexpected ADB greeting");
        maxData = Math.min(MAX_DATA, answer.second);
    }

    String run(String command) throws IOException {
        return run(command, InputStream.nullInputStream(), bytes -> {});
    }

    /** Sends the input to the command and returns what it printed. */
    String run(String command, InputStream input, Progress progress) throws IOException {
        int stream = ++lastStream;
        send(OPEN, stream, 0, ("exec:" + command + "\0").getBytes(StandardCharsets.UTF_8));
        ByteArrayOutputStream printed = new ByteArrayOutputStream();
        int theirs = awaitReady(stream, printed);
        if (theirs == 0) throw new IOException("The watch did not run the command");
        byte[] buffer = new byte[Math.min(maxData, 64 * 1024)];
        long sent = 0;
        for (int count; (count = input.read(buffer)) != -1;) {
            if (count == 0) continue;
            send(WRTE, stream, theirs, java.util.Arrays.copyOf(buffer, count));
            // A command that ended early says why, for example that the storage is full.
            if (awaitReady(stream, printed) == 0) return text(printed);
            progress.report(sent += count);
        }
        while (awaitReady(stream, printed) != 0) { /* It only prints now. */ }
        return text(printed);
    }

    /** Collects output until the device takes more. Returns its stream, or 0 once the command ended. */
    private int awaitReady(int stream, ByteArrayOutputStream printed) throws IOException {
        while (true) {
            Message message = receive();
            if (message.second != stream) continue;
            if (message.command == OKAY) return message.first;
            if (message.command == WRTE) {
                printed.write(message.data);
                send(OKAY, stream, message.first, new byte[0]);
            } else if (message.command == CLSE) {
                send(CLSE, stream, message.first, new byte[0]);
                return 0;
            }
        }
    }

    private static String text(ByteArrayOutputStream printed) {
        return printed.toString(StandardCharsets.UTF_8).trim();
    }

    private void send(int command, int first, int second, byte[] data) throws IOException {
        ByteBuffer packet = ByteBuffer.allocate(24 + data.length).order(ByteOrder.LITTLE_ENDIAN);
        int sum = 0;
        for (byte value : data) sum += value & 0xff;
        packet.putInt(command).putInt(first).putInt(second).putInt(data.length).putInt(sum)
            .putInt(~command).put(data);
        out.write(packet.array());
        out.flush();
    }

    private Message receive() throws IOException {
        byte[] head = new byte[24];
        in.readFully(head);
        ByteBuffer header = ByteBuffer.wrap(head).order(ByteOrder.LITTLE_ENDIAN);
        int command = header.getInt(), first = header.getInt(), second = header.getInt();
        int size = header.getInt();
        if (size < 0 || size > 1024 * 1024) throw new IOException("Unexpected ADB message size");
        byte[] data = new byte[size];
        in.readFully(data);
        return new Message(command, first, second, data);
    }

    private static int command(String name) {
        return ByteBuffer.wrap(name.getBytes(StandardCharsets.US_ASCII))
            .order(ByteOrder.LITTLE_ENDIAN).getInt();
    }

    @Override public void close() {
        try {
            socket.close();
        } catch (IOException ignored) {
            // It is gone either way.
        }
    }
}
