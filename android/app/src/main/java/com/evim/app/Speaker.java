package com.evim.app;

import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.util.Base64;

import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Jarvis sesi: sunucunun /api/tts ucundan hazır konuşmayı (EVREN/Edge/Piper; sunucuda önbellekli) alıp çalar.
 * Ses kapalıysa, kota dolduysa ya da sunucuya ulaşılamıyorsa false döner; çağıran taraf telefonun kendi sesine geçer.
 * Hız: indirilen sesler bellekte tutulur (üslup önekleri "Emredersiniz efendim." her seferinde ağdan gelmez) ve sıradaki cümle
 * önceki çalarken arka planda indirilebilir (prefetch).
 */
final class Speaker {
    private static volatile AudioTrack current;

    private Speaker() { }

    /** Tek ses modu (varsayılan açık): konuşma yalnızca telefonun kendi sesiyle olur, bilgisayar/hub'ın ürettiği ses karışmaz. */
    static boolean oneVoice(SharedPreferences p) { return p.getBoolean("onevoice", true); }

    private static final class Clip {
        final byte[] wav;
        final int rate;
        Clip(byte[] wav, int rate) { this.wav = wav; this.rate = rate; }
    }

    private static final int CACHE_MAX = 48;
    private static final Map<String, Clip> CACHE = new LinkedHashMap<String, Clip>(64, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Clip> e) { return size() > CACHE_MAX; }
    };
    private static final ConcurrentHashMap<String, Object> LOCKS = new ConcurrentHashMap<>();

    /** Önbellekten ya da sunucudan; aynı cümle için eşzamanlı iki istek tek indirmeye birleşir. Olmazsa null. */
    private static Clip fetch(SharedPreferences p, String text) {
        synchronized (CACHE) { Clip c = CACHE.get(text); if (c != null) return c; }
        Object lock = LOCKS.computeIfAbsent(text, k -> new Object());
        synchronized (lock) {
            synchronized (CACHE) { Clip c = CACHE.get(text); if (c != null) return c; }
            try {
                Hub.Resp r = Hub.post(p, "/api/tts", new JSONObject().put("text", text).toString(), 14000);
                if (r == null || r.status != 200) return null;
                JSONObject j = new JSONObject(r.body);
                if (!j.optBoolean("ok")) return null;
                byte[] wav = Base64.decode(j.getString("wav"), Base64.DEFAULT);
                if (wav.length < 4000) return null;
                Clip c = new Clip(wav, j.optInt("rate", 24000));
                synchronized (CACHE) { CACHE.put(text, c); }
                return c;
            } catch (Exception e) {
                return null;
            } finally {
                LOCKS.remove(text);
            }
        }
    }

    /** Cümleleri arka planda indirip belleğe koyar (çalma anında beklemesin). */
    static void prefetch(final SharedPreferences p, final String... texts) {
        if (oneVoice(p)) return;
        new Thread(() -> { for (String t : texts) fetch(p, t); }, "tts-prefetch").start();
    }

    /** Bitene kadar bekler (çağıran iş parçacığı arka planda olmalı). Çaldıysa true. */
    static boolean playFromHub(SharedPreferences p, String text) {
        if (oneVoice(p)) return false;                       // tek ses: hub/PC sesi hiç kullanılmaz, hep telefonun seçili sesi
        Clip c = fetch(p, text);
        return c != null && playPcm(c.wav, 44, c.wav.length - 44, c.rate);   // WAV başlığı 44 bayt
    }

    private static boolean playPcm(byte[] b, int off, int len, int rate) {
        AudioTrack t = null;
        try {
            t = new AudioTrack.Builder()
                    .setAudioAttributes(new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                    .setAudioFormat(new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                    .setBufferSizeInBytes(len)
                    .setTransferMode(AudioTrack.MODE_STATIC)
                    .build();
            current = t;
            if (t.write(b, off, len) != len) return false;
            t.play();
            int frames = len / 2;
            long deadline = System.currentTimeMillis() + frames * 1000L / rate + 2000;
            while (current == t && t.getPlaybackHeadPosition() < frames && System.currentTimeMillis() < deadline) {
                try { Thread.sleep(25); } catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
            }
            return true;
        } catch (Exception e) {
            return false;
        } finally {
            if (current == t) current = null;
            if (t != null) {
                try { t.stop(); } catch (Exception ignored) { }
                t.release();
            }
        }
    }

    /** Çalmakta olan sesi hemen keser. */
    static void stop() {
        AudioTrack t = current;
        current = null;
        if (t != null) {
            try { t.stop(); } catch (Exception ignored) { }
        }
    }
}
