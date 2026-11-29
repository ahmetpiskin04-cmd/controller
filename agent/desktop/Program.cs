// Controller Parlaklık: sistem tepsisinde duran, tıklayınca görev çubuğunun üstünden açılan panel.
// İşi kendisi yapar (Engine); ajan çalışmasa da çalışır. Telefondan gelen komutlar ajan üzerinden Api'ye ulaşır.
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;
using System.Windows.Threading;
using Forms = System.Windows.Forms;

namespace Kumanda
{
    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            // --tray: oturum açılışında sessizce tepsiye yerleş, paneli açma.
            bool background = args.Length > 0 && args[0] == "--tray";
            bool first;
            EventWaitHandle showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\KumandaParlaklikShow", out first);
            if (!first) { if (!background) showEvent.Set(); return; }   // zaten çalışıyor: var olan paneli göster

            Application app = new Application();
            app.ShutdownMode = ShutdownMode.OnExplicitShutdown;
            Engine engine = new Engine(app.Dispatcher);
            engine.Start();
            new Api(engine).Start();
            Flyout flyout = new Flyout(app, engine);
            app.DispatcherUnhandledException += delegate(object s, DispatcherUnhandledExceptionEventArgs e) { e.Handled = true; };

            Thread signal = new Thread(delegate()
            {
                while (showEvent.WaitOne()) app.Dispatcher.BeginInvoke(new Action(flyout.Show));
            });
            signal.IsBackground = true;
            signal.Start();

