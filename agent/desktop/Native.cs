// Windows çağrıları (DDC/CI, ekran renk eğrisi, pencere stilleri, ekran gücü).
using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace Kumanda
{
    internal delegate bool EnumProc(IntPtr h, IntPtr hdc, IntPtr rect, IntPtr data);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    internal struct DISPLAY_DEVICE
    {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    internal struct PHYS
    {
        public IntPtr h;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string desc;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct RAMP
    {
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)] public ushort[] R;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)] public ushort[] G;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)] public ushort[] B;
    }

    internal static class N
    {
        [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, EnumProc cb, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool EnumDisplayDevices(string dev, uint i, ref DISPLAY_DEVICE d, uint flags);
        [DllImport("dxva2.dll")] public static extern bool GetNumberOfPhysicalMonitorsFromHMONITOR(IntPtr h, out uint n);
        [DllImport("dxva2.dll")] public static extern bool GetPhysicalMonitorsFromHMONITOR(IntPtr h, uint n, [Out] PHYS[] arr);
        [DllImport("dxva2.dll")] public static extern bool DestroyPhysicalMonitors(uint n, PHYS[] arr);
        [DllImport("dxva2.dll")] public static extern bool GetMonitorBrightness(IntPtr h, out uint min, out uint cur, out uint max);
        [DllImport("dxva2.dll")] public static extern bool SetMonitorBrightness(IntPtr h, uint v);
        [DllImport("dxva2.dll")] public static extern bool GetVCPFeatureAndVCPFeatureReply(IntPtr h, byte code, IntPtr type, out uint cur, out uint max);
        [DllImport("dxva2.dll")] public static extern bool SetVCPFeature(IntPtr h, byte code, uint value);
        [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateDC(string drv, string dev, string port, IntPtr init);
        [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] public static extern bool SetDeviceGammaRamp(IntPtr dc, ref RAMP r);
        [DllImport("gdi32.dll")] public static extern bool GetDeviceGammaRamp(IntPtr dc, ref RAMP r);
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
        [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hgt, uint flags);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, int m, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] public static extern void mouse_event(int f, int dx, int dy, int d, int e);

        // Ekran adından (\\.\DISPLAY2) monitör kimliğini (MONITOR\CAS2000\...) bulur.
        public static string MonitorId(string screen)
        {
            DISPLAY_DEVICE d = new DISPLAY_DEVICE();
            d.cb = Marshal.SizeOf(d);
            return EnumDisplayDevices(screen, 0, ref d, 0) ? d.DeviceID : "";
        }

        // Tüm ekranlar için Windows'un monitör gücü mesajı; açarken uyandırmak için fareyi 1 piksel oynatıp geri alır.
        public static void ScreenPower(bool on)
        {
            PostMessage(new IntPtr(0xFFFF), 0x0112, new IntPtr(0xF170), new IntPtr(on ? -1 : 2));
            if (on)
            {
                Thread.Sleep(300);
                mouse_event(1, 1, 0, 0, 0);
                mouse_event(1, -1, 0, 0, 0);
            }
        }
    }

    // Ekran renk eğrisi (gamma) ile mavi ışık filtresi.
    internal static class Gamma
    {
        static double Clamp(double v) { return Math.Max(0.0, Math.Min(255.0, v)); }

        // Renk sıcaklığından (Kelvin) kanal değerleri (0..255).
        static double[] Rgb(double kelvin)
        {
            double t = kelvin / 100;
            double r = t <= 66 ? 255 : 329.698727446 * Math.Pow(t - 60, -0.1332047592);
            double g = t <= 66 ? 99.4708025861 * Math.Log(t) - 161.1195681661 : 288.1221695283 * Math.Pow(t - 60, -0.0755148492);
            double b = t >= 66 ? 255 : (t <= 19 ? 0 : 138.5177312231 * Math.Log(t - 10) - 305.0447927307);
            return new double[] { Clamp(r), Clamp(g), Clamp(b) };
        }

        // Güç 0..100 -> 6500..3400 K; 6500 K = değişiklik yok. Kanal çarpanlarını döndürür.
        public static double[] Mult(int strength)
        {
            double[] c = Rgb(6500 - (strength / 100.0) * (6500 - 3400));
            double[] r0 = Rgb(6500);
            return new double[] { Math.Min(1.0, c[0] / r0[0]), Math.Min(1.0, c[1] / r0[1]), Math.Min(1.0, c[2] / r0[2]) };
        }

        static RAMP NewRamp()
        {
            RAMP r = new RAMP();
            r.R = new ushort[256]; r.G = new ushort[256]; r.B = new ushort[256];
            return r;
        }

        public static bool Apply(string screen, double r, double g, double b)
        {
            RAMP ramp = NewRamp();
            for (int i = 0; i < 256; i++)
            {
                ramp.R[i] = (ushort)Math.Min(65535, Math.Round(i * 257.0 * r));
                ramp.G[i] = (ushort)Math.Min(65535, Math.Round(i * 257.0 * g));
                ramp.B[i] = (ushort)Math.Min(65535, Math.Round(i * 257.0 * b));
            }
            IntPtr dc = N.CreateDC(screen, null, null, IntPtr.Zero);
            if (dc == IntPtr.Zero) return false;
            bool ok = N.SetDeviceGammaRamp(dc, ref ramp);
            N.DeleteDC(dc);
            return ok;
        }

        // Ekranın şimdiki eğrisi istenenle uyuşuyor mu? (Windows ya da başka uygulama sıfırladıysa false)
        public static bool Same(string screen, double[] m)
        {
            RAMP ramp = NewRamp();
            IntPtr dc = N.CreateDC(screen, null, null, IntPtr.Zero);
            if (dc == IntPtr.Zero) return false;
            bool ok = N.GetDeviceGammaRamp(dc, ref ramp);
            N.DeleteDC(dc);
            if (!ok) return false;
            return Math.Abs(ramp.R[255] / 65535.0 - m[0]) < 0.02 && Math.Abs(ramp.G[255] / 65535.0 - m[1]) < 0.02 && Math.Abs(ramp.B[255] / 65535.0 - m[2]) < 0.02;
        }
    }
}
