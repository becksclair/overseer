package com.heliasar.overseer;

import com.heliasar.overseer.ExifBlock.Folder;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.transform.OutputKeys;
import javax.xml.transform.TransformerFactory;
import javax.xml.transform.dom.DOMSource;
import javax.xml.transform.stream.StreamResult;
import org.w3c.dom.Attr;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;

/**
 * What a JPEG says about itself. A picture that was cut gets everything that its original had: EXIF with the
 * notes of the camera maker, XMP, IPTC, the colour profile and whatever else the camera wrote. Only what the
 * cut makes untrue is corrected, which is the orientation, the size and the small preview. The HDR part is
 * a picture of its own behind the first one, and its entries come from the phone that wrote it anew.
 */
final class JpegMetadata {
    private static final String EXIF = "Exif\0\0", XMP = "http://ns.adobe.com/xap/1.0/\0",
        ICC = "ICC_PROFILE\0", PICTURES = "MPF\0", HDR = "urn:iso:std:iso:ts:21496:-1\0";
    private static final String RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#", XMLNS = "http://www.w3.org/2000/xmlns/",
        CONTAINER = "http://ns.google.com/photos/1.0/container/", GAIN = "http://ns.adobe.com/hdr-gain-map/1.0/",
        TIFF_XMP = "http://ns.adobe.com/tiff/1.0/", EXIF_XMP = "http://ns.adobe.com/exif/1.0/";
    private static final Set<String> HDR_XMP = Set.of(CONTAINER, GAIN);
    private static final int APP0 = 0xE0, APP1 = 0xE1, APP2 = 0xE2, APP14 = 0xEE, APP15 = 0xEF, COMMENT = 0xFE, SCAN = 0xDA;

    /** Makes the small preview anew, upright and with at most `room` bytes. */
    interface Preview {
        Small of(byte[] old, int room) throws IOException;
    }

    record Small(byte[] jpeg, int width, int height) {}

    private record Segment(int marker, byte[] body) {
        boolean is(int kind, String name) {
            byte[] start = name.getBytes(StandardCharsets.ISO_8859_1);
            return marker == kind && body.length >= start.length && Arrays.equals(body, 0, start.length, start, 0, start.length);
        }

        boolean isNote() { return marker >= APP0 && marker <= APP15 || marker == COMMENT; }

        int size() { return 4 + body.length; }

        static Segment of(int marker, String name, byte[] content) {
            byte[] start = name.getBytes(StandardCharsets.ISO_8859_1);
            byte[] body = Arrays.copyOf(start, start.length + content.length);
            System.arraycopy(content, 0, body, start.length, content.length);
            return new Segment(marker, body);
        }
    }

    /** What comes before the picture, and where the picture begins. */
    private record Head(List<Segment> segments, int end) {
        Segment first(int kind, String name) {
            return segments.stream().filter(segment -> segment.is(kind, name)).findFirst().orElse(null);
        }

        ExifBlock exif() throws IOException {
            Segment exif = first(APP1, EXIF);
            return exif == null ? null : new ExifBlock(Arrays.copyOfRange(exif.body, EXIF.length(), exif.body.length));
        }
    }

    private JpegMetadata() {}

    /** The EXIF data, empty if the picture has none. */
    static ExifBlock exif(byte[] jpeg) throws IOException {
        ExifBlock exif = head(jpeg).exif();
        return exif == null ? ExifBlock.empty() : exif;
    }

    static byte[] withExif(byte[] jpeg, ExifBlock exif) throws IOException {
        Head head = head(jpeg);
        var segments = new ArrayList<>(head.segments);
        segments.removeIf(segment -> segment.is(APP1, EXIF));
        int start = !segments.isEmpty() && segments.get(0).marker == APP0 ? 1 : 0;
        segments.add(start, Segment.of(APP1, EXIF, exif.bytes()));
        return join(segments, jpeg, head);
    }

