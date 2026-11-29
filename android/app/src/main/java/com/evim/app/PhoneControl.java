package com.evim.app;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.net.Uri;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.RingtoneManager;
import android.os.BatteryManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Calendar;

/**
 * Sunucunun "phone" eylemlerini bu telefonda yapar: ekran kilidi, el feneri, ses, rahatsız etme, pil, alarm ve zamanlayıcı.
 * Yalnızca bu sabit liste çalışır. Alarm ve zamanlayıcılar sistemin AlarmManager.setAlarmClock'una kurulur (uygulama kapalıyken ve
 * Doze'da da tam zamanında çalar, ek izin istemez) ve telefon yeniden başlayınca BootReceiver tarafından yeniden kurulur.
 */
final class PhoneControl {
    private PhoneControl() { }

    private static final String KEY_REM = "reminders";
    private static final String ALARM_CHANNEL = "alarm2";      // sessiz kanal (ses startSound ile çalınır); eski "alarm" kanalı kullanılmaz
    private static final int MAX_ITEMS = 12;

    static boolean adminActive(Context c) {
        DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
        return dpm != null && dpm.isAdminActive(new ComponentName(c, PhoneAdmin.class));
    }

    static boolean dndGranted(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        return nm != null && nm.isNotificationPolicyAccessGranted();
    }

    /**
     * JSON dizisindeki eylemleri çalıştırır. lockPhase: yalnızca ekran kilidi (cevap okunduktan sonra) ya da diğerleri.
     * Dönüş: sesli söylenecek metin (hata ya da bilgi) ya da null.
     */
    static String runAll(Context c, String json, boolean lockPhase) { return runAll(c, json, lockPhase, false); }

    /** voice: ses akışı (arka planda onaylı arama/SMS); false: uygulama ekranı açık (çevirici/mesaj ekranı açılır, kullanıcı dokunur). */
    static String runAll(Context c, String json, boolean lockPhase, boolean voice) {
        if (json == null) return null;
        StringBuilder say = new StringBuilder();
        try {
            JSONArray a = new JSONArray(json);
            for (int i = 0; i < a.length() && i < 5; i++) {
                JSONObject o = a.getJSONObject(i);
                String cmd = o.optString("cmd");
                if (cmd.equals("screen_off") != lockPhase) continue;
                String m = run(c.getApplicationContext(), cmd, o, voice);
                if (m != null) say.append(say.length() > 0 ? " " : "").append(m);
            }
        } catch (Exception ignored) { }
        return say.length() > 0 ? say.toString() : null;
    }

    // ---------- arama, mesaj, arama geçmişi (onay akışı) ----------

    private static final class Pending {
        final String type, cmd, name, number, text;
        final java.util.List<Contacts.Match> opts;
        final long until = System.currentTimeMillis() + 40000;
        Pending(String type, String cmd, String name, String number, String text, java.util.List<Contacts.Match> opts) {
            this.type = type; this.cmd = cmd; this.name = name; this.number = number; this.text = text; this.opts = opts;
        }
    }
    private static volatile Pending pending;

    static boolean hasPending() { Pending p = pending; return p != null && p.until > System.currentTimeMillis(); }

    private static boolean granted(Context c, String perm) { return c.checkSelfPermission(perm) == android.content.pm.PackageManager.PERMISSION_GRANTED; }

    private static boolean emergency(String number) {
        String d = number.replaceAll("[^0-9]", "");
        return d.matches("^(112|110|155|156|177|180|10\\d|11\\d)$");
    }

