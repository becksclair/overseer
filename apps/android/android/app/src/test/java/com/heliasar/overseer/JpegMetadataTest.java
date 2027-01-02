package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.ExifBlock.Folder;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.junit.Test;

/** Puts pictures together by hand and reads every tag back with a reader of its own. */
public final class JpegMetadataTest {
    private static final int ASCII = 2, SHORT = 3, LONG = 4, RATIONAL = 5, UNDEFINED = 7;
    private static final int[] SIZES = {0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8};
    private static final byte[] OLD_PREVIEW = filled(900, 7), MAKER = filled(77, 3);

    private record Tag(int id, int type, int count, byte[] value) {}

    private static byte[] filled(int length, int seed) {
        var bytes = new byte[length];
        for (int i = 0; i < length; i++) bytes[i] = (byte) (i * seed + 1);
        return bytes;
    }

    private static Tag text(int id, String value) {
        byte[] bytes = (value + "\0").getBytes(StandardCharsets.US_ASCII);
        return new Tag(id, ASCII, bytes.length, bytes);
    }

    private static Tag shorts(int id, ByteOrder order, int value) {
        return new Tag(id, SHORT, 1, ByteBuffer.allocate(4).order(order).putShort((short) value).array());
    }

    private static Tag longs(int id, ByteOrder order, int value) {
        return new Tag(id, LONG, 1, ByteBuffer.allocate(4).order(order).putInt(value).array());
    }

    private static Tag fractions(int id, ByteOrder order, int... values) {
        var bytes = ByteBuffer.allocate(values.length * 4).order(order);
        for (int value : values) bytes.putInt(value);
        return new Tag(id, RATIONAL, values.length / 2, bytes.array());
    }

    /** One folder after the other, each with its long values behind it. */
    private static byte[] exif(ByteOrder order) {
        var out = ByteBuffer.allocate(4_000).order(order);
        out.put((order == ByteOrder.LITTLE_ENDIAN ? "II" : "MM").getBytes(StandardCharsets.US_ASCII)).putShort((short) 42).putInt(8);
        int interop = 2_000, exif = 1_000, place = 1_600, preview = 2_200, picture = 2_500;
        folder(out, 8, preview, shorts(0x100, order, 4000), shorts(0x101, order, 3000), text(0x10F, "Maker"), text(0x110, "S26 Ultra"),
            shorts(0x112, order, 6), text(0x131, "Firmware 1"), longs(0x8769, order, exif), longs(0x8825, order, place),
            text(0xC7A1, "a tag that nobody knows"));
        folder(out, exif, 0, fractions(0x829A, order, 1, 120), text(0x9003, "2027:01:02 10:00:00"), text(0x9011, "+01:00"),
            new Tag(0x927C, UNDEFINED, MAKER.length, MAKER), longs(0xA002, order, 4000), longs(0xA003, order, 3000),
            longs(0xA005, order, interop), text(0xA434, "Rear main lens"));
        folder(out, place, 0, text(1, "N"), fractions(2, order, 39, 1, 28, 1, 12, 1), text(3, "W"), fractions(4, order, 0, 1, 22, 1, 12, 1),
            fractions(6, order, 15, 1));
        folder(out, interop, 0, text(1, "R98"), longs(0x1001, order, 4000), longs(0x1002, order, 3000));
        folder(out, preview, 0, shorts(0x103, order, 6), shorts(0x112, order, 6), longs(0x201, order, picture),
            longs(0x202, order, OLD_PREVIEW.length));
        out.position(picture);
        out.put(OLD_PREVIEW);
        out.put(filled(40, 11));
        return Arrays.copyOf(out.array(), out.position());
    }

    private static void folder(ByteBuffer out, int at, int next, Tag... tags) {
        int values = at + 2 + tags.length * 12 + 4;
        out.putShort(at, (short) tags.length);
        for (int i = 0; i < tags.length; i++) {
            int entry = at + 2 + i * 12;
            Tag tag = tags[i];
            out.putShort(entry, (short) tag.id).putShort(entry + 2, (short) tag.type).putInt(entry + 4, tag.count);
            int where = tag.value.length <= 4 ? entry + 8 : values;
            out.position(where);
            out.put(tag.value);
            if (tag.value.length <= 4) continue;
            out.putInt(entry + 8, values);
            values += tag.value.length + tag.value.length % 2;
        }
        out.putInt(at + 2 + tags.length * 12, next);
    }

    /** All tags with their type and value, by folder. */
    private static Map<String, String> tags(byte[] exif) {
        var data = ByteBuffer.wrap(exif).order(exif[0] == 'I' ? ByteOrder.LITTLE_ENDIAN : ByteOrder.BIG_ENDIAN);
        var found = new TreeMap<String, String>();
        int image = data.getInt(4);
        read(data, image, "image", found);
        read(data, data.getInt(image + 2 + data.getShort(image) * 12), "preview", found);
        return found;
    }

