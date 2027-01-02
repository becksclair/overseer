package com.heliasar.overseer;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * The EXIF data of a picture, as the camera wrote it. Android's ExifInterface writes back only the tags that
 * it knows. This one changes single values where they are and leaves every other byte in its place, because
 * the notes of camera makers point to places in it.
 */
final class ExifBlock {
    static final int WIDTH = 0x0100, HEIGHT = 0x0101, ORIENTATION = 0x0112, TAKEN = 0x9003, TAKEN_OFFSET = 0x9011,
        PIXELS_X = 0xA002, PIXELS_Y = 0xA003, RELATED_WIDTH = 0x1001, RELATED_HEIGHT = 0x1002;
    private static final int PREVIEW_AT = 0x0201, PREVIEW_LENGTH = 0x0202;
    private static final int ASCII = 2, SHORT = 3, LONG = 4, RATIONAL = 5;
    /** What one JPEG segment holds after the name of the data. */
    static final int MOST = 65_533 - 6;

    enum Folder {
        IMAGE(0), EXIF(0x8769), PLACE(0x8825), INTEROP(0xA005), PREVIEW(0);

        final int pointer;

        Folder(int pointer) { this.pointer = pointer; }
    }

    private byte[] bytes;
    private ByteBuffer data;

    ExifBlock(byte[] tiff) throws IOException {
        if (tiff.length < 14) throw new IOException("This EXIF data is too short");
        var order = tiff[0] == 'I' ? ByteOrder.LITTLE_ENDIAN : ByteOrder.BIG_ENDIAN;
        hold(tiff.clone(), order);
        if (data.getShort(2) != 42) throw new IOException("This is no EXIF data");
    }

