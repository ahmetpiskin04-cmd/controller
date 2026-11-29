package com.evim.app;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import java.util.ArrayList;
import java.util.List;

/**
 * "Bildirimlerimi oku", "kim yazdı", "cevap ver: geliyorum". Kullanıcı Ayarlar'dan bildirim erişimini açarsa çalışır.
 * Bildirimler yalnızca bellekte tutulur (diske yazılmaz, sunucuya gönderilmez); bildirim kapanınca listeden düşer.
 * Cevap, bildirimin kendi "Yanıtla" düğmesi üzerinden gider (WhatsApp, Telegram, SMS...): rastgele bir kişiye mesaj atılamaz.
 */
public class NotifService extends NotificationListenerService {
    private static final class Item {
        String key, app, who, text;
        long at;
        boolean msg;
        Notification.Action reply;
    }

    private static final List<Item> LIST = new ArrayList<>();
    private static volatile boolean connected;

    @Override
    public void onListenerConnected() {
        connected = true;
        try { for (StatusBarNotification s : getActiveNotifications()) add(this, s); } catch (Exception ignored) { }
    }

    @Override
    public void onListenerDisconnected() { connected = false; }

    @Override
    public void onNotificationPosted(StatusBarNotification s) { add(this, s); }

    @Override
    public void onNotificationRemoved(StatusBarNotification s) {
        synchronized (LIST) { for (int i = LIST.size() - 1; i >= 0; i--) if (LIST.get(i).key.equals(s.getKey())) LIST.remove(i); }
    }

    private static void add(Context c, StatusBarNotification s) {
        try {
            Notification n = s.getNotification();
            if (n == null || c.getPackageName().equals(s.getPackageName())) return;
            if ((n.flags & (Notification.FLAG_ONGOING_EVENT | Notification.FLAG_GROUP_SUMMARY)) != 0) return;
            Bundle e = n.extras;
            CharSequence title = e.getCharSequence(Notification.EXTRA_TITLE), big = e.getCharSequence(Notification.EXTRA_BIG_TEXT), text = e.getCharSequence(Notification.EXTRA_TEXT);
            String body = String.valueOf(big != null ? big : text != null ? text : "").trim();
            if (body.isEmpty() && title == null) return;
            Item it = new Item();
            it.key = s.getKey();
            it.who = title == null ? "" : title.toString().trim();
            it.text = body.length() > 300 ? body.substring(0, 300) : body;
            it.at = s.getPostTime();
            try {
                PackageManager pm = c.getPackageManager();
                it.app = pm.getApplicationLabel(pm.getApplicationInfo(s.getPackageName(), 0)).toString();
            } catch (Exception ex) { it.app = s.getPackageName(); }
            if (n.actions != null) for (Notification.Action a : n.actions) {
                if (a.getRemoteInputs() != null && a.getRemoteInputs().length > 0 && a.actionIntent != null) { it.reply = a; break; }
            }
            it.msg = it.reply != null || Notification.CATEGORY_MESSAGE.equals(n.category);
            synchronized (LIST) {
                for (int i = LIST.size() - 1; i >= 0; i--) if (LIST.get(i).key.equals(it.key)) LIST.remove(i);
                LIST.add(0, it);
                while (LIST.size() > 20) LIST.remove(LIST.size() - 1);
            }
        } catch (Exception ignored) { }
    }

    static boolean enabled(Context c) {
        String s = Settings.Secure.getString(c.getContentResolver(), "enabled_notification_listeners");
        return s != null && s.contains(c.getPackageName());
    }

    private static String gate(Context c) {
        if (!enabled(c)) return "Bildirimleri okumak için uygulamanın Ayarlar bölümünden bildirim erişimini aç.";
        if (!connected) return "Bildirim servisi henüz hazır değil, biraz sonra tekrar dene.";
        return null;
    }

    /** En yeni birkaç bildirimi (ya da yalnızca mesajları) okunacak metne çevirir. */
    static String readOut(Context c, boolean msgsOnly) {
        String g = gate(c);
        if (g != null) return g;
        StringBuilder sb = new StringBuilder();
        int n = 0;
        synchronized (LIST) {
            for (Item it : LIST) {
                if (msgsOnly && !it.msg) continue;
                String t = it.text.length() > 140 ? it.text.substring(0, 140) : it.text;
                sb.append(n > 0 ? " " : "").append(it.app).append(", ").append(it.who.isEmpty() ? "" : it.who + ": ").append(t.replaceAll("\\s+", " ")).append(".");
                if (++n >= 4) break;
            }
        }
        return n == 0 ? (msgsOnly ? "Yeni mesaj yok." : "Yeni bildirim yok.") : n + " " + (msgsOnly ? "mesaj" : "bildirim") + " var. " + sb;
    }

    /** En son gelen ve yanıtlanabilen mesajı yanıtlar. Kime gittiğini söyler. */
    static String reply(Context c, String text) {
        String g = gate(c);
        if (g != null) return g;
        text = text == null ? "" : text.trim();
        if (text.isEmpty()) return "Ne yazayım? Cevap ver, diyip mesajı söyle.";
        Item target = null;
        synchronized (LIST) { for (Item it : LIST) if (it.reply != null) { target = it; break; } }
        if (target == null) return "Yanıtlayabileceğim bir mesaj bulamadım.";
        return send(c, target, text);
    }

    /** Adı eşleşen kişiden gelmiş, yanıtlanabilir bir bildirim varsa doğrudan oradan yanıtlar; yoksa null (WhatsApp'ı açmak gerekir). */
    static String replyTo(Context c, String name, String text) {
        if (!enabled(c) || !connected) return null;
        String n = LocalCommands.norm(name == null ? "" : name);
        if (n.isEmpty()) return null;
        Item target = null;
        synchronized (LIST) {
            for (Item it : LIST) {
                if (it.reply == null || !"WhatsApp".equalsIgnoreCase(it.app)) continue;
                String w = LocalCommands.norm(it.who);
                if (!w.isEmpty() && (w.contains(n) || n.contains(w))) { target = it; break; }
            }
        }
        return target == null ? null : send(c, target, text);
    }

    private static String send(Context c, Item target, String text) {
        try {
            RemoteInput[] ris = target.reply.getRemoteInputs();
            Intent i = new Intent();
            Bundle b = new Bundle();
            for (RemoteInput ri : ris) b.putCharSequence(ri.getResultKey(), text);
            RemoteInput.addResultsToIntent(ris, i, b);
            target.reply.actionIntent.send(c, 0, i);
            return target.who + " kişisine " + target.app + " üzerinden yanıtladım: " + text;
        } catch (PendingIntent.CanceledException e) {
            return "Yanıt gönderilemedi, mesaj artık açık değil.";
        } catch (Exception e) {
            return "Yanıt gönderilemedi.";
        }
    }
}
