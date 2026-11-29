package com.evim.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** AlarmManager.setAlarmClock vakti gelince çağrılır: kaydı bulup bildirim ve duyuruyu yaptırır. */
public class ReminderReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent.getBooleanExtra("stop", false)) { PhoneControl.stopSound(context.getApplicationContext(), intent.getIntExtra("nid", 0)); return; }   // "Kapat" ya da bildirim kaydırıldı
        long id = intent.getLongExtra("id", 0);
        if (id == 0) PhoneControl.dbg(context.getApplicationContext(), "alıcı çağrıldı ama id yok");
        if (id != 0) PhoneControl.fire(context.getApplicationContext(), id);
    }
}
