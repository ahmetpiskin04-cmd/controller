// Monitör motoru: gerçek parlaklık (DDC/CI), güç, yazılımla karartma katmanı, mavi ışık filtresi ve ayarların saklanması.
// Ajandan bağımsız çalışır; telefondan komut gelince ajan bunu Api üzerinden bu motora iletir.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;

namespace Kumanda
{
    class MonitorInfo
    {
        public int Index;
        public string Name;
        public int Brightness;
        public bool Off;
        public bool Pending;     // uyanıyor, henüz DDC'ye cevap vermiyor
        public bool Soft;        // yazılımla karartılan monitör (DDC yok)
        public int Blue = -1;    // -1: bu monitörde mavi ışık filtresi tanımlı değil
    }

    class Engine
    {
        public const int SoftIndex = 9;      // yazılım karartmalı monitörün sıra numarası
        public const int SoftMin = 15;       // ekran tamamen kararmasın

        class Ddc { public int Index; public string Name; public int Brightness; public int Power; }
        class Seen { public string Name; public int Brightness; }
        class Applied { public int Level; public double[] M; }
        class Overlay { public Window Win; public System.Drawing.Rectangle Bounds; public string Device; public IntPtr Handle; }

        readonly Dispatcher ui;
        readonly object sync = new object();       // durum alanları
        readonly object ddcLock = new object();    // DDC çağrıları sırayla
        readonly object gammaLock = new object();  // renk eğrisi işleri sırayla
        readonly string stateFile;
        readonly string configFile;

        string softMatch;                                                    // null: yazılım karartma tanımlı değil
        readonly Dictionary<int, string> blueMap = new Dictionary<int, string>();
        readonly Dictionary<int, int> blue = new Dictionary<int, int>();
        int dim = 100;
        bool blackout;
        readonly Dictionary<int, Seen> seen = new Dictionary<int, Seen>();
        readonly Dictionary<int, DateTime> hold = new Dictionary<int, DateTime>();
        readonly Dictionary<string, Applied> applied = new Dictionary<string, Applied>();
        readonly List<Overlay> overlays = new List<Overlay>();               // yalnızca arayüz iş parçacığında
        Timer gammaTimer;
        DispatcherTimer overlayTimer;

        public Engine(Dispatcher ui)
        {
            this.ui = ui;
            string dir = Environment.GetEnvironmentVariable("EVIM_DIR");
            if (string.IsNullOrEmpty(dir)) dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".evim");
            configFile = Path.Combine(dir, "agent.json");      // yalnızca softDim ve blueLight okunur
            stateFile = Path.Combine(dir, "monitor-state.json");
        }

        static bool ValidMatch(string s) { return s != null && Regex.IsMatch(s, @"^[\w-]{1,32}$"); }

        static string ReadText(string path) { return File.ReadAllText(path, Encoding.UTF8).TrimStart('﻿'); }

        void LoadConfig()
        {
            try
            {
                Dictionary<string, object> cfg = new JavaScriptSerializer().DeserializeObject(ReadText(configFile)) as Dictionary<string, object>;
                if (cfg == null) return;
                Dictionary<string, object> soft = cfg.ContainsKey("softDim") ? cfg["softDim"] as Dictionary<string, object> : null;
                if (soft != null && soft.ContainsKey("match") && ValidMatch(soft["match"] as string)) softMatch = (string)soft["match"];
                Dictionary<string, object> bl = cfg.ContainsKey("blueLight") ? cfg["blueLight"] as Dictionary<string, object> : null;
                if (bl != null)
                    foreach (KeyValuePair<string, object> kv in bl)
                    {
                        int i;
                        if (int.TryParse(kv.Key, out i) && i >= 0 && i <= 9 && ValidMatch(kv.Value as string)) blueMap[i] = (string)kv.Value;
                    }
            }
            catch (Exception) { }
        }

