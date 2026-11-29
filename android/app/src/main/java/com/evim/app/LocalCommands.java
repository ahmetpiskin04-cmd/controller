package com.evim.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Çevrimdışı mod: sunucuya (hub) ulaşılamadığında yalnızca TELEFONUN kendi işlerini (alarm, zamanlayıcı, fener, ses, pil, ekran kilidi, rahatsız etme,
 * takvim) uygulamanın içinde anlar. Sunucudaki kuralların (server.js: parseClock, parseDuration, phoneIntent) aynısı; sunucu erişilebilirken kullanılmaz.
 */
final class LocalCommands {
    private LocalCommands() { }

    static final class Result {
        final String reply, phone;
        Result(String reply, String phone) { this.reply = reply; this.phone = phone; }
    }

    static String norm(String s) {
        String t = s.replace('İ', 'i').replace('I', 'i').toLowerCase(Locale.ROOT).replace("%", " yuzde ")
                .replace('ı', 'i').replace('ğ', 'g').replace('ü', 'u').replace('ş', 's').replace('ö', 'o').replace('ç', 'c');
        return t.replaceAll("[^a-z0-9\\s]", " ").replaceAll("\\s+", " ").trim();
    }

    private static boolean has(String t, String re) { return Pattern.compile(re).matcher(t).find(); }

    private static final Map<String, Integer> HW = new HashMap<>();
    private static final Map<String, Integer> TENS = new HashMap<>();
    static {
        String[] h = {"bir", "iki", "uc", "dort", "bes", "alti", "yedi", "sekiz", "dokuz", "on"};
        for (int i = 0; i < h.length; i++) HW.put(h[i], i + 1);
        HW.put("dor", 4); HW.put("onbir", 11); HW.put("oniki", 12);
        String[] t = {"on", "yirmi", "otuz", "kirk", "elli", "altmis", "yetmis", "seksen", "doksan"};
        for (int i = 0; i < t.length; i++) TENS.put(t[i], (i + 1) * 10);
    }
    private static final String HOUR_RE = "onbir|oniki|sekiz|dokuz|yedi|dort|alti|bes|iki|bir|dor|uc|on";
    private static final String SUF = "(?:de|da|te|ta|ye|ya|e|a)";

    /** {saat, dakika} ya da null. */
    static int[] parseClock(String t, String raw) {
        Integer h = null;
        int m = 0;
        Matcher r = Pattern.compile("(?<!\\d)(\\d{1,2})[:.](\\d{2})(?!\\d)").matcher(raw);
        if (r.find() && Integer.parseInt(r.group(1)) < 24 && Integer.parseInt(r.group(2)) < 60) {
            h = Integer.parseInt(r.group(1));
            m = Integer.parseInt(r.group(2));
        } else {
            String tt = t.replaceAll("\\bon (bir|iki)\\b", "on$1");
            String[] pats = {
                    "\\bsaat (\\d{1,2}|" + HOUR_RE + ")" + SUF + "?\\b",
                    "\\b(?:sabah|aksam|gece|ogle|ogleden sonra|ikindi)\\w* (\\d{1,2}|" + HOUR_RE + ")\\b",
                    "\\b(\\d{1,2}) ?" + SUF + "\\b",
                    "\\b(" + HOUR_RE + ")" + SUF + "\\b",
                    "\\b(" + HOUR_RE + ") bucu",
                    "\\b(\\d{1,2}) bucu"};
            for (String p : pats) {
                Matcher x = Pattern.compile(p).matcher(tt);
                if (x.find()) {
                    String w = x.group(1);
                    h = w.matches("\\d+") ? Integer.valueOf(w) : HW.get(w);
                    break;
                }
            }
            if (h != null && has(tt, "\\bbucu\\w*")) m = 30;
        }
        if (h == null || h > 23) return null;
        boolean pm = has(t, "\\b(aksam|gece|ogleden sonra|ikindi)\\b"), am = has(t, "\\bsabah"), noon = has(t, "\\bogle(n)?\\b");
        if (pm) {
            if (has(t, "\\bgece\\b")) { if (h == 12) h = 0; else if (h >= 6 && h < 12) h += 12; }
            else if (h < 12) h += 12;
        } else if (am) {
            if (h == 12) h = 0;
        } else if (noon && h < 6) h += 12;
        return new int[]{h, m};
    }

