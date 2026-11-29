package com.evim.app;

import android.content.SharedPreferences;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Telefonun kendi (yedek) sesinin ayarı: ses tarzı (Jarvis: derin ve yavaş / Friday: normal ton) ve seçilen Türkçe ses.
 * Android seslerin cinsiyetini bildirmez, bu yüzden kullanıcı sesleri "Dene" ile dinleyip seçer.
 */
final class VoiceCfg {
    static final String KEY_STYLE = "voicestyle";   // "jarvis" | "friday"
    static final String KEY_VOICE = "ttsvoice";     // seçilen ses adı ("" = Türkçe varsayılan)

    private VoiceCfg() { }

    static final String KEY_JV_VOL = "jv_vol";       // Jarvis'in konuşma sesi (yüzde, 0 = medya sesi neyse o)

    /**
     * Jarvis konuşmadan önce: medya sesi kullanıcının istediği Jarvis sesinin altındaysa geçici olarak o seviyeye çıkarır.
     * Eski seviyeyi döner (-1: dokunulmadı); konuşma bitince restore ile geri alınır, müziğin sesi kalıcı değişmez.
     */
    static int boost(android.content.Context c) {
        try {
            int want = c.getSharedPreferences("evim", android.content.Context.MODE_PRIVATE).getInt(KEY_JV_VOL, 0);
            if (want <= 0) return -1;
            android.media.AudioManager am = (android.media.AudioManager) c.getSystemService(android.content.Context.AUDIO_SERVICE);
            int max = am.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC), cur = am.getStreamVolume(android.media.AudioManager.STREAM_MUSIC);
            int target = Math.max(1, Math.round(max * Math.min(100, want) / 100f));
            if (cur >= target) return -1;
            am.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, target, 0);
            return cur;
        } catch (Exception e) { return -1; }
    }

    static void restore(android.content.Context c, int old) {
        if (old < 0) return;
        try { ((android.media.AudioManager) c.getSystemService(android.content.Context.AUDIO_SERVICE)).setStreamVolume(android.media.AudioManager.STREAM_MUSIC, old, 0); }
        catch (Exception ignored) { }
    }

    /** "kendi sesini yükselt / kıs / yüzde 70 yap": Jarvis sesini 20'şer adımla değiştirir (en az 10, en çok 100). */
    static int change(android.content.Context c, String cmd, int level) {
        android.content.SharedPreferences p = c.getSharedPreferences("evim", android.content.Context.MODE_PRIVATE);
        int media = 50;
        android.media.AudioManager am = null;
        try {
            am = (android.media.AudioManager) c.getSystemService(android.content.Context.AUDIO_SERVICE);
            media = Math.round(am.getStreamVolume(android.media.AudioManager.STREAM_MUSIC) * 100f / am.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC));
        } catch (Exception ignored) { }
        int cur = p.getInt(KEY_JV_VOL, 0), base = Math.max(cur, media);
        int nv = "voice_set".equals(cmd) ? level : "voice_up".equals(cmd) ? base + 20 : base - 20;
        nv = Math.max(10, Math.min(100, nv));
        p.edit().putInt(KEY_JV_VOL, nv).apply();
        if (!"voice_up".equals(cmd) && am != null && media > nv)   // kısınca: medya sesi daha yüksekse Jarvis yine bağırır, medyayı da indir
            try { am.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, Math.round(am.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC) * nv / 100f), 0); } catch (Exception ignored) { }
        return nv;
    }

    private static final String GOOGLE_TTS = "com.google.android.tts";

    /**
     * Google'ın ses motoru yüklüyse onu seç: Türkçe için birden çok ses sunar (erkek sesi dahil).
     * Samsung gibi telefonlarda varsayılan motor genelde tek (kadın) ses verir. Yüklü değilse null (varsayılan motor).
     */
    static String engine(android.content.Context c) {
        try { c.getPackageManager().getPackageInfo(GOOGLE_TTS, 0); return GOOGLE_TTS; } catch (Exception e) { return null; }
    }

    /** Türkçe sesin yanlış okuduğu sözcükleri okunuşuyla değiştirir (yalnızca konuşma için; ekrandaki yazı aynı kalır). */
    static String pron(String s) {
        return s == null ? null : s.replaceAll("(?i)\\bx\\s?box\\b", "x baks");
    }

    static boolean friday(SharedPreferences p) { return "friday".equals(p.getString(KEY_STYLE, "jarvis")); }

    /** Ton, hız ve ses seçimini uygular. Seçili ses artık yoksa Türkçe varsayılana döner. */
    static void apply(TextToSpeech t, SharedPreferences p) {
        if (t == null) return;
        boolean f = friday(p);
        t.setPitch(f ? 1.05f : 0.82f);
        t.setSpeechRate(f ? 1.0f : 0.94f);
        try {
            String name = p.getString(KEY_VOICE, "");
            if (!name.isEmpty()) {
                Set<Voice> all = t.getVoices();
                if (all != null) for (Voice v : all) if (v.getName().equals(name)) { t.setVoice(v); return; }
            }
            t.setLanguage(new Locale("tr", "TR"));
        } catch (Exception ignored) { }
    }

    /** Telefondaki Türkçe sesler (ada göre sıralı, her açılışta aynı sıra). */
    static List<Voice> turkish(TextToSpeech t) {
        List<Voice> out = new ArrayList<>();
        try {
            Set<Voice> all = t == null ? null : t.getVoices();
            if (all != null) for (Voice v : all) if (v.getLocale() != null && "tr".equals(v.getLocale().getLanguage())) out.add(v);
        } catch (Exception ignored) { }
        Collections.sort(out, (a, b) -> a.getName().compareTo(b.getName()));
        return out;
    }
}
