package com.heliasar.overseer;

import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;

/**
 * The client's side of SPAKE2 over edwards25519 as BoringSSL does it, which is what Android's
 * wireless debugging proves the six digits with. Android has no public API for it.
 */
final class Spake2 {
    private static final BigInteger TWO = BigInteger.TWO;
    private static final BigInteger P = TWO.pow(255).subtract(BigInteger.valueOf(19));
    private static final BigInteger ORDER =
        TWO.pow(252).add(new BigInteger("27742317777372353535851937790883648493"));
    private static final BigInteger D = BigInteger.valueOf(-121665)
        .multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P);
    private static final BigInteger ROOT_OF_MINUS_ONE = TWO.modPow(P.shiftRight(2), P);
    private static final Point ZERO = Point.of(BigInteger.ZERO, BigInteger.ONE);
    private static final Point BASE =
        Point.decode(hex("5866666666666666666666666666666666666666666666666666666666666666"));
    /** BoringSSL derives both by hashing "edwards25519 point generation seed (M)" and "(N)". */
    private static final Point M =
        Point.decode(hex("5ada7e4bf6ddd9adb6626d32131c6b5c51a1e347a3478f53cfcf441b88eed12e"));
    private static final Point N =
        Point.decode(hex("10e3df0ae37d8e7a99b5fe74b44672103dbddcbd06af680d71329a11693bc778"));

    private final byte[] clientName;
    private final byte[] serverName;
    private final byte[] passwordHash;
    private final BigInteger passwordScalar;
    private final BigInteger secret;
    final byte[] message;

    /** @param random 64 random bytes */
    Spake2(byte[] clientName, byte[] serverName, byte[] password, byte[] random)
        throws GeneralSecurityException {
        this.clientName = clientName;
        this.serverName = serverName;
        passwordHash = MessageDigest.getInstance("SHA-512").digest(password);
        // BoringSSL makes both scalars multiples of the cofactor, the password by adding the order.
        BigInteger scalar = littleEndian(passwordHash).mod(ORDER);
        for (int bit = 0; bit < 3; bit++)
            if (scalar.testBit(bit)) scalar = scalar.add(ORDER.shiftLeft(bit));
        passwordScalar = scalar;
        secret = littleEndian(random).mod(ORDER).shiftLeft(3);
        message = BASE.times(secret).plus(M.times(passwordScalar)).encode();
    }

    byte[] key(byte[] theirMessage) throws GeneralSecurityException {
        Point theirs;
        try {
            theirs = Point.decode(theirMessage);
        } catch (IllegalArgumentException invalid) {
            throw new GeneralSecurityException(invalid);
        }
        byte[] shared = theirs.plus(N.times(passwordScalar).negated()).times(secret).encode();
        MessageDigest transcript = MessageDigest.getInstance("SHA-512");
        for (byte[] part : new byte[][] {
            clientName, serverName, message, theirMessage, shared, passwordHash,
        }) {
            transcript.update(ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN)
                .putLong(part.length).array());
            transcript.update(part);
        }
        return transcript.digest();
    }

    private static byte[] hex(String text) {
        return java.util.HexFormat.of().parseHex(text);
    }

    private static byte[] reversed(byte[] bytes) {
        byte[] out = new byte[bytes.length];
        for (int i = 0; i < bytes.length; i++) out[i] = bytes[bytes.length - 1 - i];
        return out;
    }

    private static BigInteger littleEndian(byte[] bytes) {
        return new BigInteger(1, reversed(bytes));
    }

    /** Extended coordinates: x = X/Z, y = Y/Z, xy = T/Z. */
    private record Point(BigInteger x, BigInteger y, BigInteger z, BigInteger t) {
        static Point of(BigInteger x, BigInteger y) {
            return new Point(x, y, BigInteger.ONE, x.multiply(y).mod(P));
        }

        static Point decode(byte[] bytes) {
            if (bytes.length != 32) throw new IllegalArgumentException("Not a point");
            BigInteger all = littleEndian(bytes);
            boolean isOdd = all.testBit(255);
            BigInteger y = all.clearBit(255);
            BigInteger square = y.multiply(y).mod(P);
            BigInteger wanted = square.subtract(BigInteger.ONE)
                .multiply(D.multiply(square).add(BigInteger.ONE).modInverse(P)).mod(P);
            BigInteger x = wanted.modPow(P.add(BigInteger.valueOf(3)).shiftRight(3), P);
            if (!x.multiply(x).mod(P).equals(wanted)) x = x.multiply(ROOT_OF_MINUS_ONE).mod(P);
            if (!x.multiply(x).mod(P).equals(wanted)) throw new IllegalArgumentException("Not on the curve");
            return of(x.testBit(0) == isOdd ? x : P.subtract(x), y);
        }

        byte[] encode() {
            BigInteger inverse = z.modInverse(P);
            BigInteger plainY = y.multiply(inverse).mod(P);
            boolean isOdd = x.multiply(inverse).mod(P).testBit(0);
            byte[] big = (isOdd ? plainY.setBit(255) : plainY).toByteArray();
            byte[] out = new byte[32];
            for (int i = 0; i < Math.min(32, big.length); i++) out[i] = big[big.length - 1 - i];
            return out;
        }

        Point negated() {
            return new Point(P.subtract(x), y, z, P.subtract(t));
        }

        Point plus(Point other) {
            BigInteger a = y.subtract(x).multiply(other.y.subtract(other.x)).mod(P);
            BigInteger b = y.add(x).multiply(other.y.add(other.x)).mod(P);
            BigInteger c = t.multiply(other.t).mod(P).multiply(D).shiftLeft(1).mod(P);
            BigInteger d = z.multiply(other.z).shiftLeft(1).mod(P);
            BigInteger e = b.subtract(a), f = d.subtract(c), g = d.add(c), h = b.add(a);
            return new Point(e.multiply(f).mod(P), g.multiply(h).mod(P),
                f.multiply(g).mod(P), e.multiply(h).mod(P));
        }

        Point times(BigInteger scalar) {
            Point sum = ZERO;
            for (int bit = scalar.bitLength() - 1; bit >= 0; bit--) {
                sum = sum.plus(sum);
                if (scalar.testBit(bit)) sum = sum.plus(this);
            }
            return sum;
        }
    }
}