    private static Integer wordNum(String[] tk) {
        if (tk.length == 2) return TENS.containsKey(tk[0]) && HW.containsKey(tk[1]) && HW.get(tk[1]) < 10 ? TENS.get(tk[0]) + HW.get(tk[1]) : null;
        if (TENS.containsKey(tk[0])) return TENS.get(tk[0]);
        return HW.containsKey(tk[0]) && HW.get(tk[0]) < 10 ? HW.get(tk[0]) : null;
    }

    /** Saniye (0: yok), en çok 12 saat. */
    static int parseDuration(String t) {
        if (has(t, "\\bbir bucuk saat\\b")) return 5400;
        if (has(t, "\\byarim saat\\b")) return 1800;
        if (has(t, "\\bceyrek saat\\b")) return 900;
        int total = 0;
        Matcher m = Pattern.compile("\\b(\\d{1,3}|[a-z]+(?: [a-z]+)?) (saniye\\w*|sn|dakika\\w*|dk|saat\\w*)(?= |$)").matcher(t);
        while (m.find()) {
            Integer v;
            if (m.group(1).matches("\\d+")) v = Integer.valueOf(m.group(1));
            else {
                String[] tk = m.group(1).split(" ");
                v = wordNum(tk);
                if (v == null && tk.length == 2) v = wordNum(new String[]{tk[1]});
            }
            if (v == null || v <= 0) continue;
            String u = m.group(2);
            total += v * (u.startsWith("saat") ? 3600 : (u.startsWith("sani") || u.equals("sn")) ? 1 : 60);
        }
        return Math.min(total, 43200);
    }

    private static String clockDay(String t) {
        if (has(t, "\\byarin\\b|ertesi gun")) return "tomorrow";
        if (has(t, "\\bbugun\\b|\\bbu (aksam|sabah|gece)\\b")) return "today";
        return "";
    }

    private static final String[] NO_TOKENS = {};

    private static String[] tokens(String s) {
        String[] raw = norm(s).split(" ");
        java.util.ArrayList<String> l = new java.util.ArrayList<>();
        for (String w : raw) if (w.length() >= 2) l.add(w);
        return l.toArray(NO_TOKENS);
    }

    /** Sorgudaki her sözcük kişi adında bir sözcükle eşleşmeli (ekler tolere edilir: "anneyi" ~ "Anne"); eşleşmeyen unvan sözcükleri (hanım, abi…) yok sayılır. 0: eşleşmedi. */
    static int matchScore(String query, String name) {
        String[] qt = tokens(query), nt = tokens(name);
        if (qt.length == 0 || nt.length == 0) return 0;
        int total = 0, matched = 0;
        for (String q : qt) {
            int best = 0;
            for (String n : nt) {
                int sc = q.equals(n) ? 3 : (n.length() >= 3 && q.startsWith(n)) ? 2 : (q.length() >= 3 && n.startsWith(q)) ? 1 : 0;
                best = Math.max(best, sc);
            }
            if (best == 0) {
                if (q.matches("^(hanim|bey|abi|abla|dayi|hala|teyze|amca|kardes)\\w*$")) continue;
                return 0;
            }
            total += best;
            matched++;
        }
        return matched == 0 ? 0 : total;
    }

    /** "Hangisi?" cevabı için gevşek skor: cevapta eşleşmeyen sözcükler ("yılmaz olan") sorun olmaz, eşleşenlerin toplamı. */
    static int matchLoose(String answer, String name) {
        int total = 0;
        for (String q : tokens(answer)) {
            int best = 0;
            for (String n : tokens(name)) best = Math.max(best, q.equals(n) ? 3 : (n.length() >= 3 && q.startsWith(n)) ? 2 : (q.length() >= 3 && n.startsWith(q)) ? 1 : 0);
            total += best;
        }
        return total;
    }