    private static void read(ByteBuffer data, int at, String name, Map<String, String> found) {
        if (at == 0) return;
        int before = 0;
        for (int i = 0; i < data.getShort(at); i++) {
            int entry = at + 2 + i * 12, tag = data.getShort(entry) & 0xFFFF;
            assertTrue("in order", tag > before);
            before = tag;
            int size = SIZES[data.getShort(entry + 2)] * data.getInt(entry + 4);
            int from = size <= 4 ? entry + 8 : data.getInt(entry + 8);
            byte[] value = Arrays.copyOfRange(data.array(), from, from + size);
            String inner = Map.of(0x8769, "exif", 0x8825, "place", 0xA005, "interop").get(tag);
            if (inner == null) found.put(name + " " + Integer.toHexString(tag), data.getShort(entry + 2) + ":" + HexFormat.of().formatHex(value));
            else read(data, data.getInt(entry + 8), inner, found);
        }
    }

    private static byte[] segment(int marker, String name, byte[] content) {
        var body = new ByteArrayOutputStream();
        int length = 2 + name.length() + content.length;
        body.writeBytes(new byte[] {(byte) 0xFF, (byte) marker, (byte) (length >> 8), (byte) length});
        body.writeBytes(name.getBytes(StandardCharsets.ISO_8859_1));
        body.writeBytes(content);
        return body.toByteArray();
    }

    private static byte[] jpeg(byte[]... segments) {
        var out = new ByteArrayOutputStream();
        out.writeBytes(new byte[] {(byte) 0xFF, (byte) 0xD8});
        for (byte[] segment : segments) out.writeBytes(segment);
        out.writeBytes(new byte[] {(byte) 0xFF, (byte) 0xDA, 0, 2, 1, 2, 3, (byte) 0xFF, (byte) 0xD9});
        return out.toByteArray();
    }

    private static List<byte[]> segments(byte[] jpeg, int marker, String name) {
        var found = new ArrayList<byte[]>();
        for (int at = 2; (jpeg[at + 1] & 0xFF) != 0xDA;) {
            int length = (jpeg[at + 2] & 0xFF) << 8 | jpeg[at + 3] & 0xFF;
            byte[] body = Arrays.copyOfRange(jpeg, at + 4, at + 2 + length);
            if ((jpeg[at + 1] & 0xFF) == marker && new String(body, StandardCharsets.ISO_8859_1).startsWith(name))
                found.add(Arrays.copyOfRange(body, name.length(), body.length));
            at += 2 + length;
        }
        return found;
    }

    private static final String EXIF = "Exif\0\0", XMP = "http://ns.adobe.com/xap/1.0/\0", ICC = "ICC_PROFILE\0", MPF = "MPF\0";

    private static byte[] xmp(String about, String inside) {
        return segment(0xE1, XMP, ("<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">"
            + "<rdf:Description rdf:about=\"\" xmlns:hdrgm=\"http://ns.adobe.com/hdr-gain-map/1.0/\""
            + " xmlns:Container=\"http://ns.google.com/photos/1.0/container/\" xmlns:Item=\"http://ns.google.com/photos/1.0/container/item/\""
            + " xmlns:tiff=\"http://ns.adobe.com/tiff/1.0/\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" " + about + ">" + inside
            + "</rdf:Description></rdf:RDF></x:xmpmeta>").getBytes(StandardCharsets.UTF_8));
    }

    private static String container(int length) {
        return "<Container:Directory><rdf:Seq><rdf:li rdf:parseType=\"Resource\"><Container:Item Item:Semantic=\"GainMap\" Item:Length=\""
            + length + "\"/></rdf:li></rdf:Seq></Container:Directory>";
    }

    /** A profile with these primaries, and a description that only says who wrote it. */
    private static byte[] profile(double red, String writer) {
        var data = ByteBuffer.allocate(300);
        data.putInt(128, 3);
        for (int i = 0; i < 3; i++) {
            data.position(132 + i * 12);
            data.put(List.of("rXYZ", "gXYZ", "bXYZ").get(i).getBytes(StandardCharsets.US_ASCII)).putInt(180 + i * 20).putInt(20);
            data.putInt(188 + i * 20, (int) (red * 65_536));
        }
        data.position(260);
        data.put(writer.getBytes(StandardCharsets.US_ASCII));
        return data.array();
    }

    private static byte[] icc(byte[] profile) {
        var numbered = new byte[profile.length + 2];
        numbered[0] = numbered[1] = 1;
        System.arraycopy(profile, 0, numbered, 2, profile.length);
        return segment(0xE2, ICC, numbered);
    }

