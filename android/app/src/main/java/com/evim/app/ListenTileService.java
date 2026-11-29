package com.evim.app;

import android.app.PendingIntent;
import android.content.Intent;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;

/** Hızlı ayarlar karosu: dokununca uyandırma cümlesi beklemeden dinler (sesle uyandırma açıksa); kapalıysa uygulamayı açar. */
public class ListenTileService extends TileService {
    @Override
    public void onStartListening() {
        Tile t = getQsTile();
        if (t == null) return;
        t.setLabel("Asistan");
        t.setIcon(Icon.createWithResource(this, android.R.drawable.ic_btn_speak_now));
        t.setState(WakeService.running ? Tile.STATE_ACTIVE : Tile.STATE_INACTIVE);
        t.updateTile();
    }

    @Override
    public void onClick() {
        if (WakeService.running) {
            startService(new Intent(this, WakeService.class).setAction(WakeService.ACTION_LISTEN));
            return;
        }
        Intent i = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (Build.VERSION.SDK_INT >= 34) startActivityAndCollapse(PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE));
        else startActivityAndCollapse(i);
    }
}