    private static JSONArray arr(int... v) {
        JSONArray a = new JSONArray();
        for (int x : v) a.put(x);
        return a;
    }

    /** "her gün", "hafta içi", "hafta sonu", "her pazartesi" -> gün numaraları (pazar=0) ya da null. */
    private static JSONArray repeatDays(String t) {
        if (has(t, "\\bhafta ici\\b")) return arr(1, 2, 3, 4, 5);
        if (has(t, "\\bhafta sonu\\b")) return arr(0, 6);
        String[] names = {"pazar", "pazartesi", "sali", "carsamba", "persembe", "cuma", "cumartesi"};
        Matcher m = Pattern.compile("\\bher (pazartesi|sali|carsamba|persembe|cumartesi|cuma|pazar)\\b").matcher(t);
        java.util.LinkedHashSet<Integer> named = new java.util.LinkedHashSet<>();
        while (m.find()) for (int i = 0; i < names.length; i++) if (names[i].equals(m.group(1))) named.add(i);
        if (!named.isEmpty()) {
            JSONArray a = new JSONArray();
            for (int d : named) a.put(d);
            return a;
        }
        if (has(t, "\\bher (gun|sabah|aksam|gece|ogle\\w*)\\b|\\bgunluk\\b|\\bgunde\\b")) return arr(0, 1, 2, 3, 4, 5, 6);
        return null;
    }

    private static final java.util.Set<String> STOP = new java.util.HashSet<>(java.util.Arrays.asList("her", "gün", "sabah", "akşam", "gece", "öğlen", "öğleden", "sonra", "hafta", "içi", "sonu", "günlük",
            "pazartesi", "salı", "çarşamba", "perşembe", "cuma", "cumartesi", "pazar", "saat", "beni", "bana", "bir", "lütfen", "de", "da", "te", "ta", "ye", "ya", "e", "a", "buçuk", "buçukta", "yarın", "bugün",
            "takvime", "takvim", "ekle", "koy", "kaydet", "yaz", "için", "bunu", "şunu"));

    /** Cümleden saat/gün/dolgu sözcüklerini atıp geriye hatırlatılacak şeyi bırakır (sunucudaki leftoverWords ile aynı). */
    private static String leftoverWords(String raw) {
        String lower = raw.toLowerCase(new Locale("tr", "TR")).replaceAll("[^\\p{L}\\p{N} :.]", " ");
        StringBuilder sb = new StringBuilder();
        for (String w : lower.split("\\s+")) {
            if (w.isEmpty() || STOP.contains(w)) continue;
            if (w.matches("\\d{1,2}([:.]\\d{2})?") || w.matches("\\d{1,2}(de|da|te|ta|ye|ya|e|a)")) continue;
            if (w.matches("hatırla\\w*") || w.matches("(alarm|uyandır|uyar|kur|ayarla)\\w*")) continue;
            if (w.matches("(onbir|oniki|bir|iki|uc|üç|dört|dort|beş|bes|altı|alti|yedi|sekiz|dokuz|on)(de|da|te|ta|ye|ya|e|a)?")) continue;
            sb.append(sb.length() > 0 ? " " : "").append(w);
        }
        String r = sb.toString().trim();
        return r.length() > 60 ? r.substring(0, 60) : r;
    }

    private static String cleanName(String s) {
        String t = (" " + s + " ").replaceAll("\\b(lutfen|bana|su|bu|bir)\\b", " ").replaceAll("\\s+", " ").trim();
        return t.replaceAll(" (e|a|ye|ya|ne|na)$", "");
    }

    private static String cleanSms(String s) {
        String r = s.replaceAll("[^\\p{L}\\p{N} .,!?:'-]", " ").replaceAll("\\s+", " ").trim();
        return r.length() > 300 ? r.substring(0, 300) : r;
    }

