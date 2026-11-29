package com.evim.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.content.res.AssetManager;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import org.json.JSONObject;
import org.vosk.LibVosk;
import org.vosk.LogLevel;
import org.vosk.Model;
import org.vosk.Recognizer;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Arka planda "Hey Controller" uyandırma kelimesini dinler (mikrofon türünde ön plan servisi).
 * Kelimeyi telefonun içindeki küçük bir Vosk modeli yakalar (hesap ve internet gerekmez). Duyunca bip çalar,
 * telefonun Türkçe konuşma tanıması komutu yazıya çevirir, komut sunucunun /api/voice ucuna gider, cevap sesli okunur.
 * Ekranı açmaz: tamamen arka planda çalışır. Oturum anahtarını web sayfası uygulamaya verir (EvimApp.setToken).
 */
public class WakeService extends Service {
    static final String ACTION_LISTEN = "com.evim.app.LISTEN";
    private volatile boolean wakeNow;
    static final String ACTION_STOP = "com.evim.app.WAKE_STOP";
    private static final String CHANNEL = "wake";
    private static final int NOTE_ID = 1;
    private static final String MODEL_DIR = "vosk-model-small-en-us-0.15";
    private static final int RATE = 16000;
    /** Seçilebilir uyandırma cümleleri (modelin bildiği İngilizce sözcükler; PC'de ses kaydıyla denendi). İlki varsayılan. */
    static final String[] PHRASES = { "hey jarvis", "jarvis", "computer", "controller", "friday", "assistant", "hey controller", "okay controller", "hello controller", "hey computer",
            "hey friday", "hey buddy", "hey assistant", "okay home" };
    private static final int ENERGY_GATE = 250;              // bu ses düzeyinin altı sessizlik sayılır, Vosk'a verilmez (pil tasarrufu); ölçüm yükseltilmiş sesten yapılır
    private static final int WAKE_GAIN = 4;                  // uyandırma dinlerken mikrofon sesi yazılımla bu kadar yükseltilir (normal sesle seslenince de duyulsun)
    private static final long SILENCE_RESET_MS = 900;

    /** Sayfadaki mikrofon düğmesi ya da "açılınca dinle" çalışırken uyandırma dinlemesi mikrofonu bırakır. */
    static volatile boolean paused;
    static volatile boolean running;

    private static volatile WakeService inst;

