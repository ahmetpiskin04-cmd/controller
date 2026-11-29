// Windows ana ses seviyesi (varsayılan çalma cihazı): okur ve ayarlar.
// Not: 3,5 mm jaklı kulaklıkların kablo üzerindeki tekerleği analog bir ses kısıcıdır; Windows ona erişemez.
// Burada ayarlanan, Windows'un kendi ses seviyesidir.
using System;
using System.Runtime.InteropServices;

namespace Kumanda
{
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints_Unused();   // yalnızca COM sıra numarası için
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice
    {
        int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    }

    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioEndpointVolume
    {
        int RegisterControlChangeNotify(IntPtr p);
        int UnregisterControlChangeNotify(IntPtr p);
        int GetChannelCount(out uint n);
        int SetMasterVolumeLevel(float level, ref Guid ctx);
        int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
        int GetMasterVolumeLevel(out float level);
        int GetMasterVolumeLevelScalar(out float level);
        int SetChannelVolumeLevel(uint ch, float level, ref Guid ctx);
        int SetChannelVolumeLevelScalar(uint ch, float level, ref Guid ctx);
        int GetChannelVolumeLevel(uint ch, out float level);
        int GetChannelVolumeLevelScalar(uint ch, out float level);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumeratorCom { }

    static class Audio
    {
        static IAudioEndpointVolume Open()
        {
            IMMDeviceEnumerator en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
            IMMDevice dev;
            if (en.GetDefaultAudioEndpoint(0, 1, out dev) != 0 || dev == null) return null;   // 0 = çalma, 1 = multimedya
            Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
            object o;
            if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return null;
            return o as IAudioEndpointVolume;
        }

        public static bool Get(out int level, out bool muted)
        {
            level = 0; muted = false;
            try
            {
                IAudioEndpointVolume v = Open();
                if (v == null) return false;
                float f; bool m;
                if (v.GetMasterVolumeLevelScalar(out f) != 0) return false;
                if (v.GetMute(out m) != 0) return false;
                level = (int)Math.Round(f * 100); muted = m;
                return true;
            }
            catch (Exception) { return false; }
        }

        public static bool SetLevel(int level)
        {
            try
            {
                IAudioEndpointVolume v = Open();
                if (v == null) return false;
                Guid ctx = Guid.Empty;
                if (level < 0) level = 0;
                if (level > 100) level = 100;
                if (v.SetMasterVolumeLevelScalar(level / 100f, ref ctx) != 0) return false;
                if (level > 0) v.SetMute(false, ref ctx);   // sesi açınca sessiz modu da kaldır
                return true;
            }
            catch (Exception) { return false; }
        }

        public static bool SetMute(bool mute)
        {
            try
            {
                IAudioEndpointVolume v = Open();
                if (v == null) return false;
                Guid ctx = Guid.Empty;
                return v.SetMute(mute, ref ctx) == 0;
            }
            catch (Exception) { return false; }
        }
    }
}