    /** Kişi ve (SMS ise) metinle arama/mesaj başlatır: bulur, gerekirse "hangisi?" ya da "onaylıyor musun?" diye sorar. Söylenecek metni döndürür. */
    private static String startContactAction(Context c, String cmd, String name, String text, boolean voice) {
        if (!granted(c, android.Manifest.permission.READ_CONTACTS)) return "Kişilere bakmak için uygulamanın Ayarlar bölümünden arama ve mesaj izinlerini ver.";
        java.util.List<Contacts.Match> ms = Contacts.find(c, name);
        if (ms.isEmpty()) return "Rehberde " + name + " adında kimseyi bulamadım.";
        if (ms.size() > 1) {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < ms.size() && i < 4; i++) sb.append(i > 0 ? ", " : "").append(ms.get(i).name);
            if (!voice) return "Birden fazla eşleşme var: " + sb + ". Tam adını söyle.";
            pending = new Pending("choose", cmd, name, null, text, ms);
            return "Birden fazla eşleşme var: " + sb + ". Hangisi?";
        }
        return confirmAction(c, cmd, ms.get(0), text, voice);
    }

    private static String confirmAction(Context c, String cmd, Contacts.Match m, String text, boolean voice) {
        if (emergency(m.number)) return "Acil numaraları sesle aramıyorum, lütfen kendin ara.";
        if (cmd.equals("wa")) return whatsapp(c, m, text);
        boolean sms = cmd.equals("sms");
        if (sms && (text == null || text.trim().isEmpty())) {
            if (!voice) return openComposer(c, m, "");
            pending = new Pending("sms_body", cmd, m.name, m.number, "", null);
            return m.name + " için ne yazayım?";
        }
        if (!voice) return sms ? openComposer(c, m, text) : openDialer(c, m);
        if (!c.getSharedPreferences("evim", Context.MODE_PRIVATE).getBoolean("confirmcalls", false))      // onay kapalı (varsayılan): doğrudan ara/gönder
            return sms ? doSms(c, m.name, m.number, text) : doCall(c, m.name, m.number);
        pending = new Pending(sms ? "confirm_sms" : "confirm_call", cmd, m.name, m.number, text, null);
        return sms ? m.name + " kişisine şu mesaj gönderilecek: " + text + ". Onaylıyor musun?" : m.name + " aranacak. Onaylıyor musun?";
    }

    /** WhatsApp: o kişiden açık bir sohbet bildirimi varsa doğrudan yanıtlar, yoksa sohbeti yazılı mesajla açar (göndere dokunmak gerekir). */
    private static String whatsapp(Context c, Contacts.Match m, String text) {
        text = text == null ? "" : text.trim();
        if (!text.isEmpty()) {
            String r = NotifService.replyTo(c, m.name, text);
            if (r != null) return r;
        }
        String d = m.number.replaceAll("[^0-9]", "");
        if (d.startsWith("00")) d = d.substring(2);
        else if (d.length() == 11 && d.startsWith("0")) d = "90" + d.substring(1);
        else if (d.length() == 10) d = "90" + d;
        Uri u = Uri.parse("https://wa.me/" + d + (text.isEmpty() ? "" : "?text=" + Uri.encode(text)));
        try {
            c.startActivity(new Intent(Intent.ACTION_VIEW, u).setPackage("com.whatsapp").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            return m.name + " için WhatsApp sohbeti açıldı" + (text.isEmpty() ? "." : ", göndere dokun.");
        } catch (Exception e) { return "WhatsApp'ı açamadım."; }
    }

    private static String openDialer(Context c, Contacts.Match m) {
        try {
            c.startActivity(new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + m.number)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            return m.name + " için çevirici açıldı, arama tuşuna dokun.";
        } catch (Exception e) { return "Çeviriciyi açamadım."; }
    }

    private static String openComposer(Context c, Contacts.Match m, String text) {
        try {
            c.startActivity(new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + m.number)).putExtra("sms_body", text).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            return m.name + " için mesaj ekranı açıldı, göndere dokun.";
        } catch (Exception e) { return "Mesaj ekranını açamadım."; }
    }

    private static String doCall(Context c, String name, String number) {
        if (emergency(number)) return "Acil numaraları sesle aramıyorum, lütfen kendin ara.";
        if (!granted(c, android.Manifest.permission.CALL_PHONE)) return "Aramak için uygulamanın Ayarlar bölümünden arama ve mesaj izinlerini ver.";
        try {
            android.telecom.TelecomManager tm = (android.telecom.TelecomManager) c.getSystemService(Context.TELECOM_SERVICE);
            tm.placeCall(Uri.fromParts("tel", number, null), new android.os.Bundle());
            return name + " aranıyor.";
        } catch (Exception e) { return "Aramayı başlatamadım."; }
    }

    private static String doSms(Context c, String name, String number, String text) {
        if (emergency(number)) return "Acil numaralara mesaj göndermiyorum.";
        if (!granted(c, android.Manifest.permission.SEND_SMS)) return "Mesaj göndermek için uygulamanın Ayarlar bölümünden arama ve mesaj izinlerini ver.";
        try {
            android.telephony.SmsManager sm = android.os.Build.VERSION.SDK_INT >= 31 ? c.getSystemService(android.telephony.SmsManager.class) : android.telephony.SmsManager.getDefault();
            sm.sendMultipartTextMessage(number, null, sm.divideMessage(text), null, null);
            return "Mesaj " + name + " kişisine gönderildi.";
        } catch (Exception e) { return "Mesajı gönderemedim."; }
    }

    /** Bekleyen onay/seçim varsa söylenen cümleyi işler. Söylenecek metin döner; bekleyenle ilgisizse (başka komut) null: normal akış sürer. */
    static String handlePending(Context c, String utter) {
        Pending p = pending;
        if (p == null) return null;
        pending = null;
        if (p.until <= System.currentTimeMillis()) return null;
        String t = LocalCommands.norm(utter == null ? "" : utter);
        boolean yes = t.matches("^(evet|tamam|olur|ara|arayalim|gonder|gonderebilirsin|onayla|dogru|aynen)\\b.*");
        boolean no = t.matches("^(hayir|vazgec|iptal|bos ver|yok|dur|istemiyorum)\\b.*");
        switch (p.type) {
            case "confirm_call": return yes ? doCall(c, p.name, p.number) : no ? "Vazgeçtim." : null;
            case "confirm_sms": return yes ? doSms(c, p.name, p.number, p.text) : no ? "Vazgeçtim." : null;
            case "sms_body": {
                if (no) return "Vazgeçtim.";
                String body = utter.replaceAll("[^\\p{L}\\p{N} .,!?:'-]", " ").replaceAll("\\s+", " ").trim();
                if (body.isEmpty()) return "Anlayamadım, vazgeçtim.";
                pending = new Pending("confirm_sms", "sms", p.name, p.number, body, null);
                return p.name + " kişisine şu mesaj gönderilecek: " + body + ". Onaylıyor musun?";
            }
            case "choose": {
                if (no) return "Vazgeçtim.";
                Contacts.Match pick = null;
                int top = 0, ties = 0;
                for (Contacts.Match m : p.opts) {
                    int sc = LocalCommands.matchLoose(t, m.name);
                    if (sc > top) { top = sc; pick = m; ties = 1; } else if (sc == top && sc > 0) ties++;
                }
                if (pick == null || ties != 1) return "Hangisi olduğunu anlayamadım, vazgeçtim.";
                return confirmAction(c, p.cmd, pick, p.text, true);
            }
            default: return null;
        }
    }

    private static String callLog(Context c) {
        if (!granted(c, android.Manifest.permission.READ_CALL_LOG)) return "Arama geçmişi için uygulamanın Ayarlar bölümünden arama ve mesaj izinlerini ver.";
        StringBuilder sb = new StringBuilder();
        int n = 0;
        Calendar now = Calendar.getInstance();
        try (android.database.Cursor cur = c.getContentResolver().query(android.provider.CallLog.Calls.CONTENT_URI,
                new String[]{android.provider.CallLog.Calls.CACHED_NAME, android.provider.CallLog.Calls.TYPE, android.provider.CallLog.Calls.DATE},
                null, null, android.provider.CallLog.Calls.DATE + " DESC LIMIT 5")) {
            while (cur != null && cur.moveToNext()) {
                String who = cur.getString(0) == null || cur.getString(0).isEmpty() ? "kayıtlı olmayan numara" : cur.getString(0);
                int type = cur.getInt(1);
                String kind = type == 3 ? "cevapsız" : type == 2 ? "giden" : type == 5 ? "reddedilen" : "gelen";
                Calendar d = Calendar.getInstance();
                d.setTimeInMillis(cur.getLong(2));
                int dd = now.get(Calendar.DAY_OF_YEAR) - d.get(Calendar.DAY_OF_YEAR);
                String when = (dd == 0 ? "" : dd == 1 ? "dün " : d.get(Calendar.DAY_OF_MONTH) + "." + (d.get(Calendar.MONTH) + 1) + " ") + "saat " + d.get(Calendar.HOUR_OF_DAY) + (d.get(Calendar.MINUTE) == 0 ? "" : " " + d.get(Calendar.MINUTE));
                sb.append(n++ > 0 ? ". " : "").append(who).append(", ").append(kind).append(", ").append(when);
            }
        } catch (Exception e) { return "Arama geçmişini okuyamadım."; }
        return n == 0 ? "Arama geçmişi boş." : "Son aramalar: " + sb + ".";
    }

    private static long lowBatAt;

    /** Pil yüzde 15'in altında ve şarjda değilse uyarı metni (3 saatte bir); yoksa null. Şarj olunca ya da yüzde 25'i geçince sayaç sıfırlanır. */
    static String lowBattery(Context c) {
        try {
            Intent b = c.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (b == null) return null;
            int lv = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1), sc = b.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
            if (lv < 0 || sc <= 0) return null;
            int pct = Math.round(lv * 100f / sc), st = b.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            boolean charging = st == BatteryManager.BATTERY_STATUS_CHARGING || st == BatteryManager.BATTERY_STATUS_FULL || b.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0;
            if (charging || pct > 25) { lowBatAt = 0; return null; }
            if (pct > 15) return null;
            long now = System.currentTimeMillis();
            if (now - lowBatAt < 3 * 3600_000L) return null;
            lowBatAt = now;
            return "Telefonun şarjı yüzde " + pct + ", şarja takmayı unutma.";
        } catch (Exception e) { return null; }
    }

    private static String run(Context c, String cmd, JSONObject o, boolean voice) {
        try {
            switch (cmd) {
                case "screen_off": {
                    DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
                    if (dpm == null || !adminActive(c)) return "Ekranı kapatmak için uygulamanın Ayarlar bölümünden telefon kontrolüne izin ver.";
                    dpm.lockNow();
                    return null;
                }
                case "torch_on":
                case "torch_off": {
                    CameraManager cm = (CameraManager) c.getSystemService(Context.CAMERA_SERVICE);
                    for (String id : cm.getCameraIdList()) {
                        Boolean flash = cm.getCameraCharacteristics(id).get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
                        if (flash != null && flash) { cm.setTorchMode(id, cmd.equals("torch_on")); return null; }
                    }
                    return "Bu telefonda el feneri bulamadım.";
                }
                case "media_next":
                case "media_prev":
                case "media_playpause": {                 // telefonda çalan uygulamaya (Spotify, YouTube Music...) medya tuşu gönder
                    AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
                    int key = cmd.equals("media_next") ? android.view.KeyEvent.KEYCODE_MEDIA_NEXT
                            : cmd.equals("media_prev") ? android.view.KeyEvent.KEYCODE_MEDIA_PREVIOUS : android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE;
                    am.dispatchMediaKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, key));
                    am.dispatchMediaKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, key));
                    return null;
                }
                case "play_search": {                      // "tarkan çal": müzik uygulamasına şarkıyı aratır (Spotify, YouTube Music...); uygulama yoksa YouTube araması açılır
                    String q = o.optString("q", "").trim();
                    if (q.isEmpty()) return "Ne çalacağımı anlayamadım.";
                    try {
                        c.startActivity(new Intent(android.provider.MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH)
                                .putExtra(android.app.SearchManager.QUERY, q)
                                .putExtra(android.provider.MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    } catch (Exception e) {
                        c.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://www.youtube.com/results?search_query=" + Uri.encode(q))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    }
                    return null;                                         // cevabı sunucu söyler ("... çalıyor.")
                }
                case "vol_up":
                case "vol_down": {
                    AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
                    int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
                    int step = Math.max(1, Math.round(max * 0.15f));
                    int v = am.getStreamVolume(AudioManager.STREAM_MUSIC) + (cmd.equals("vol_up") ? step : -step);
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, Math.max(0, Math.min(max, v)), 0);
                    return null;
                }
                case "vol_set": {
                    AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
                    int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
                    int level = o.optInt("level", 50);
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, Math.max(0, Math.min(max, Math.round(max * level / 100f))), 0);
                    return null;
                }
                case "dnd_on":
                case "dnd_off": {
                    if (!dndGranted(c)) return "Rahatsız etme modunu kullanmak için uygulamanın Ayarlar bölümünden izin ver.";
                    NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
                    nm.setInterruptionFilter(cmd.equals("dnd_on") ? NotificationManager.INTERRUPTION_FILTER_PRIORITY : NotificationManager.INTERRUPTION_FILTER_ALL);   // öncelikli: alarmlar yine çalar
                    return null;
                }
                case "calendar_today":
                case "calendar_tomorrow": {
                    if (c.checkSelfPermission(android.Manifest.permission.READ_CALENDAR) != android.content.pm.PackageManager.PERMISSION_GRANTED)
                        return "Takvimi okumak için uygulamanın Ayarlar bölümünden takvim izni ver.";
                    boolean tomorrow = cmd.equals("calendar_tomorrow");
                    Calendar a = Calendar.getInstance();
                    if (tomorrow) a.add(Calendar.DAY_OF_YEAR, 1);
                    a.set(Calendar.HOUR_OF_DAY, 0); a.set(Calendar.MINUTE, 0); a.set(Calendar.SECOND, 0); a.set(Calendar.MILLISECOND, 0);
                    long start = a.getTimeInMillis(), end = start + 86400000L;
                    android.net.Uri.Builder ub = android.provider.CalendarContract.Instances.CONTENT_URI.buildUpon();
                    android.content.ContentUris.appendId(ub, start);
                    android.content.ContentUris.appendId(ub, end);
                    StringBuilder sb = new StringBuilder();
                    int n = 0;
                    try (android.database.Cursor cur = c.getContentResolver().query(ub.build(),
                            new String[]{android.provider.CalendarContract.Instances.TITLE, android.provider.CalendarContract.Instances.BEGIN, android.provider.CalendarContract.Instances.ALL_DAY},
                            null, null, android.provider.CalendarContract.Instances.BEGIN + " ASC")) {
                        while (cur != null && cur.moveToNext()) {
                            if (++n > 5) continue;
                            String title = cur.getString(0) == null ? "adsız etkinlik" : cur.getString(0);
                            Calendar b = Calendar.getInstance();
                            b.setTimeInMillis(cur.getLong(1));
                            String when = cur.getInt(2) == 1 ? "tüm gün" : "saat " + b.get(Calendar.HOUR_OF_DAY) + (b.get(Calendar.MINUTE) == 0 ? "" : " " + b.get(Calendar.MINUTE));
                            sb.append(sb.length() > 0 ? ". " : "").append(when).append(" ").append(title);
                        }
                    }
                    String day = tomorrow ? "Yarın" : "Bugün";
                    return n == 0 ? day + " takvimde etkinlik yok." : day + " " + n + " etkinlik var. " + sb + (n > 5 ? ". Diğerleri için takvime bak." : ".");
                }
                case "calendar_add": {
                    if (!granted(c, android.Manifest.permission.WRITE_CALENDAR)) return "Takvime eklemek için uygulamanın Ayarlar bölümünden takvim iznini ver.";
                    Calendar cal = Calendar.getInstance();
                    long now = cal.getTimeInMillis();
                    if (o.optString("day", "").equals("tomorrow")) cal.add(Calendar.DAY_OF_YEAR, 1);
                    cal.set(Calendar.HOUR_OF_DAY, o.optInt("hour", 9));
                    cal.set(Calendar.MINUTE, o.optInt("min", 0));
                    cal.set(Calendar.SECOND, 0);
                    cal.set(Calendar.MILLISECOND, 0);
                    if (cal.getTimeInMillis() <= now) cal.add(Calendar.DAY_OF_YEAR, 1);
                    long calId = writableCalendarId(c);
                    if (calId < 0) return "Yazılabilir bir takvim bulamadım.";
                    String title = o.optString("title", "Etkinlik");
                    android.content.ContentValues v = new android.content.ContentValues();
                    v.put(android.provider.CalendarContract.Events.CALENDAR_ID, calId);
                    v.put(android.provider.CalendarContract.Events.TITLE, title);
                    v.put(android.provider.CalendarContract.Events.DTSTART, cal.getTimeInMillis());
                    v.put(android.provider.CalendarContract.Events.DTEND, cal.getTimeInMillis() + 3600000L);
                    v.put(android.provider.CalendarContract.Events.EVENT_TIMEZONE, java.util.TimeZone.getDefault().getID());
                    Uri u = c.getContentResolver().insert(android.provider.CalendarContract.Events.CONTENT_URI, v);
                    return u == null ? "Etkinliği ekleyemedim." : describe(cal) + " " + title + " takvime eklendi.";
                }
                case "call":
                case "wa":
                case "sms":
                    return startContactAction(c, cmd, o.optString("name"), o.optString("text", ""), voice);
                case "calllog":
                    return callLog(c);
                case "notif_read":
                    return NotifService.readOut(c, o.optBoolean("msgs", false));
                case "notif_reply":
                    return NotifService.reply(c, o.optString("text", ""));
                case "voice_up":
                case "voice_down":
                case "voice_set":
                    VoiceCfg.change(c, cmd, o.optInt("level", 70));
                    return null;                                       // cevabı sunucu söyler ("Sesimi yükselttim."), yeni seviyeyle
                case "find_phone": {                                  // telefonu bul: alarm sesini sonuna kadar açıp çalar (Kapat'a kadar, en çok 60 sn)
                    AudioManager fam = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
                    if (fam != null) fam.setStreamVolume(AudioManager.STREAM_ALARM, fam.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0);
                    ring(c, new JSONObject().put("id", 7L).put("type", "alarm").put("label", ""), false);
                    return null;
                }
                case "stopwatch_start":
                    prefs(c).edit().putLong("sw_start", System.currentTimeMillis()).apply();
                    return "Kronometre başladı.";
                case "stopwatch_read":
                case "stopwatch_stop": {
                    long st = prefs(c).getLong("sw_start", 0);
                    if (st == 0) return "Kronometre çalışmıyor.";
                    long sec = (System.currentTimeMillis() - st) / 1000;
                    if (cmd.equals("stopwatch_stop")) prefs(c).edit().remove("sw_start").apply();
                    return (cmd.equals("stopwatch_stop") ? "Kronometre durdu: " : "Şu an ") + elapsedWords(sec) + ".";
                }
                case "now_playing": {
                    try {
                        android.media.session.MediaSessionManager msm = (android.media.session.MediaSessionManager) c.getSystemService(Context.MEDIA_SESSION_SERVICE);
                        java.util.List<android.media.session.MediaController> cl = msm.getActiveSessions(new ComponentName(c, NotifService.class));
                        for (android.media.session.MediaController mc : cl) {
                            android.media.MediaMetadata md = mc.getMetadata();
                            if (md == null) continue;
                            String title = md.getString(android.media.MediaMetadata.METADATA_KEY_TITLE), artist = md.getString(android.media.MediaMetadata.METADATA_KEY_ARTIST);
                            if (title != null && !title.isEmpty()) return artist != null && !artist.isEmpty() ? title + ", " + artist + "." : title + ".";
                        }
                        return "Şu an çalan bir şey yok.";
                    } catch (SecurityException e) { return "Çalan şarkıyı görmek için bildirim erişimi iznini ver."; }
                }
                case "battery": {
                    Intent b = c.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
                    if (b == null) return "Pil bilgisini okuyamadım.";
                    int lv = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1), sc = b.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
                    int st = b.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
                    boolean charging = st == BatteryManager.BATTERY_STATUS_CHARGING || st == BatteryManager.BATTERY_STATUS_FULL;
                    return "Telefonun şarjı yüzde " + Math.round(lv * 100f / sc) + (charging ? ", şarj oluyor." : ", şarj olmuyor.");
                }
                case "timer_set": {
                    long sec = Math.max(1, Math.min(43200, o.optLong("sec", 0)));
                    JSONObject it = newItem(c, "timer", System.currentTimeMillis() + sec * 1000, o.optString("label", ""));
                    return it == null ? "Çok fazla alarm ve zamanlayıcı var, önce iptal et." : null;
                }
                case "alarm_set": {
                    JSONArray repArr = o.optJSONArray("rep");
                    if (repArr != null && repArr.length() > 0) {         // tekrarlayan alarm/hatırlatıcı: her çalışta bir sonraki uygun güne kurulur
                        int hh = o.optInt("hour", 7), mm = o.optInt("min", 0);
                        JSONObject extra = new JSONObject().put("h", hh).put("m", mm).put("rep", repArr);
                        JSONObject ri = newItem(c, "alarm", nextOccurrence(hh, mm, repArr, System.currentTimeMillis()), o.optString("label", ""), extra);
                        return ri == null ? "Çok fazla alarm ve zamanlayıcı var, önce iptal et." : "Alarm " + describeRep(repArr) + " " + clockWords(hh, mm) + " için kuruldu.";
                    }
                    Calendar cal = Calendar.getInstance();
                    long now = cal.getTimeInMillis();
                    String day = o.optString("day", "");
                    if (day.equals("tomorrow")) cal.add(Calendar.DAY_OF_YEAR, 1);
                    cal.set(Calendar.HOUR_OF_DAY, o.optInt("hour", 7));
                    cal.set(Calendar.MINUTE, o.optInt("min", 0));
                    cal.set(Calendar.SECOND, 0);
                    cal.set(Calendar.MILLISECOND, 0);
                    if (cal.getTimeInMillis() <= now) cal.add(Calendar.DAY_OF_YEAR, 1);   // geçmişte kaldıysa bir sonraki gün
                    JSONObject it = newItem(c, "alarm", cal.getTimeInMillis(), o.optString("label", ""));
                    return it == null ? "Çok fazla alarm ve zamanlayıcı var, önce iptal et." : "Alarm " + describe(cal) + " için kuruldu.";
                }
                case "alarm_cancel":
                    return removeAll(c, "alarm") == 0 ? "Kurulu alarm yok." : null;
                case "timer_cancel":
                    return removeAll(c, "timer") + removeAll(c, "sleep") == 0 ? "Çalışan zamanlayıcı yok." : null;
                case "sleep_timer": {                       // uyku zamanlayıcısı: süre dolunca müziği durdurur, ekranı kilitler
                    long sec = Math.max(1, Math.min(43200, o.optLong("sec", 0)));
                    removeAll(c, "sleep");                    // aynı anda tek uyku zamanlayıcısı
                    JSONObject it = newItem(c, "sleep", System.currentTimeMillis() + sec * 1000, "");
                    if (it == null) return "Çok fazla alarm ve zamanlayıcı var, önce iptal et.";
                    return adminActive(c) ? null : "Uyku zamanlayıcısı kuruldu ama ekranı kapatabilmem için Ayarlar'dan telefon kontrolüne izin vermelisin.";
                }
                case "alarm_list": {
                    JSONArray a = load(c);
                    StringBuilder sb = new StringBuilder();
                    int n = 0;
                    for (int i = 0; i < a.length(); i++) {
                        JSONObject it = a.getJSONObject(i);
                        if (!"alarm".equals(it.optString("type"))) continue;
                        Calendar cal = Calendar.getInstance();
                        cal.setTimeInMillis(it.getLong("at"));
                        sb.append(n++ > 0 ? ", " : "").append(it.optJSONArray("rep") != null ? describeRep(it.getJSONArray("rep")) + " " + clockWords(it.optInt("h"), it.optInt("m")) : describe(cal));
                    }
                    return n == 0 ? "Kurulu alarm yok." : n + " alarm var: " + sb + ".";
                }
                case "timer_left": {
                    JSONArray a = load(c);
                    long best = Long.MAX_VALUE;
                    for (int i = 0; i < a.length(); i++) {
                        JSONObject it = a.getJSONObject(i);
                        if ("timer".equals(it.optString("type"))) best = Math.min(best, it.getLong("at"));
                    }
                    if (best == Long.MAX_VALUE) return "Çalışan zamanlayıcı yok.";
                    long s = Math.max(0, (best - System.currentTimeMillis()) / 1000);
                    String t = s >= 3600 ? (s / 3600) + " saat " + (s % 3600 / 60) + " dakika" : s >= 60 ? (s / 60) + " dakika " + (s % 60) + " saniye" : s + " saniye";
                    return "En yakın zamanlayıcıda " + t + " kaldı.";
                }
                default:
                    return null;
            }
        } catch (Exception e) {
            return "Telefon komutu çalışmadı.";
        }
    }

    /** Saat, gün listesi ve tekrar yardımcıları. */
    private static String clockWords(int h, int m) {
        String period = h < 5 ? "gece" : h < 12 ? "sabah" : h < 17 ? "öğleden sonra" : h < 21 ? "akşam" : "gece";
        int h12 = h % 12 == 0 ? 12 : h % 12;
        return period + " " + h12 + (m == 0 ? "" : m == 30 ? " buçuk" : " " + m);
    }

    private static String describeRep(JSONArray rep) {
        boolean[] on = new boolean[7];
        for (int i = 0; i < rep.length(); i++) on[Math.floorMod(rep.optInt(i), 7)] = true;
        int n = 0;
        for (boolean b : on) if (b) n++;
        if (n == 7) return "her gün";
        if (n == 5 && on[1] && on[2] && on[3] && on[4] && on[5]) return "hafta içi her gün";
        if (n == 2 && on[0] && on[6]) return "hafta sonları";
        String[] names = {"pazar", "pazartesi", "salı", "çarşamba", "perşembe", "cuma", "cumartesi"};
        StringBuilder sb = new StringBuilder("her ");
        boolean first = true;
        for (int d = 0; d < 7; d++) if (on[d]) { sb.append(first ? "" : ", ").append(names[d]); first = false; }
        return sb.toString();
    }

    /** after'dan sonraki, rep günlerinden birine (pazar=0) denk gelen ilk h:m. */
    private static long nextOccurrence(int h, int m, JSONArray rep, long after) {
        for (int d = 0; d <= 8; d++) {
            Calendar cal = Calendar.getInstance();
            cal.setTimeInMillis(after);
            cal.add(Calendar.DAY_OF_YEAR, d);
            cal.set(Calendar.HOUR_OF_DAY, h);
            cal.set(Calendar.MINUTE, m);
            cal.set(Calendar.SECOND, 0);
            cal.set(Calendar.MILLISECOND, 0);
            if (cal.getTimeInMillis() <= after) continue;
            int dow = cal.get(Calendar.DAY_OF_WEEK) - 1;
            for (int i = 0; i < rep.length(); i++) if (Math.floorMod(rep.optInt(i), 7) == dow) return cal.getTimeInMillis();
        }
        return after + 86400000L;
    }

    private static long writableCalendarId(Context c) {
        long first = -1;
        try (android.database.Cursor cur = c.getContentResolver().query(android.provider.CalendarContract.Calendars.CONTENT_URI,
                new String[]{android.provider.CalendarContract.Calendars._ID, android.provider.CalendarContract.Calendars.IS_PRIMARY},
                android.provider.CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL + " >= 500 AND " + android.provider.CalendarContract.Calendars.VISIBLE + " = 1", null, null)) {
            while (cur != null && cur.moveToNext()) {
                if (first < 0) first = cur.getLong(0);
                if (cur.getInt(1) == 1) return cur.getLong(0);
            }
        } catch (Exception ignored) { }
        return first;
    }

    /** Önümüzdeki 16 dakika içinde başlayacak (tüm gün olmayan) etkinlik için bir kez "X için N dakika var" metni; yoksa null. */
    static String upcomingEvent(Context c) {
        if (!granted(c, android.Manifest.permission.READ_CALENDAR)) return null;
        long now = System.currentTimeMillis();
        android.net.Uri.Builder ub = android.provider.CalendarContract.Instances.CONTENT_URI.buildUpon();
        android.content.ContentUris.appendId(ub, now);
        android.content.ContentUris.appendId(ub, now + 16 * 60000L);
        try (android.database.Cursor cur = c.getContentResolver().query(ub.build(), new String[]{android.provider.CalendarContract.Instances.TITLE, android.provider.CalendarContract.Instances.BEGIN,
                android.provider.CalendarContract.Instances.EVENT_ID, android.provider.CalendarContract.Instances.ALL_DAY}, null, null, android.provider.CalendarContract.Instances.BEGIN + " ASC")) {
            SharedPreferences p = prefs(c);
            JSONArray seen = new JSONArray(p.getString("ev_notified", "[]"));
            while (cur != null && cur.moveToNext()) {
                long begin = cur.getLong(1);
                if (cur.getInt(3) == 1 || begin <= now) continue;
                String key = cur.getLong(2) + "@" + begin;
                boolean dup = false;
                for (int i = 0; i < seen.length(); i++) if (key.equals(seen.optString(i))) dup = true;
                if (dup) continue;
                seen.put(key);
                JSONArray keep = new JSONArray();
                for (int i = Math.max(0, seen.length() - 40); i < seen.length(); i++) keep.put(seen.get(i));
                p.edit().putString("ev_notified", keep.toString()).apply();
                long mins = Math.max(1, Math.round((begin - now) / 60000.0));
                String title = cur.getString(0) == null ? "Etkinlik" : cur.getString(0);
                return title + " için " + mins + " dakika var.";
            }
        } catch (Exception ignored) { }
        return null;
    }

    /** Ayarlar ekranı için kayıtlı alarm/zamanlayıcılar: [{id, text}] */
    static String listJson(Context c) {
        JSONArray out = new JSONArray();
        try {
            JSONArray a = load(c);
            long now = System.currentTimeMillis();
            for (int i = 0; i < a.length(); i++) {
                JSONObject it = a.getJSONObject(i);
                boolean alarm = "alarm".equals(it.optString("type"));
                Calendar cal = Calendar.getInstance();
                cal.setTimeInMillis(it.getLong("at"));
                String when;
                if (alarm) when = it.optJSONArray("rep") != null ? describeRep(it.getJSONArray("rep")) + " " + clockWords(it.optInt("h"), it.optInt("m")) : describe(cal);
                else { long s = Math.max(0, (it.getLong("at") - now) / 1000); when = s >= 3600 ? (s / 3600) + " saat " + (s % 3600 / 60) + " dk kaldı" : s >= 60 ? (s / 60) + " dk kaldı" : s + " sn kaldı"; }
                String label = it.optString("label", "");
                out.put(new JSONObject().put("id", String.valueOf(it.getLong("id"))).put("text", (alarm ? "Alarm · " : "sleep".equals(it.optString("type")) ? "Uyku zamanlayıcısı · " : "Zamanlayıcı · ") + when + (label.isEmpty() ? "" : " · " + label)));
            }
        } catch (Exception ignored) { }
        return out.toString();
    }

    static boolean cancelId(Context c, long id) {
        try {
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            am.cancel(pending(c, id));
            removeId(c, id);
            return true;
        } catch (Exception e) { return false; }
    }

    /** "yarın sabah 7 buçuk", "bugün akşam 6" gibi okunuşu. */
    private static String describe(Calendar cal) {
        Calendar now = Calendar.getInstance();
        int h = cal.get(Calendar.HOUR_OF_DAY), m = cal.get(Calendar.MINUTE);
        boolean sameDay = now.get(Calendar.DAY_OF_YEAR) == cal.get(Calendar.DAY_OF_YEAR) && now.get(Calendar.YEAR) == cal.get(Calendar.YEAR);
        Calendar tmr = (Calendar) now.clone();
        tmr.add(Calendar.DAY_OF_YEAR, 1);
        boolean tomorrow = tmr.get(Calendar.DAY_OF_YEAR) == cal.get(Calendar.DAY_OF_YEAR) && tmr.get(Calendar.YEAR) == cal.get(Calendar.YEAR);
        String period = h < 5 ? "gece" : h < 12 ? "sabah" : h < 17 ? "öğleden sonra" : h < 21 ? "akşam" : "gece";
        int h12 = h % 12 == 0 ? 12 : h % 12;
        String clock = h12 + (m == 0 ? "" : m == 30 ? " buçuk" : " " + m);
        return (sameDay ? "bugün " : tomorrow ? "yarın " : "") + period + " " + clock;
    }

    // ---------- kalıcı alarm / zamanlayıcı kayıtları ----------

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("evim", Context.MODE_PRIVATE); }

    static synchronized JSONArray load(Context c) {
        try { return new JSONArray(prefs(c).getString(KEY_REM, "[]")); } catch (Exception e) { return new JSONArray(); }
    }

    private static synchronized void save(Context c, JSONArray a) { prefs(c).edit().putString(KEY_REM, a.toString()).apply(); }

    private static JSONObject newItem(Context c, String type, long at, String label) throws Exception { return newItem(c, type, at, label, null); }

    private static synchronized JSONObject newItem(Context c, String type, long at, String label, JSONObject extra) throws Exception {
        JSONArray a = load(c);
        if (a.length() >= MAX_ITEMS) return null;
        JSONObject it = new JSONObject().put("id", System.currentTimeMillis()).put("at", at).put("type", type).put("label", label == null ? "" : label);
        if (extra != null) for (java.util.Iterator<String> k = extra.keys(); k.hasNext(); ) { String key = k.next(); it.put(key, extra.get(key)); }
        a.put(it);
        save(c, a);
        schedule(c, it);
        return it;
    }

    private static PendingIntent pending(Context c, long id) {
        Intent i = new Intent(c, ReminderReceiver.class).putExtra("id", id);
        return PendingIntent.getBroadcast(c, (int) (id & 0x7fffffff), i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static void schedule(Context c, JSONObject it) {
        try {
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            PendingIntent show = PendingIntent.getActivity(c, 0, new Intent(c, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
            am.setAlarmClock(new AlarmManager.AlarmClockInfo(it.getLong("at"), show), pending(c, it.getLong("id")));
            dbg(c, "kuruldu " + it.optString("type") + " id=" + it.optLong("id") + " " + fmtTime(it.getLong("at")));
        } catch (Exception e) {
            dbg(c, "KURULAMADI: " + e);
            try {                                                   // yedek yol: tam zamanlı izin yoksa bile Doze'da çalan, birkaç dakika sapabilen alarm
                AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, it.getLong("at"), pending(c, it.getLong("id")));
                dbg(c, "yedek yolla kuruldu (tam zamanlı değil)");
            } catch (Exception e2) { dbg(c, "YEDEK DE OLMADI: " + e2); }
        }
    }

    // ---------- tanı kaydı: alarm yolunda ne olduğu (Ayarlar > Alarm durum raporu) ----------
    static String fmtTime(long t) { return new java.text.SimpleDateFormat("dd.MM HH:mm:ss", java.util.Locale.US).format(new java.util.Date(t)); }

    static synchronized void dbg(Context c, String msg) {
        try {
            JSONArray a = new JSONArray(prefs(c).getString("alarmlog", "[]"));
            JSONArray n = new JSONArray();
            for (int i = Math.max(0, a.length() - 19); i < a.length(); i++) n.put(a.get(i));
            n.put(fmtTime(System.currentTimeMillis()) + "  " + msg);
            prefs(c).edit().putString("alarmlog", n.toString()).apply();
        } catch (Exception ignored) { }
    }

    /** Alarm durum raporu: kayıtlı öğeler, sistemin bildiği sonraki alarm, pil/uyku kısıtları ve son olaylar. */
    static String report(Context c) {
        StringBuilder sb = new StringBuilder();
        try {
            long now = System.currentTimeMillis();
            sb.append("Şimdi ").append(fmtTime(now)).append("\n");
            JSONArray a = load(c);
            sb.append("Kayıtlı: ").append(a.length()).append("\n");
            for (int i = 0; i < a.length() && i < 8; i++) {
                JSONObject it = a.getJSONObject(i);
                sb.append(" · ").append(it.optString("type")).append(" ").append(fmtTime(it.optLong("at"))).append(it.optLong("at") < now ? " (GEÇMİŞ)" : "").append("\n");
            }
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            AlarmManager.AlarmClockInfo nx = am.getNextAlarmClock();
            sb.append("Sistemdeki sonraki alarm: ").append(nx == null ? "YOK" : fmtTime(nx.getTriggerTime())).append("\n");
            if (android.os.Build.VERSION.SDK_INT >= 31) sb.append("Tam alarm izni: ").append(am.canScheduleExactAlarms()).append("\n");
            android.os.PowerManager pm = (android.os.PowerManager) c.getSystemService(Context.POWER_SERVICE);
            sb.append("Pil optimizasyonundan muaf: ").append(pm.isIgnoringBatteryOptimizations(c.getPackageName())).append("\n");
            if (android.os.Build.VERSION.SDK_INT >= 28) {
                android.app.ActivityManager act = (android.app.ActivityManager) c.getSystemService(Context.ACTIVITY_SERVICE);
                sb.append("Arka plan kısıtlı: ").append(act.isBackgroundRestricted()).append("\n");
                try { sb.append("Bekleme grubu: ").append(((android.app.usage.UsageStatsManager) c.getSystemService(Context.USAGE_STATS_SERVICE)).getAppStandbyBucket()).append(" (10 etkin, 20 çalışan, 30 sık, 40 seyrek, 45 kısıtlı)\n"); } catch (Exception ignored) { }
            }
            sb.append("Son olaylar:\n");
            JSONArray lg = new JSONArray(prefs(c).getString("alarmlog", "[]"));
            for (int i = Math.max(0, lg.length() - 8); i < lg.length(); i++) sb.append(" ").append(lg.getString(i)).append("\n");
        } catch (Exception e) { sb.append("Rapor hatası: ").append(e); }
        return sb.toString();
    }

    private static synchronized int removeAll(Context c, String type) throws Exception {
        JSONArray a = load(c), keep = new JSONArray();
        int removed = 0;
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        for (int i = 0; i < a.length(); i++) {
            JSONObject it = a.getJSONObject(i);
            if (type.equals(it.optString("type"))) { am.cancel(pending(c, it.getLong("id"))); removed++; } else keep.put(it);
        }
        save(c, keep);
        return removed;
    }

    /** Alarm vakti geldi: kaydı siler, bildirim ve (servis çalışıyorsa) sesli duyuru yapar. */
    static void fire(Context c, long id) {
        JSONObject found = null;
        dbg(c, "TETİKLENDİ id=" + id);
        try {
            synchronized (PhoneControl.class) {
                JSONArray a = load(c), keep = new JSONArray();
                for (int i = 0; i < a.length(); i++) {
                    JSONObject it = a.getJSONObject(i);
                    if (it.getLong("id") == id) found = it; else keep.put(it);
                }
                if (found != null && found.optJSONArray("rep") != null) {              // tekrarlayan: bir sonraki uygun güne yeniden kur
                    JSONObject nxt = new JSONObject(found.toString());
                    nxt.put("at", nextOccurrence(found.optInt("h"), found.optInt("m"), found.getJSONArray("rep"), Math.max(System.currentTimeMillis(), found.getLong("at"))));
                    keep.put(nxt);
                    schedule(c, nxt);
                }
                save(c, keep);
            }
        } catch (Exception ignored) { }
        dbg(c, found == null ? "kayıt bulunamadı" : "çalıyor " + found.optString("type"));
        if (found != null) { if ("sleep".equals(found.optString("type"))) sleepNow(c); else ring(c, found, false); }
        else notifyAlert(c, "Bir zamanlayıcı vakti geldi ama kaydı bulunamadı (id " + id + ").");   // tanı
    }

    /** Uyku zamanlayıcısı doldu: çalan müziği/videoyu durdurur, ekranı kilitler. Diğer uygulamaları kapatamaz (Android izin vermez), ama ses susar ve ekran kapanır. */
    private static void sleepNow(Context c) {
        notifyAlert(c, "Uyku zamanlayıcısı doldu: müzik durduruluyor, ekran kilitleniyor.");     // tanı: zamanlayıcının çalıştığını gösterir
        try {
            AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
            if (am != null && am.isMusicActive()) {
                am.dispatchMediaKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_MEDIA_PAUSE));
                am.dispatchMediaKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, android.view.KeyEvent.KEYCODE_MEDIA_PAUSE));
            }
        } catch (Exception ignored) { }
        try {
            DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
            if (dpm != null && adminActive(c)) dpm.lockNow();
            else notifyAlert(c, "Uyku zamanlayıcısı doldu ama ekranı kapatamadım: Ayarlar'dan telefon kontrolüne izin ver.");
        } catch (Exception ignored) { }
    }

    /** Telefon yeniden başlayınca / uygulama güncellenince kayıtları yeniden kurar; kaçırılanları (1 saate kadar) hemen çalar. */
    static void rescheduleAll(Context c) {
        try {
            JSONArray a = load(c);
            long now = System.currentTimeMillis();
            for (int i = 0; i < a.length(); i++) {
                JSONObject it = a.getJSONObject(i);
                if (it.getLong("at") > now) schedule(c, it);
                else if (it.optJSONArray("rep") != null) {                              // tekrarlayan ve kaçırılmış: sessizce sonrakine kur
                    it.put("at", nextOccurrence(it.optInt("h"), it.optInt("m"), it.getJSONArray("rep"), now));
                    schedule(c, it);
                    save(c, a);
                } else if (now - it.getLong("at") < 3600000L && !"sleep".equals(it.optString("type"))) fire(c, it.getLong("id"));
                else removeId(c, it.getLong("id"));
            }
        } catch (Exception ignored) { }
    }

    private static synchronized void removeId(Context c, long id) throws Exception {
        JSONArray a = load(c), keep = new JSONArray();
        for (int i = 0; i < a.length(); i++) if (a.getJSONObject(i).getLong("id") != id) keep.put(a.getJSONObject(i));
        save(c, keep);
    }

    /** Sunucu uyarısı (disk dolu, robot hatası…): normal öncelikli bildirim. */
    static void notifyAlert(Context c, String text) {
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm.getNotificationChannel("alerts") == null)
                nm.createNotificationChannel(new NotificationChannel("alerts", "Uyarılar", NotificationManager.IMPORTANCE_DEFAULT));
            PendingIntent open = PendingIntent.getActivity(c, 0, new Intent(c, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
            nm.notify((int) (System.currentTimeMillis() & 0x7fffffff), new Notification.Builder(c, "alerts").setSmallIcon(android.R.drawable.ic_dialog_alert)
                    .setContentTitle("Controller uyarısı").setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text))
                    .setContentIntent(open).setAutoCancel(true).build());
        } catch (Exception ignored) { }
    }

    /** Ayarlar > "Alarmı dene": 3 sn sonra gerçek alarm yolunu (bildirim + ses) çalıştırır; durumu özetler. */
    static String testRing(Context c) {
        StringBuilder sb = new StringBuilder();
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            boolean notif = nm != null && nm.areNotificationsEnabled();
            sb.append(notif ? "Bildirimler açık. " : "BİLDİRİMLER KAPALI: Ayarlar > Uygulamalar > Controller > Bildirimler. ");
            AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
            int vol = am == null ? -1 : am.getStreamVolume(AudioManager.STREAM_ALARM);
            sb.append(vol == 0 ? "ALARM SESİ KAPALI (0): ses ayarlarından yükselt. " : "Alarm sesi " + vol + ". ");
            sb.append(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM) == null ? "Alarm melodisi tanımsız (yedek ses çalacak). " : "Alarm melodisi var. ");
            sb.append("3 sn sonra deneme alarmı çalacak.");
        } catch (Exception e) { sb.append("Durum okunamadı."); }
        final Context app = c.getApplicationContext();
        MAIN.postDelayed(() -> { try { ring(app, new JSONObject().put("id", 1L).put("type", "alarm").put("label", "Deneme"), false); } catch (Exception ignored) { } }, 3000);
        return sb.toString();
    }

    private static String elapsedWords(long sec) {
        long h = sec / 3600, m = sec % 3600 / 60, s = sec % 60;
        StringBuilder sb = new StringBuilder();
        if (h > 0) sb.append(h).append(" saat ");
        if (m > 0) sb.append(m).append(" dakika ");
        if (s > 0 || sb.length() == 0) sb.append(s).append(" saniye");
        return sb.toString().trim();
    }

    private static void ring(Context c, JSONObject it, boolean missed) {
        String label = it.optString("label", "");
        boolean alarm = "alarm".equals(it.optString("type"));
        String text = alarm ? (label.isEmpty() ? "Alarm çalıyor." : "Hatırlatma: " + label + ".")
                : (label.isEmpty() ? "Süre doldu." : "Süre doldu. Hatırlatma: " + label + ".");
        int nid = (int) (it.optLong("id") & 0x7fffffff);
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm.getNotificationChannel(ALARM_CHANNEL) == null) {                  // sesi kanal değil, startSound çalar (kanal sesi bazı telefonlarda hiç çalmıyordu)
                NotificationChannel ch = new NotificationChannel(ALARM_CHANNEL, "Alarm ve zamanlayıcı", NotificationManager.IMPORTANCE_HIGH);
                ch.setSound(null, null);
                ch.enableVibration(true);
                ch.setVibrationPattern(new long[]{0, 500, 300, 500, 300, 500});
                nm.createNotificationChannel(ch);
            }
            PendingIntent open = PendingIntent.getActivity(c, 0, new Intent(c, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
            PendingIntent stop = PendingIntent.getBroadcast(c, nid, new Intent(c, ReminderReceiver.class).putExtra("stop", true).putExtra("nid", nid), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification n = new Notification.Builder(c, ALARM_CHANNEL).setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                    .setContentTitle(alarm ? "Alarm" : "Zamanlayıcı").setContentText(text).setCategory(Notification.CATEGORY_ALARM)
                    .setContentIntent(open).setDeleteIntent(stop).setAutoCancel(true).setTimeoutAfter(120000)
                    .addAction(new Notification.Action.Builder(0, "Kapat", stop).build()).build();
            nm.notify(nid, n);
        } catch (Exception ignored) { }
        startSound(c, nid, !alarm || !label.isEmpty());          // etiketli alarm = hatırlatıcı: sade ses; etiketsiz alarm: alarm melodisi
        WakeService.announce(text);
    }

    private static volatile android.media.Ringtone alarmTone;
    private static final android.os.Handler MAIN = new android.os.Handler(android.os.Looper.getMainLooper());
    private static final Runnable STOP_TONE = () -> stopSound(null, 0);
    private static final Runnable REPLAY = () -> { android.media.Ringtone r = alarmTone; if (r != null) try { if (!r.isPlaying()) r.play(); } catch (Exception ignored) { } };

    /** Seçilen sesin adresi: kullanıcı seçtiyse o, yoksa alarm için alarm melodisi / hatırlatıcı için bildirim sesi (yedek zinciriyle). */
    private static Uri chosenSound(Context c, boolean reminder) {
        String s = prefs(c).getString(reminder ? "snd_rem" : "snd_alarm", "");
        if (!s.isEmpty()) try { return Uri.parse(s); } catch (Exception ignored) { }
        Uri u = RingtoneManager.getDefaultUri(reminder ? RingtoneManager.TYPE_NOTIFICATION : RingtoneManager.TYPE_ALARM);
        if (u == null) u = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        if (u == null) u = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
        return u;
    }

    /** Ayarlar'da gösterilen ses adı ("alarm" ya da "rem"). */
    static String soundName(Context c, String kind) {
        String s = prefs(c).getString("rem".equals(kind) ? "snd_rem" : "snd_alarm", "");
        if (s.isEmpty()) return "Varsayılan";
        try { android.media.Ringtone r = RingtoneManager.getRingtone(c, Uri.parse(s)); return r == null ? "Seçili ses" : r.getTitle(c); } catch (Exception e) { return "Seçili ses"; }
    }

    /** Alarm: seçilen melodi, 60 sn'ye kadar tekrar eder. Hatırlatıcı/zamanlayıcı: sade bir bildirim sesi, 3 kez kısa çalıp susar. "Kapat"a ya da bildirimi silmeye kadar. */
    private static void startSound(Context c, int nid, boolean reminder) {
        try {
            stopSound(null, 0);
            android.media.Ringtone r = RingtoneManager.getRingtone(c.getApplicationContext(), chosenSound(c, reminder));
            if (r == null) return;
            r.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            if (!reminder && android.os.Build.VERSION.SDK_INT >= 28) r.setLooping(true);
            r.play();
            alarmTone = r;
            MAIN.removeCallbacks(STOP_TONE);
            if (reminder) { MAIN.postDelayed(REPLAY, 6000); MAIN.postDelayed(REPLAY, 12000); MAIN.postDelayed(STOP_TONE, 18000); }
            else MAIN.postDelayed(STOP_TONE, 60000);
        } catch (Exception ignored) { }
    }

    /** Ayarlar > "Dene": seçili sesi hemen çaldırır (bildirimle birlikte). */
    static void testSound(Context c, String kind) {
        final Context app = c.getApplicationContext();
        final boolean rem = "rem".equals(kind);
        MAIN.postDelayed(() -> { try { ring(app, new JSONObject().put("id", 1L).put("type", "alarm").put("label", rem ? "Deneme" : ""), false); } catch (Exception ignored) { } }, 300);
    }

    /** Çalan alarm sesini susturur; verilmişse bildirimi de kaldırır. */
    static void stopSound(Context c, int nid) {
        MAIN.removeCallbacks(STOP_TONE);
        MAIN.removeCallbacks(REPLAY);
        android.media.Ringtone r = alarmTone; alarmTone = null;
        try { if (r != null) r.stop(); } catch (Exception ignored) { }
        try { if (c != null && nid != 0) ((NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE)).cancel(nid); } catch (Exception ignored) { }
    }
}
