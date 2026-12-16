using System;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

class AudioWindow : Form {
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main(string[] args) {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.Run(new AudioWindow(args[0]));
    }

    AudioWindow(string root) {
        Text = "RBX 音效试听器";
        var scale = CreateGraphics().DpiX / 96f;
        MinimumSize = new System.Drawing.Size((int)(800*scale), (int)(480*scale));
        Size = new System.Drawing.Size((int)(1040*scale), (int)(680*scale));
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = System.Drawing.Color.FromArgb(24,25,27);
        var view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
        Controls.Add(view);
        Shown += async delegate {
            try {
                var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(root,"profile"),
                    new CoreWebView2EnvironmentOptions("--autoplay-policy=no-user-gesture-required"));
                await view.EnsureCoreWebView2Async(env);
                var web = view.CoreWebView2;
                web.Settings.AreDefaultContextMenusEnabled = false;
                web.Settings.AreDevToolsEnabled = false;
                web.Settings.AreBrowserAcceleratorKeysEnabled = false;
                web.Settings.IsZoomControlEnabled = false;
                web.SetVirtualHostNameToFolderMapping("audio.example", Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"ui"), CoreWebView2HostResourceAccessKind.Deny);
                web.SetVirtualHostNameToFolderMapping("cache.example", Path.Combine(root,"cache"), CoreWebView2HostResourceAccessKind.Allow);
                const string page = "https://audio.example/index.html";
                web.NavigationStarting += (s,e) => { e.Cancel = e.Uri != page; };
                web.NewWindowRequested += (s,e) => { e.Handled = true; };
                var output = new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)) { AutoFlush = true };
                web.WebMessageReceived += (s,e) => { if(e.Source == page) output.WriteLine(e.WebMessageAsJson); };
                web.Navigate(page);
                var input = new StreamReader(Console.OpenStandardInput(),Encoding.UTF8);
                while (true) {
                    string line = await Task.Run(() => input.ReadLine());
                    if (line == null || line == "close") break;
                    if (line == "focus") {
                        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                        Activate();
                    } else web.PostWebMessageAsJson(line);
                }
            } catch (Exception ex) { Console.Error.WriteLine(ex.Message); }
            Close();
        };
    }
}
