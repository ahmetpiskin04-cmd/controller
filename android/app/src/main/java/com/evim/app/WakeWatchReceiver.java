package com.evim.app;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;

/**
 * Dinleme bekçisi: "sesle uyandır" açıkken servis sistem tarafından kapatıldıysa (pil yönetimi, bellek) kimse fark etmeden Jarvis hiç duymaz.
 * Her 15 dakikada bir uyanır; servis çalışmıyorsa dokununca uygulamayı (ve dinlemeyi) açan sabit bir bildirim bırakır.
 * Android 14 arka plandan mikrofon servisini başlatmaya izin vermediği için kendiliğinden yeniden başlatamaz, yalnızca haber verir.
 */
public class WakeWatchReceiver extends BroadcastReceiver {
    static final int NOTE_ID = 7101;
    private static final long EVERY_MS = 15 * 60 * 1000L;

    private static PendingIntent pending(Context c) {
        return PendingIntent.getBroadcast(c, 7102, new Intent(c, WakeWatchReceiver.class), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Bir sonraki kontrolü kurar (her çalışışta kendini yeniler). */
    static void arm(Context c) {
        try {
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            if (am != null) am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + EVERY_MS, pending(c));
        } catch (Exception ignored) { }
    }

    static void cancel(Context c) {
        try {
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            if (am != null) am.cancel(pending(c));
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTE_ID);
        } catch (Exception ignored) { }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        Context c = context.getApplicationContext();
        if (!c.getSharedPreferences("evim", Context.MODE_PRIVATE).getBoolean(MainActivity.KEY_WAKE, false)) { cancel(c); return; }   // dinleme kapatıldı: bekçi de durur
        if (!WakeService.running) notifyDeaf(c, "Dinleme durmuş (sistem uygulamayı kapatmış olabilir). Buraya dokununca yeniden açılır.");
        arm(c);
    }

    /** Tek, sabit numaralı "Jarvis seni duymuyor" bildirimi (üst üste binmez); dokununca uygulama açılır, dinleme yeniden başlar. */
    static void notifyDeaf(Context c, String text) {
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm.getNotificationChannel("alerts") == null) nm.createNotificationChannel(new NotificationChannel("alerts", "Uyarılar", NotificationManager.IMPORTANCE_DEFAULT));
            PendingIntent open = PendingIntent.getActivity(c, 0, new Intent(c, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
            nm.notify(NOTE_ID, new Notification.Builder(c, "alerts").setSmallIcon(android.R.drawable.ic_dialog_alert)
                    .setContentTitle("Jarvis seni duymuyor").setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text))
                    .setContentIntent(open).setAutoCancel(true).build());
        } catch (Exception ignored) { }
    }

    static void clearDeaf(Context c) {
        try { ((NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE)).cancel(NOTE_ID); } catch (Exception ignored) { }
    }
}
