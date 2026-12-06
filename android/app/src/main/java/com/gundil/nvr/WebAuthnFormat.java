package com.gundil.nvr;

import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.interfaces.ECPublicKey;

/**
 * The bytes of WebAuthn answers (authenticator data, attestation object,
 * client data), as server/webauthn.js checks them. Plain Java: also run by
 * android/test/FormatCheck.java on a computer.
 */
@SuppressWarnings("NewApi")   // used by Passkeys only, on Android 11+ (java.util.Base64 is Android 8+)
final class WebAuthnFormat {
    private WebAuthnFormat() { }

    static byte[] sha256(byte[] b) throws Exception { return MessageDigest.getInstance("SHA-256").digest(b); }

    static String b64u(byte[] b) { return java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(b); }

    /** JSON text without org.json, so this also runs off Android. */
    static byte[] clientData(String type, String challenge, String origin) {
        return ("{\"type\":\"" + type + "\",\"challenge\":\"" + jsonEscape(challenge) + "\",\"origin\":\"" + jsonEscape(origin)
                + "\",\"crossOrigin\":false}").getBytes(StandardCharsets.UTF_8);
    }

    private static String jsonEscape(String s) {
        StringBuilder b = new StringBuilder();
        for (char c : s.toCharArray()) {
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
            else b.append(c);
        }
        return b.toString();
    }

    /** Adding a key: user present + verified + key included, counter 0. */
    static byte[] registrationAuthData(String rpId, byte[] credId, ECPublicKey pub) throws Exception {
        ByteArrayOutputStream ad = new ByteArrayOutputStream();
        ad.write(sha256(rpId.getBytes(StandardCharsets.UTF_8)));
        ad.write(0x45);
        ad.write(new byte[4]);
        ad.write(new byte[16]);                 // AAGUID
        ad.write(credId.length >> 8);
        ad.write(credId.length & 0xff);
        ad.write(credId);
        ad.write(coseKey(pub));
        return ad.toByteArray();
    }

    /** Signing in: user present + verified, counter 0 (as synced passkeys). */
    static byte[] assertionAuthData(String rpId) throws Exception {
        ByteArrayOutputStream ad = new ByteArrayOutputStream();
        ad.write(sha256(rpId.getBytes(StandardCharsets.UTF_8)));
        ad.write(0x05);
        ad.write(new byte[4]);
        return ad.toByteArray();
    }

    /** {fmt: "none", attStmt: {}, authData} */
    static byte[] attestationObject(byte[] authData) throws Exception {
        ByteArrayOutputStream att = new ByteArrayOutputStream();
        att.write(0xa3);
        cborText(att, "fmt");
        cborText(att, "none");
        cborText(att, "attStmt");
        att.write(0xa0);
        cborText(att, "authData");
        cborBytes(att, authData);
        return att.toByteArray();
    }

    // COSE EC2 key: {1: 2, 3: -7, -1: 1, -2: x, -3: y}
    static byte[] coseKey(ECPublicKey pub) throws Exception {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        o.write(0xa5);
        o.write(0x01); o.write(0x02);
        o.write(0x03); o.write(0x26);
        o.write(0x20); o.write(0x01);
        o.write(0x21); cborBytes(o, coord(pub.getW().getAffineX()));
        o.write(0x22); cborBytes(o, coord(pub.getW().getAffineY()));
        return o.toByteArray();
    }

    private static byte[] coord(BigInteger v) {
        byte[] b = v.toByteArray();
        byte[] out = new byte[32];
        int n = Math.min(b.length, 32);
        System.arraycopy(b, b.length - n, out, 32 - n, n);
        return out;
    }

    private static void cborHead(ByteArrayOutputStream o, int major, int n) {
        if (n < 24) o.write((major << 5) | n);
        else if (n < 256) { o.write((major << 5) | 24); o.write(n); }
        else { o.write((major << 5) | 25); o.write(n >> 8); o.write(n & 0xff); }
    }

    private static void cborBytes(ByteArrayOutputStream o, byte[] b) throws Exception { cborHead(o, 2, b.length); o.write(b); }

    private static void cborText(ByteArrayOutputStream o, String s) throws Exception {
        byte[] b = s.getBytes(StandardCharsets.UTF_8);
        cborHead(o, 3, b.length);
        o.write(b);
    }
}
