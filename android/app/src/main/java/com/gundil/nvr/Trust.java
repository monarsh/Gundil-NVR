package com.gundil.nvr;

import android.content.SharedPreferences;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URL;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Arrays;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * The portal's own certificate (Caddy's local root, for https://<local IP>).
 * The app downloads the root once, shows its SHA-256 fingerprint to the user,
 * and after the user agrees, trusts certificates that chain to that root, for
 * that server only. Certificates from public CAs keep working as usual.
 */
final class Trust {
    private final SharedPreferences prefs;

    Trust(SharedPreferences prefs) { this.prefs = prefs; }

    static final class Result {
        boolean ok;                 // the system trusts the server, or the saved root does
        X509Certificate offer;      // the server's root to show the user (not trusted yet)
        String error;
    }

    private String key(String origin) { return "ca:" + origin; }

    X509Certificate savedRoot(String origin) {
        String pem = prefs.getString(key(origin), null);
        if (pem == null) return null;
        try { return parsePem(pem); } catch (Exception e) { return null; }
    }

    void save(String origin, X509Certificate root) throws Exception {
        String pem = "-----BEGIN CERTIFICATE-----\n"
                + android.util.Base64.encodeToString(root.getEncoded(), android.util.Base64.DEFAULT)
                + "-----END CERTIFICATE-----\n";
        prefs.edit().putString(key(origin), pem).apply();
    }

    void forget(String origin) { prefs.edit().remove(key(origin)).apply(); }

    /** Run off the main thread. */
    Result check(String origin) {
        Result r = new Result();
        if (!origin.startsWith("https://")) { r.ok = true; return r; }
        try {
            fetch(origin + "/api/status", null);
            r.ok = true;
            return r;
        } catch (SSLException e) {
            // Not trusted by the system: try the saved root, else offer the server's.
        } catch (Exception e) {
            r.error = "Cannot reach the portal: " + e.getMessage();
            return r;
        }
        X509Certificate saved = savedRoot(origin);
        if (saved != null) {
            try {
                fetch(origin + "/api/status", saved);
                r.ok = true;
                return r;
            } catch (SSLException e) {
                // The root changed (a new server?): ask again.
            } catch (Exception e) {
                r.error = "Cannot reach the portal: " + e.getMessage();
                return r;
            }
        }
        try {
            byte[] pem = fetchInsecure(origin + "/api/https/local-ca.crt");
            r.offer = parsePem(new String(pem, "UTF-8"));
        } catch (Exception e) {
            r.error = "The portal's certificate is not trusted, and the portal offers no local certificate ("
                    + e.getMessage() + "). Update the portal: scripts/deploy.sh.";
        }
        return r;
    }

    /** True when the chain the server sends now ends at the saved root and its leaf is `leaf`. */
    boolean serverMatches(String origin, X509Certificate leaf) {
        X509Certificate saved = savedRoot(origin);
        if (saved == null || leaf == null) return false;
        try {
            HttpsURLConnection c = open(origin + "/api/status", trustingOnly(saved));
            c.connect();
            Certificate[] chain = c.getServerCertificates();
            c.disconnect();
            return chain.length > 0 && Arrays.equals(chain[0].getEncoded(), leaf.getEncoded());
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * A connection to the portal that trusts what the app trusts: the system's
     * CAs, or the root the user saved for this portal. Plain http stays plain.
     */
    java.net.HttpURLConnection open(String url) throws Exception {
        URL u = new URL(url);
        String origin = u.getProtocol() + "://" + u.getAuthority();
        if (!"https".equals(u.getProtocol())) {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection) u.openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout(30000);
            return c;
        }
        X509Certificate root = savedRoot(origin);
        HttpsURLConnection c = open(url, root == null ? null : trustingOnly(root));
        c.setReadTimeout(30000);
        return c;
    }

    /** The server's certificate from a WebView SSL error (Android 10+ gives it directly). */
    static X509Certificate leafOf(android.net.http.SslCertificate c) {
        if (c == null) return null;
        if (android.os.Build.VERSION.SDK_INT >= 29) return c.getX509Certificate();
        try {   // Android 7-9: the DER bytes are in the saved state
            byte[] der = android.net.http.SslCertificate.saveState(c).getByteArray("x509-certificate");
            return der == null ? null : (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(new ByteArrayInputStream(der));
        } catch (Exception e) {
            return null;
        }
    }

    static String fingerprint(X509Certificate cert) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < d.length; i++) {
                if (i > 0) sb.append(':');
                sb.append(String.format("%02X", d[i]));
            }
            return sb.toString();
        } catch (Exception e) {
            return "?";
        }
    }

    static X509Certificate parsePem(String pem) throws Exception {
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        return (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(pem.getBytes("UTF-8")));
    }

    private static SSLContext trustingOnly(X509Certificate root) throws Exception {
        KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
        ks.load(null, null);
        ks.setCertificateEntry("root", root);
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(ks);
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tmf.getTrustManagers(), new SecureRandom());
        return ctx;
    }

    private static HttpsURLConnection open(String url, SSLContext ctx) throws Exception {
        HttpsURLConnection c = (HttpsURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(8000);
        c.setReadTimeout(8000);
        if (ctx != null) c.setSSLSocketFactory(ctx.getSocketFactory());
        return c;
    }

    private static void fetch(String url, X509Certificate root) throws Exception {
        HttpsURLConnection c = open(url, root == null ? null : trustingOnly(root));
        try { c.getResponseCode(); } finally { c.disconnect(); }
    }

    // Only to download the root that the user then checks by its fingerprint.
    private static byte[] fetchInsecure(String url) throws Exception {
        TrustManager[] all = { new X509TrustManager() {
            public void checkClientTrusted(X509Certificate[] c, String a) {}
            public void checkServerTrusted(X509Certificate[] c, String a) {}
            public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        } };
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, all, new SecureRandom());
        HttpsURLConnection c = open(url, ctx);
        c.setHostnameVerifier((h, s) -> true);
        try {
            if (c.getResponseCode() != 200) throw new Exception("HTTP " + c.getResponseCode() + " for the local certificate");
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0 && out.size() < 64 * 1024) out.write(buf, 0, n);
                return out.toByteArray();
            }
        } finally { c.disconnect(); }
    }
}
