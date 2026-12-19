package com.local.macrodeck.companion;

import android.net.http.SslCertificate;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Locale;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManagerFactory;

public class MacroDeckClient {

    public static class ProbeResult {
        public final boolean reachable;
        public final String url;
        public final String transportLabel;
        public final String instanceName;
        public final String version;
        public final boolean httpsEnabled;
        public final int httpsPort;
        public final String caSubject;
        public final String caFingerprint;
        public final String caDownloadPath;
        public final String error;

        public ProbeResult(boolean reachable, String url, String transportLabel,
                           String instanceName, String version, boolean httpsEnabled,
                           int httpsPort, String caSubject, String caFingerprint,
                           String caDownloadPath, String error) {
            this.reachable = reachable;
            this.url = url;
            this.transportLabel = transportLabel;
            this.instanceName = instanceName;
            this.version = version;
            this.httpsEnabled = httpsEnabled;
            this.httpsPort = httpsPort;
            this.caSubject = caSubject;
            this.caFingerprint = caFingerprint;
            this.caDownloadPath = caDownloadPath;
            this.error = error;
        }
    }

    public static class CaCertInfo {
        public final byte[] derBytes;
        public final String subject;
        public final String fingerprintSha256;

        public CaCertInfo(byte[] derBytes, String subject, String fingerprintSha256) {
            this.derBytes = derBytes;
            this.subject = subject;
            this.fingerprintSha256 = fingerprintSha256;
        }
    }

    public static ProbeResult probeHttp(String host, int httpPort, String transportLabel, int timeoutMs) {
        String baseUrl = "http://" + host + ":" + httpPort;
        try {
            String statusBody = httpGet(baseUrl + "/api/auth/status", timeoutMs);
            JSONObject statusJson = new JSONObject(statusBody);
            String version = statusJson.optString("version", "unknown");

            String instanceName = "Macro Deck";
            boolean httpsEnabled = false;
            int httpsPort = 8194;
            String caSubject = null;
            String caFingerprint = null;
            String caDownloadPath = null;

            try {
                String setupBody = httpGet(baseUrl + "/api/device-setup", timeoutMs);
                JSONObject setupJson = new JSONObject(setupBody);
                instanceName = setupJson.optString("instanceName", instanceName);
                httpsEnabled = setupJson.optBoolean("httpsEnabled", false);
                httpsPort = setupJson.optInt("httpsPort", 8194);
                JSONObject ca = setupJson.optJSONObject("certificateAuthority");
                if (ca != null && ca.optBoolean("available", false)) {
                    caSubject = ca.optString("subject", null);
                    caFingerprint = ca.optString("fingerprintSha256", null);
                    caDownloadPath = ca.optString("downloadPath", "/api/device-setup/certificate-authority.crt");
                }
            } catch (Exception ignored) {
                // /api/auth/status already succeeded; /api/device-setup is optional metadata
            }

            return new ProbeResult(true, baseUrl + "/", transportLabel,
                    instanceName, version, httpsEnabled, httpsPort,
                    caSubject, caFingerprint, caDownloadPath, null);
        } catch (Exception e) {
            return new ProbeResult(false, baseUrl + "/", transportLabel,
                    null, null, false, 8194, null, null, null,
                    e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName());
        }
    }

    public static CaCertInfo downloadCaCert(String host, int httpPort, String downloadPath) throws Exception {
        String path = (downloadPath != null && !downloadPath.isEmpty())
                ? downloadPath
                : "/api/device-setup/certificate-authority.crt";
        if (!path.startsWith("/")) {
            path = "/" + path;
        }
        byte[] raw = httpGetBytes("http://" + host + ":" + httpPort + path, 5000);
        X509Certificate cert = parseCertificate(raw);
        byte[] der = cert.getEncoded();
        String fp = sha256Hex(der);
        return new CaCertInfo(der, cert.getSubjectX500Principal().getName(), fp);
    }

    public static X509Certificate parseCertificate(byte[] raw) throws Exception {
        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        return (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(raw));
    }

    public static X509Certificate decodeBase64Cert(String b64) throws Exception {
        if (b64 == null || b64.isEmpty()) return null;
        byte[] der = Base64.decode(b64, Base64.DEFAULT);
        return parseCertificate(der);
    }

    public static String encodeBase64Cert(byte[] der) {
        return Base64.encodeToString(der, Base64.NO_WRAP);
    }