    private static Result one(String reply, JSONObject o) {
        return new Result(reply, new JSONArray().put(o).toString());
    }

    /** Anlaşılan telefon komutu ya da null. */
    static Result parse(String raw) {
        try {
            String t = norm(raw);
            if (t.isEmpty()) return null;
            if (!has(t, "\\b(bilgisayar\\w*|pc|monitor\\w*|robot\\w*|xbox)\\b")) {      // uyku zamanlayıcısı: süre dolunca müziği durdurur, ekranı kilitler
                // Jarvis'in kendi sesi (sunucudaki kuralın aynısı)
                if (has(t, "\\b(kendi sesin\\w*|senin sesin\\w*|jarvis\\w* ses\\w*|sesin cok (kisik|alcak|dusuk|yuksek|az)|seni duyamiyorum|seni duymuyorum)\\b")
                        || (has(t, "\\bkonus\\w*") && has(t, "\\b(yuksek|sesli|kisik|sessiz|alcak|bagirarak)\\b"))) {
                    Matcher vn = Pattern.compile("\\b(\\d{1,3})\\b").matcher(t);
                    if (vn.find()) { int lv = Math.max(10, Math.min(100, Integer.parseInt(vn.group(1)))); return one("Sesim yüzde " + lv + ".", new JSONObject().put("cmd", "voice_set").put("level", lv)); }
                    boolean down = has(t, "\\b(kis\\w*|azalt\\w*|alcalt\\w*|dusur\\w*|kisik sesle|sessiz\\w*|alcak sesle)\\b|sesin cok yuksek") && !has(t, "\\b(duyamiyorum|duymuyorum)\\b|sesin cok (kisik|alcak|dusuk|az)");
                    return one(down ? "Sesimi kıstım." : "Sesimi yükselttim.", new JSONObject().put("cmd", down ? "voice_down" : "voice_up"));
                }
                if (has(t, "\\buyku zamanlayici\\w*") && has(t, "\\b(iptal\\w*|sil\\w*|kaldir\\w*|durdur\\w*)\\b")) return one("Zamanlayıcılar iptal edildi.", new JSONObject().put("cmd", "timer_cancel"));
                if (has(t, "\\btelefon\\w*") && has(t, "\\b(bul\\w*|nerede\\w*|nerde\\w*|caldir\\w*)\\b") && !has(t, "\\b(numara\\w*|kisi\\w*|rehber\\w*)\\b")) return one("Telefon çalıyor.", new JSONObject().put("cmd", "find_phone"));
                if (has(t, "\\bkronometre\\w*")) {
                    if (has(t, "\\b(kac|ne kadar|oldu|gecti)\\b")) return one("Bakıyorum.", new JSONObject().put("cmd", "stopwatch_read"));
                    if (has(t, "\\b(durdur\\w*|bitir\\w*|kapat\\w*|dur)\\b")) return one("Bakıyorum.", new JSONObject().put("cmd", "stopwatch_stop"));
                    return one("Bakıyorum.", new JSONObject().put("cmd", "stopwatch_start"));
                }
                if (has(t, "\\b(bu|su|calan)\\b.*\\b(sarki|muzik|parca)\\w*\\b.*\\b(ne|kim\\w*|hangi\\w*)\\b|\\bhangi (sarki|parca)\\b|\\bne caliyor\\b|\\bsarki(nin)? adi\\b")) return one("Bakıyorum.", new JSONObject().put("cmd", "now_playing"));
                int sd = parseDuration(t);
                boolean sw = has(t, "\\buyku zamanlayici\\w*") || (has(t, "\\bsonra\\b") && has(t, "\\b(ekran\\w*|telefon\\w*|kilit\\w*)\\b") && has(t, "\\b(kapat\\w*|kilitle\\w*|uyut\\w*|sondur\\w*)\\b"));
                if (sw && sd > 0) return one("Tamam.", new JSONObject().put("cmd", "sleep_timer").put("sec", sd));
            }
            if (has(t, "\\b(son aramalar\\w*|cevapsiz\\w*|kimler aradi|kim aradi|arama gecmis\\w*)\\b")) return one("Arama geçmişine bakıyorum.", new JSONObject().put("cmd", "calllog"));
            if ((has(t, "\\bbildirim\\w*") && has(t, "\\b(oku\\w*|neler|ne var|var mi|goster\\w*|soyle\\w*)\\b"))
                    || (has(t, "\\bmesaj\\w*") && has(t, "\\b(oku\\w*|neler|yeni|var mi|ne var|soyle\\w*)\\b") && !has(t, "\\b(gonder\\w*|at|yaz\\w*|ekle)\\b"))
                    || has(t, "\\bkim (yazdi|yazmis|mesaj atti|mesaj atmis)\\b"))
                return one("Bakıyorum.", new JSONObject().put("cmd", "notif_read").put("msgs", !has(t, "\\bbildirim")));
            Matcher rm = Pattern.compile("^(?:whatsapp\\w*\\s+)?(?:cevap(?:la\\w*| ver\\w*)|yan[ıi]t(?:la\\w*| ver\\w*))\\s*[:,\\-]?\\s*(.*)$", Pattern.UNICODE_CASE | Pattern.CASE_INSENSITIVE).matcher(raw.trim());
            if (rm.find()) return one("Yanıtlıyorum.", new JSONObject().put("cmd", "notif_reply").put("text", cleanSms(rm.group(1))));
            Matcher cm = Pattern.compile("^(?:lutfen |bana )?(.{2,30}?) (?:ara|arar misin|arayabilir misin|aramak istiyorum|ara lutfen)$").matcher(t);
            if (cm.find() && cm.group(1).split(" ").length <= 3
                    && !has(cm.group(1), "\\b(youtube|google|netflix|internet|haber|hava|site|tekrar|yeniden|alarm|saat|zamanlayici|telefon|bilgisayar|robot|xbox|spotify|instagram|twitter|ses|ac|kapat|ekran|parlak|mod|film|oyun)")
                    && !has(cm.group(1), "\\b(ve|ile|sonra|ayrica|ama)\\b")) {
                String nm = cleanName(cm.group(1));
                if (!nm.isEmpty()) return one("Kişiye bakıyorum.", new JSONObject().put("cmd", "call").put("name", nm));
            }
            Matcher cm2 = Pattern.compile("^ara ([a-z]{3,20})$").matcher(t);
            if (cm2.find() && !has(cm2.group(1), "\\b(youtube|google|netflix|internet|haber|hava|site|tekrar|yeniden|alarm|saat|zamanlayici|telefon|bilgisayar|robot|xbox|spotify|instagram|twitter|ses|ac|kapat|ekran|parlak|mod|film|oyun)")) {
                String nm2 = cleanName(cm2.group(1));
                if (!nm2.isEmpty()) return one("Kişiye bakıyorum.", new JSONObject().put("cmd", "call").put("name", nm2));
            }
            // "yediye kur", "beş dakika kur": alarm/zamanlayıcı sözcüğü olmadan yalnızca saat ya da süre + kur
            if (!has(t, "\\b(liste\\w*|not|sahne|robot\\w*|bilgisayar\\w*|pc|takvim|etkinlik|toplanti)\\b") && has(t, "\\b(kur|kurar misin|ayarla|ayarlar misin)$") && t.split(" ").length <= 4) {
                int dk = parseDuration(t);
                if (dk > 0) return one("Tamam.", new JSONObject().put("cmd", "timer_set").put("sec", dk).put("label", ""));
                int[] ckk = parseClock(t, raw);
                if (ckk != null) return one("Alarm kuruluyor.", new JSONObject().put("cmd", "alarm_set").put("hour", ckk[0]).put("min", ckk[1]).put("day", clockDay(t)).put("label", ""));
            }
            JSONArray rep = repeatDays(t);
            if (rep != null && has(t, "\\b(alarm\\w*|uyandir\\w*|uyar\\w*|hatirla\\w*)\\b") && !has(t, "\\b(iptal\\w*|sil\\w*|kaldir\\w*)\\b")) {
                int[] ckr = parseClock(t, raw);
                if (ckr != null) return one("Alarm kuruluyor.", new JSONObject().put("cmd", "alarm_set").put("hour", ckr[0]).put("min", ckr[1]).put("day", "").put("rep", rep)
                        .put("label", has(t, "\\bhatirla") ? leftoverWords(raw) : ""));
            }
            if (has(t, "\\b(alarm\\w*|uyandir\\w*|uyar\\w*)\\b")) {
                if (has(t, "\\b(iptal\\w*|sil\\w*|kaldir\\w*|kapat\\w*|durdur\\w*|ucur\\w*)\\b")) return one("Alarmlar iptal edildi.", new JSONObject().put("cmd", "alarm_cancel"));
                int[] ck = parseClock(t, raw);
                if (ck == null && has(t, "\\b(neler|kac|var mi|liste\\w*|ne zaman)\\b")) return one("Bakıyorum.", new JSONObject().put("cmd", "alarm_list"));
                int dur = parseDuration(t);
                if (dur > 0 && has(t, "\\bsonra\\b")) return one("Tamam.", new JSONObject().put("cmd", "timer_set").put("sec", dur).put("label", ""));
                if (ck != null) return one("Alarm kuruluyor.", new JSONObject().put("cmd", "alarm_set").put("hour", ck[0]).put("min", ck[1]).put("day", clockDay(t)).put("label", ""));
            }
            if (has(t, "\\b(takvim\\w*|ajanda\\w*|etkinlik\\w*|toplanti\\w*)\\b") && has(t, "\\b(ne var|neler|var mi|kac|bak|oku|goster)\\w*"))
                return one("Takvime bakıyorum.", new JSONObject().put("cmd", has(t, "\\byarin\\b") ? "calendar_tomorrow" : "calendar_today"));
            if (has(t, "\\b(rahatsiz etme|rahatsiz etmeyin|dnd)\\w*") && !has(t, "\\b(robot\\w*|supurge\\w*)\\b")) {
                if (has(t, "\\b(kapat\\w*|kaldir\\w*|iptal\\w*)\\b")) return one("Rahatsız etme modu kapanıyor.", new JSONObject().put("cmd", "dnd_off"));
                if (has(t, "\\b(ac\\w*|baslat\\w*|gec|aktif\\w*|etkinlestir\\w*)\\b") || t.split(" ").length <= 3) return one("Rahatsız etme modu açılıyor.", new JSONObject().put("cmd", "dnd_on"));
            }
            if (has(t, "\\b(zamanlayici\\w*|sayac\\w*|hatirlatici\\w*)\\b") && has(t, "\\b(iptal\\w*|kapat\\w*|durdur\\w*|sil\\w*|bosver)\\b"))
                return one("Zamanlayıcılar iptal edildi.", new JSONObject().put("cmd", "timer_cancel"));
            if (has(t, "\\b(zamanlayici\\w*|sayac\\w*|hatirlatici\\w*)\\b") && has(t, "\\b(kaldi|kalan)\\b"))
                return one("Bakıyorum.", new JSONObject().put("cmd", "timer_left"));
            if (has(t, "\\bpomodoro\\b")) {
                int d = parseDuration(t);
                return one("Tamam.", new JSONObject().put("cmd", "timer_set").put("sec", d > 0 ? d : 1500).put("label", "Pomodoro bitti, mola zamanı"));
            }
            if (has(t, "\\b(zamanlayici\\w*|sayac\\w*|hatirla\\w*)\\b") || has(t, "\\bsonra (bana )?(haber|soyle|uyar|cal)\\w*")) {
                int sec = parseDuration(t);
                if (sec > 0) {
                    String label = "";
                    Matcher lm = Pattern.compile("(?:dakika\\w*|saniye\\w*|saat\\w*|dk|sn)\\s+sonra\\s+(.+?)\\s*(?:diye\\s+)?hat[ıi]rlat", Pattern.UNICODE_CASE | Pattern.CASE_INSENSITIVE).matcher(raw);
                    if (lm.find()) label = lm.group(1).replaceAll("(?i)\\b(bana|beni|benim|bir)\\b", " ").replaceAll("[^\\p{L}\\p{N} ]", "").replaceAll("\\s+", " ").trim();
                    if (label.length() > 60) label = label.substring(0, 60);
                    return one("Tamam.", new JSONObject().put("cmd", "timer_set").put("sec", sec).put("label", label));
                }
            }
            if (has(t, "\\b(sarj\\w*|pil\\w*|batarya\\w*)\\b") && !has(t, "\\b(robot\\w*|supurge\\w*|bilgisayar\\w*|pc|xbox|kumanda\\w*|laptop)\\b"))
                return one("Bakıyorum.", new JSONObject().put("cmd", "battery"));
            if (has(t, "\\b(el fener\\w*|feneri|fener|flas\\w*)\\b") || has(t, "^(isigi|isik) (yak|sondur|ac|kapat)\\w*$")) {
                if (has(t, "\\b(kapat\\w*|sondur\\w*|kapa)\\b")) return one("Fener kapandı.", new JSONObject().put("cmd", "torch_off"));
                if (has(t, "\\b(ac\\w*|yak\\w*|calistir\\w*)\\b")) return one("Fener açıldı.", new JSONObject().put("cmd", "torch_on"));
                return null;
            }
            if (has(t, "\\b(sarki\\w*|muzi[kg]\\w*|parca\\w*)\\b") && !has(t, "\\b(bilgisayar\\w*|pc\\w*|masaustu\\w*|laptop\\w*)\\b")) {
                if (has(t, "\\b(sonraki|sirada|atla\\w*|ileri|gec\\w*)\\b")) return one("Tamam.", new JSONObject().put("cmd", "media_next"));
                if (has(t, "\\b(onceki|geri)\\b") || has(t, "\\bbasa sar\\w*")) return one("Tamam.", new JSONObject().put("cmd", "media_prev"));
                if (has(t, "\\b(durdur\\w*|duraklat\\w*|oynat\\w*|devam\\w*|baslat\\w*|cal\\w*|kes)\\b")) return one("Tamam.", new JSONObject().put("cmd", "media_playpause"));
            }
            if (!has(t, "\\btelefon\\w*\\b")) return null;
            if (has(t, "\\b(kilitle\\w*|kilit)\\b") || (has(t, "\\bekran\\w*\\b") && has(t, "\\b(kapat\\w*|sondur\\w*|karart\\w*)\\b")))
                return one("Ekran kapanıyor.", new JSONObject().put("cmd", "screen_off"));
            if (has(t, "\\bses\\w*\\b")) {
                if (has(t, "\\b(sessiz|sessize)\\b")) return one("Telefon sessize alındı.", new JSONObject().put("cmd", "vol_set").put("level", 0));
                Matcher n = Pattern.compile("\\b(\\d{1,3})\\b").matcher(t);
                if (n.find()) { int lv = Math.min(100, Integer.parseInt(n.group(1))); return one("Telefonun sesi yüzde " + lv + ".", new JSONObject().put("cmd", "vol_set").put("level", lv)); }
                if (has(t, "\\b(kis\\w*|azalt\\w*|alcalt\\w*|dusur\\w*)\\b")) return one("Telefonun sesi kısıldı.", new JSONObject().put("cmd", "vol_down"));
                if (has(t, "\\b(yukselt\\w*|art\\w*|ac\\w*|fazla|cogalt\\w*)\\b")) return one("Telefonun sesi artırıldı.", new JSONObject().put("cmd", "vol_up"));
            }
        } catch (Exception ignored) { }
        return null;
    }
}