            if (!background) app.Dispatcher.BeginInvoke(new Action(flyout.Show));
            app.Run();
        }
    }

    class Flyout
    {
        readonly Engine engine;
        readonly Application app;
        readonly Window win;
        readonly Border card;
        readonly StackPanel list;
        readonly StackPanel header;
        readonly TextBlock status;
        readonly Forms.NotifyIcon tray;
        readonly Dictionary<int, DispatcherTimer> timers = new Dictionary<int, DispatcherTimer>();
        DateTime lastHide = DateTime.MinValue;
        int generation;
        DispatcherTimer statusTimer;

        static bool Animated { get { return SystemParameters.ClientAreaAnimation; } }
        static Brush B(string hex) { return (Brush)new BrushConverter().ConvertFromString(hex); }

        public Flyout(Application app, Engine engine)
        {
            this.app = app;
            this.engine = engine;
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("Flyout.xaml"))
                win = (Window)XamlReader.Load(s);
            card = (Border)win.FindName("Card");
            list = (StackPanel)win.FindName("List");
            header = (StackPanel)win.FindName("Header");
            status = (TextBlock)win.FindName("Status");
            card.RenderTransform = new TranslateTransform(0, 0);

            BuildHeader();
            win.Deactivated += delegate { HideFlyout(); };
            win.KeyDown += delegate(object s, KeyEventArgs e) { if (e.Key == Key.Escape) HideFlyout(); };
            win.SizeChanged += delegate { Reposition(); };

            tray = new Forms.NotifyIcon();
            tray.Icon = System.Drawing.Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
            tray.Text = "Controller · Parlaklık";
            tray.Visible = true;
            tray.MouseUp += delegate(object s, Forms.MouseEventArgs e) { if (e.Button == Forms.MouseButtons.Left) Toggle(); };
            Forms.ContextMenu menu = new Forms.ContextMenu();
            menu.MenuItems.Add("Parlaklığı aç", delegate { Show(); });
            menu.MenuItems.Add("-");
            menu.MenuItems.Add("Ekranları kapat", delegate { ThreadPool.QueueUserWorkItem(delegate { N.ScreenPower(false); }); });
            menu.MenuItems.Add("Ekranları aç", delegate { ThreadPool.QueueUserWorkItem(delegate { N.ScreenPower(true); }); });
            menu.MenuItems.Add("-");
            menu.MenuItems.Add("Çıkış", delegate { Exit(); });
            tray.ContextMenu = menu;
        }

        // ---------- pencere davranışı ----------

        void Reposition()
        {
            Rect wa = SystemParameters.WorkArea;
            win.Left = wa.Right - win.ActualWidth;
            win.Top = wa.Bottom - win.ActualHeight;
        }

        void Toggle()
        {
            if (win.IsVisible) { HideFlyout(); return; }
            // Tepsi simgesine tıklamak panelin "dışarı tıklayınca kapanması"nı da tetikler; hemen yeniden açma.
            if ((DateTime.Now - lastHide).TotalMilliseconds < 300) return;
            Show();
        }

        public void Show()
        {
            generation++;
            win.Opacity = Animated ? 0 : 1;
            win.Show();
            win.UpdateLayout();
            Reposition();
            win.Activate();
            if (Animated)
            {
                DoubleAnimation fade = new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(140));
                win.BeginAnimation(UIElement.OpacityProperty, fade);
                DoubleAnimation rise = new DoubleAnimation(10, 0, TimeSpan.FromMilliseconds(190));
                rise.EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut };
                ((TranslateTransform)card.RenderTransform).BeginAnimation(TranslateTransform.YProperty, rise);
            }
            Refresh();
        }

        void HideFlyout()
        {
            if (!win.IsVisible) return;
            lastHide = DateTime.Now;
            int g = ++generation;
            if (!Animated) { win.Hide(); return; }
            DoubleAnimation fade = new DoubleAnimation(0, TimeSpan.FromMilliseconds(100));
            fade.Completed += delegate { if (g == generation) win.Hide(); };   // arada yeniden açıldıysa gizleme
            win.BeginAnimation(UIElement.OpacityProperty, fade);
        }

        void Exit()
        {
            tray.Visible = false;
            tray.Dispose();
            engine.Shutdown();   // renk eğrilerini eski haline getir, karartma katmanlarını kapat
            app.Shutdown();
        }

        // ---------- görünüm ----------

        UIElement Sun(double size, bool filled)
        {
            Canvas c = new Canvas { Width = 24, Height = 24 };
            Ellipse disc = new Ellipse { Width = filled ? 9 : 8, Height = filled ? 9 : 8, Stroke = B("#F59E0B"), StrokeThickness = 2 };
            if (filled) disc.Fill = B("#F59E0B");
            Canvas.SetLeft(disc, filled ? 7.5 : 8);
            Canvas.SetTop(disc, filled ? 7.5 : 8);
            c.Children.Add(disc);
            if (filled)
            {
                c.Children.Add(new System.Windows.Shapes.Path
                {
                    Data = Geometry.Parse("M12,1.5 L12,4 M12,20 L12,22.5 M1.5,12 L4,12 M20,12 L22.5,12 M4.6,4.6 L6.4,6.4 M17.6,17.6 L19.4,19.4 M4.6,19.4 L6.4,17.6 M17.6,6.4 L19.4,4.6"),
                    Stroke = B("#F59E0B"), StrokeThickness = 2, StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round
                });
            }
            return new Viewbox { Width = size, Height = size, Child = c };
        }

        void BuildHeader()
        {
            UIElement logo = Sun(36, true);
            ((FrameworkElement)logo).Margin = new Thickness(0, 0, 12, 0);
            ((FrameworkElement)logo).VerticalAlignment = VerticalAlignment.Center;
            header.Children.Add(logo);
            StackPanel t = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            t.Children.Add(new TextBlock { Text = "Parlaklık", Foreground = B("#0F172A"), FontSize = 19, FontWeight = FontWeights.Bold });
            t.Children.Add(new TextBlock { Text = "Monitör ayarı", Foreground = B("#475569"), FontSize = 12.5 });
            header.Children.Add(t);
        }

        UIElement Message(string text, string buttonText)
        {
            Border b = new Border { CornerRadius = new CornerRadius(16), Background = B("#B8FFFFFF"), BorderBrush = B("#1F0F172A"), BorderThickness = new Thickness(1), Padding = new Thickness(16), Margin = new Thickness(0, 0, 0, 10) };
            StackPanel sp = new StackPanel();
            sp.Children.Add(new TextBlock { Text = text, Foreground = B("#0F172A"), FontSize = 14, TextWrapping = TextWrapping.Wrap });
            if (buttonText != null)
            {
                Button retry = new Button { Content = buttonText, Style = (Style)win.FindResource("Chip"), Margin = new Thickness(0, 12, 0, 0), HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(16, 0, 16, 0) };
                retry.Click += delegate { Refresh(); };
                sp.Children.Add(retry);
            }
            b.Child = sp;
            return b;
        }

        static string BlueText(int v) { return v <= 0 ? "Kapalı" : v + "%"; }

        // Mavi ışık filtresi bölümü: başlık + değer, kaydırıcı, hazır düzeyler.
        void AddBlueSection(StackPanel sp, int index, string name, int blue)
        {
            sp.Children.Add(new Border { Height = 1, Background = B("#1F0F172A"), Margin = new Thickness(0, 12, 0, 10) });

            Grid head = new Grid();
            head.ColumnDefinitions.Add(new ColumnDefinition());
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            head.Children.Add(new TextBlock { Text = "Mavi ışık filtresi", Foreground = B("#475569"), FontSize = 12.5 });
            TextBlock bv = new TextBlock { Text = BlueText(blue), Foreground = B("#B45309"), FontSize = 12.5, FontWeight = FontWeights.SemiBold };
            Grid.SetColumn(bv, 1);
            head.Children.Add(bv);
            sp.Children.Add(head);

            Slider bs = new Slider { Style = (Style)win.FindResource("SunSlider"), Minimum = 0, Maximum = 100, Value = blue, Margin = new Thickness(0, 4, 0, 6) };
            AutomationProperties.SetName(bs, name + " mavi ışık filtresi");
            sp.Children.Add(bs);

            UniformGrid chips = new UniformGrid { Columns = 4, Margin = new Thickness(-3, 0, -3, 0) };
            List<Button> buttons = new List<Button>();
            Dictionary<Button, int> presetOf = new Dictionary<Button, int>();
            string[] labels = { "Kapalı", "Hafif", "Orta", "Güçlü" };
            int[] values = { 0, 30, 60, 90 };
            for (int i = 0; i < labels.Length; i++)
            {
                int preset = values[i];
                Button b = new Button { Content = labels[i], Style = (Style)win.FindResource("Chip") };
                AutomationProperties.SetName(b, name + " mavi ışık " + labels[i]);
                b.Click += delegate { bs.Value = preset; Flush(index * 2 + 1); };
                buttons.Add(b);
                presetOf[b] = preset;
                chips.Children.Add(b);
            }
            // Tag "on" = seçili düzey (Chip stili bunu vurgular); değerler ayrı sözlükte.
            Action refresh = delegate
            {
                foreach (Button b in buttons) b.Tag = presetOf[b] == (int)Math.Round(bs.Value) ? "on" : null;
            };
            refresh();
            sp.Children.Add(chips);

            bs.ValueChanged += delegate(object s, RoutedPropertyChangedEventArgs<double> e)
            {
                int v = (int)Math.Round(e.NewValue);
                bv.Text = BlueText(v);
                refresh();
                Schedule(index, v, true);
            };
        }

        // Monitör güç düğmeleri: ViewSonic gerçekten bekleme konumuna geçer, yan monitör tam siyah örtülür.
        void AddPowerRow(StackPanel sp, int index, string name)
        {
            sp.Children.Add(new Border { Height = 1, Background = B("#1F0F172A"), Margin = new Thickness(0, 12, 0, 10) });
            UniformGrid row = new UniformGrid { Columns = 2, Margin = new Thickness(-3, 0, -3, 0) };
            Button offBtn = new Button { Content = "Monitörü kapat", Style = (Style)win.FindResource("Chip") };
            Button onBtn = new Button { Content = "Monitörü aç", Style = (Style)win.FindResource("Chip") };
            AutomationProperties.SetName(offBtn, name + " kapat");
            AutomationProperties.SetName(onBtn, name + " aç");
            offBtn.Click += delegate { Send(index, 0, "power"); };
            onBtn.Click += delegate { Send(index, 1, "power"); };
            row.Children.Add(offBtn);
            row.Children.Add(onBtn);
            sp.Children.Add(row);
        }

        UIElement MonitorCard(int index, string name, int value, bool soft, int blue, bool off)
        {
            int min = soft ? 15 : 0;
            Border c = new Border { CornerRadius = new CornerRadius(16), Background = B("#B8FFFFFF"), BorderBrush = B("#1F0F172A"), BorderThickness = new Thickness(1), Padding = new Thickness(16, 12, 16, 14), Margin = new Thickness(0, 0, 0, 10) };
            StackPanel sp = new StackPanel();
            c.Child = sp;

            Grid top = new Grid();
            top.ColumnDefinitions.Add(new ColumnDefinition());
            top.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            TextBlock nameTb = new TextBlock { Text = off ? name + " · kapalı" : name,Foreground = B("#475569"), FontSize = 12.5, VerticalAlignment = VerticalAlignment.Bottom, TextTrimming = TextTrimming.CharacterEllipsis, Margin = new Thickness(0, 0, 8, 7) };
            StackPanel val = new StackPanel { Orientation = Orientation.Horizontal };
            TextBlock valTb = new TextBlock { Text = value.ToString(), FontSize = 38, FontWeight = FontWeights.Bold, Foreground = B("#0F172A"), FontFamily = new FontFamily("Segoe UI Variable Display, Segoe UI") };
            val.Children.Add(valTb);
            val.Children.Add(new TextBlock { Text = "%", FontSize = 18, FontWeight = FontWeights.SemiBold, Foreground = B("#D97706"), VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(2, 0, 0, 8) });
            Grid.SetColumn(val, 1);
            top.Children.Add(nameTb);
            top.Children.Add(val);
            sp.Children.Add(top);

            Grid row = new Grid { Margin = new Thickness(0, 6, 0, 8) };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition());
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            UIElement small = Sun(18, false);
            UIElement big = Sun(26, true);
            ((FrameworkElement)small).VerticalAlignment = VerticalAlignment.Center;
            ((FrameworkElement)big).VerticalAlignment = VerticalAlignment.Center;
            Slider slider = new Slider { Style = (Style)win.FindResource("SunSlider"), Minimum = min, Maximum = 100, Value = value };
            AutomationProperties.SetName(slider, name + " parlaklığı");
            // Fare bırakılınca bekleyen değeri hemen gönder (Thumb olayı işlenmiş sayabilir, o yüzden handledEventsToo).
            slider.AddHandler(UIElement.PreviewMouseLeftButtonUpEvent, new MouseButtonEventHandler(delegate { Flush(index * 2); }), true);
            Grid.SetColumn(slider, 1); Grid.SetColumn(big, 2);
            row.Children.Add(small); row.Children.Add(slider); row.Children.Add(big);
            sp.Children.Add(row);

            UniformGrid chips = new UniformGrid { Columns = 4, Margin = new Thickness(-3, 0, -3, 0) };
            List<Button> buttons = new List<Button>();
            foreach (int p in new int[] { 25, 50, 75, 100 })
            {
                int preset = p;
                Button b = new Button { Content = preset + "%", Style = (Style)win.FindResource("Chip") };
                AutomationProperties.SetName(b, name + " " + preset + " yüzde");
                b.Click += delegate { slider.Value = preset; Flush(index * 2); };   // hazır düzey: beklemeden uygula
                buttons.Add(b);
                chips.Children.Add(b);
            }
            Action markChips = delegate { foreach (Button b in buttons) b.Tag = ((int)slider.Value + "%") == (string)b.Content ? "on" : null; };
            markChips();
            sp.Children.Add(chips);
            if (soft) sp.Children.Add(new TextBlock { Text = "Arka ışığı kısmaz, ekranı karartır.", Foreground = B("#475569"), FontSize = 11.5, Margin = new Thickness(0, 8, 0, 0) });
            if (blue >= 0) AddBlueSection(sp, index, name, blue);
            AddPowerRow(sp, index, name);

            slider.ValueChanged += delegate(object s, RoutedPropertyChangedEventArgs<double> e)
            {
                int v = (int)Math.Round(e.NewValue);
                valTb.Text = v.ToString();
                markChips();
                Schedule(index, v, false);
            };
            return c;
        }

        void SetStatus(string text, bool error, bool autoClear)
        {
            status.Text = text;
            status.Foreground = B(error ? "#B91C1C" : "#475569");
            if (statusTimer != null) statusTimer.Stop();
            if (autoClear && text.Length > 0)
            {
                statusTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2.2) };
                statusTimer.Tick += delegate { statusTimer.Stop(); status.Text = ""; };
                statusTimer.Start();
            }
        }

        // ---------- motorla konuşma ----------

        void Refresh()
        {
            if (list.Children.Count == 0) SetStatus("Yükleniyor…", false, false);
            ThreadPool.QueueUserWorkItem(delegate
            {
                List<MonitorInfo> monitors = null;
                try { monitors = engine.List(); } catch (Exception) { }
                app.Dispatcher.BeginInvoke(new Action(delegate { Build(monitors); }));
            });
        }

        void Build(List<MonitorInfo> monitors)
        {
            foreach (DispatcherTimer t in timers.Values) t.Stop();
            timers.Clear();
            pendingVal.Clear();
            list.Children.Clear();
            SetStatus("", false, false);
            if (monitors == null || monitors.Count == 0)
            {
                list.Children.Add(Message("Parlaklığı ayarlanabilen monitör bulunamadı.", "Yeniden dene"));
                return;
            }
            foreach (MonitorInfo m in monitors)
                list.Children.Add(MonitorCard(m.Index, m.Name, m.Brightness, m.Soft, m.Blue, m.Off));
        }

        // Kaydırırken her değeri değil, durulunca (ya da fare bırakılınca) son değeri gönder.
        // Gerçek parlaklık (DDC) yavaş: her komut ~0,25 sn sürer, canlı takip edince ekran basamak basamak yükselir.
        // Bu yüzden onu tek hamlede göndeririz. Mavi ışık ve yan monitör karartması anlıktır, onlar canlı takip eder.
        readonly Dictionary<int, int> pendingVal = new Dictionary<int, int>();

        void Schedule(int index, int value, bool blue)
        {
            int key = index * 2 + (blue ? 1 : 0);   // parlaklık ve mavi ışık ayrı sayılır
            pendingVal[key] = value;
            DispatcherTimer t;
            if (!timers.TryGetValue(key, out t))
            {
                t = new DispatcherTimer();
                int k = key;
                DispatcherTimer self = t;
                t.Tick += delegate { self.Stop(); Flush(k); };
                timers[key] = t;
            }
            t.Stop();
            bool slow = !blue && index != Engine.SoftIndex;
            t.Interval = TimeSpan.FromMilliseconds(slow ? 450 : 120);
            t.Start();
        }

        // Bekleyen değeri hemen gönder (fare bırakıldı ya da hazır düzey düğmesine basıldı).
        void Flush(int key)
        {
            int v;
            DispatcherTimer t;
            if (timers.TryGetValue(key, out t)) t.Stop();
            if (!pendingVal.TryGetValue(key, out v)) return;
            pendingVal.Remove(key);
            Send(key / 2, v, key % 2 == 1 ? "blue" : null);
        }

        void Send(int index, int value, string kind)
        {
            SetStatus("Ayarlanıyor…", false, false);
            ThreadPool.QueueUserWorkItem(delegate
            {
                bool ok = false;
                try { ok = engine.Set(index, value, kind); } catch (Exception) { }
                app.Dispatcher.BeginInvoke(new Action(delegate
                {
                    if (ok) SetStatus("Ayarlandı", false, true);
                    else SetStatus("Monitör yanıt vermedi", true, true);
                }));
            });
        }
    }
}