    /** The cut picture with what its original says. */
    static byte[] carry(byte[] original, byte[] cut, int width, int height, Preview preview) throws IOException {
        Head from = head(original), to = head(cut);
        var segments = new ArrayList<Segment>();
        ExifBlock exif = from.exif();
        if (exif != null) {
            correct(exif, width, height, preview);
            segments.add(Segment.of(APP1, EXIF, exif.bytes()));
        }
        Segment xmp = xmp(from.first(APP1, XMP), to.first(APP1, XMP), width, height);
        if (xmp != null) segments.add(xmp);
        boolean sameColours = sameColours(profile(from), profile(to));
        for (Segment segment : from.segments) {
            // These describe how the old file was written. The new one has its own.
            boolean old = !segment.isNote() || segment.is(APP1, EXIF) || segment.is(APP1, XMP) || segment.is(APP2, PICTURES)
                || segment.is(APP2, HDR) || segment.marker == APP14 || segment.is(APP2, ICC) && !sameColours;
            if (old) continue;
            if (segment.marker == APP0) segments.add(0, segment);
            else segments.add(segment);
        }
        for (Segment segment : to.segments) {
            boolean replaced = segment.is(APP1, EXIF) || segment.is(APP1, XMP) || segment.marker == APP0
                || segment.is(APP2, ICC) && sameColours;
            if (!replaced) segments.add(segment);
        }
        return join(segments, cut, to);
    }

    private static void correct(ExifBlock exif, int width, int height, Preview preview) throws IOException {
        exif.change(Folder.IMAGE, ExifBlock.ORIENTATION, 1);
        exif.change(Folder.IMAGE, ExifBlock.WIDTH, width);
        exif.change(Folder.IMAGE, ExifBlock.HEIGHT, height);
        exif.change(Folder.EXIF, ExifBlock.PIXELS_X, width);
        exif.change(Folder.EXIF, ExifBlock.PIXELS_Y, height);
        exif.change(Folder.INTEROP, ExifBlock.RELATED_WIDTH, width);
        exif.change(Folder.INTEROP, ExifBlock.RELATED_HEIGHT, height);
        byte[] old = exif.preview();
        if (old == null) return;
        Small small = preview.of(old, exif.previewRoom());
        exif.preview(small.jpeg(), small.width(), small.height());
    }

    private static Head head(byte[] jpeg) throws IOException {
        if (jpeg.length < 4 || (jpeg[0] & 0xFF) != 0xFF || (jpeg[1] & 0xFF) != 0xD8) throw new IOException("This is no JPEG");
        var segments = new ArrayList<Segment>();
        int at = 2;
        while (at + 4 <= jpeg.length) {
            if ((jpeg[at] & 0xFF) != 0xFF) throw new IOException("This JPEG is broken");
            int marker = jpeg[at + 1] & 0xFF;
            if (marker == 0xFF) {
                at++;
                continue;
            }
            if (marker == SCAN) return new Head(segments, at);
            int length = (jpeg[at + 2] & 0xFF) << 8 | jpeg[at + 3] & 0xFF;
            if (length < 2 || at + 2 + length > jpeg.length) break;
            segments.add(new Segment(marker, Arrays.copyOfRange(jpeg, at + 4, at + 2 + length)));
            at += 2 + length;
        }
        throw new IOException("This JPEG is broken");
    }

    /** Writes the segments before the picture, and corrects where the pictures behind it are. */
    private static byte[] join(List<Segment> segments, byte[] jpeg, Head old) throws IOException {
        int oldBase = base(old.segments, jpeg), newEnd = 2 + segments.stream().mapToInt(Segment::size).sum();
        int longer = newEnd - old.end;
        var out = new ByteArrayOutputStream(jpeg.length + Math.max(0, longer));
        out.write(0xFF);
        out.write(0xD8);
        for (Segment segment : segments) {
            if (segment.body.length > 65_533) throw new IOException("The notes of this picture are too long");
            byte[] body = segment.body;
            if (segment.is(APP2, PICTURES))
                body = moved(body, oldBase + longer - (out.size() + 4 + PICTURES.length()), longer);
            out.write(0xFF);
            out.write(segment.marker);
            out.write(body.length + 2 >> 8);
            out.write(body.length + 2);
            out.write(body);
        }
        out.write(jpeg, old.end, jpeg.length - old.end);
        return out.toByteArray();
    }

