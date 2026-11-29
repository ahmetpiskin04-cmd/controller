package com.evim.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Telefon yeniden başlayınca ya da uygulama güncellenince bekleyen alarm ve zamanlayıcıları yeniden kurar. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String a = intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(a) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) {
            Context c = context.getApplicationContext();
            PhoneControl.rescheduleAll(c);
            // Android 14+ arka plandan mikrofon servisini başlatmaya izin vermez: güncelleme/yeniden başlatma sonrası dinleme kendiliğinden açılmaz.
            // "Hiç duymuyor" sanılmasın diye, dinleme açıksa dokununca uygulamayı (ve dinlemeyi) açan bir bildirim bırak.
            if (c.getSharedPreferences("evim", Context.MODE_PRIVATE).getBoolean(MainActivity.KEY_WAKE, false)) {
                WakeWatchReceiver.arm(c);
                PhoneControl.notifyAlert(c, "Dinleme kapalı. \"Jarvis\" demeden önce buraya dokunup uygulamayı bir kez aç.");
            }
        }
    }
}