    static ExifBlock empty() {
        try {
            return new ExifBlock(new byte[] {'M', 'M', 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0});
        } catch (IOException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private void hold(byte[] next, ByteOrder order) {
        bytes = next;
        data = ByteBuffer.wrap(next).order(order);
    }

    byte[] bytes() { return bytes; }

    boolean has(Folder folder, int tag) { return entry(folder, tag) != 0; }

    /** A whole number, or null. */
    Integer number(Folder folder, int tag) {
        int entry = entry(folder, tag);
        if (entry == 0) return null;
        return switch (data.getShort(entry + 2)) {
            case SHORT -> Short.toUnsignedInt(data.getShort(entry + 8));
            case LONG -> data.getInt(entry + 8);
            default -> null;
        };
    }

    /** Changes a number that is there. */
    void change(Folder folder, int tag, int value) {
        int entry = entry(folder, tag);
        if (entry == 0) return;
        if (data.getShort(entry + 2) == SHORT) data.putShort(entry + 8, (short) value);
        else if (data.getShort(entry + 2) == LONG) data.putInt(entry + 8, value);
    }

    void text(Folder folder, int tag, String value) {
        byte[] ascii = (value + "\0").getBytes(StandardCharsets.US_ASCII);
        put(folder, tag, ASCII, ascii.length, ascii);
    }

    boolean hasPlace() { return has(Folder.PLACE, 2); }

    void place(double latitude, double longitude) {
        text(Folder.PLACE, 1, latitude < 0 ? "S" : "N");
        put(Folder.PLACE, 2, RATIONAL, 3, degrees(latitude));
        text(Folder.PLACE, 3, longitude < 0 ? "W" : "E");
        put(Folder.PLACE, 4, RATIONAL, 3, degrees(longitude));
    }

    /** Degrees, minutes and seconds as fractions. */
    private byte[] degrees(double value) {
        int thousandths = (int) Math.round(Math.abs(value) * 3_600_000);
        return ByteBuffer.allocate(24).order(data.order()).putInt(thousandths / 3_600_000).putInt(1)
            .putInt(thousandths / 60_000 % 60).putInt(1).putInt(thousandths % 60_000).putInt(1_000).array();
    }

    /** The small picture inside, or null. */
    byte[] preview() {
        Integer at = number(Folder.PREVIEW, PREVIEW_AT), length = number(Folder.PREVIEW, PREVIEW_LENGTH);
        if (at == null || length == null || at < 0 || length <= 0 || at > bytes.length - length) return null;
        return Arrays.copyOfRange(bytes, at, at + length);
    }

    /** How large another small picture can be. */
    int previewRoom() {
        byte[] now = preview();
        return Math.max(now == null ? 0 : now.length, MOST - bytes.length - 1);
    }

    void preview(byte[] jpeg, int width, int height) {
        int at = number(Folder.PREVIEW, PREVIEW_AT), length = number(Folder.PREVIEW, PREVIEW_LENGTH);
        // What is behind it stays where it is.
        Arrays.fill(bytes, at, at + length, (byte) 0);
        if (jpeg.length <= length) System.arraycopy(jpeg, 0, bytes, at, jpeg.length);
        else change(Folder.PREVIEW, PREVIEW_AT, append(jpeg));
        change(Folder.PREVIEW, PREVIEW_LENGTH, jpeg.length);
        change(Folder.PREVIEW, WIDTH, width);
        change(Folder.PREVIEW, HEIGHT, height);
        change(Folder.PREVIEW, ORIENTATION, 1);
    }

    private int count(int folder) { return Short.toUnsignedInt(data.getShort(folder)); }

    private boolean holds(int folder) {
        return folder >= 8 && folder <= bytes.length - 2 && folder + 2 + count(folder) * 12 + 4 <= bytes.length;
    }

    /** Where it begins, or 0. */
    private int start(Folder folder) {
        int at = switch (folder) {
            case IMAGE -> data.getInt(4);
            case PREVIEW -> {
                int image = start(Folder.IMAGE);
                yield image == 0 ? 0 : data.getInt(image + 2 + count(image) * 12);
            }
            case EXIF, PLACE -> pointed(Folder.IMAGE, folder);
            case INTEROP -> pointed(Folder.EXIF, folder);
        };
        return holds(at) ? at : 0;
    }

    private int pointed(Folder parent, Folder folder) {
        Integer at = number(parent, folder.pointer);
        return at == null ? 0 : at;
    }

    /** Where the entry of a tag is, or 0. */
    private int entry(Folder folder, int tag) {
        int start = start(folder);
        for (int i = 0; start != 0 && i < count(start); i++) {
            int at = start + 2 + i * 12;
            if (Short.toUnsignedInt(data.getShort(at)) == tag) return at;
        }
        return 0;
    }

    private void put(Folder folder, int tag, int type, int count, byte[] value) {
        int entry = entry(folder, tag);
        if (entry == 0) entry = add(folder, tag);
        // Four bytes fit into the entry itself.
        int at = value.length <= 4 ? entry + 8 : append(value);
        data.putShort(entry + 2, (short) type).putInt(entry + 4, count);
        if (value.length > 4) data.putInt(entry + 8, at);
        else System.arraycopy(Arrays.copyOf(value, 4), 0, bytes, at, 4);
    }

    /** A folder with one more tag goes to the end, so that nothing else has to move. */
    private int add(Folder folder, int tag) {
        int old = start(folder), count = old == 0 ? 0 : count(old), before = 0;
        while (before < count && Short.toUnsignedInt(data.getShort(old + 2 + before * 12)) < tag) before++;
        var next = ByteBuffer.allocate(2 + (count + 1) * 12 + 4).order(data.order()).putShort((short) (count + 1));
        if (old != 0) next.put(bytes, old + 2, before * 12);
        next.putShort((short) tag).position(2 + (before + 1) * 12);
        if (old != 0) next.put(bytes, old + 2 + before * 12, (count - before) * 12 + 4);

        int at = append(next.array());
        if (folder == Folder.IMAGE) data.putInt(4, at);
        else put(folder == Folder.INTEROP ? Folder.EXIF : Folder.IMAGE, folder.pointer, LONG, 1,
            ByteBuffer.allocate(4).order(data.order()).putInt(at).array());
        return at + 2 + before * 12;
    }

    private int append(byte[] more) {
        int at = bytes.length + bytes.length % 2;
        byte[] next = Arrays.copyOf(bytes, at + more.length);
        System.arraycopy(more, 0, next, at, more.length);
        hold(next, data.order());
        return at;
    }
}