    /** What Android writes: its own XMP, profile and list of the two pictures, and the HDR part behind the first. */
    private static byte[] written(double red) {
        byte[] list = ByteBuffer.allocate(70).put("MM".getBytes(StandardCharsets.US_ASCII)).putShort((short) 42).putInt(8)
            .putShort((short) 1).putShort((short) 0xB002).putShort((short) 7).putInt(32).putInt(26).putInt(0).array();
        byte[] before = xmp("hdrgm:Version=\"1.0\"", container(222)), profile = icc(profile(red, "Android"));
        byte[] tables = segment(0xDB, "", filled(64, 5));
        byte[] first = jpeg(before, segment(0xE2, MPF, list), profile, tables);
        int base = 2 + before.length + 4 + MPF.length();
        ByteBuffer.wrap(first).putInt(base + 26 + 4, first.length).putInt(base + 26 + 16 + 4, 222).putInt(base + 26 + 16 + 8, first.length - base);
        byte[] both = Arrays.copyOf(first, first.length + 222);
        System.arraycopy(jpeg(), 0, both, first.length, jpeg().length);
        return both;
    }

    private static byte[] camera(ByteOrder order) {
        return jpeg(segment(0xE1, EXIF, exif(order)),
            xmp("hdrgm:Version=\"0.9\" tiff:Orientation=\"6\" xmp:Rating=\"5\"", "<xmp:Label>Ours &amp; more</xmp:Label>" + container(111)),
            segment(0xE2, MPF, filled(60, 1)), icc(profile(0.515, "Camera")), segment(0xED, "Photoshop 3.0\0", filled(30, 9)),
            segment(0xE5, "Vendor", filled(50, 13)), segment(0xFE, "", "a comment".getBytes(StandardCharsets.US_ASCII)),
            segment(0xDB, "", filled(64, 2)));
    }

    private static byte[] cut(byte[] original, double red, int previewBytes) throws IOException {
        return JpegMetadata.carry(original, written(red), 2000, 1500, (old, room) -> {
            assertArrayEquals(OLD_PREVIEW, old);
            assertTrue(room >= previewBytes);
            return new JpegMetadata.Small(filled(previewBytes, 17), 320, 240);
        });
    }

    @Test public void aCutPictureKeepsEveryTagAndCorrectsOnlyWhatTheCutChanged() throws Exception {
        for (ByteOrder order : List.of(ByteOrder.LITTLE_ENDIAN, ByteOrder.BIG_ENDIAN)) for (int preview : new int[] {500, 20_000}) {
            byte[] before = exif(order), cut = cut(camera(order), 0.515, preview);
            byte[] after = segments(cut, 0xE1, EXIF).get(0);
            Map<String, String> was = tags(before), is = tags(after);
            var changed = new LinkedHashMap<String, String>();
            is.forEach((tag, value) -> { if (!value.equals(was.get(tag))) changed.put(tag, value); });
            assertEquals(was.keySet(), is.keySet());
            var wanted = new ArrayList<>(List.of("exif a002", "exif a003", "image 100", "image 101", "image 112",
                "interop 1001", "interop 1002", "preview 112", "preview 202"));
            // A larger one does not fit where the old one was.
            if (preview > OLD_PREVIEW.length) wanted.add(8, "preview 201");
            assertEquals(wanted, new ArrayList<>(changed.keySet()));

            var exif = new ExifBlock(after);
            assertEquals(1, (int) exif.number(Folder.IMAGE, ExifBlock.ORIENTATION));
            assertEquals(2000, (int) exif.number(Folder.EXIF, ExifBlock.PIXELS_X));
            assertEquals(1500, (int) exif.number(Folder.INTEROP, ExifBlock.RELATED_HEIGHT));
            assertArrayEquals(filled(preview, 17), exif.preview());
            // The notes of a maker count from the start of the data.
            int maker = new String(before, StandardCharsets.ISO_8859_1).indexOf(new String(MAKER, StandardCharsets.ISO_8859_1));
            assertArrayEquals(MAKER, Arrays.copyOfRange(after, maker, maker + MAKER.length));
        }
    }

