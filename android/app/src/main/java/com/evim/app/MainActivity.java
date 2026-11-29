package com.evim.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ComponentName;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.text.InputType;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Controller sunucusunu tam ekran gösteren ince bir WebView kabuğu. Tüm mantık sunucudaki web uygulamasında.
 * İki adres tutar: ev Wi-Fi'si ve Tailscale (uzak). Sonuncu çalışanı önce dener, 8 sn içinde açılmazsa diğerine geçer.
 * Sesli komut: WebView kendi konuşma tanımasını sunmadığı için telefonun SpeechRecognizer'ı (Türkçe) köprüyle sayfaya bağlanır.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "evim";
    private static final String KEY_SERVER = "server";      // eski sürüm: tek adres (geçiş için okunur)
    private static final String KEY_LOCAL = "local";
    private static final String KEY_REMOTE = "remote";
    private static final String KEY_ACTIVE = "active";
    private static final String DEFAULT_LOCAL = "http://192.168.1.100:3000";
    private static final String ACTION_CHANGE_SERVER = "com.evim.app.CHANGE_SERVER";
    private static final String ACTION_VOICE = "com.evim.app.VOICE";
    private static final String KEY_AUTOLISTEN = "autolisten";   // uygulama açılınca dinle (varsayılan açık)
    static final String KEY_WAKE = "wake";                   // arka planda "Hey Controller" dinleme (WakeService)
    static final String KEY_WAKE_PHRASE = "wakephrase";      // seçilen uyandırma cümlesi (WakeService.PHRASES'ten biri)
    static final String KEY_TOKEN = "token";                 // oturum anahtarı: servis sunucuya sayfa olmadan komut yollasın diye
    private static final int REQ_MIC = 7;
    private static final int REQ_WAKE = 8;
    private static final int REQ_SND = 4720;
    private String soundKind = "alarm";
    private static final long LOAD_TIMEOUT_MS = 8000;

    // http yalnızca özel ağ adreslerinde kabul edilir; başka her şey için https gerekir.
    private static final Pattern PRIVATE_HOST = Pattern.compile(
            "^(localhost|10\\.\\d+\\.\\d+\\.\\d+|192\\.168\\.\\d+\\.\\d+|172\\.(1[6-9]|2\\d|3[01])\\.\\d+\\.\\d+"
                    + "|100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d+\\.\\d+|[^.]+\\.local)$");
    private static final Pattern TAILSCALE_HOST = Pattern.compile("^100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d+\\.\\d+$");

    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebView web;
    private final String[] addrs = new String[2];   // [0] ev Wi-Fi, [1] Tailscale / uzak
    private int active;                              // şu an denenen / çalışan adresin sırası
    private String server;                           // addrs[active]
    private int attemptId;                           // eski denemelerin geç gelen olaylarını yok saymak için
    private int tried;                               // bu bağlanma turunda denenen adres sayısı
    private boolean connecting;
    private Runnable timeoutRun;
    private SpeechRecognizer recognizer;
    private boolean pageLoaded;                      // sunucu sayfası yüklü ve betikleri çalışıyor
    private boolean voicePending;                    // açılışta dinleme istendi, sayfa yüklenince başlar
    private boolean listenAfterPermission;           // mikrofon izni sorulurken bekleyen dinleme isteği
    private TextToSpeech localTts;                   // sunucu sesi yokken konuşan telefon sesi (daha derin ve yavaş ayarlı)
    private boolean localTtsReady;

    private SharedPreferences prefs() { return getSharedPreferences(PREFS, MODE_PRIVATE); }

    // ---------- cevabı sesli okuma ----------

    private void initLocalTts() {
        localTts = new TextToSpeech(this, status -> {
            if (status != TextToSpeech.SUCCESS) return;
            int r = localTts.setLanguage(new Locale("tr", "TR"));
            localTtsReady = r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED;
            VoiceCfg.apply(localTts, prefs());       // ses tarzı (Jarvis: derin/yavaş, Friday: normal) ve seçilen ses
            localTts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) { }
                @Override public void onDone(String id) { speakDone(id); }
                @Override public void onError(String id) { speakDone(id); }
            });
            runOnUiThread(() -> callJs("window.onTtsReady&&onTtsReady()"));    // ses listesi artık okunabilir
        }, VoiceCfg.engine(this));                                            // Google ses motoru yüklüyse onunla (daha çok ses), değilse varsayılan
    }

    /** "u12" -> sayfadaki onSpeakDone(12). */
    private volatile int boostOld = -1;

    private void speakDone(String utteranceId) {
        int o = boostOld;
        boostOld = -1;
        VoiceCfg.restore(this, o);
        try { int id = Integer.parseInt(utteranceId.substring(1)); runOnUiThread(() -> callJs("window.onSpeakDone&&onSpeakDone(" + id + ")")); }
        catch (Exception ignored) { }
    }

    private void speakLocal(String text, int id) {
        if (!localTtsReady || localTts == null) { callJs("window.onSpeakDone&&onSpeakDone(" + id + ")"); return; }
        VoiceCfg.apply(localTts, prefs());           // ayar değişmiş olabilir
        if (boostOld < 0) boostOld = VoiceCfg.boost(this);
        localTts.speak(VoiceCfg.pron(text), TextToSpeech.QUEUE_FLUSH, null, "u" + id);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

        int bg = getResources().getColor(R.color.bg, getTheme());   // açık/koyu temaya göre values/values-night
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(bg);
        // Kenardan kenara çizimde durum/gezinme çubukları ve klavye içeriği kapatmasın.
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            v.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets.consumeSystemWindowInsets();
        });

        web = new WebView(this);
        web.setBackgroundColor(bg);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // oturum anahtarı localStorage'da
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportMultipleWindows(false);
        s.setMediaPlaybackRequiresUserGesture(false);   // sunucu sesini sayfa kendisi çalabilsin (kullanıcı dokunuşu şartı olmadan)
        web.addJavascriptInterface(new WebAppInterface(), "EvimApp");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (sameOrigin(u)) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;               // sunucu dışına gitme
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) { onLoaded(url); }

            @Override
            public void onPageFinished(WebView view, String url) {
                onLoaded(url);
                if (url != null && sameOrigin(Uri.parse(url))) {
                    pageLoaded = true;
                    if (voicePending) { voicePending = false; callJs("window.voiceStart&&voiceStart(true)"); }
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && connecting) failed();
            }
        });
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        initLocalTts();
        loadAddresses();
        if (addrs[0] == null && addrs[1] == null) askServer(false);
        else connect(active);
        handleIntent(getIntent(), state == null);   // sistem uygulamayı geri yüklediyse (state != null) kendiliğinden dinlemeye başlama
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent, true);
    }

    /**
     * Uygulama simgesine uzun basınca çıkan kısayollar: "Sunucu adresi" (sayfa ne durumda olursa olsun adresi değiştirir) ve "Sesli komut".
     * Uygulama simgeden ya da "Hey Google, Controller'ı aç" ile açılınca (ACTION_MAIN) da, ayar açıksa, hemen dinlemeye başlar.
     */
    private void handleIntent(Intent intent, boolean fresh) {
        if (intent == null) return;
        String action = intent.getAction();
        if (ACTION_CHANGE_SERVER.equals(action)) {
            intent.setAction(null);
            handler.post(() -> askServer(true));
        } else if (ACTION_VOICE.equals(action)) {
            intent.setAction(null);
            requestVoice();
        } else if (fresh && Intent.ACTION_MAIN.equals(action) && prefs().getBoolean(KEY_AUTOLISTEN, true)) {
            intent.setAction(null);
            requestVoice();
        }
    }

    // ---------- sesli komut ----------

    private void callJs(String js) { web.evaluateJavascript(js, null); }

    /** Sayfa hazırsa hemen, değilse yüklenince sayfadaki voiceStart'ı çalıştırır (giriş yapılmamışsa sayfa kendisi vazgeçer). */
    private void requestVoice() {
        if (pageLoaded) callJs("window.voiceStart&&voiceStart(true)");
        else voicePending = true;
    }

    private void voiceEvent(String type, String text) {
        callJs("window.onVoiceEvent&&onVoiceEvent(" + JSONObject.quote(type) + "," + JSONObject.quote(text == null ? "" : text) + ")");
    }

    private void stopRecognizer() {
        WakeService.paused = false;                 // sayfadaki dinleme bitti: arka plan dinlemesi devam edebilir
        if (recognizer == null) return;
        SpeechRecognizer r = recognizer;
        recognizer = null;                          // eski dinleyicinin geç gelen olayları yok sayılır
        try { r.cancel(); } catch (Exception ignored) { }
        try { r.destroy(); } catch (Exception ignored) { }
    }

    private void startListening() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            listenAfterPermission = true;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return;
        }
        if (!SpeechRecognizer.isRecognitionAvailable(this)) { voiceEvent("error", "other"); return; }
        stopRecognizer();
        WakeService.paused = true;                  // arka plan dinlemesi mikrofonu bıraksın
        final SpeechRecognizer r = SpeechRecognizer.createSpeechRecognizer(this);
        recognizer = r;
        r.setRecognitionListener(new RecognitionListener() {
            private String first(android.os.Bundle b) {
                ArrayList<String> list = b == null ? null : b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                return list == null || list.isEmpty() ? "" : list.get(0);
            }

            @Override public void onPartialResults(android.os.Bundle partial) {
                if (recognizer == r) voiceEvent("partial", first(partial));
            }

            @Override public void onResults(android.os.Bundle results) {
                if (recognizer != r) return;
                voiceEvent("final", first(results));
                handler.post(MainActivity.this::stopRecognizer);
            }

            @Override public void onError(int error) {
                if (recognizer != r) return;
                String code;
                switch (error) {
                    case SpeechRecognizer.ERROR_NO_MATCH: code = "nomatch"; break;
                    case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: code = "timeout"; break;
                    case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: code = "permission"; break;
                    case SpeechRecognizer.ERROR_NETWORK:
                    case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                    case SpeechRecognizer.ERROR_SERVER: code = "network"; break;
                    case SpeechRecognizer.ERROR_AUDIO: code = "audio"; break;
                    case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                    case SpeechRecognizer.ERROR_CLIENT: code = "busy"; break;
                    default: code = "other";
                }
                voiceEvent("error", code);
                handler.post(MainActivity.this::stopRecognizer);
            }

            @Override public void onReadyForSpeech(android.os.Bundle params) { }
            @Override public void onBeginningOfSpeech() { }
            @Override public void onRmsChanged(float rmsdB) { }
            @Override public void onBufferReceived(byte[] buffer) { }
            @Override public void onEndOfSpeech() { }
            @Override public void onEvent(int eventType, android.os.Bundle params) { }
        });
        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "tr-TR");
        i.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        i.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        i.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getPackageName());
        // Arka plan dinlemesi mikrofonu bırakana kadar kısa bekle.
        handler.postDelayed(() -> { if (recognizer == r) r.startListening(i); }, WakeService.running ? 350 : 0);
        handler.postDelayed(() -> { if (recognizer == r) { voiceEvent("error", "timeout"); stopRecognizer(); } }, 25000);      // konuşma servisi hiç cevap vermezse arka plan dinlemesi sonsuza dek duraklamasın
    }

    // ---------- arka planda "Hey Controller" dinleme ----------

    private boolean hasMic() { return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED; }

    /** Servisi başlatır; mikrofon izni yoksa (ask ise) sorar. */
    private void startWake(boolean ask) {
        if (!hasMic()) {
            if (ask) requestPermissions(Build.VERSION.SDK_INT >= 33
                    ? new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS}
                    : new String[]{Manifest.permission.RECORD_AUDIO}, REQ_WAKE);
            return;
        }
        try { startForegroundService(new Intent(this, WakeService.class)); } catch (Exception ignored) { }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_SND && resultCode == RESULT_OK && data != null) {
            android.net.Uri u = data.getParcelableExtra(android.media.RingtoneManager.EXTRA_RINGTONE_PICKED_URI);
            prefs().edit().putString("rem".equals(soundKind) ? "snd_rem" : "snd_alarm", u == null ? "" : u.toString()).apply();
            callJs("window.onSndChange&&onSndChange()");
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_WAKE) {
            if (hasMic()) startWake(false);
            else { prefs().edit().putBoolean(KEY_WAKE, false).apply(); callJs("window.onWakeChange&&onWakeChange()"); }
            return;
        }
        if (requestCode != REQ_MIC) return;
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        boolean wanted = listenAfterPermission;
        listenAfterPermission = false;
        if (granted && wanted) startListening();
        else voiceEvent("error", "permission");
    }

    // ---------- adresler ----------

    private void loadAddresses() {
        SharedPreferences p = prefs();
        addrs[0] = p.getString(KEY_LOCAL, null);
        addrs[1] = p.getString(KEY_REMOTE, null);
        String old = p.getString(KEY_SERVER, null);
        if (addrs[0] == null && addrs[1] == null && old != null) {      // eski tek adresli sürümden geçiş
            Uri u = Uri.parse(old);
            if (u.getHost() != null && TAILSCALE_HOST.matcher(u.getHost()).matches()) { addrs[1] = old; addrs[0] = DEFAULT_LOCAL; }
            else addrs[0] = old;
            saveAddresses();
            p.edit().remove(KEY_SERVER).apply();
        }
        active = p.getInt(KEY_ACTIVE, 0);
        if (active < 0 || active > 1 || addrs[active] == null) active = addrs[0] != null ? 0 : 1;
    }

    private void saveAddresses() {
        SharedPreferences.Editor e = prefs().edit();
        for (int i = 0; i < 2; i++) {
            String key = i == 0 ? KEY_LOCAL : KEY_REMOTE;
            if (addrs[i] == null) e.remove(key); else e.putString(key, addrs[i]);
        }
        e.apply();
    }

    private static int port(Uri u) {
        if (u.getPort() != -1) return u.getPort();
        return "https".equals(u.getScheme()) ? 443 : 80;
    }

    private boolean sameOrigin(Uri u) {
        if (server == null || u.getHost() == null) return false;
        Uri s = Uri.parse(server);
        return s.getScheme().equals(u.getScheme()) && s.getHost().equalsIgnoreCase(u.getHost()) && port(s) == port(u);
    }

    /** Geçerli adresi "şema://sunucu[:port]" biçimine getirir; boşsa "", geçersizse null. */
    private static String normalize(String input) {
        String t = input.trim();
        if (t.isEmpty()) return "";
        if (!t.contains("://")) t = "http://" + t;
        Uri u = Uri.parse(t);
        String scheme = u.getScheme(), host = u.getHost();
        if (host == null || (!"http".equals(scheme) && !"https".equals(scheme))) return null;
        if ("http".equals(scheme) && !PRIVATE_HOST.matcher(host.toLowerCase(Locale.ROOT)).matches()) return null;
        return scheme + "://" + host + (u.getPort() != -1 ? ":" + u.getPort() : "");
    }

    // ---------- bağlanma: son çalışan adres önce, olmazsa diğeri ----------

    private void connect(int first) {
        tried = 0;
        attempt(first);
    }

    private void attempt(int idx) {
        if (addrs[idx] == null) {                       // bu adres tanımlı değil: diğerine bak
            int other = 1 - idx;
            if (addrs[other] == null) { showError(); return; }
            idx = other;
        }
        active = idx;
        server = addrs[idx];
        connecting = true;
        pageLoaded = false;
        final int my = ++attemptId;
        if (timeoutRun != null) handler.removeCallbacks(timeoutRun);
        timeoutRun = () -> { if (my == attemptId && connecting) failed(); };
        handler.postDelayed(timeoutRun, LOAD_TIMEOUT_MS);
        web.loadUrl(server);
    }

    private void failed() {
        if (timeoutRun != null) handler.removeCallbacks(timeoutRun);
        attemptId++;
        web.stopLoading();
        tried++;
        int other = 1 - active;
        if (tried < 2 && addrs[other] != null) attempt(other);
        else { connecting = false; showError(); }
    }

    private void onLoaded(String url) {
        if (!connecting || url == null || !sameOrigin(Uri.parse(url))) return;
        connecting = false;
        attemptId++;
        if (timeoutRun != null) handler.removeCallbacks(timeoutRun);
        prefs().edit().putInt(KEY_ACTIVE, active).apply();      // bir dahaki açılışta önce bunu dene
    }

    // ---------- adres penceresi ----------

    private int dp(int v) { return (int) (v * getResources().getDisplayMetrics().density); }

    private EditText field(String text, String hint) {
        EditText e = new EditText(this);
        e.setSingleLine(true);
        e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        e.setText(text);
        e.setHint(hint);
        return e;
    }

    private TextView label(String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(0xFFB6BDC9);
        t.setTextSize(13);
        t.setPadding(0, dp(12), 0, 0);
        return t;
    }

    private void askServer(boolean cancelable) {
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(dp(20), dp(4), dp(20), 0);
        EditText local = field(addrs[0] != null ? addrs[0] : DEFAULT_LOCAL, DEFAULT_LOCAL);
        EditText remote = field(addrs[1] != null ? addrs[1] : "", "http://100.x.y.z:3000");
        col.addView(label("Ev Wi-Fi adresi (aynı ağdayken)"));
        col.addView(local);
        col.addView(label("Tailscale adresi (evin dışındayken)"));
        col.addView(remote);

        AlertDialog dlg = new AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                .setTitle("Sunucu adresleri")
                .setMessage("İkisini de girebilirsiniz. Uygulama önce son çalışanı dener, açılmazsa diğerine geçer.")
                .setView(col)
                .setCancelable(cancelable)
                .setPositiveButton("Kaydet", null)       // tıklamayı aşağıda bağlıyoruz: hata olunca pencere kapanmasın
                .setNegativeButton(cancelable ? "Vazgeç" : null, null)
                .create();
        dlg.show();
        dlg.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String a = normalize(local.getText().toString());
            String b = normalize(remote.getText().toString());
            if (a == null || b == null) {
                Toast.makeText(this, "Geçersiz adres. Ev ağı dışındaki adresler için https gerekir.", Toast.LENGTH_LONG).show();
                return;
            }
            if (a.isEmpty() && b.isEmpty()) {
                Toast.makeText(this, "En az bir adres girin.", Toast.LENGTH_LONG).show();
                return;
            }
            addrs[0] = a.isEmpty() ? null : a;
            addrs[1] = b.isEmpty() ? null : b;
            saveAddresses();
            dlg.dismiss();
            connect(addrs[0] != null ? 0 : 1);
        });
    }

    private String readAsset(String name) throws java.io.IOException {
        try (java.io.InputStream in = getAssets().open(name); java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toString("UTF-8");
        }
    }

    /** Demo modu: uygulamaya gömülü arayüz, fetch'i sahte verilerle yanıtlayan betikle açılır (assets/demo). Köprü sayfadan gizlenir. */
    private void startDemo() {
        connecting = false;
        attemptId++;
        if (timeoutRun != null) handler.removeCallbacks(timeoutRun);
        pageLoaded = false;
        voicePending = false;
        try {
            String html = readAsset("demo/index.html"), tag = "<script>" + readAsset("demo/mock.js") + "</script>";
            int i = html.indexOf("<head>");
            html = i >= 0 ? html.substring(0, i + 6) + tag + html.substring(i + 6) : tag + html;
            web.loadDataWithBaseURL("https://demo.local/", html, "text/html", "utf-8", null);
        } catch (Exception e) {
            Toast.makeText(this, "Demo açılamadı", Toast.LENGTH_SHORT).show();
        }
    }

    private void showError() {
        pageLoaded = false;
        voicePending = false;
        String html = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
                + "<style>:root{color-scheme:light dark}body{margin:0;padding:40px 24px;background:#E8F5FB;color:#0F172A;font:16px system-ui,sans-serif}"
                + "p{color:#475569;line-height:1.5}button{font:600 16px system-ui;padding:14px 20px;margin:6px 8px 0 0;border-radius:12px;border:1px solid #9FB4C0;background:#fff;color:#0F172A}"
                + "button.p{background:#15803D;border-color:#15803D;color:#fff}"
                + "@media(prefers-color-scheme:dark){body{background:#161618;color:#F4F4F6}p{color:#A8A8B3}button{background:#212125;border-color:#4D4D57;color:#F4F4F6}button.p{background:#22C55E;border-color:#22C55E;color:#0B0B0D}}</style>"
                + "<h2>Sunucuya ulaşılamadı</h2><p>Ev Wi-Fi'sinde misiniz ve sunucu açık mı? Evin dışındaysanız Tailscale bağlı olmalı.</p>"
                + "<p id=s style='word-break:break-all'></p>"
                + "<button class=p onclick='EvimApp.retry()'>Yenile</button><button onclick='EvimApp.changeServer()'>Adresleri değiştir</button>"
                + "<p style='margin-top:26px'>Sunucu kapalıyken uygulamayı göstermek için:</p><button onclick='EvimApp.demo()'>Demo modunda aç</button>"
                + "<script>document.getElementById('s').textContent=EvimApp.servers()</script>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    /** Web sayfasından çağrılabilen küçük köprü (yalnızca yapılandırılan sunucu sayfaları yüklenir). */
    public class WebAppInterface {
        @JavascriptInterface
        public String server() { return server == null ? "" : server; }

        @JavascriptInterface
        public String servers() {
            StringBuilder sb = new StringBuilder();
            if (addrs[0] != null) sb.append("Ev Wi-Fi: ").append(addrs[0]);
            if (addrs[1] != null) sb.append(sb.length() > 0 ? "  ·  " : "").append("Tailscale: ").append(addrs[1]);
            return sb.toString();
        }

        @JavascriptInterface
        public void retry() { runOnUiThread(() -> connect(active)); }

        /** Sunucu kapalıyken arayüzü örnek verilerle gösterir (hiçbir şey cihaza ya da sunucuya gitmez). */
        @JavascriptInterface
        public void demo() { runOnUiThread(MainActivity.this::startDemo); }

        @JavascriptInterface
        public void changeServer() { runOnUiThread(() -> askServer(true)); }

        /** Sesli komut: telefonun Türkçe konuşma tanımasını başlatır; sonuç sayfadaki onVoiceEvent(tür, metin) ile döner. */
        @JavascriptInterface
        public void listen() { runOnUiThread(MainActivity.this::startListening); }

        @JavascriptInterface
        public void stopListening() { runOnUiThread(MainActivity.this::stopRecognizer); }

        @JavascriptInterface
        public boolean getAutoListen() { return prefs().getBoolean(KEY_AUTOLISTEN, true); }

        @JavascriptInterface
        public void setAutoListen(boolean on) { prefs().edit().putBoolean(KEY_AUTOLISTEN, on).apply(); }

        /** Cevabı sesli oku: önce sunucudaki Jarvis sesi, olmazsa telefonun sesi. Bitince sayfada onSpeakDone(id) çağrılır. */
        @JavascriptInterface
        public void speak(String text, int id) {
            final String t = text == null ? "" : text;
            new Thread(() -> {
                if (Speaker.playFromHub(prefs(), t)) runOnUiThread(() -> callJs("window.onSpeakDone&&onSpeakDone(" + id + ")"));
                else runOnUiThread(() -> speakLocal(t, id));
            }, "speak").start();
        }

        /** Telefondaki Türkçe sesler: [{"n":"ad","l":"Ses 1 (internet gerekir)"}, ...]. Ses motoru hazır değilse boş liste (hazır olunca onTtsReady çağrılır). */
        @JavascriptInterface
        public String getTtsVoices() {
            org.json.JSONArray a = new org.json.JSONArray();
            try {
                int i = 0;
                for (android.speech.tts.Voice v : VoiceCfg.turkish(localTts)) {
                    i++;
                    a.put(new JSONObject().put("n", v.getName()).put("l", "Ses " + i + (v.isNetworkConnectionRequired() ? " (internet gerekir)" : "")));
                }
            } catch (Exception ignored) { }
            return a.toString();
        }

        /** Konuşmayı hangi ses motoru yapıyor: "Google" ya da "varsayılan". */
        @JavascriptInterface
        public String getTtsEngine() { return VoiceCfg.engine(MainActivity.this) != null ? "Google" : "varsayılan"; }

        @JavascriptInterface
        public String getTtsVoice() { return prefs().getString(VoiceCfg.KEY_VOICE, ""); }

        @JavascriptInterface
        public void setTtsVoice(String name) { prefs().edit().putString(VoiceCfg.KEY_VOICE, name == null ? "" : name).apply(); }

        @JavascriptInterface
        public String getVoiceStyle() { return VoiceCfg.friday(prefs()) ? "friday" : "jarvis"; }

        @JavascriptInterface
        public void setVoiceStyle(String style) { prefs().edit().putString(VoiceCfg.KEY_STYLE, "friday".equals(style) ? "friday" : "jarvis").apply(); }

        /** Seçili telefon sesini ve tarzı kısa bir cümleyle dinletir (sunucu sesi kullanılmaz). */
        @JavascriptInterface
        public void previewVoice() {
            runOnUiThread(() -> {
                if (!localTtsReady || localTts == null) return;
                VoiceCfg.apply(localTts, prefs());
                localTts.speak("Sesim böyle olacak.", TextToSpeech.QUEUE_FLUSH, null, "u0");
            });
        }

        @JavascriptInterface
        public void stopSpeaking() {
            Speaker.stop();
            runOnUiThread(() -> { if (localTts != null) localTts.stop(); });
        }

        /** Arka planda "Hey Controller" dinleme (WakeService). */
        /** Web arayüzü sunucunun telefon eylemlerini (JSON dizisi) buradan yaptırır. Hata metni ya da boş döner. */
        @JavascriptInterface
        public String phoneDo(String json) {
            String e = PhoneControl.runAll(MainActivity.this, json, false);
            String l = PhoneControl.runAll(MainActivity.this, json, true);
            return e != null ? e : l != null ? l : "";
        }

        /** Alarm denemesi: 3 sn sonra alarmı çaldırır; telefonun bildirim/ses durumunu özetleyen bir yazı döner. */
        /** Uygulamanın kendi sürümü (ör. "1.42"). */
        @JavascriptInterface
        public String getAppVersion() { return ApkUpdater.installedName(MainActivity.this); }

        /** Yeni APK var mı bakar, varsa indirip kurulum ekranını açar. İlerleme yazıları window.apkMsg(metin) ile sayfaya gider. */
        @JavascriptInterface
        public void apkUpdate() {
            new Thread(() -> ApkUpdater.run(MainActivity.this, prefs(), m -> runOnUiThread(() -> web.evaluateJavascript("window.apkMsg&&apkMsg(" + org.json.JSONObject.quote(m) + ")", null)))).start();
        }

        /** Alarm durum raporu (kayıtlar, sistemin sonraki alarmı, pil kısıtları, son olaylar). */
        @JavascriptInterface
        public String alarmReport() { return PhoneControl.report(MainActivity.this); }

        /** Alarm / hatırlatıcı sesini seçtiren sistem penceresini açar (kind: "alarm" ya da "rem"). */
        @JavascriptInterface
        public void pickSound(String kind) {
            soundKind = "rem".equals(kind) ? "rem" : "alarm";
            runOnUiThread(() -> {
                boolean rem = "rem".equals(soundKind);
                Intent i = new Intent(android.media.RingtoneManager.ACTION_RINGTONE_PICKER);
                i.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_TYPE, rem ? android.media.RingtoneManager.TYPE_NOTIFICATION : android.media.RingtoneManager.TYPE_ALARM);
                i.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_TITLE, rem ? "Hatırlatıcı sesi" : "Alarm sesi");
                i.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_SHOW_DEFAULT, true);
                i.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_SHOW_SILENT, false);
                String cur = prefs().getString(rem ? "snd_rem" : "snd_alarm", "");
                if (!cur.isEmpty()) i.putExtra(android.media.RingtoneManager.EXTRA_RINGTONE_EXISTING_URI, android.net.Uri.parse(cur));
                try { startActivityForResult(i, REQ_SND); } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface
        public String getSoundName(String kind) { return PhoneControl.soundName(MainActivity.this, kind); }

        @JavascriptInterface
        public void testSound(String kind) { PhoneControl.testSound(MainActivity.this, kind); }

        @JavascriptInterface
        public String testAlarm() { return PhoneControl.testRing(MainActivity.this); }

        @JavascriptInterface
        public boolean isPhoneAdmin() { return PhoneControl.adminActive(MainActivity.this); }

        /** "Ekranı kapat" için cihaz yöneticisi izin ekranını açar (yalnızca kilitleme yetkisi). */
        @JavascriptInterface
        public void enablePhoneAdmin() {
            runOnUiThread(() -> {
                Intent i = new Intent(android.app.admin.DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                        .putExtra(android.app.admin.DevicePolicyManager.EXTRA_DEVICE_ADMIN, new ComponentName(MainActivity.this, PhoneAdmin.class))
                        .putExtra(android.app.admin.DevicePolicyManager.EXTRA_ADD_EXPLANATION, "Yalnızca telefonun ekranını kapat komutu için ekranı kilitleme izni.");
                startActivity(i);
            });
        }

        @JavascriptInterface
        public boolean hasDndAccess() { return PhoneControl.dndGranted(MainActivity.this); }

        /** "Rahatsız etme" modunu sesle yönetmek için bildirim politikası erişim ekranını açar. */
        @JavascriptInterface
        public void openDndAccess() {
            runOnUiThread(() -> startActivity(new Intent(android.provider.Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS)));
        }

        @JavascriptInterface
        public boolean hasNotifAccess() { return NotifService.enabled(MainActivity.this); }

        /** Bildirimleri sesle okumak ve "cevap ver" demek için bildirim erişimi ekranını açar. */
        @JavascriptInterface
        public void openNotifAccess() {
            runOnUiThread(() -> startActivity(new Intent(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)));
        }

        @JavascriptInterface
        public boolean hasPhonePerms() {
            return checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED
                    && checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
                    && checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED
                    && checkSelfPermission(Manifest.permission.READ_CALL_LOG) == PackageManager.PERMISSION_GRANTED;
        }

        /** "Anneyi ara", "anneme mesaj gönder", "son aramalarım" için rehber, arama, SMS ve arama geçmişi izinleri. */
        @JavascriptInterface
        public void requestPhonePerms() {
            runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.READ_CONTACTS, Manifest.permission.CALL_PHONE, Manifest.permission.SEND_SMS, Manifest.permission.READ_CALL_LOG}, 4712));
        }

        @JavascriptInterface
        public boolean getConfirmCalls() { return prefs().getBoolean("confirmcalls", false); }

        @JavascriptInterface
        public void setConfirmCalls(boolean on) { prefs().edit().putBoolean("confirmcalls", on).apply(); }

        /** Ayarlar ekranı: kayıtlı alarm ve zamanlayıcılar (JSON) ve tek tek silme. */
        @JavascriptInterface
        public String getReminders() { return PhoneControl.listJson(MainActivity.this); }

        @JavascriptInterface
        public boolean cancelReminder(String id) {
            try { return PhoneControl.cancelId(MainActivity.this, Long.parseLong(id)); } catch (Exception e) { return false; }
        }

        @JavascriptInterface
        public boolean getOneVoice() { return Speaker.oneVoice(prefs()); }

        @JavascriptInterface
        public void setOneVoice(boolean on) { prefs().edit().putBoolean("onevoice", on).apply(); }

        @JavascriptInterface
        public boolean getWifiOnly() { return prefs().getBoolean("wifionly", true); }

        @JavascriptInterface
        public void setWifiOnly(boolean on) { prefs().edit().putBoolean("wifionly", on).apply(); }

        @JavascriptInterface
        public boolean getNightOff() { return prefs().getBoolean("nightoff", false); }

        @JavascriptInterface
        public void setNightOff(boolean on) { prefs().edit().putBoolean("nightoff", on).apply(); }

        /** Pil tanısı: {sinceMin, listenMin, decodeSec, decodePct, wakes, polls} */
        @JavascriptInterface
        public String getStats() {
            long listen = WakeService.statListenMs, dec = WakeService.statDecodeMs;
            return "{\"sinceMin\":" + (System.currentTimeMillis() - WakeService.statSince) / 60000 + ",\"listenMin\":" + listen / 60000 + ",\"decodeSec\":" + dec / 1000
                    + ",\"decodePct\":" + (listen > 0 ? Math.round(dec * 100.0 / listen) : 0) + ",\"wakes\":" + WakeService.statWakes + ",\"polls\":" + WakeService.statPolls + ",\"silenced\":" + WakeService.statSilenced + ",\"pauseReleased\":" + WakeService.statPauseReleased
                    + ",\"falseWakes\":" + WakeService.statFalseWakes + ",\"wakeMin\":" + WakeService.wakeConfMin + ",\"errors\":" + WakeService.statErrors + ",\"lastErr\":" + JSONObject.quote(WakeService.lastErr) + "}";
        }

        /** Dinleme kaydı: son 30 olay [{t,k,x,c,min}] (k: wake, manual, command, false, raise). */
        @JavascriptInterface
        public String getWakeLog() { return WakeService.wakeLogJson(MainActivity.this); }

        @JavascriptInterface
        public boolean getAutoArrive() { return prefs().getBoolean("autoarrive", false); }

        @JavascriptInterface
        public void setAutoArrive(boolean on) { prefs().edit().putBoolean("autoarrive", on).apply(); }

        @JavascriptInterface
        public boolean getInterrupt() { return prefs().getBoolean("interrupt", true); }

        @JavascriptInterface
        public void setInterrupt(boolean on) { prefs().edit().putBoolean("interrupt", on).apply(); }

        @JavascriptInterface
        public boolean hasCalendar() { return checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED && checkSelfPermission(Manifest.permission.WRITE_CALENDAR) == PackageManager.PERMISSION_GRANTED; }

        /** Takvim okuma izni ister ("bugün takvimimde ne var" için). */
        @JavascriptInterface
        public void requestCalendar() {
            runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR}, 4711));
        }

        @JavascriptInterface
        public boolean getChat() { return prefs().getBoolean("chat", true); }

        @JavascriptInterface
        public void setChat(boolean on) { prefs().edit().putBoolean("chat", on).apply(); }

        @JavascriptInterface
        public boolean getWake() { return prefs().getBoolean(KEY_WAKE, false); }

        @JavascriptInterface
        public void setWake(boolean on) {
            runOnUiThread(() -> {
                prefs().edit().putBoolean(KEY_WAKE, on).apply();
                if (on) startWake(true); else stopService(new Intent(MainActivity.this, WakeService.class));
            });
        }

        /** Uyandırma cümlesi: seçenekler "hey controller|okay controller|..." biçiminde döner; yalnızca izinli listedekiler kaydedilir. */
        @JavascriptInterface
        public String getWakePhrases() { return String.join("|", WakeService.PHRASES); }

        @JavascriptInterface
        public String getWakePhrase() {
            String p = prefs().getString(KEY_WAKE_PHRASE, WakeService.PHRASES[0]);
            for (String ok : WakeService.PHRASES) if (ok.equals(p)) return p;
            return WakeService.PHRASES[0];
        }

        @JavascriptInterface
        public void setWakePhrase(String phrase) {
            for (String ok : WakeService.PHRASES) if (ok.equals(phrase)) { prefs().edit().putString(KEY_WAKE_PHRASE, phrase).apply(); return; }
        }

        /** Sayfa girişte oturum anahtarını verir; servis sunucuya komutu sayfa açık olmadan göndersin diye saklanır. */
        @JavascriptInterface
        public void setToken(String token) { prefs().edit().putString(KEY_TOKEN, token == null ? "" : token).apply(); }

        /** Sayfa açıkken bağlantı koptuysa (ör. Tailscale kapandı) diğer adresi dene. */
        @JavascriptInterface
        public void failover() {
            runOnUiThread(() -> {
                int other = 1 - active;
                if (connecting || addrs[other] == null) return;
                tried = 1;                       // dönüşte tekrar geri atlamasın: bu turda bir deneme yapıldı sayılır
                attempt(other);
            });
        }
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        // İzin penceresi açılırken de onPause gelir; o sırada bekleyen dinlemeyi iptal etme.
        if (!listenAfterPermission && pageLoaded) { stopRecognizer(); callJs("window.voiceClose&&voiceClose()"); }
        web.onPause();
    }

    @Override
    protected void onStop() {
        super.onStop();
        web.pauseTimers();            // uygulama görünmüyorken sayfa zamanlayıcıları (2 sn'lik yoklama) çalışmasın: servis süreci canlı tuttuğu için pili yerdi
    }

    @Override
    protected void onStart() {
        super.onStart();
        web.resumeTimers();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        if (prefs().getBoolean(KEY_WAKE, false) && !WakeService.running) startWake(false);   // telefon yeniden başladıysa dinleme uygulama açılınca döner
        askBatteryExemption();
    }

    /** Dinleme açıkken ve uygulama pil kısıtlamasındaysa, Android'in kendi izin penceresini yalnızca bir kez gösterir (servis arka planda öldürülmesin). */
    private void askBatteryExemption() {
        try {
            if (!prefs().getBoolean(KEY_WAKE, false) || prefs().getBoolean("batt_asked", false)) return;
            android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
            if (pm == null || pm.isIgnoringBatteryOptimizations(getPackageName())) return;
            prefs().edit().putBoolean("batt_asked", true).apply();
            startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, android.net.Uri.parse("package:" + getPackageName())));
        } catch (Exception ignored) { }
    }

    @Override
    protected void onDestroy() {
        stopRecognizer();
        if (localTts != null) { localTts.stop(); localTts.shutdown(); localTts = null; }
        handler.removeCallbacksAndMessages(null);
        web.destroy();
        super.onDestroy();
    }
}