    /** From here the list of pictures counts. */
    private static int base(List<Segment> segments, byte[] jpeg) {
        int at = 2;
        for (Segment segment : segments) {
            // Fill bytes between segments are rare, so look where it really is.
            while (at + 1 < jpeg.length && (jpeg[at + 1] & 0xFF) == 0xFF) at++;
            if (segment.is(APP2, PICTURES)) return at + 4 + PICTURES.length();
            at += segment.size();
        }
        return 0;
    }

    /** The list of pictures in the file, where the first became longer and the others moved. */
    private static byte[] moved(byte[] body, int by, int longer) {
        byte[] next = body.clone();
        int start = PICTURES.length();
        var data = ByteBuffer.wrap(next, start, next.length - start).slice();
        data.order(data.get(0) == 'I' ? ByteOrder.LITTLE_ENDIAN : ByteOrder.BIG_ENDIAN);
        int folder = data.getInt(4);
        for (int i = 0; i < data.getShort(folder); i++) {
            int entry = folder + 2 + i * 12;
            if (Short.toUnsignedInt(data.getShort(entry)) != 0xB002) continue;
            int pictures = data.getInt(entry + 4) / 16, at = data.getInt(entry + 8);
            data.putInt(at + 4, data.getInt(at + 4) + longer);
            for (int picture = 1; picture < pictures; picture++) {
                int offset = at + picture * 16 + 8;
                if (data.getInt(offset) != 0) data.putInt(offset, data.getInt(offset) + by);
            }
        }
        return next;
    }

    private static byte[] profile(Head head) {
        var whole = new ByteArrayOutputStream();
        head.segments.stream().filter(segment -> segment.is(APP2, ICC))
            .sorted((one, other) -> (one.body[ICC.length()] & 0xFF) - (other.body[ICC.length()] & 0xFF))
            .forEach(segment -> whole.write(segment.body, ICC.length() + 2, segment.body.length - ICC.length() - 2));
        return whole.toByteArray();
    }

    /** Whether Android left the colours as they were. It converts those of a profile that it cannot describe. */
    static boolean sameColours(byte[] one, byte[] other) {
        if (one.length == 0 || other.length == 0) return false;
        double[] first = primaries(one), second = primaries(other);
        if (first == null || second == null) return false;
        for (int i = 0; i < first.length; i++) if (Math.abs(first[i] - second[i]) > 0.005) return false;
        return true;
    }

    private static double[] primaries(byte[] profile) {
        if (profile.length < 132) return null;
        var data = ByteBuffer.wrap(profile);
        var found = new double[9];
        int colours = 0;
        for (int i = 0; i < data.getInt(128) && 144 + i * 12 <= profile.length; i++) {
            int entry = 132 + i * 12;
            int colour = switch (new String(profile, entry, 4, StandardCharsets.ISO_8859_1)) {
                case "rXYZ" -> 0;
                case "gXYZ" -> 1;
                case "bXYZ" -> 2;
                default -> -1;
            };
            int at = data.getInt(entry + 4);
            if (colour < 0 || at < 0 || at > profile.length - 20) continue;
            for (int axis = 0; axis < 3; axis++) found[colour * 3 + axis] = data.getInt(at + 8 + axis * 4) / 65_536.0;
            colours++;
        }
        return colours == 3 ? found : null;
    }