    @Test public void everythingElseThatTheCameraWroteComesAlong() throws Exception {
        byte[] cut = cut(camera(ByteOrder.LITTLE_ENDIAN), 0.515, 500);
        assertArrayEquals(filled(30, 9), segments(cut, 0xED, "Photoshop 3.0\0").get(0));
        assertArrayEquals(filled(50, 13), segments(cut, 0xE5, "Vendor").get(0));
        assertEquals("a comment", new String(segments(cut, 0xFE, "").get(0), StandardCharsets.US_ASCII));
        List<byte[]> profiles = segments(cut, 0xE2, ICC);
        assertEquals(1, profiles.size());
        assertTrue(new String(profiles.get(0), StandardCharsets.ISO_8859_1).contains("Camera"));
        // The picture data are those of the new picture.
        assertArrayEquals(filled(64, 5), segments(cut, 0xDB, "").get(0));
        assertEquals(1, segments(cut, 0xDB, "").size());
    }

    @Test public void coloursThatAndroidConvertedKeepTheProfileThatAndroidWrote() throws Exception {
        List<byte[]> profiles = segments(cut(camera(ByteOrder.LITTLE_ENDIAN), 0.436, 500), 0xE2, ICC);
        assertEquals(1, profiles.size());
        assertTrue(new String(profiles.get(0), StandardCharsets.ISO_8859_1).contains("Android"));
    }

    @Test public void xmpKeepsItsPropertiesAndDescribesTheNewHdrPart() throws Exception {
        List<byte[]> packets = segments(cut(camera(ByteOrder.LITTLE_ENDIAN), 0.515, 500), 0xE1, XMP);
        assertEquals(1, packets.size());
        String xmp = new String(packets.get(0), StandardCharsets.UTF_8);
        for (String kept : List.of("xmp:Rating=\"5\"", "<xmp:Label>Ours &amp; more</xmp:Label>", "tiff:Orientation=\"1\"",
            "hdrgm:Version=\"1.0\"", "Item:Length=\"222\"")) assertTrue(kept + " in " + xmp, xmp.contains(kept));
        for (String gone : List.of("hdrgm:Version=\"0.9\"", "Item:Length=\"111\"", "tiff:Orientation=\"6\""))
            assertFalse(gone + " in " + xmp, xmp.contains(gone));
    }

    @Test public void theHdrPartIsFoundWhereItIsNow() throws Exception {
        byte[] cut = cut(camera(ByteOrder.LITTLE_ENDIAN), 0.515, 20_000);
        int base = new String(cut, StandardCharsets.ISO_8859_1).indexOf(MPF) + MPF.length();
        var data = ByteBuffer.wrap(cut);
        int first = data.getInt(base + 30), second = base + data.getInt(base + 50);
        assertEquals(cut.length - 222, first);
        assertEquals(first, second);
        assertEquals((byte) 0xFF, cut[second]);
        assertEquals((byte) 0xD8, cut[second + 1]);
        assertEquals(1, segments(cut, 0xE2, MPF).size());
    }

    @Test public void timeAndPlaceAreAddedWithoutTouchingTheRest() throws Exception {
        for (byte[] original : List.of(jpeg(segment(0xE1, EXIF, withoutTimeAndPlace())), jpeg())) {
            ExifBlock exif = JpegMetadata.exif(original);
            Map<String, String> was = tags(exif.bytes());
            assertFalse(exif.hasPlace());
            exif.text(Folder.EXIF, ExifBlock.TAKEN, "2027:01:02 10:00:00");
            exif.text(Folder.EXIF, ExifBlock.TAKEN_OFFSET, "+01:00");
            exif.place(39.47, -0.37);
            var is = new HashMap<>(tags(segments(JpegMetadata.withExif(original, exif), 0xE1, EXIF).get(0)));
            was.forEach((tag, value) -> assertEquals(tag, value, is.remove(tag)));
            assertEquals(6, is.size());
            assertEquals("2:" + HexFormat.of().formatHex("2027:01:02 10:00:00\0".getBytes(StandardCharsets.US_ASCII)), is.get("exif 9003"));
            assertEquals("2:5700", is.get("place 3"));
            assertNotNull(is.get("place 2"));
            ByteBuffer longitude = ByteBuffer.wrap(HexFormat.of().parseHex(is.get("place 4").substring(2)));
            if (exif.bytes()[0] == 'I') longitude.order(ByteOrder.LITTLE_ENDIAN);
            assertEquals(0, longitude.getInt());
            assertEquals(22, longitude.getInt(8));
            assertEquals(12_000, longitude.getInt(16));
        }
    }

    private static byte[] withoutTimeAndPlace() {
        var order = ByteOrder.LITTLE_ENDIAN;
        var out = ByteBuffer.allocate(400).order(order).put(new byte[] {'I', 'I', 42, 0, 8, 0, 0, 0});
        folder(out, 8, 0, text(0x110, "S26 Ultra"), shorts(0x112, order, 6), longs(0x8769, order, 200));
        folder(out, 200, 0, fractions(0x829A, order, 1, 120), new Tag(0x927C, UNDEFINED, MAKER.length, MAKER));
        return out.array();
    }
}
