using System;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Threading;
using Microsoft.Win32;

static class GuardToast {
    public class Message {
        public string title { get; set; }
        public string body { get; set; }
    }
    static SolidColorBrush Ink(string color) {
        return new SolidColorBrush((Color)ColorConverter.ConvertFromString(color));
    }
    static TextBlock Line(string text, bool title, bool dark) {
        return new TextBlock {
            Text = text, FontFamily = new FontFamily("Segoe UI, Microsoft YaHei UI"),
            FontSize = title ? 15 : 13, FontWeight = title ? FontWeights.SemiBold : FontWeights.Normal,
            Foreground = Ink(title ? (dark ? "#FFFFFF" : "#19191D") : (dark ? "#D1D1D6" : "#54545B")),
            TextTrimming = TextTrimming.CharacterEllipsis, Margin = new Thickness(0,1,0,1)
        };
    }
    static Geometry GuardMark() {
        // WPF accepts the SVG path data directly. F0 keeps the center transparent.
        using (var stream = typeof(GuardToast).Assembly.GetManifestResourceStream("guard-mark.svg")) {
            var svg = new System.Xml.XmlDocument { XmlResolver = null };
            svg.Load(stream);
            var path = (System.Xml.XmlElement)svg.GetElementsByTagName("path")[0];
            return Geometry.Parse("F0 " + path.GetAttribute("d"));
        }
    }
    static Border Card(Message message) {
        bool dark = Object.Equals(Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1), 0);
        var turn = new RotateTransform();
        var icon = new System.Windows.Shapes.Path {
            Data = GuardMark(), Fill = Brushes.White, Stretch = Stretch.Uniform,
            Width = 32, Height = 32,
            RenderTransformOrigin = new Point(0.5,0.5), RenderTransform = turn
        };
        var iconFrame = new Border {
            Child = icon, Margin = new Thickness(4,0,17,0), VerticalAlignment = VerticalAlignment.Center,
            Effect = new DropShadowEffect {
                Color = dark ? Colors.Black : Color.FromRgb(45,51,67), Direction = 270,
                BlurRadius = dark ? 6 : 4, ShadowDepth = dark ? 2.5 : 1.5, Opacity = dark ? 0.52 : 0.55
            }
        };
        icon.Loaded += delegate {
            if (!SystemParameters.ClientAreaAnimation) return;
            var spin = new DoubleAnimationUsingKeyFrames { BeginTime = TimeSpan.FromMilliseconds(650) };
            spin.KeyFrames.Add(new SplineDoubleKeyFrame(96, KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(630)),
                new KeySpline(0.38,0,0.18,1)));
            spin.KeyFrames.Add(new SplineDoubleKeyFrame(90, KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(890)),
                new KeySpline(0.22,0,0.24,1)));
            turn.BeginAnimation(RotateTransform.AngleProperty,spin);
        };
        var text = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        text.Children.Add(Line(message.title,true,dark));
        text.Children.Add(Line(message.body,false,dark));
        var layout = new DockPanel();
        layout.Children.Add(iconFrame);
        layout.Children.Add(text);
        return new Border {
            Background = Ink(dark ? "#F42B2B2F" : "#F7FAFAFC"), BorderThickness = new Thickness(1),
            BorderBrush = Ink(dark ? "#34FFFFFF" : "#CCFFFFFF"), CornerRadius = new CornerRadius(20),
            Padding = new Thickness(16,0,16,0), Child = layout,
            Effect = new DropShadowEffect { BlurRadius = 23, ShadowDepth = 5, Direction = 270, Opacity = 0.19 }
        };
    }
    static DoubleAnimation Motion(double from, double to, int ms, IEasingFunction easing) {
        return new DoubleAnimation(from, to, TimeSpan.FromMilliseconds(ms)) { EasingFunction = easing };
    }
    static void Show(Message message) {
        var area = SystemParameters.WorkArea;
        var card = Card(message);
        var scale = new ScaleTransform();
        var offset = new TranslateTransform();
        var transform = new TransformGroup();
        transform.Children.Add(scale);
        transform.Children.Add(offset);
        card.RenderTransformOrigin = new Point(0.5,0.5);
        card.RenderTransform = transform;
        card.Margin = new Thickness(24,24,24,32);
        var window = new Window {
            Width = 376, Height = 134, Left = area.Right - 376, Top = area.Bottom - 134,
            WindowStyle = WindowStyle.None, ResizeMode = ResizeMode.NoResize, ShowInTaskbar = false,
            ShowActivated = false, Focusable = false, Topmost = true, AllowsTransparency = true,
            Background = null, Content = card, UseLayoutRounding = true, Title = "RBX Studio Guard"
        };
        var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(5) };
        bool closing = false;
        bool animate = SystemParameters.ClientAreaAnimation;
        Action dismiss = () => {
            if (closing) return;
            closing = true;
            timer.Stop();
            if (!animate) { window.Close(); return; }
            var ease = new QuadraticEase { EasingMode = EasingMode.EaseIn };
            var fade = Motion(card.Opacity,0,200,ease);
            fade.Completed += delegate { window.Close(); };
            offset.BeginAnimation(TranslateTransform.YProperty, Motion(offset.Y,9,200,ease));
            card.BeginAnimation(UIElement.OpacityProperty,fade);
        };
        timer.Tick += delegate { dismiss(); };
        card.MouseLeftButtonDown += delegate { dismiss(); };
        window.Loaded += delegate {
            if (animate) {
                var spring = new BackEase { EasingMode = EasingMode.EaseOut, Amplitude = 0.65 };
                offset.BeginAnimation(TranslateTransform.YProperty, Motion(15,0,410,spring));
                scale.BeginAnimation(ScaleTransform.ScaleXProperty, Motion(0.96,1,410,spring));
                scale.BeginAnimation(ScaleTransform.ScaleYProperty, Motion(0.96,1,410,spring));
                card.BeginAnimation(UIElement.OpacityProperty, Motion(0,1,220,new CubicEase { EasingMode = EasingMode.EaseOut }));
            }
            timer.Start();
        };
        new Application().Run(window);
    }
    [STAThread] static int Main() {
        try {
            var json = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8).ReadToEnd();
            Show(new JavaScriptSerializer().Deserialize<Message>(json));
            return 0;
        } catch (Exception) { return 1; }
    }
}
