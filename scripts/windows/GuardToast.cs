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
    static Border Card(Message message) {
        bool dark = Object.Equals(Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1), 0);
        var icon = new Border {
            Width = 40, Height = 40, CornerRadius = new CornerRadius(12), Margin = new Thickness(0,0,13,0),
            Background = new LinearGradientBrush(Color.FromRgb(90,186,255), Color.FromRgb(0,96,240), 75),
            Child = new System.Windows.Shapes.Path {
                Data = Geometry.Parse("M 2,6 H 21 M 16,1 L 21,6 16,11 M 21,16 H 2 M 7,11 L 2,16 7,21"),
                Stroke = Brushes.White, StrokeThickness = 2.2, StrokeLineJoin = PenLineJoin.Round,
                StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round,
                HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center
            }
        };
        var text = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        text.Children.Add(Line(message.title,true,dark));
        text.Children.Add(Line(message.body,false,dark));
        var layout = new DockPanel();
        layout.Children.Add(icon);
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