    /** Zamanlayıcı dolunca (PhoneControl) cevabı sesli duyurur; servis çalışmıyorsa yalnızca bildirim kalır. */
    static void announce(String text) {
        final WakeService s = inst;
        if (s == null || !running) return;
        new Thread(() -> { s.beep(); s.speak(text); }, "announce").start();
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private Thread worker;
    private SpeechRecognizer recognizer;
    private TextToSpeech tts;
    private volatile boolean ttsReady;

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_LISTEN.equals(intent.getAction()) && running) {      // hızlı ayar karosu: uyandırma cümlesi beklemeden dinle
            wakeNow = true;
            return START_NOT_STICKY;
        }
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            getSharedPreferences("evim", MODE_PRIVATE).edit().putBoolean(MainActivity.KEY_WAKE, false).apply();
            stopSelf();
            return START_NOT_STICKY;
        }
        startAsForeground("Hey Controller hazırlanıyor…");
        inst = this;
        if (worker == null || !worker.isAlive()) {
            running = true;
            tts = new TextToSpeech(this, status -> {
                if (status != TextToSpeech.SUCCESS) return;
                int r = tts.setLanguage(new Locale("tr", "TR"));
                ttsReady = r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED;
                VoiceCfg.apply(tts, getSharedPreferences("evim", MODE_PRIVATE));      // ses tarzı ve seçilen ses
            }, VoiceCfg.engine(this));                                                // Google ses motoru yüklüyse onunla, değilse varsayılan
            worker = new Thread(this::loop, "wake");
            worker.start();
        }
        startAlerts();
        WakeWatchReceiver.arm(this);
        WakeWatchReceiver.clearDeaf(this);
        return START_NOT_STICKY;     // sistem öldürürse kendiliğinden yeniden başlamaz (Android 14 arka planda mikrofon servisine izin vermez)
    }

    @Override
    public void onDestroy() {
        if (running && getSharedPreferences("evim", MODE_PRIVATE).getBoolean(MainActivity.KEY_WAKE, false))
            WakeWatchReceiver.notifyDeaf(this, "Dinleme kapandı. Buraya dokununca yeniden açılır.");
        running = false;
        if (inst == this) inst = null;
        if (worker != null) worker.interrupt();
        main.post(this::destroyRecognizer);
        if (tts != null) { tts.stop(); tts.shutdown(); tts = null; }
        super.onDestroy();
    }

    // ---------- sunucudan uyarılar (disk dolu, robot hatası…) ----------

    private Thread alertThread;
    // Pil tanısı (Ayarlar -> Tanı): dinlenen ses süresi, tanıyıcının gerçekten çalıştığı süre ve uyandırma sayısı (servis başlayalı beri)
    static volatile long statListenMs, statDecodeMs, statWakes, statPolls, statSince = System.currentTimeMillis();
    // "Sebepsiz duymama" tanısı: başka uygulamanın mikrofonu susturması, takılı kalan duraklatma ve sessiz hatalar (Ayarlar -> Tanı)
    static volatile long statSilenced, statPauseReleased, statErrors;
    static volatile String lastErr = "";
    private static final java.util.Set<String> DEVICE_ACTS = new java.util.HashSet<>(java.util.Arrays.asList("brightness", "blue", "volume", "media", "screens", "scene", "app", "open", "window", "robot", "xbox", "pc", "phone", "routine", "song"));
    static volatile boolean busy;                          // komut konuşması sürerken sesli uyarı verme

    /**
     * Dakikada bir sunucunun /api/alerts ucunu yoklar: yeni uyarıyı bildirim yapar, gündüz (08-23) sesli de söyler. Aynı yoklama sunucu izleyicisidir:
     * 10 dakika ulaşılamazsa bildirim verir, dönünce haber verir. "Eve gelince otomatik" açıksa ve ev ağı adresi 20 dakikadan uzun süre ulaşılamadıktan
     * sonra yeniden ulaşılırsa "eve geldim" rutinini çalıştırır.
     */
    private void startAlerts() {
        if (alertThread != null && alertThread.isAlive()) return;
        alertThread = new Thread(() -> {
            SharedPreferences p = getSharedPreferences("evim", MODE_PRIVATE);
            long since = p.getLong("alert_last", -1);
            int downPolls = 0, awayPolls = 0;
            boolean downNotified = false;
            while (running) {
                try {
                    if (wifiOnlyOn() && !onWifi()) { sleep(30000); continue; }          // Wi-Fi yok: sunucuya istek atıp pil harcama
                    String body = new JSONObject().put("since", since).toString();
                    String local = p.getString("local", null);
                    Hub.Resp r = local == null ? null : Hub.postTo(local, p, "/api/alerts", body, 8000, 2500);
                    boolean localOk = r != null && r.status == 200;
                    if (!localOk) r = Hub.post(p, "/api/alerts", body, 8000);
                    boolean ok = r != null && r.status == 200;
                    if (ok) {
                        if (downNotified) { PhoneControl.notifyAlert(this, "Sunucuya yeniden ulaşılıyor."); downNotified = false; }
                        downPolls = 0;
                        JSONObject j = new JSONObject(r.body);
                        org.json.JSONArray a = j.optJSONArray("alerts");
                        long last = j.optLong("last", 0);
                        if (a != null) for (int i = 0; i < a.length(); i++) onAlert(a.getJSONObject(i).optString("text"), a.getJSONObject(i).optString("kind"));
                        if (since < 0 || last > since || a != null && a.length() > 0) { since = Math.max(last, 0); p.edit().putLong("alert_last", since).apply(); }
                    } else if (r != null && r.status == 401) {
                        // oturum bitti: sessizce bekle
                    } else {
                        if (++downPolls == 10 && !downNotified) { PhoneControl.notifyAlert(this, "Sunucuya 10 dakikadır ulaşılamıyor. Hub telefonunu, Wi-Fi'yi ve Tailscale'i kontrol et."); downNotified = true; }
                    }
                    String ev = PhoneControl.upcomingEvent(this);                  // takvimde 15 dk içinde başlayan etkinlik
                    if (ev != null) onAlert(ev, "");
                    String lowBat = PhoneControl.lowBattery(this);                 // telefonun kendi pili bitmek üzere
                    if (lowBat != null) onAlert(lowBat, "");
                    if (localOk) {
                        if (awayPolls >= 20 && p.getBoolean("autoarrive", false) && !busy && !paused) arrive(p);
                        awayPolls = 0;
                    } else if (local != null) awayPolls++;
                } catch (Exception ignored) { }
                statPolls++;
                sleep(150000);                                       // uyarılar ve takvim 2,5 dakikada bir (pil)
            }
        }, "alerts");
        alertThread.setDaemon(true);
        alertThread.start();
    }

    /** Eve gelince: sunucuya "eve geldim" der, cevabı okur. */
    private void arrive(SharedPreferences p) {
        busy = true;
        try {
            Reply r = send("eve geldim");
            status(r.text);
            speak(r);
        } finally { busy = false; }
    }

    private void onAlert(String text, String kind) {
        if (text == null || text.isEmpty()) return;
        boolean say = "say".equals(kind);                 // zamanlanmış rutinin cevabı: uyarı değil, doğrudan söylenir
        if (!say) PhoneControl.notifyAlert(this, text);
        int hour = java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY);
        if ((say || (hour >= 8 && hour < 23)) && !busy && !paused) announce(say ? text : "Dikkat. " + text);
    }

    // ---------- bildirim ----------

    private void startAsForeground(String text) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm.getNotificationChannel(CHANNEL) == null)
            nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Hey Controller dinleme", NotificationManager.IMPORTANCE_LOW));
        Notification n = note(text);
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        else startForeground(NOTE_ID, n);
    }

    private Notification note(String text) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, WakeService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("Controller")
                .setContentText(text)
                .setContentIntent(open)
                .addAction(new Notification.Action.Builder(null, "Durdur", stop).build())
                .setOngoing(true)
                .build();
    }

    private void status(String text) {
        getSystemService(NotificationManager.class).notify(NOTE_ID, note(text));
    }

    // ---------- ana döngü (ayrı iş parçacığı) ----------

    private volatile Model voskModel;
    private volatile boolean lastExitSilenced;
    private volatile int silentStreak;

    private boolean inCall() {
        try { int m = ((AudioManager) getSystemService(AUDIO_SERVICE)).getMode(); return m == AudioManager.MODE_IN_CALL || m == AudioManager.MODE_IN_COMMUNICATION || m == AudioManager.MODE_RINGTONE; }
        catch (Exception e) { return false; }
    }
    private volatile boolean interrupted;
    private volatile boolean speakMode;

    // ---------- uyanma kaydı ve kendini ayarlama ----------
    /** Uyandırma kelimesinin en düşük kabul güveni: yanlış uyanma görülürse kendiliğinden yükselir, sakin geçince yavaşça döner. */
    static volatile double wakeConfMin = 0.6;
    private static final double WAKE_CONF_BASE = 0.6;
    static volatile double lastWakeConf = 0;
    static volatile long statFalseWakes;
    private long lastRaiseAt;
    private final java.util.ArrayList<Long> falseTimes = new java.util.ArrayList<>();

    /** Dinleme kaydı (son 200 olay): uyanma, komut ve yanlış uyanma. Ayarlar -> Tanı gösterir. */
    private synchronized void wakeLogAdd(String kind, String text, double conf) {
        try {
            java.io.File f = new java.io.File(getFilesDir(), "wake-log.jsonl");
            String line = new JSONObject().put("t", System.currentTimeMillis()).put("k", kind).put("x", text == null ? "" : text).put("c", Math.round(conf * 100) / 100.0).put("min", wakeConfMin).toString() + "\n";
            try (java.io.FileOutputStream o = new java.io.FileOutputStream(f, true)) { o.write(line.getBytes("UTF-8")); }
            if (f.length() > 40000) {                                    // eskileri buda: son 200 satır
                java.util.List<String> ls = java.nio.file.Files.readAllLines(f.toPath(), java.nio.charset.StandardCharsets.UTF_8);
                ls = ls.subList(Math.max(0, ls.size() - 200), ls.size());
                java.nio.file.Files.write(f.toPath(), (String.join("\n", ls) + "\n").getBytes("UTF-8"));
            }
        } catch (Exception ignored) { }
    }

    static String wakeLogJson(android.content.Context c) {
        org.json.JSONArray a = new org.json.JSONArray();
        try {
            java.util.List<String> ls = java.nio.file.Files.readAllLines(new java.io.File(c.getFilesDir(), "wake-log.jsonl").toPath(), java.nio.charset.StandardCharsets.UTF_8);
            for (int i = Math.max(0, ls.size() - 30); i < ls.size(); i++) try { a.put(new JSONObject(ls.get(i))); } catch (Exception ignored) { }
        } catch (Exception ignored) { }
        return a.toString();
    }

    /** Uyandı ama kimse komut vermedi: sayar; 30 dk içinde 2. kez olursa güven eşiğini yükseltir (en çok 0,9). */
    private void falseWake(String why) {
        statFalseWakes++;
        long now = System.currentTimeMillis();
        wakeLogAdd("false", why, lastWakeConf);
        falseTimes.add(now);
        while (!falseTimes.isEmpty() && now - falseTimes.get(0) > 30 * 60000L) falseTimes.remove(0);
        if (falseTimes.size() >= 2 && wakeConfMin < 0.8) { wakeConfMin = Math.min(0.8, wakeConfMin + 0.1); lastRaiseAt = now; wakeLogAdd("raise", "eşik yükseltildi", wakeConfMin); }
    }

    /** Gerçek bir komut geldi: 2 saat yanlış uyanma yoksa eşik yavaşça normale iner. */
    private void clearFalseWakes() {
        falseTimes.clear();
        if (wakeConfMin > WAKE_CONF_BASE && System.currentTimeMillis() - lastRaiseAt > 2 * 3600000L) { wakeConfMin = Math.max(WAKE_CONF_BASE, wakeConfMin - 0.05); lastRaiseAt = System.currentTimeMillis(); }
    }
    /**
     * Güven eşiği yalnızca gerçek komutla düşüyordu: eşik 0,9'a çıkınca "Jarvis" o puana ulaşamıyor, hiç uyanmıyor, komut gelmiyor, eşik hiç inmiyordu
     * (kendini kilitleyen döngü). Artık yanlış uyanma olmadan 30 dk geçince kendiliğinden 0,05 iner.
     */
    private void decayConf() {
        long now = System.currentTimeMillis();
        while (!falseTimes.isEmpty() && now - falseTimes.get(0) > 30 * 60000L) falseTimes.remove(0);
        if (wakeConfMin > WAKE_CONF_BASE && falseTimes.isEmpty() && now - lastRaiseAt > 30 * 60000L) {
            wakeConfMin = Math.max(WAKE_CONF_BASE, wakeConfMin - 0.05);
            lastRaiseAt = now;
            wakeLogAdd("lower", "eşik düşürüldü", wakeConfMin);
        }
    }
    private volatile float lastConf = -1f;
    private boolean offWifiShown;

    /** Telefon bir Wi-Fi ağına bağlı mı? ("Wi-Fi'dan çıkınca dinlemeyi durdur" ayarı için.) Okunamazsa susturmaz. */
    private boolean onWifi() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return true;
            for (android.net.Network n : cm.getAllNetworks()) {
                android.net.NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                if (nc != null && nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)) return true;
            }
            return false;
        } catch (Exception e) { return true; }
    }

    private boolean wifiOnlyOn() { return getSharedPreferences("evim", MODE_PRIVATE).getBoolean("wifionly", true); }

    private void loop() {
        Model model;
        try {
            LibVosk.setLogLevel(LogLevel.WARNINGS);
            model = new Model(prepareModel().getAbsolutePath());
            voskModel = model;
        } catch (Throwable e) {
            status("Model yüklenemedi, tekrar açmayı dene");
            main.post(this::stopSelf);
            return;
        }
        try {
            long pausedAt = 0;
            while (running) {
              try {
                if (paused) {                              // sayfadaki mikrofon bir şekilde kapanmayıp duraklatmayı açık bırakırsa dinleme sonsuza dek susmasın
                    long pn = System.currentTimeMillis();
                    if (pausedAt == 0) pausedAt = pn;
                    else if (pn - pausedAt > 40000) { paused = false; statPauseReleased++; pausedAt = 0; }
                    sleep(300);
                    continue;
                }
                pausedAt = 0;
                if (getSharedPreferences("evim", MODE_PRIVATE).getBoolean("nightoff", false)) {         // isteğe bağlı: gece dinlemeyi kapat (pil)
                    int hr = java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY);
                    if (hr >= 1 && hr < 7) { status("Gece: dinleme kapalı (07:00'de açılır)"); sleep(60000); continue; }
                }
                if (wifiOnlyOn() && !wakeNow && !onWifi()) {                                           // Wi-Fi'dan çıkınca mikrofonu hiç açma (pil)
                    if (!offWifiShown) { status("Wi-Fi yok: dinleme kapalı (eve gelince açılır)"); offWifiShown = true; }
                    sleep(10000);
                    continue;
                }
                offWifiShown = false;
                String phrase = phrase();
                status("\"" + title(phrase) + "\" diye seslen");
                lastExitSilenced = false;
                boolean woke = listenForWake(model, phrase, new java.util.concurrent.atomic.AtomicBoolean(false));
                if (lastExitSilenced && !inCall() && ++silentStreak == 5)            // ~20 sn mikrofondan hiç ses gelmedi
                    WakeWatchReceiver.notifyDeaf(this, "Mikrofondan ses gelmiyor. Başka bir uygulama mikrofonu kullanıyor olabilir; geçmezse buraya dokunup uygulamayı bir kez aç.");
                boolean manual = wakeNow;
                if (wakeNow) { wakeNow = false; woke = true; }
                if (!woke || !running) continue;
                wakeLogAdd(manual ? "manual" : "wake", phrase, lastWakeConf);
                beep();
                boolean chat = getSharedPreferences("evim", MODE_PRIVATE).getBoolean("chat", true);
                int turns = 0, maxTurns = chat ? 20 : 2, misses = 0, lowConfTries = 0;
                boolean follow;
                do {                                           // sohbet modu: sessizlik, "görüşürüz" ya da 20 tur olana kadar uyandırma cümlesi beklemeden dinler
                    status("Dinliyorum…");
                    busy = true;
                    lastConf = -1f;
                    String text = recognizeCommand(turns > 0);
                    if (text == null || text.isEmpty()) {
                        if (turns == 0) falseWake("komut gelmedi");                      // uyandı ama kimse bir şey demedi: büyük ihtimalle yanlış uyanma
                        status(turns == 0 ? "Duyamadım" : "Sohbet bitti"); if (turns == 0) sleep(800); break;
                    }
                    wakeLogAdd("command", text, lastConf);
                    if (lastConf > 0 && lastConf < 0.3f && ++lowConfTries <= 1) {      // tanıyıcı kendi duyduğundan emin değil: yanlış işlem yapmasın, bir kez tekrar iste
                        speak("Tam duyamadım, tekrar eder misin?");
                        beep();
                        follow = true;
                        continue;
                    }
                    lowConfTries = 0;
                    clearFalseWakes();
                    if (isStopListening(text)) { status("Tamam, dinlemiyorum"); break; }            // yanlış tetiklendi: "sus", "dinleme", "boş ver" -> komut sayılmaz, sunucuya gitmez, uyandırma cümlesine dön
                    status("Anlıyorum: " + text);
                    String pend = PhoneControl.handlePending(this, text);              // "evet" / "hayır" / "hangisi?" cevabı mı
                    Reply r = pend != null ? new Reply(pend, false) : send(text);
                    status(r.text);
                    String perr = PhoneControl.runAll(this, r.phone, false, true);       // fener, ses: hemen
                    speakInterruptible(r);
                    String lerr = PhoneControl.runAll(this, r.phone, true, true);        // ekran kilidi: cevap okunduktan sonra
                    if (perr != null) speak(perr);
                    if (lerr != null) speak(lerr);
                    if (r.end) break;
                    misses = r.ok ? 0 : misses + 1;
                    if (r.device && !r.follow && !interrupted && !PhoneControl.hasPending()) break;      // cihaz komutu verildi, soru sorulmadı: dinlemeyi bırak, uyandırma cümlesine dön
                    if (misses >= 2) break;                      // art arda iki kez anlaşılmadı (TV/gürültü olabilir): sohbeti bitir
                    follow = (chat || r.follow || interrupted || PhoneControl.hasPending()) && running && !paused;
                    if (follow) beep();
                } while (follow && ++turns < maxTurns);
                busy = false;
              } catch (Throwable t) {                         // eskiden burada döngü (ya da bütün uygulama) sessizce ölüyor, Jarvis bir daha hiç duymuyordu
                busy = false;
                statErrors++;
                lastErr = "döngü: " + t;
                sleep(1000);
              }
            }
        } finally {
            closeCachedRecognizer();
            model.close();
        }
    }

    /** Yalnızca tek başına söylenen kısa "dinlemeyi bırak" cümleleri ("sus", "jarvis sus", "dinleme", "boş ver", "sana demedim"); "telefonu sustur" gibi komutlara dokunmaz. */
    static boolean isStopListening(String text) {
        String t = LocalCommands.norm(text);
        return t.split(" ").length <= 4 && t.matches("^(jarvis )?(sus|susun|dinleme|dinlemeyi (birak|kes|durdur|kapat)\\w*|bos ver|bosver|yanlis alarm|yanlislikla|sana demedim|seni cagirmadim|cagirmadim)( jarvis| artik| lutfen)?$");
    }

    /** Seçilen uyandırma cümlesi (izinli listede değilse varsayılan): web ayarından gelen metin kısıtlı tanıma listesine doğrudan girmesin. */
    private String phrase() {
        String p = getSharedPreferences("evim", MODE_PRIVATE).getString(MainActivity.KEY_WAKE_PHRASE, PHRASES[0]);
        for (String ok : PHRASES) if (ok.equals(p)) return p;
        return PHRASES[0];
    }

    private static String title(String phrase) {
        StringBuilder sb = new StringBuilder();
        for (String w : phrase.split(" ")) sb.append(sb.length() > 0 ? " " : "").append(Character.toUpperCase(w.charAt(0))).append(w.substring(1));
        return sb.toString();
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) { }
    }

    /** Modeli ilk çalışmada uygulama klasörüne açar (assets'ten); sonraki açılışlarda hazır olanı kullanır. */
    private File prepareModel() throws Exception {
        File dir = new File(getFilesDir(), MODEL_DIR), ok = new File(dir, ".ok");
        if (ok.exists()) return dir;
        status("Model hazırlanıyor (ilk seferde birkaç saniye)…");
        copyAssets(getAssets(), "vosk-model", dir);
        if (!ok.createNewFile()) throw new IllegalStateException("model işaretlenemedi");
        return dir;
    }

    private static void copyAssets(AssetManager am, String from, File to) throws Exception {
        String[] kids = am.list(from);
        if (kids != null && kids.length > 0) {
            if (!to.isDirectory() && !to.mkdirs()) throw new IllegalStateException("klasör açılamadı");
            for (String k : kids) copyAssets(am, from + "/" + k, new File(to, k));
        } else {
            try (InputStream in = am.open(from); OutputStream out = new FileOutputStream(to)) {
                byte[] b = new byte[64 * 1024];
                for (int n; (n = in.read(b)) > 0; ) out.write(b, 0, n);
            }
        }
    }

    // Uyandırma tanıyıcısı (Vosk, kısıtlı cümle listesi) her dinlemede baştan kurulunca yarım ila 1-2 sn sürüyordu: komuttan hemen sonra
    // "Jarvis" denirse kimse dinlemiyordu. Tek örnek bellekte tutulur ve her dinlemede yalnızca sıfırlanır; aynı anda ikinci istek gelirse geçici örnek kurulur.
    private Recognizer wakeRg;
    private String wakeRgPhrase;
    private Model wakeRgModel;
    private boolean wakeRgBusy;

    private synchronized Recognizer takeRecognizer(Model m, String phrase, String grammar) throws java.io.IOException {
        if (wakeRg != null && !wakeRgBusy && (!phrase.equals(wakeRgPhrase) || wakeRgModel != m)) { try { wakeRg.close(); } catch (Throwable ignored) { } wakeRg = null; }
        if (wakeRg == null) {
            Recognizer r = new Recognizer(m, RATE, grammar);
            r.setWords(true);
            wakeRg = r; wakeRgPhrase = phrase; wakeRgModel = m; wakeRgBusy = true;
            return r;
        }
        if (!wakeRgBusy && phrase.equals(wakeRgPhrase)) { wakeRgBusy = true; wakeRg.reset(); return wakeRg; }
        Recognizer tmp = new Recognizer(m, RATE, grammar);
        tmp.setWords(true);
        return tmp;
    }

    private synchronized void giveBackRecognizer(Recognizer r) {
        if (r == null) return;
        if (r == wakeRg) { wakeRgBusy = false; try { r.reset(); } catch (Throwable ignored) { } }
        else { try { r.close(); } catch (Throwable ignored) { } }
    }

    private synchronized void closeCachedRecognizer() {
        if (wakeRg != null) { try { wakeRg.close(); } catch (Throwable ignored) { } wakeRg = null; wakeRgBusy = false; }
    }

    /** Mikrofonu açıp uyandırma cümlesini bekler. Duyunca true; durdurulur ya da mikrofon alınamazsa false. */
    private boolean listenForWake(Model model, String phrase, java.util.concurrent.atomic.AtomicBoolean abort) {
        int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord rec = null;
        Recognizer rg = null;
        android.media.audiofx.AcousticEchoCanceler aec = null;
        android.media.audiofx.NoiseSuppressor ns = null;
        boolean startMusic = false;
        final boolean fast = speakMode;                       // cevap okunurken araya girme dinlemesi: kendi sesimiz de "müzik" gibi sayılır
        try { startMusic = fast || ((AudioManager) getSystemService(AUDIO_SERVICE)).isMusicActive(); } catch (Exception ignored) { }
        try {
            // Telefon müzik çalarken eko gidericili mikrofon: kendi müziğimizi ayıklayıp "Hey Jarvis"i duyabilmek için (müzik bitince/başlayınca yeniden açılır)
            rec = new AudioRecord(startMusic ? MediaRecorder.AudioSource.VOICE_COMMUNICATION : MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE));
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) { sleep(2000); return false; }
            if (startMusic) {
                try { if (android.media.audiofx.AcousticEchoCanceler.isAvailable()) { aec = android.media.audiofx.AcousticEchoCanceler.create(rec.getAudioSessionId()); if (aec != null) aec.setEnabled(true); } } catch (Throwable ignored) { }
                try { if (android.media.audiofx.NoiseSuppressor.isAvailable()) { ns = android.media.audiofx.NoiseSuppressor.create(rec.getAudioSessionId()); if (ns != null) ns.setEnabled(true); } } catch (Throwable ignored) { }
            }
            // Tek kelimelik cümle her kısa sese "jarvis" diye yakıştırılıyordu: benzer sesli kelimeleri tuzak olarak ekle, onlara denk gelen ses elenir
            String decoys = "hey jarvis".equals(phrase) ? ", \"hey travis\", \"hey harvest\", \"hey marvel\""
                    : "jarvis".equals(phrase) ? ", \"travis\", \"harvest\", \"marvel\""
                    : "computer".equals(phrase) ? ", \"commuter\", \"compute\", \"competitor\""
                    : "controller".equals(phrase) ? ", \"control\", \"patroller\", \"roller\""
                    : "friday".equals(phrase) ? ", \"fry\", \"friend\", \"freddy\""
                    : "assistant".equals(phrase) ? ", \"assist\", \"assistance\", \"resistant\"" : "";
            rg = takeRecognizer(model, phrase, "[\"" + phrase + "\"" + decoys + ", \"[unk]\"]");
            rec.startRecording();
            byte[] buf = new byte[4096], prev = new byte[4096];
            int prevN = 0, dead = 0, loudRun = 0, partialHits = 0, zeroRun = 0;
            long lastVoice = 0, musicChk = 0, musicFeed = 0;
            boolean fed = false, music = false;
            AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
            double floor = 300;                                // ortam gürültüsü tahmini (yükseltilmiş ses birimi)
            while (running && !paused && !abort.get() && !wakeNow) {
                int n = rec.read(buf, 0, buf.length);
                if (n <= 0) {                                 // başka uygulama mikrofonu aldıysa okuma boş döner
                    if (++dead > 15) { sleep(1500); return false; }
                    sleep(40);
                    continue;
                }
                dead = 0;
                boolean allZero = true;                        // Android başka bir uygulama (arama, asistan, kayıt) mikrofonu alınca bunu susturur: hata vermez, yalnızca tam sessizlik gelir
                for (int zi = 0; zi < n; zi++) if (buf[zi] != 0) { allZero = false; break; }
                if (allZero) { if (++zeroRun >= 25) { statSilenced++; lastExitSilenced = true; sleep(300); return false; } }     // ~3 sn tam sessizlik: mikrofonu bırakıp yeniden aç
                else {
                    zeroRun = 0;
                    if (silentStreak > 0) { if (silentStreak >= 5) WakeWatchReceiver.clearDeaf(this); silentStreak = 0; }   // ses geri geldi
                }
                long now = System.currentTimeMillis();
                if (now - musicChk > 1000) {
                    musicChk = now;
                    decayConf();
                    try { music = fast || am.isMusicActive(); } catch (Exception ignored) { music = fast; }
                    if (wifiOnlyOn() && !onWifi()) return false;     // Wi-Fi gitti: mikrofonu bırak, ana döngü bekler
                    if (music != startMusic) return false;           // müzik başladı/bitti: uygun mikrofonla yeniden aç
                }
                amplify(buf, n, music ? (aec != null ? 2 : 1) : WAKE_GAIN);          // müzik çalarken yükseltme yok: müzik tıkanır, Vosk anlamaz
                statListenMs += n * 500L / RATE;               // n bayt = n/2 örnek
                double e = rms(buf, n);
                // Ortam gürültüsü tabanı: hızlı iner, yavaş çıkar. Konuşma, tabanın 2,5 katını (ve en az ENERGY_GATE'i) aşmalı: buzdolabı/TV/fan gibi sürekli
                // gürültü tanıyıcıyı sürekli çalıştırıp pili bitirmesin (eski sabit eşik yükseltilmiş seste neredeyse hep açıktı).
                if (e < floor) floor = 0.9 * floor + 0.1 * e; else floor = Math.min(1500, floor * 1.002);
                floor = Math.max(60, floor);
                loudRun = e >= Math.max(ENERGY_GATE, floor * 2.5) ? loudRun + 1 : 0;
                if (loudRun >= 1 || music) lastVoice = now;   // müzik çalarken eşik devre dışı: ortam sürekli yüksek, ses eşiği sesi ayıramaz
                if (now - lastVoice > SILENCE_RESET_MS) {     // sessizlik: kod çözücüyü sıfırla, işlemciyi yorma
                    if (fed) {
                        if (isWake(rg.getFinalResult(), phrase)) { statWakes++; return true; }
                        rg.reset();
                        fed = false;
                        musicFeed = 0;
                    }
                    System.arraycopy(buf, 0, prev, 0, n);      // bir önceki parçayı sakla: konuşma başlarken ilk parça kaybolmasın
                    prevN = n;
                    continue;
                }
                if (!fed && prevN > 0) { long d1 = System.nanoTime(); rg.acceptWaveForm(prev, prevN); statDecodeMs += (System.nanoTime() - d1) / 1000000L; }
                fed = true;
                // Yalnızca cümle bittikten sonraki kesin sonuca bak ve yalnızca tam "hey controller" olsun: ara sonuçlara ve
                // başka kelimeli cümlelere bakınca ("hey computer", uzun konuşma) yanlış alarm veriyordu (PC'de sesle denendi).
                long d0 = System.nanoTime();
                boolean ended = rg.acceptWaveForm(buf, n);
                boolean hit = ended && isWake(rg.getResult(), phrase);
                if (ended) musicFeed = now;                    // tanıyıcı cümle sonunu kendisi buldu: zorla sonuç alma süresi baştan saysın (kelime ortadan kesilmesin)
                statDecodeMs += (System.nanoTime() - d0) / 1000000L;
                if (hit) { statWakes++; return true; }
                if (music) {
                    // Müzikte konuşma hiç susmaz, Vosk cümle sonu görmez: ara sonuca bak (yine yalnızca tam uyandırma cümlesi kabul) ve 4 sn'de bir kodu çözücüyü sıfırla
                    if (isWakePartial(rg.getPartialResult(), phrase)) { if (++partialHits >= 3) { statWakes++; lastWakeConf = 0.5; return true; } } else partialHits = 0;
                    if (musicFeed == 0) musicFeed = now;
                    if (now - musicFeed > 4000) { if (isWake(rg.getFinalResult(), phrase)) { statWakes++; return true; } rg.reset(); musicFeed = now; }
                } else {
                    // Sürekli ses varken (TV, kalabalık) tanıyıcı cümle sonu görmeyebilir: 6 sn'de bir sonucu zorla al, bakılmadan geçmesin
                    if (musicFeed == 0) musicFeed = now;
                    if (now - musicFeed > 6000) { if (isWake(rg.getFinalResult(), phrase)) { statWakes++; return true; } rg.reset(); musicFeed = now; }
                }
            }
            return false;
        } catch (Throwable e) {
            statErrors++;
            lastErr = String.valueOf(e);
            sleep(2000);
            return false;
        } finally {
            giveBackRecognizer(rg);
            try { if (aec != null) aec.release(); } catch (Throwable ignored) { }
            try { if (ns != null) ns.release(); } catch (Throwable ignored) { }
            if (rec != null) {
                try { rec.stop(); } catch (Exception ignored) { }
                rec.release();
            }
        }
    }

    private static boolean isWakePartial(String json, String phrase) {
        try { return phrase.equals(new JSONObject(json).optString("partial").trim()); } catch (Exception e) { return false; }
    }

    /** Cümle "jarvis" olmalı; kelimenin güven puanı ve süresi de yeterli olmalı (kısa gürültü/başka kelime elenir). */
    private static boolean isWake(String json, String phrase) {
        try {
            JSONObject o = new JSONObject(json);
            org.json.JSONArray w = o.optJSONArray("result");
            if (phrase.equals(o.optString("text").trim())) {
                if (w == null || w.length() == 0) { lastWakeConf = 1; return true; }
                double mn = 1;
                for (int i = 0; i < w.length(); i++) { double cf = w.getJSONObject(i).optDouble("conf", 1); mn = Math.min(mn, cf); if (cf < wakeConfMin) return false; }
                boolean okLen = w.getJSONObject(w.length() - 1).optDouble("end", 1) - w.getJSONObject(0).optDouble("start", 0) >= 0.15;
                if (okLen) lastWakeConf = mn;
                return okLen;
            }
            // Arkada başka sesler varken uyandırma kelimesi tek başına gelmez ("[unk] jarvis [unk]"): eskiden hep reddediliyordu.
            // Böyle durumda kelimeler art arda, çok yüksek güvenle (0,85) ve gerçek bir kelime uzunluğunda (0,25 sn) geçmeli: yanlış uyanma artmasın.
            if (w == null) return false;
            String[] pw = phrase.split(" ");
            for (int i = 0; i + pw.length <= w.length(); i++) {
                boolean m = true;
                for (int k = 0; k < pw.length && m; k++) {
                    JSONObject x = w.getJSONObject(i + k);
                    m = pw[k].equals(x.optString("word")) && x.optDouble("conf", 0) >= 0.85;
                }
                if (m && w.getJSONObject(i + pw.length - 1).optDouble("end", 0) - w.getJSONObject(i).optDouble("start", 0) >= 0.25) return true;
            }
            return false;
        } catch (Exception e) { return false; }
    }

    /** 16 bit örnekleri WAKE_GAIN ile çarpar, taşmayı sınırlar (kısık sesle seslenince Vosk'un da, enerji eşiğinin de duyabilmesi için). */
    private static void amplify(byte[] b, int n, int gain) {
        for (int i = 0; i + 1 < n; i += 2) {
            int v = ((short) ((b[i] & 0xff) | (b[i + 1] << 8))) * gain;
            if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
            b[i] = (byte) v; b[i + 1] = (byte) (v >> 8);
        }
    }

    private static double rms(byte[] b, int n) {
        long sum = 0;
        int samples = n / 2;
        for (int i = 0; i + 1 < n; i += 2) { short s = (short) ((b[i] & 0xff) | (b[i + 1] << 8)); sum += (long) s * s; }
        return samples == 0 ? 0 : Math.sqrt((double) sum / samples);
    }

    private void beep() {
        ToneGenerator t = null;
        try {
            t = new ToneGenerator(AudioManager.STREAM_NOTIFICATION, 80);
            t.startTone(ToneGenerator.TONE_PROP_BEEP, 90);
            sleep(150);
        } catch (Exception ignored) {
        } finally {
            if (t != null) t.release();
        }
    }

    // ---------- komut: Türkçe konuşma tanıma (ana iş parçacığında çalışır, burada beklenir) ----------

    private String recognizeCommand(boolean followUp) {
        final CountDownLatch done = new CountDownLatch(1);
        final String[] out = {null};
        final boolean[] began = {false};
        main.post(() -> {
            destroyRecognizer();
            if (!SpeechRecognizer.isRecognitionAvailable(this)) { done.countDown(); return; }
            recognizer = SpeechRecognizer.createSpeechRecognizer(this);
            recognizer.setRecognitionListener(new RecognitionListener() {
                @Override public void onResults(Bundle r) {
                    ArrayList<String> l = r == null ? null : r.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                    if (l != null && !l.isEmpty()) out[0] = l.get(0);
                    float[] cs = r == null ? null : r.getFloatArray(SpeechRecognizer.CONFIDENCE_SCORES);
                    lastConf = cs != null && cs.length > 0 ? cs[0] : -1f;            // -1: tanıyıcı puan vermedi
                    done.countDown();
                }
                @Override public void onError(int error) { done.countDown(); }
                @Override public void onReadyForSpeech(Bundle p) { }
                @Override public void onBeginningOfSpeech() { began[0] = true; }
                @Override public void onRmsChanged(float v) { }
                @Override public void onBufferReceived(byte[] b) { }
                @Override public void onEndOfSpeech() { }
                @Override public void onPartialResults(Bundle p) { }
                @Override public void onEvent(int t, Bundle p) { }
            });
            Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "tr-TR");
            i.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3);
            i.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1200L);           // sustuktan sonra cümleyi bitmiş say: 0,65 sn düşünürken konuşanı yarıda kesiyordu
            i.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 900L);
            i.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getPackageName());
            recognizer.startListening(i);
        });
        try {
            // Sohbetin devam turlarında 4 sn içinde konuşma başlamazsa bekleme: gereksiz uzun dinlemeyi önler
            if (followUp) { if (!done.await(4, TimeUnit.SECONDS) && !began[0]) out[0] = null; else done.await(12, TimeUnit.SECONDS); }
            else done.await(12, TimeUnit.SECONDS);
        } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        main.post(this::destroyRecognizer);
        return out[0];
    }

    private void destroyRecognizer() {
        if (recognizer == null) return;
        try { recognizer.cancel(); recognizer.destroy(); } catch (Exception ignored) { }
        recognizer = null;
    }

    // ---------- sunucuya gönder, cevabı oku ----------

    /** Sunucunun /api/voice ucuna yollar: önce son çalışan adres (ev Wi-Fi'si ya da Tailscale), olmazsa diğeri. */
    private static final class Reply {
        final String text;
        final boolean follow;               // cevap bir soru: uyandırma cümlesi beklemeden yeniden dinle
        final boolean end;                  // "görüşürüz": sohbet modunu kapat
        String phone;                       // sunucunun telefona yaptırdığı eylemler (JSON dizisi)
        boolean ok = true;                  // sunucu komutu anladı/çalıştırdı mı
        boolean device;                     // cihaz komutuydu (ses, ışık, uygulama, medya...): tek seferlik, sohbet açık kalmasın
        boolean offline;                    // sunucuya ulaşılamadı: telefonun kendi çevrimdışı ayrıştırıcısı anladı (cevap telefonun sesiyle okunur)
        final String[] parts;              // [üslup öneki, asıl cümle]: önek hazırda durur, anında çalar (null: bütün cümle)
        Reply(String text, boolean follow) { this(text, follow, false, null); }
        Reply(String text, boolean follow, boolean end, String[] parts) { this.text = text; this.follow = follow; this.end = end; this.parts = parts; }
    }

    private Reply send(String text) {
        SharedPreferences p = getSharedPreferences("evim", MODE_PRIVATE);
        String token = p.getString(MainActivity.KEY_TOKEN, "");
        if (token.isEmpty()) return new Reply("Giriş yapılmamış. Uygulamayı açıp PIN gir.", false);
        String[] addrs = {p.getString("local", null), p.getString("remote", null)};
        int first = p.getInt("active", 0) == 1 ? 1 : 0;
        for (int k = 0; k < 2; k++) {
            String base = addrs[(first + k) % 2];
            if (base == null) continue;
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(base + "/api/voice").openConnection();
                c.setConnectTimeout(4000);
                c.setReadTimeout(20000);
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.setRequestProperty("Authorization", "Bearer " + token);
                try (OutputStream o = c.getOutputStream()) { o.write(new JSONObject().put("text", text).put("phone", true).toString().getBytes(StandardCharsets.UTF_8)); }
                int code = c.getResponseCode();
                if (code == 401) return new Reply("Oturum bitmiş. Uygulamayı açıp PIN gir.", false);
                if (code != 200) continue;
                try (InputStream in = c.getInputStream()) {
                    java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                    byte[] b = new byte[4096];
                    for (int n; (n = in.read(b)) > 0; ) bo.write(b, 0, n);
                    JSONObject j = new JSONObject(bo.toString("UTF-8"));
                    String reply = j.optString("reply", "Tamam.");
                    org.json.JSONArray pa = j.optJSONArray("parts");
                    String[] parts = pa != null && pa.length() == 2 && !pa.optString(0).isEmpty() && !pa.optString(1).isEmpty() ? new String[]{pa.optString(0), pa.optString(1)} : null;
                    Reply rr = new Reply(reply.isEmpty() ? "Tamam." : reply, j.optBoolean("follow", false), j.optBoolean("end", false), parts);
                    rr.ok = j.optBoolean("ok", true);
                    org.json.JSONArray ia = j.optJSONArray("intents");
                    for (int q = 0; ia != null && q < ia.length(); q++) if (DEVICE_ACTS.contains(ia.optJSONObject(q) == null ? "" : ia.optJSONObject(q).optString("act"))) rr.device = true;
                    org.json.JSONArray ph = j.optJSONArray("phone");
                    if (ph != null && ph.length() > 0) rr.phone = ph.toString();
                    return rr;
                }
            } catch (Exception ignored) { }
        }
        LocalCommands.Result lr = LocalCommands.parse(text);        // çevrimdışı mod: yalnızca telefonun kendi işleri
        if (lr != null) {
            Reply rr = new Reply(lr.reply, false);
            rr.phone = lr.phone;
            rr.offline = true;
            return rr;
        }
        return new Reply("Sunucuya ulaşamadım.", false);
    }

    /** Cevabı Türkçe okur ve bitmesini bekler (sonra dinleme devam eder, kendi sesini duymasın). */
    /**
     * Cevap okunurken "Hey Jarvis" duyulursa konuşmayı keser ve doğrudan dinlemeye geçer. Kendi sesimizi ("Emredersiniz efendim") uyandırma cümlesi sanma
     * riski yok: tanıyıcı yalnızca tam uyandırma cümlesini kabul ediyor. Ayarlardan kapatılabilir (pref "interrupt").
     */
    private void speakInterruptible(Reply r) {
        final Model m = voskModel;
        interrupted = false;
        if (m == null || !getSharedPreferences("evim", MODE_PRIVATE).getBoolean("interrupt", true)) { speak(r); return; }
        interrupted = false;
        final java.util.concurrent.atomic.AtomicBoolean abort = new java.util.concurrent.atomic.AtomicBoolean(false);     // her dinlemenin kendi bayrağı: ana uyandırma dinleyicisini etkilemesin
        final String phrase = phrase();
        Thread w = new Thread(() -> {
            speakMode = true;
            boolean hit;
            try { hit = listenForWake(m, phrase, abort); } finally { speakMode = false; }      // yalnızca "Hey Jarvis" (ara sonuç yeter, eko gidericili mikrofon); düz ses yükselmesi kendi sesimizi duyup konuşmayı kesiyordu
            if (hit && !abort.get()) {
                interrupted = true;
                Speaker.stop();
                try { if (tts != null) tts.stop(); } catch (Exception ignored) { }
            }
        }, "interrupt");
        w.setDaemon(true);
        w.start();
        try { speak(r); } finally {
            abort.set(true);
            try { w.join(1500); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        }
    }

    /**
     * Cevap okunurken kullanıcının konuşmaya başlamasını yakalar (kelime anlamaz, ses yükselmesine bakar). Telefonun kendi sesi mikrofona karışır:
     * eko giderici (VOICE_COMMUNICATION + AcousticEchoCanceler) kullanılır, ilk 0,7 sn kendi sesimizin tabanı ölçülür, yalnızca tabanın belirgin üstündeki
     * ve ~0,3 sn süren ses sayılır. true: konuşma başladı, false: cevap bitti, null: mikrofon açılamadı (eski "Hey Jarvis" yoluna dön).
     */
    private Boolean bargeInByVoice(java.util.concurrent.atomic.AtomicBoolean abort) {
        AudioRecord rec = null;
        android.media.audiofx.AcousticEchoCanceler aec = null;
        android.media.audiofx.NoiseSuppressor ns = null;
        try {
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, RATE, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE));
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) return null;
            try { if (android.media.audiofx.AcousticEchoCanceler.isAvailable()) { aec = android.media.audiofx.AcousticEchoCanceler.create(rec.getAudioSessionId()); if (aec != null) aec.setEnabled(true); } } catch (Throwable ignored) { }
            try { if (android.media.audiofx.NoiseSuppressor.isAvailable()) { ns = android.media.audiofx.NoiseSuppressor.create(rec.getAudioSessionId()); if (ns != null) ns.setEnabled(true); } } catch (Throwable ignored) { }
            rec.startRecording();
            byte[] buf = new byte[RATE / 5];                 // 100 ms
            long start = System.currentTimeMillis();
            double base = 0;
            int loud = 0, dead = 0;
            while (running && !paused && !abort.get()) {
                int n = rec.read(buf, 0, buf.length);
                if (n <= 0) { if (++dead > 15) return null; sleep(40); continue; }
                dead = 0;
                double e = rms(buf, n);
                if (System.currentTimeMillis() - start < 700) { base = Math.max(base, e); continue; }
                if (e > Math.max(800, base * 2.5)) { if (++loud >= 3) return true; }
                else { loud = 0; base = Math.max(base * 0.99, e); }          // kendi sesimizin yükselip alçalmasını izle
            }
            return false;
        } catch (Throwable t) {
            return null;
        } finally {
            try { if (aec != null) aec.release(); } catch (Throwable ignored) { }
            try { if (ns != null) ns.release(); } catch (Throwable ignored) { }
            if (rec != null) {
                try { rec.stop(); } catch (Exception ignored) { }
                rec.release();
            }
        }
    }

    /** Önce hazır üslup önekini anında çalar, asıl cümle sunucuda üretilirken öneki dinletir; bir parça çalmazsa bütün cümleye döner. */
    private void speak(Reply r) {
        if (r.offline) { speakLocal(r.text); return; }
        if (r.parts != null) {
            SharedPreferences p = getSharedPreferences("evim", MODE_PRIVATE);
            Speaker.prefetch(p, r.parts[1]);                              // önek çalarken asıl cümle inmeye başlasın
            if (Speaker.playFromHub(p, r.parts[0])) {
                if (!interrupted && !Speaker.playFromHub(p, r.parts[1]) && !interrupted) speakLocal(r.parts[1]);
                sleep(120);
                return;
            }
        }
        speak(r.text);
    }

    private void speak(String text) {
        // Önce sunucudaki Jarvis sesi (Gemini, Algenib; ayardan açıksa ve kota varsa), olmazsa telefonun kendi sesi.
        if (Speaker.playFromHub(getSharedPreferences("evim", MODE_PRIVATE), text)) { sleep(120); return; }
        speakLocal(text);
    }

    /** Telefonun kendi sesi (sunucu sesi yoksa). */
    private void speakLocal(String text) {
        if (!ttsReady || tts == null) { sleep(400); return; }
        VoiceCfg.apply(tts, getSharedPreferences("evim", MODE_PRIVATE));            // ayar uygulamadan değişmiş olabilir
        final CountDownLatch done = new CountDownLatch(1);
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override public void onStart(String id) { }
            @Override public void onDone(String id) { done.countDown(); }
            @Override public void onError(String id) { done.countDown(); }
            @Override public void onStop(String id, boolean interruptedNow) { done.countDown(); }     // tts.stop() ile kesilince onDone gelmez: beklemeden dinlemeye geç (eskiden 10 sn takılıyordu)
        });
        int old = VoiceCfg.boost(this);                                           // Jarvis sesi ayarlıysa medya sesi kısıkken konuşma boyunca yükselt
        try {
            tts.speak(VoiceCfg.pron(text), TextToSpeech.QUEUE_FLUSH, null, "reply");
            try { done.await(40, TimeUnit.SECONDS); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
            sleep(300);
        } finally { VoiceCfg.restore(this, old); }
    }
}
