package com.evim.app;

import android.content.SharedPreferences;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Sunucuya (hub) arka plandan JSON gönderir: önce son çalışan adres (ev Wi-Fi'si ya da Tailscale), olmazsa diğeri. Oturum anahtarını sayfa verir. */
final class Hub {
    static final class Resp {
        final int status;
        final String body;
        Resp(int status, String body) { this.status = status; this.body = body; }
    }

    private Hub() { }

    /** Cevap alınamazsa ya da oturum anahtarı yoksa null. */
    static Resp post(SharedPreferences p, String path, String json, int readMs) {
        String[] addrs = {p.getString("local", null), p.getString("remote", null)};
        int first = p.getInt("active", 0) == 1 ? 1 : 0;
        for (int k = 0; k < 2; k++) {
            Resp r = postTo(addrs[(first + k) % 2], p, path, json, readMs, 3000);
            if (r != null) return r;
        }
        return null;
    }

    /** Tek bir adrese (ör. yalnızca ev ağı adresi) gönderir; ulaşılamazsa null. */
    static Resp postTo(String base, SharedPreferences p, String path, String json, int readMs, int connectMs) {
        String token = p.getString(MainActivity.KEY_TOKEN, "");
        if (token.isEmpty() || base == null) return null;
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(base + path).openConnection();
            c.setConnectTimeout(connectMs);
            c.setReadTimeout(readMs);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("Authorization", "Bearer " + token);
            try (OutputStream o = c.getOutputStream()) { o.write(json.getBytes(StandardCharsets.UTF_8)); }
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            if (in != null) {
                byte[] b = new byte[8192];
                for (int n; (n = in.read(b)) > 0; ) bo.write(b, 0, n);
                in.close();
            }
            return new Resp(code, bo.toString("UTF-8"));
        } catch (Exception ignored) {
            return null;
        }
    }
}