    public static String sha256Hex(byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(data);
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(String.format(Locale.US, "%02X", b));
        }
        return sb.toString();
    }

    public static String formatFingerprint(String hex) {
        if (hex == null || hex.isEmpty()) return "";
        String clean = hex.replace(":", "").toUpperCase(Locale.US);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < clean.length(); i += 2) {
            if (i > 0) sb.append(':');
            sb.append(clean, i, Math.min(i + 2, clean.length()));
        }
        return sb.toString();
    }

    public static boolean verifySslCertAgainstPinnedCa(SslCertificate sslCert, X509Certificate pinnedCa, String expectedHost) {
        if (sslCert == null || pinnedCa == null) return false;
        try {
            X509Certificate leaf = extractX509(sslCert);
            if (leaf == null) return false;

            // Check both leaf and pinned CA validity windows
            pinnedCa.checkValidity();
            leaf.checkValidity();

            // Verify cryptographic signature chain from pinned CA
            if (leaf.equals(pinnedCa)) {
                return true;
            }
            leaf.verify(pinnedCa.getPublicKey());

            // Verify host matches SAN or CN
            if (expectedHost != null && !expectedHost.isEmpty()) {
                return matchesHost(leaf, expectedHost);
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private static X509Certificate extractX509(SslCertificate cert) {
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                X509Certificate x = cert.getX509Certificate();
                if (x != null) return x;
            }
            Bundle bundle = SslCertificate.saveState(cert);
            byte[] bytes = bundle.getByteArray("x509-certificate");
            if (bytes != null) {
                return parseCertificate(bytes);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private static boolean matchesHost(X509Certificate cert, String host) {
        String target = host.trim().toLowerCase(Locale.US);
        try {
            if (cert.getSubjectAlternativeNames() != null) {
                for (java.util.List<?> san : cert.getSubjectAlternativeNames()) {
                    if (san.size() >= 2 && san.get(1) instanceof String) {
                        String value = ((String) san.get(1)).trim().toLowerCase(Locale.US);
                        if (value.equals(target)) return true;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        String cn = cert.getSubjectX500Principal().getName();
        return cn != null && cn.toLowerCase(Locale.US).contains("cn=" + target);
    }

    public static class CachedResource {
        public final byte[] bytes;
        public final String mimeType;

        public CachedResource(byte[] bytes, String mimeType) {
            this.bytes = bytes;
            this.mimeType = mimeType;
        }
    }

    public static CachedResource fetchResource(String urlStr, X509Certificate pinnedCa,
                                               java.util.Map<String, String> requestHeaders,
                                               int timeoutMs) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            if (conn instanceof HttpsURLConnection && pinnedCa != null) {
                ((HttpsURLConnection) conn).setSSLSocketFactory(buildPinnedSslSocketFactory(pinnedCa));
            }
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(true);
            if (requestHeaders != null) {
                for (java.util.Map.Entry<String, String> e : requestHeaders.entrySet()) {
                    if (e.getKey() != null && e.getValue() != null) {
                        String k = e.getKey();
                        if ("Authorization".equalsIgnoreCase(k) || "Cookie".equalsIgnoreCase(k) || "Accept".equalsIgnoreCase(k)) {
                            conn.setRequestProperty(k, e.getValue());
                        }
                    }
                }
            }
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new Exception("HTTP " + code);
            }
            String contentType = conn.getContentType();
            String mime = "application/octet-stream";
            if (contentType != null && !contentType.isEmpty()) {
                int semi = contentType.indexOf(';');
                mime = (semi >= 0 ? contentType.substring(0, semi) : contentType).trim();
            }
            InputStream is = conn.getInputStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            is.close();
            return new CachedResource(bos.toByteArray(), mime);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static String fetchHtmlWithInjectedScript(String urlStr, X509Certificate pinnedCa, String scriptBody, int timeoutMs) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            if (conn instanceof HttpsURLConnection && pinnedCa != null) {
                HttpsURLConnection https = (HttpsURLConnection) conn;
                https.setSSLSocketFactory(buildPinnedSslSocketFactory(pinnedCa));
            }
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            conn.setRequestProperty("Cache-Control", "no-cache");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new Exception("HTTP " + code);
            }
            String contentType = conn.getContentType();
            if (contentType != null && !contentType.toLowerCase(Locale.US).contains("text/html")) {
                return null;
            }
            InputStream is = conn.getInputStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            is.close();
            String html = new String(bos.toByteArray(), StandardCharsets.UTF_8);
            String tag = "<script>\n" + scriptBody + "\n</script>\n";
            String lower = html.toLowerCase(Locale.US);
            int headIdx = lower.indexOf("<head");
            if (headIdx >= 0) {
                int closeBracket = html.indexOf('>', headIdx);
                if (closeBracket >= 0) {
                    return html.substring(0, closeBracket + 1) + "\n" + tag + html.substring(closeBracket + 1);
                }
            }
            return tag + html;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static SSLSocketFactory buildPinnedSslSocketFactory(X509Certificate pinnedCa) throws Exception {
        KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
        ks.load(null, null);
        ks.setCertificateEntry("macrodeck-ca", pinnedCa);
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(ks);
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tmf.getTrustManagers(), null);
        return ctx.getSocketFactory();
    }

    private static String httpGet(String urlStr, int timeoutMs) throws Exception {
        byte[] bytes = httpGetBytes(urlStr, timeoutMs);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static byte[] httpGetBytes(String urlStr, int timeoutMs) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new Exception("HTTP " + code);
            }
            InputStream is = conn.getInputStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            is.close();
            return bos.toByteArray();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
