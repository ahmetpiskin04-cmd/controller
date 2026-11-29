package com.evim.app;

import android.app.admin.DeviceAdminReceiver;

/** Yalnızca "ekranı kapat" için: cihaz yöneticisi olarak kilitleme izni (force-lock). Başka hiçbir yetki istemez. */
public class PhoneAdmin extends DeviceAdminReceiver { }
