package com.evim.app;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

/** Uygulamayı kendi kendine günceller: yeni APK'yı sunucudan (bilgisayardan) indirir, SHA-256'sını doğrular ve sistem yükleyicisine verir. İmza uyuşmazsa Android zaten kurmaz. */
final class ApkUpdater {
    interface Say { void say(String msg); }

    private ApkUpdater() { }

    static long installedCode(Context c) {
        try {
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            return android.os.Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
        } catch (Exception e) { return 0; }
    }

    static String installedName(Context c) {
        try { return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName; } catch (Exception e) { return "?"; }
    }

    private static HttpURLConnection open(String base, String path, String token, int readMs) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(base + path).openConnection();
        h.setConnectTimeout(3000);
        h.setReadTimeout(readMs);
        h.setRequestProperty("Authorization", "Bearer " + token);
        return h;
    }

    /** Arka planda çalıştırın (ağ kullanır). */
    static void run(Context ctx, SharedPreferences p, Say say) {
        Context c = ctx.getApplicationContext();
        String token = p.getString(MainActivity.KEY_TOKEN, "");
        if (token.isEmpty()) { say.say("Önce uygulamaya PIN ile giriş yap."); return; }
        String[] addrs = {p.getString("local", null), p.getString("remote", null)};
        int first = p.getInt("active", 0) == 1 ? 1 : 0;
        say.say("Güncelleme aranıyor…");
        for (int k = 0; k < 2; k++) {
            String base = addrs[(first + k) % 2];
            if (base == null) continue;
            try {
                HttpURLConnection h = open(base, "/api/apk/info", token, 8000);
                int code = h.getResponseCode();
                if (code == 401) { say.say("Oturum süresi dolmuş, uygulamaya PIN ile yeniden gir."); return; }
                if (code != 200) { say.say(errorText(h)); return; }
                JSONObject j = new JSONObject(readAll(h.getInputStream()));
                if (j.optLong("versionCode", 0) <= 0) { say.say(j.optString("error", "Bilgisayarda yeni sürüm dosyası yok.")); return; }
                long have = installedCode(c), want = j.getLong("versionCode");
                if (want <= have) { say.say("Zaten güncel (" + installedName(c) + ")."); return; }
                download(c, base, token, j, say);
                return;
            } catch (Exception e) { /* diğer adresi dene */ }
        }
        say.say("Sunucuya ulaşılamadı. Hub açık mı?");
    }

    private static String errorText(HttpURLConnection h) {
        try { return new JSONObject(readAll(h.getErrorStream())).optString("error", "Sürüm bilgisi alınamadı."); } catch (Exception e) { return "Sürüm bilgisi alınamadı."; }
    }

    private static String readAll(InputStream in) throws Exception {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] b = new byte[4096];
        for (int n; in != null && (n = in.read(b)) > 0; ) bo.write(b, 0, n);
        if (in != null) in.close();
        return bo.toString("UTF-8");
    }

    private static void download(Context c, String base, String token, JSONObject info, Say say) {
        PackageInstaller pi = c.getPackageManager().getPackageInstaller();
        PackageInstaller.Session s = null;
        try {
            long size = info.getLong("size");
            String sha = info.getString("sha256");
            HttpURLConnection h = open(base, "/api/apk", token, 30000);
            if (h.getResponseCode() != 200) { say.say("APK indirilemedi (" + h.getResponseCode() + ")."); return; }
            PackageInstaller.SessionParams sp = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            sp.setSize(size);
            int id = pi.createSession(sp);
            s = pi.openSession(id);
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            long got = 0;
            int lastStep = -1;
            try (InputStream in = h.getInputStream(); OutputStream out = s.openWrite("controller.apk", 0, size)) {
                byte[] b = new byte[64 * 1024];
                for (int n; (n = in.read(b)) > 0; ) {
                    out.write(b, 0, n);
                    md.update(b, 0, n);
                    got += n;
                    int step = (int) (got * 10 / Math.max(1, size));
                    if (step != lastStep) { lastStep = step; say.say("İndiriliyor %" + (step * 10)); }
                }
                s.fsync(out);
            }
            StringBuilder hex = new StringBuilder();
            for (byte x : md.digest()) hex.append(String.format("%02x", x));
            if (got != size || !hex.toString().equalsIgnoreCase(sha)) {
                s.abandon();
                s = null;
                say.say("İndirilen dosya bozuk, kurulmadı. Tekrar dene.");
                return;
            }
            say.say("Kurulum ekranı açılıyor…");
            PendingIntent pend = PendingIntent.getBroadcast(c, id, new Intent(c, InstallReceiver.class),
                    PendingIntent.FLAG_UPDATE_CURRENT | (android.os.Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0));
            s.commit(pend.getIntentSender());
            s = null;
        } catch (Exception e) {
            try { if (s != null) s.abandon(); } catch (Exception ignored) { }
            say.say("Güncelleme başarısız: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        }
    }
}