        public void Start()
        {
            LoadConfig();
            gammaTimer = new Timer(delegate { try { GammaTick(); } catch (Exception) { } }, null, 2000, 2000);   // eğri sıfırlanırsa geri uygula
            overlayTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
            overlayTimer.Tick += delegate { UpdateOverlayUi(); };
            overlayTimer.Start();
            Microsoft.Win32.SystemEvents.DisplaySettingsChanged += delegate
            {
                UpdateOverlay();
                ThreadPool.QueueUserWorkItem(delegate { try { GammaTick(); } catch (Exception) { } });
            };
            // Monitör listesini baştan oku (güç komutları için adlar gerekir), ekranlar oturunca eski ayarları geri yükle.
            ThreadPool.QueueUserWorkItem(delegate { try { List(); } catch (Exception) { } });
            DispatcherTimer restore = new DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
            restore.Tick += delegate { restore.Stop(); ThreadPool.QueueUserWorkItem(delegate { try { Restore(); } catch (Exception) { } }); };
            restore.Start();
        }

        public void Shutdown()
        {
            try { if (gammaTimer != null) gammaTimer.Dispose(); } catch (Exception) { }
            lock (gammaLock)
            {
                foreach (string key in new List<string>(applied.Keys)) Gamma.Apply(key, 1, 1, 1);   // renkleri eski haline getir
                applied.Clear();
            }
            foreach (Overlay o in overlays) o.Win.Close();
            overlays.Clear();
        }

        // ---------- Monitör listesi ----------

        IEnumerable<System.Windows.Forms.Screen> Matching(string match)
        {
            return System.Windows.Forms.Screen.AllScreens.Where(delegate(System.Windows.Forms.Screen s)
            {
                return N.MonitorId(s.DeviceName).IndexOf(match, StringComparison.OrdinalIgnoreCase) >= 0;
            });
        }

