package com.evim.app;

import android.content.Context;
import android.database.Cursor;
import android.provider.ContactsContract;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Rehberde ada göre kişi bulur. Eşleştirme telefonun içinde yapılır; rehber hiçbir yere gönderilmez. */
final class Contacts {
    private Contacts() { }

    static final class Match {
        final String name, number;
        final boolean mobile;
        Match(String name, String number, boolean mobile) { this.name = name; this.number = number; this.mobile = mobile; }
    }

    /** En iyi eşleşen kişiler (aynı skorlular birlikte döner; çok sayıda ise çağıran "hangisi?" diye sorar). Boş liste: bulunamadı. */
    static List<Match> find(Context c, String query) {
        Map<Long, Match> best = new LinkedHashMap<>();
        try (Cursor cur = c.getContentResolver().query(ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                new String[]{ContactsContract.CommonDataKinds.Phone.CONTACT_ID, ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                        ContactsContract.CommonDataKinds.Phone.NUMBER, ContactsContract.CommonDataKinds.Phone.TYPE}, null, null, null)) {
            while (cur != null && cur.moveToNext()) {
                String name = cur.getString(1), num = cur.getString(2);
                if (name == null || num == null) continue;
                boolean mob = cur.getInt(3) == ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE;
                Match old = best.get(cur.getLong(0));
                if (old == null || (mob && !old.mobile)) best.put(cur.getLong(0), new Match(name, num.replaceAll("[^0-9+]", ""), mob));   // kişinin cep numarası varsa onu seç
            }
        } catch (Exception ignored) { }
        int top = 0;
        for (Match m : best.values()) top = Math.max(top, LocalCommands.matchScore(query, m.name));
        List<Match> out = new ArrayList<>();
        if (top <= 0) return out;
        for (Match m : best.values()) if (LocalCommands.matchScore(query, m.name) == top) out.add(m);
        return out;
    }
}