    /** The properties of the original, with the HDR entries of the picture as it is now. */
    private static Segment xmp(Segment from, Segment to, int width, int height) throws IOException {
        if (from == null) return to;
        try {
            Document original = document(from);
            var drop = new ArrayList<Node>();
            for (Element about : described(original)) {
                correct(about, width, height);
                drop.addAll(hdr(about));
            }
            for (Node node : drop) {
                if (node instanceof Attr attribute) attribute.getOwnerElement().removeAttributeNode(attribute);
                else node.getParentNode().removeChild(node);
            }
            if (to != null) for (Element about : described(document(to))) {
                List<Node> news = hdr(about);
                if (news.isEmpty()) continue;
                Element target = described(original).get(0);
                var owned = (Element) original.createElementNS(RDF, "rdf:Description");
                owned.setAttributeNS(RDF, "rdf:about", target.getAttributeNS(RDF, "about"));
                declare(about, owned);
                for (Node node : news) {
                    if (node instanceof Attr attribute)
                        owned.setAttributeNS(attribute.getNamespaceURI(), attribute.getName(), attribute.getValue());
                    else owned.appendChild(original.importNode(node, true));
                }
                target.getParentNode().appendChild(owned);
            }
            return Segment.of(APP1, XMP, written(original));
        } catch (IOException error) {
            throw error;
        } catch (Exception error) {
            throw new IOException("The XMP data of this picture is broken", error);
        }
    }

    private static Document document(Segment xmp) throws Exception {
        var factory = DocumentBuilderFactory.newInstance();
        factory.setNamespaceAware(true);
        String text = new String(xmp.body, XMP.length(), xmp.body.length - XMP.length(), StandardCharsets.UTF_8);
        // The packet may be padded, and some cameras end it with a zero.
        return factory.newDocumentBuilder().parse(new ByteArrayInputStream(
            text.substring(text.indexOf('<'), text.lastIndexOf('>') + 1).getBytes(StandardCharsets.UTF_8)));
    }

    private static byte[] written(Document document) throws Exception {
        var transformer = TransformerFactory.newInstance().newTransformer();
        transformer.setOutputProperty(OutputKeys.OMIT_XML_DECLARATION, "yes");
        transformer.setOutputProperty(OutputKeys.ENCODING, "UTF-8");
        var out = new ByteArrayOutputStream();
        transformer.transform(new DOMSource(document), new StreamResult(out));
        return out.toByteArray();
    }

    private static List<Element> described(Document document) {
        var found = new ArrayList<Element>();
        var all = document.getElementsByTagNameNS(RDF, "Description");
        for (int i = 0; i < all.getLength(); i++)
            // Others inside them are values.
            if ("RDF".equals(all.item(i).getParentNode().getLocalName())) found.add((Element) all.item(i));
        return found;
    }

    /** The prefixes that the moved entries use. The writer does not add them by itself. */
    private static void declare(Element from, Element to) {
        for (Node node = from; node instanceof Element element; node = node.getParentNode())
            for (int i = 0; i < element.getAttributes().getLength(); i++) {
                Node attribute = element.getAttributes().item(i);
                if (XMLNS.equals(attribute.getNamespaceURI()) && !to.hasAttribute(attribute.getNodeName()))
                    to.setAttributeNS(XMLNS, attribute.getNodeName(), attribute.getNodeValue());
            }
    }

    private static List<Node> hdr(Element about) {
        var found = new ArrayList<Node>();
        for (int i = 0; i < about.getAttributes().getLength(); i++)
            if (isHdr(about.getAttributes().item(i))) found.add(about.getAttributes().item(i));
        for (Node child = about.getFirstChild(); child != null; child = child.getNextSibling())
            if (isHdr(child)) found.add(child);
        return found;
    }

    private static boolean isHdr(Node node) { return node.getNamespaceURI() != null && HDR_XMP.contains(node.getNamespaceURI()); }

    private static void correct(Element about, int width, int height) {
        var now = Map.of(TIFF_XMP, Map.of("Orientation", 1, "ImageWidth", width, "ImageLength", height),
            EXIF_XMP, Map.of("PixelXDimension", width, "PixelYDimension", height));
        now.forEach((space, values) -> values.forEach((name, value) -> {
            if (about.hasAttributeNS(space, name)) about.getAttributeNodeNS(space, name).setValue("" + value);
            for (Node child = about.getFirstChild(); child != null; child = child.getNextSibling())
                if (space.equals(child.getNamespaceURI()) && name.equals(child.getLocalName())) child.setTextContent("" + value);
        }));
    }
}