        List<Ddc> DdcList(int setIndex, int setValue)
        {
            List<Ddc> res = new List<Ddc>();
            lock (ddcLock)
            {
                int idx = 0;
                N.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr h, IntPtr hdc, IntPtr r, IntPtr d)
                {
                    uint n;
                    if (!N.GetNumberOfPhysicalMonitorsFromHMONITOR(h, out n) || n == 0) return true;
                    PHYS[] arr = new PHYS[n];
                    N.GetPhysicalMonitorsFromHMONITOR(h, n, arr);
                    foreach (PHYS p in arr)
                    {
                        uint mn, cu, mx;
                        if (!N.GetMonitorBrightness(p.h, out mn, out cu, out mx) || mx <= mn) continue;
                        if (setIndex == idx) N.SetMonitorBrightness(p.h, (uint)(mn + (mx - mn) * (uint)setValue / 100));
                        N.GetMonitorBrightness(p.h, out mn, out cu, out mx);
                        uint pc, pm;
                        int power = N.GetVCPFeatureAndVCPFeatureReply(p.h, 0xD6, IntPtr.Zero, out pc, out pm) ? (int)pc : 1;   // 1 = açık
                        res.Add(new Ddc { Index = idx, Name = p.desc, Brightness = (int)((cu - mn) * 100 / (mx - mn)), Power = power });
                        idx++;
                    }
                    N.DestroyPhysicalMonitors(n, arr);
                    return true;
                }, IntPtr.Zero);
            }
            return res;
        }

        // Güç: 1 = açık, 4 = bekleme. Monitörü sırası yerine adıyla bulur (beklemedeyken parlaklık okunamayabilir).
        bool DdcPower(string name, uint value)
        {
            bool ok = false;
            lock (ddcLock)
            {
                N.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr h, IntPtr hdc, IntPtr r, IntPtr d)
                {
                    uint n;
                    if (!N.GetNumberOfPhysicalMonitorsFromHMONITOR(h, out n) || n == 0) return true;
                    PHYS[] arr = new PHYS[n];
                    N.GetPhysicalMonitorsFromHMONITOR(h, n, arr);
                    foreach (PHYS p in arr) if (p.desc == name) ok = N.SetVCPFeature(p.h, 0xD6, value) || ok;
                    N.DestroyPhysicalMonitors(n, arr);
                    return true;
                }, IntPtr.Zero);
            }
            return ok;
        }

        public List<MonitorInfo> List()
        {
            List<Ddc> got = DdcList(-1, 0);
            List<MonitorInfo> list = new List<MonitorInfo>();
            lock (sync)
            {
                DateTime now = DateTime.UtcNow;
                foreach (Ddc m in got)
                {
                    seen[m.Index] = new Seen { Name = m.Name, Brightness = m.Brightness };
                    list.Add(new MonitorInfo { Index = m.Index, Name = m.Name, Brightness = m.Brightness, Off = m.Power > 1 });
                }
                foreach (KeyValuePair<int, Seen> kv in seen)
                {
                    int i = kv.Key;
                    if (!list.Any(delegate(MonitorInfo x) { return x.Index == i; }) && hold.ContainsKey(i) && hold[i] > now)
                        list.Add(new MonitorInfo { Index = i, Name = kv.Value.Name, Brightness = kv.Value.Brightness, Pending = true });
                }
                if (softMatch != null)
                    list.Add(new MonitorInfo { Index = SoftIndex, Name = "Yan monitör (yazılım)", Brightness = dim, Soft = true, Off = blackout });
                list.Sort(delegate(MonitorInfo a, MonitorInfo b) { return a.Index.CompareTo(b.Index); });
                foreach (MonitorInfo m in list)
                    if (blueMap.ContainsKey(m.Index)) m.Blue = blue.ContainsKey(m.Index) ? blue[m.Index] : 0;
            }
            return list;
        }

        // ---------- Komutlar ----------

        // kind: null = parlaklık, "blue" = mavi ışık düzeyi, "power" = aç (1) / kapat (0)
        public bool Set(int index, int value, string kind)
        {
            if (index < 0 || index > 9 || value < 0 || value > 100) return false;
            if (kind == "power") return SetPower(index, value == 1);
            if (kind == "blue") return SetBlue(index, value);
            if (kind != null) return false;
            if (index == SoftIndex) return SetDim(Math.Max(SoftMin, value));
            return SetDdcBrightness(index, value);
        }

        // ---------- Gerçek parlaklık: en son değer kazanır ----------
        // Kaydırırken peş peşe komut gelir; hepsi aynı anda DDC kilidine girerse sıra karışır ve eski değer son uygulanabilir
        // (parlaklık sıçrayıp geri döner). Bu yüzden her monitör için sadece en yeni değer tutulur, tek işçi sırayla uygular.
        class Waiter { public ManualResetEvent Done = new ManualResetEvent(false); public bool Ok; }
        class Slot { public int Value; public bool Dirty; public List<Waiter> Waiters = new List<Waiter>(); }
        readonly Dictionary<int, Slot> slots = new Dictionary<int, Slot>();
        readonly object slotLock = new object();
        bool ddcWorker;

        bool SetDdcBrightness(int index, int value)
        {
            Waiter w = new Waiter();
            lock (slotLock)
            {
                Slot s;
                if (!slots.TryGetValue(index, out s)) { s = new Slot(); slots[index] = s; }
                s.Value = value; s.Dirty = true; s.Waiters.Add(w);
                if (!ddcWorker) { ddcWorker = true; ThreadPool.QueueUserWorkItem(delegate { DdcWorker(); }); }
            }
            w.Done.WaitOne(8000);
            return w.Ok;
        }

        void DdcWorker()
        {
            while (true)
            {
                int index = -1, value = 0;
                List<Waiter> batch = null;
                lock (slotLock)
                {
                    foreach (KeyValuePair<int, Slot> kv in slots)
                        if (kv.Value.Dirty)
                        {
                            index = kv.Key; value = kv.Value.Value;
                            batch = kv.Value.Waiters; kv.Value.Waiters = new List<Waiter>(); kv.Value.Dirty = false;
                            break;
                        }
                    if (batch == null) { ddcWorker = false; return; }
                }
                bool ok = false;
                try { ok = DdcSet(index, value); } catch (Exception) { }
                foreach (Waiter w in batch) { w.Ok = ok; w.Done.Set(); }   // aradaki atlanan değerlerin istekleri de bu sonuçla biter
            }
        }

        // Yalnızca ayarla: geri okuma yok (liste okumak ayrıca ~100 ms sürüyor).
        bool DdcSet(int setIndex, int setValue)
        {
            bool found = false;
            lock (ddcLock)
            {
                int idx = 0;
                N.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr h, IntPtr hdc, IntPtr r, IntPtr d)
                {
                    uint n;
                    if (!N.GetNumberOfPhysicalMonitorsFromHMONITOR(h, out n) || n == 0) return true;
                    PHYS[] arr = new PHYS[n];
                    N.GetPhysicalMonitorsFromHMONITOR(h, n, arr);
                    foreach (PHYS p in arr)
                    {
                        uint mn, cu, mx;
                        if (!N.GetMonitorBrightness(p.h, out mn, out cu, out mx) || mx <= mn) continue;
                        if (idx == setIndex) found = N.SetMonitorBrightness(p.h, (uint)(mn + (mx - mn) * (uint)setValue / 100)) || found;
                        idx++;
                    }
                    N.DestroyPhysicalMonitors(n, arr);
                    return true;
                }, IntPtr.Zero);
            }
            return found;
        }

        bool SetPower(int index, bool on)
        {
            if (index == SoftIndex)
            {
                if (softMatch == null) return false;
                lock (sync) blackout = !on;
                UpdateOverlay();
                return true;
            }
            string name;
            lock (sync)
            {
                Seen s;
                if (!seen.TryGetValue(index, out s)) return false;
                name = s.Name;
                hold[index] = DateTime.UtcNow.AddSeconds(25);   // uyanırken monitör birkaç saniye DDC'ye cevap vermez; kartı kaybetme
            }
            return DdcPower(name, on ? 1u : 4u);
        }

        bool SetDim(int level)
        {
            if (softMatch == null) return false;
            lock (sync) { dim = level; blackout = false; }
            UpdateOverlay();
            SaveState();
            return true;
        }

        bool SetBlue(int index, int level)
        {
            if (!blueMap.ContainsKey(index)) return false;
            lock (sync) blue[index] = level;
            SaveState();
            GammaTick();
            return true;
        }

        // ---------- Mavi ışık (renk eğrisi) ----------

        void GammaTick()
        {
            lock (gammaLock)
            {
                Dictionary<int, int> levels;
                lock (sync) levels = new Dictionary<int, int>(blue);
                foreach (KeyValuePair<int, string> kv in blueMap)
                {
                    int level = levels.ContainsKey(kv.Key) ? levels[kv.Key] : 0;
                    foreach (System.Windows.Forms.Screen s in Matching(kv.Value))
                    {
                        string key = s.DeviceName;
                        Applied prev;
                        applied.TryGetValue(key, out prev);
                        if (level <= 0)
                        {
                            if (prev != null) { Gamma.Apply(key, 1, 1, 1); applied.Remove(key); }
                            continue;
                        }
                        // Aynı düzey ve eğri yerindeyse dokunma; Windows ya da başka uygulama sıfırladıysa yeniden uygula.
                        if (prev != null && prev.Level == level && Gamma.Same(key, prev.M)) continue;
                        // Windows aşırı değişimleri reddedebilir; kabul edilene kadar gücü kademeli düşür.
                        double[] m = null;
                        for (int t = level; t > 0 && m == null; t -= 10)
                        {
                            double[] c = Gamma.Mult(t);
                            if (Gamma.Apply(key, c[0], c[1], c[2])) m = c;
                        }
                        if (m != null) applied[key] = new Applied { Level = level, M = m };
                    }
                }
            }
        }

        // ---------- Yazılımla karartma katmanı ----------

        // Opaklık doğrusal değil: ekranın gamma'sı yüzünden %15'te doğrusal (0,85) katman neredeyse siyah olurdu; kareköküyle algılanan parlaklık daha dengeli.
        void UpdateOverlay() { ui.BeginInvoke(new Action(UpdateOverlayUi)); }

        // Arayüz iş parçacığında: opaklığı hesapla, gerekirse katmanları oluştur/kaldır.
        void UpdateOverlayUi()
        {
            if (softMatch == null) return;
            double opacity;
            lock (sync) opacity = blackout ? 1.0 : dim >= 100 ? 0.0 : Math.Min(0.85, 1.0 - Math.Pow(dim / 100.0, 1.0 / 2.0));
            if (opacity <= 0)
            {
                foreach (Overlay o in overlays) o.Win.Close();
                overlays.Clear();
                return;
            }
            List<System.Windows.Forms.Screen> screens = Matching(softMatch).ToList();
            for (int i = overlays.Count - 1; i >= 0; i--)
            {
                Overlay o = overlays[i];
                System.Windows.Forms.Screen s = screens.FirstOrDefault(delegate(System.Windows.Forms.Screen x) { return x.DeviceName == o.Device; });
                if (s == null || s.Bounds != o.Bounds) { o.Win.Close(); overlays.RemoveAt(i); }
            }
            foreach (System.Windows.Forms.Screen s in screens)
            {
                System.Windows.Forms.Screen cur = s;
                Overlay o = overlays.FirstOrDefault(delegate(Overlay x) { return x.Device == cur.DeviceName; });
                if (o == null) { o = CreateOverlay(s); overlays.Add(o); }
                o.Win.Opacity = opacity;
                N.SetWindowPos(o.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);   // hep en üstte kalsın
            }
        }

        // Tıklamaları geçiren, görev çubuğunda görünmeyen, odak almayan siyah pencere.
        Overlay CreateOverlay(System.Windows.Forms.Screen s)
        {
            Window w = new Window
            {
                WindowStyle = WindowStyle.None, AllowsTransparency = true, Background = Brushes.Black, ShowInTaskbar = false,
                Topmost = true, ShowActivated = false, ResizeMode = ResizeMode.NoResize, Focusable = false, Opacity = 0,
                Left = s.Bounds.X, Top = s.Bounds.Y, Width = 100, Height = 100
            };
            w.Show();
            IntPtr h = new WindowInteropHelper(w).Handle;
            N.SetWindowLong(h, -20, N.GetWindowLong(h, -20) | 0x80000 | 0x20 | 0x80 | 0x08000000);   // katmanlı, tıklama geçir, araç penceresi, odaksız
            N.SetWindowPos(h, new IntPtr(-1), s.Bounds.X, s.Bounds.Y, s.Bounds.Width, s.Bounds.Height, 0x0010 | 0x0040);
            return new Overlay { Win = w, Bounds = s.Bounds, Device = s.DeviceName, Handle = h };
        }

        // ---------- Ayarların saklanması ----------
        // Yazılımla ayarlanan değerler (karartma, mavi ışık) bilgisayar kapanınca sıfırlanır; diske yazıp açılışta geri yükleriz.
        // ViewSonic'in gerçek parlaklığını monitör kendi belleğinde saklar, geri yazmayız (monitör tuşlarıyla yaptığınız değişiklik ezilmesin).
        // "Kapalı" durumları (siyah örtü, bekleme) bilerek kaydedilmez: bilgisayar açılınca ekranlar açık gelir.

        void SaveState()
        {
            try
            {
                Dictionary<string, object> d = new Dictionary<string, object>();
                Dictionary<string, object> b = new Dictionary<string, object>();
                lock (sync)
                {
                    d["dim"] = dim;
                    foreach (KeyValuePair<int, int> kv in blue) b[kv.Key.ToString()] = kv.Value;
                }
                d["blue"] = b;
                Directory.CreateDirectory(Path.GetDirectoryName(stateFile));
                File.WriteAllText(stateFile, new JavaScriptSerializer().Serialize(d), new UTF8Encoding(false));
            }
            catch (Exception) { }
        }

        void Restore()
        {
            Dictionary<string, object> s;
            try { s = new JavaScriptSerializer().DeserializeObject(ReadText(stateFile)) as Dictionary<string, object>; }
            catch (Exception) { return; }
            if (s == null) return;
            if (softMatch != null && s.ContainsKey("dim"))
            {
                int d = Convert.ToInt32(s["dim"]);
                if (d >= SoftMin && d < 100) SetDim(d);
            }
            Dictionary<string, object> b = s.ContainsKey("blue") ? s["blue"] as Dictionary<string, object> : null;
            if (b != null)
                foreach (KeyValuePair<string, object> kv in b)
                {
                    int i, l = Convert.ToInt32(kv.Value);
                    if (int.TryParse(kv.Key, out i) && blueMap.ContainsKey(i) && l > 0 && l <= 100) SetBlue(i, l);
                }
        }
    }
}
