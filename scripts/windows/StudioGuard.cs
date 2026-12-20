using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// The resident process has no MCP transport. The Node worker only lives for a batch.
static class StudioGuard {
    static readonly string Roblox = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Roblox");
    static readonly string Logs = Path.Combine(Roblox, "logs");
    static readonly string[] Names = { "RobloxStudioBeta", "RobloxStudioBeta_INTERNAL" };
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly int Session = Process.GetCurrentProcess().SessionId;

    [StructLayout(LayoutKind.Sequential, Pack=4)] struct Unique { public int pid; public long start; }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Owner {
        public Unique process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string app;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string service;
        public uint type, status, session, restartable;
    }
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmStartSession(out uint handle, uint flags, string key);
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmRegisterResources(uint handle, uint n, string[] paths, uint count, IntPtr apps, uint services, IntPtr names);
    [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] Owner[] owners, ref uint reasons);
    [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint handle);
    static IEnumerable<Unique> Owners(string path) {
        uint handle;
        if (RmStartSession(out handle, 0, Guid.NewGuid().ToString("N")) != 0) yield break;
        try {
            if (RmRegisterResources(handle, 1, new[]{path}, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) yield break;
            uint needed, count = 32, reasons = 0;
            var owners = new Owner[count];
            if (RmGetList(handle, out needed, ref count, owners, ref reasons) == 0)
                for (int i = 0; i < count; ++i) yield return owners[i].process;
        } finally { RmEndSession(handle); }
    }
    static long Start(Process p) { return p.StartTime.ToUniversalTime().ToFileTimeUtc(); }
    static bool Studio(Process p) { return p.SessionId == Session && Names.Contains(p.ProcessName, StringComparer.OrdinalIgnoreCase); }
    static HashSet<int> TestProcesses() {
        var tests = new HashSet<int>();
        using (var query = new ManagementObjectSearcher("SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name='RobloxStudioBeta.exe' OR Name='RobloxStudioBeta_INTERNAL.exe'"))
        using (var result = query.Get()) {
            foreach (ManagementObject p in result) using (p) {
                string cmd = (string)p["CommandLine"];
                int pid = Convert.ToInt32(p["ProcessId"]);
                if (String.IsNullOrEmpty(cmd)) { tests.Add(pid); continue; }
                var match = System.Text.RegularExpressions.Regex.Match(cmd, @"(?i)\s--?editpid\s+""?(\d+)");
                if (match.Success) { tests.Add(pid); tests.Add(Int32.Parse(match.Groups[1].Value)); }
            }
        }
        return tests;
    }
    static void Snapshot() {
        var processes = new Dictionary<int, long>();
        foreach (var name in Names) foreach (var p in Process.GetProcessesByName(name)) using (p) {
            try { if (Studio(p)) processes[p.Id] = Start(p); } catch { }
        }
        var rows = new List<object>();
        if (processes.Count > 0) {
            var tests = TestProcesses();
            var map = new Dictionary<int, string>();
            if (Directory.Exists(Logs)) {
                var oldest = DateTime.FromFileTimeUtc(processes.Values.Min()).AddMinutes(-2);
                foreach (var file in new DirectoryInfo(Logs).EnumerateFiles("*_Studio_*.log")
                    .Where(f => f.LastWriteTimeUtc >= oldest && (f.Attributes & FileAttributes.ReparsePoint) == 0)
                    .OrderByDescending(f => f.LastWriteTimeUtc)) {
                    // Ignore archived logs without a matching process creation time.
                    if (!processes.Values.Any(t => Math.Abs((DateTime.FromFileTimeUtc(t)-file.CreationTimeUtc).TotalSeconds) < 120)) continue;
                    foreach (var owner in Owners(file.FullName)) {
                        long t;
                        if (processes.TryGetValue(owner.pid, out t) && owner.start == t)
                            map[owner.pid] = map.ContainsKey(owner.pid) ? null : file.FullName;
                    }
                }
            }
            foreach (var pair in processes) try {
                using (var p = Process.GetProcessById(pair.Key)) {
                    if (!Studio(p) || Start(p) != pair.Value) continue;
                    string path;
                    map.TryGetValue(p.Id, out path);
                    rows.Add(new { pid=p.Id, started=pair.Value.ToString(), title=p.MainWindowTitle,
                        log=path, teamTest=tests.Contains(p.Id), internalFlag=p.ProcessName.Equals(Names[1], StringComparison.OrdinalIgnoreCase) });
                }
            } catch (ArgumentException) { } catch (InvalidOperationException) { }
        }
        Output(rows);
    }
    public class Target {
        public int pid {get;set;}
        public string started {get;set;}
        public string title {get;set;}
        public string log {get;set;}
        public long size {get;set;}
        public bool forceOfficial {get;set;}
    }
    internal static bool IsOfficial(string name) {
        return name.Equals("RobloxStudioBeta", StringComparison.OrdinalIgnoreCase);
    }
    static bool SafeToClose(Target t, Process p) {
        if (!Studio(p) || Start(p).ToString() != t.started || p.MainWindowTitle != t.title ||
            String.IsNullOrEmpty(t.title) || !String.Equals(Path.GetDirectoryName(t.log), Logs, StringComparison.OrdinalIgnoreCase) ||
            !Owners(t.log).Any(o => o.pid == p.Id && o.start == Start(p))) return false;
        using (var stream = new FileStream(t.log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite|FileShare.Delete)) {
            if (stream.Length < t.size || stream.Length - t.size > 1024*1024) return false;
            stream.Position = t.size;
            string tail = new StreamReader(stream).ReadToEnd();
            if (System.Text.RegularExpressions.Regex.IsMatch(tail, @"FLog::(DMListenerBridge|StudioKeyEvents|PlaySoloManager|PlaceCloser|UserLoginTracker|PlaceSessionTaskRegister)\]")) return false;
        }
        p.Refresh();
        return !p.HasExited && p.MainWindowTitle == t.title;
    }
    static void CloseBatch() {
        var targets = Json.Deserialize<Target[]>(new StreamReader(Console.OpenStandardInput(), Encoding.UTF8).ReadToEnd());
        var tests = TestProcesses();
        var closing = new List<Process>();
        foreach (var t in targets) try {
            var p = Process.GetProcessById(t.pid);
            if (tests.Contains(t.pid) || !SafeToClose(t,p)) { p.Dispose(); continue; }
            if (t.forceOfficial) {
                if (!IsOfficial(p.ProcessName)) { p.Dispose(); continue; }
                p.Kill();
                closing.Add(p);
            } else if (p.CloseMainWindow()) closing.Add(p);
            else p.Dispose();
        } catch (Exception) { }
        var timer = Stopwatch.StartNew();
        var exited = new List<int>();
        foreach (var p in closing) using (p) {
            if (p.WaitForExit(Math.Max(0, 30000 - (int)timer.ElapsedMilliseconds))) exited.Add(p.Id);
        }
        Output(exited);
    }
    public class SettingsChange {
        public string user {get;set;}
        public string before {get;set;}
        public string after {get;set;}
    }
    static bool Enable() {
        var change = Json.Deserialize<SettingsChange>(new StreamReader(Console.OpenStandardInput(), Encoding.UTF8).ReadToEnd());
        return ApplySettings(Path.Combine(Roblox, "AssistantSettings"), change);
    }
    internal static bool ApplySettings(string dir, SettingsChange change) {
        if (!System.Text.RegularExpressions.Regex.IsMatch(change.user, @"\A[1-9]\d*\z")) return false;
        Directory.CreateDirectory(dir);
        if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0) return false;
        string file = Path.Combine(dir, change.user + ".json");
        string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            File.WriteAllText(temp, change.after, new UTF8Encoding(false));
            if (change.before == null) File.Move(temp, file);
            else {
                if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) return false;
                using (var handle = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete)) {
                    if (handle.Length != Encoding.UTF8.GetByteCount(change.before) ||
                        !File.ReadAllBytes(file).SequenceEqual(Encoding.UTF8.GetBytes(change.before))) return false;
                    File.Replace(temp, file, file + ".guard-backup");
                }
            }
            return File.ReadAllBytes(file).SequenceEqual(Encoding.UTF8.GetBytes(change.after));
        } finally { if (File.Exists(temp)) File.Delete(temp); }
    }
    static void Output(object value) {
        using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))) output.Write(Json.Serialize(value));
    }

    delegate void WinEvent(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr dll, WinEvent cb, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);
    static readonly WinEvent Callback = OnWindow;
    static readonly System.Collections.Concurrent.ConcurrentDictionary<int,Deferred> DeferredWindows =
        new System.Collections.Concurrent.ConcurrentDictionary<int,Deferred>();
    static readonly HashSet<int> Pending = new HashSet<int>();
    static readonly AutoResetEvent Wake = new AutoResetEvent(false);
    static void Queue(int pid) {
        lock (Pending) { Pending.Add(pid); }
        Wake.Set();
    }
    static void OnWindow(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time) {
        if (hwnd == IntPtr.Zero) return;
        int pid;
        GetWindowThreadProcessId(hwnd, out pid);
        // Studio can leave the log open and delay LastWrite notifications.
        // A viewport disappearing or changing focus also wakes its deferred reader.
        Deferred wait;
        if (DeferredWindows.TryGetValue(pid,out wait)) wait.Arm();
        if ((ev != 0x8002 && ev != 0x800C) || obj != 0 || child != 0 || GetAncestor(hwnd, 2) != hwnd) return;
        var title = new StringBuilder(2048);
        if (GetWindowText(hwnd,title,title.Capacity) == 0 || !title.ToString().Contains("Roblox Studio")) return;
        try { using (var p = Process.GetProcessById(pid)) {
            if (Studio(p) && p.MainWindowHandle == hwnd) Queue(pid);
        } } catch { }
    }
    static FileSystemWatcher Watch(string path, string filter, Action action) {
        var w = new FileSystemWatcher(path, filter);
        w.NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName | NotifyFilters.DirectoryName;
        w.Created += delegate { action(); };
        w.Changed += delegate { action(); };
        w.Deleted += delegate { action(); };
        w.Renamed += delegate { action(); };
        w.Error += delegate { Queue(0); };
        w.EnableRaisingEvents = true;
        return w;
    }
    // Watch only deferred sessions. Read appended bytes after a write notification,
    // never wake on an idle log. Stop listening when the process exits or resumes.
    sealed class Deferred : IDisposable {
        readonly Process process;
        readonly string path;
        readonly FileSystemWatcher watcher;
        readonly System.Threading.Timer timer;
        long offset;
        bool armed, done;
        public bool Finished { get { return done; } }
        public Deferred(int pid, string name, long size) {
            process = Process.GetProcessById(pid);
            if (!Studio(process) || name != Path.GetFileName(name) || !name.EndsWith(".log")) throw new InvalidDataException();
            path = Path.Combine(Logs,name);
            offset = size;
            timer = new System.Threading.Timer(Read, null, Timeout.Infinite, Timeout.Infinite);
            watcher = Watch(Logs,name,Arm);
            process.Exited += delegate { Dispose(); };
            process.EnableRaisingEvents = true;
            Arm();
        }
        public void Arm() {
            lock(this) {
                if (armed || done) return;
                armed = true;
                timer.Change(1000,Timeout.Infinite);
            }
        }
        void Read(object state) {
            lock(this) {
                if (done) return;
                armed = false;
                try {
                    using (var f = new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete)) {
                        if (f.Length == offset) return;
                        if (f.Length < offset) { Dispose(); return; }
                        f.Position = Math.Max(offset,f.Length-1024*1024);
                        var text = new StreamReader(f).ReadToEnd();
                        var last = text.LastIndexOf('\n');
                        if (last < 0) return;
                        offset = f.Position - Encoding.UTF8.GetByteCount(text.Substring(last+1));
                        text = text.Substring(0,last);
                        var match = System.Text.RegularExpressions.Regex.Matches(text,
                            @"\[FLog::(?:StudioKeyEvents\] (?:end play test|cleanup test players and servers)|PlaceSessionTaskRegister\] (?:PlaceStateTransitionStatus reset in StopPlaySolo|Start to process OpenPlaceSuccess tasks))");
                        if (match.Count > 0) {
                            Queue(process.Id);
                            Dispose();
                            return;
                        }
                    }
                } catch { Dispose(); }
            }
        }
        public void Dispose() {
            lock(this) {
                if (done) return;
                done = true;
                watcher.Dispose(); timer.Dispose(); process.Dispose();
            }
        }
    }
    public class Resume { public int pid {get;set;} public string name {get;set;} public long size {get;set;} }
    static string SettingsState(string path) {
        if (!Directory.Exists(path)) return "";
        var states = new List<string>();
        foreach (var file in Directory.EnumerateFiles(path, "*.json").OrderBy(f => f)) {
            if (!System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(file), @"^[1-9]\d*\.json$")) continue;
            try {
                var info = new FileInfo(file);
                if (info.Length > 512*1024 || (info.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                var values = Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(file));
                object server, enabled;
                var mcp = values.TryGetValue("mcp-server",out server) ? server as Dictionary<string,object> : null;
                states.Add(info.Name + "=" + (mcp != null && mcp.TryGetValue("enabled",out enabled) ? Convert.ToString(enabled) : "?"));
            } catch { states.Add(Path.GetFileName(file) + "=busy"); }
        }
        return String.Join("|",states);
    }
    static void Worker(string node, string dir, string root, string build) {
        FileSystemWatcher settings = null, parent = null;
        var deferred = DeferredWindows;
        string path = Path.Combine(Roblox, "AssistantSettings");
        string worker = Path.Combine(dir, "guard-worker.js");
        string lastSettings = null;
        while (true) {
            Wake.WaitOne();
            Thread.Sleep(800);
            string active = "";
            try { active = File.ReadAllText(Path.Combine(root, "current")).Trim(); } catch { }
            if (active != build) { Application.Exit(); return; }
            int[] ids;
            lock (Pending) { ids = Pending.ToArray(); Pending.Clear(); }
            if (ids.Length == 0) continue;
            try {
                if (parent == null && Directory.Exists(Roblox)) parent = Watch(Roblox, "AssistantSettings", () => Queue(-1));
                if (settings != null && !Directory.Exists(path)) { settings.Dispose(); settings = null; }
                if (settings == null && Directory.Exists(path)) settings = Watch(path, "*.json", () => Queue(-1));
                if (lastSettings == null || ids.Contains(-1)) {
                    string state = SettingsState(path);
                    if (lastSettings != state) ids = new[]{0};
                    else ids = ids.Where(id => id != -1).ToArray();
                    lastSettings = state;
                    if (ids.Length == 0) continue;
                }
                if (ids.Contains(0) && !Names.Any(n => {
                    var ps = Process.GetProcessesByName(n);
                    foreach (var p in ps) p.Dispose();
                    return ps.Length > 0;
                })) continue;
                foreach (int pid in deferred.Keys.Where(pid => ids.Contains(0) || ids.Contains(pid) || deferred[pid].Finished).ToArray()) {
                    Deferred old;
                    if (deferred.TryRemove(pid,out old)) old.Dispose();
                }
                using (var p = Process.Start(new ProcessStartInfo(node, "\"" + worker + "\" " + (ids.Contains(0) ? "0" : String.Join(" ",ids))) {
                    WorkingDirectory = dir, UseShellExecute=false, CreateNoWindow=true, RedirectStandardOutput=true, StandardOutputEncoding=Encoding.UTF8
                })) {
                    string line;
                    while ((line = p.StandardOutput.ReadLine()) != null) try {
                        var r = Json.Deserialize<Resume>(line);
                        if (deferred.ContainsKey(r.pid)) deferred[r.pid].Dispose();
                        deferred[r.pid] = new Deferred(r.pid,r.name,r.size);
                    } catch { }
                    p.WaitForExit();
                }
            } catch (Exception) { }
        }
    }
    // The host owns the toolbox worker's stdin. Closing it drains existing requests.
    static bool DirectLaunch;
    static void Toolbox(string node, string root, DirectoryInfo release, bool isolated) {
        var worker = Path.Combine(release.FullName, "dist", "assets", "worker.js");
        var local = isolated ? root : Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var home = Path.Combine(local, "roblox-cloud-cli");
        var state = Path.Combine(release.FullName, "daemon.json");
        int failures = 0;
        string lastError = null;
        using (var host = Process.GetCurrentProcess()) {
            Action<int> report = pid => {
                try {
                    var tmp = state + "." + host.Id + ".tmp";
                    File.WriteAllText(tmp, Json.Serialize(new { pid=host.Id, directLaunch=DirectLaunch, build=release.Name, toolboxPid=pid,
                        startedAt=host.StartTime.ToUniversalTime().ToString("o"), restarts=failures, lastError }));
                    if (File.Exists(state)) File.Replace(tmp, state, null); else File.Move(tmp, state);
                } catch (IOException) { }
            };
            while (true) {
                report(0);
                try {
                    var info = new ProcessStartInfo(node, "\"" + worker + "\" \"" + home + "\" --resident") {
                        WorkingDirectory=release.FullName, UseShellExecute=false, CreateNoWindow=true,
                        RedirectStandardInput=true, RedirectStandardOutput=true
                    };
                    foreach (var key in info.EnvironmentVariables.Keys.Cast<string>().ToArray())
                        if (!System.Text.RegularExpressions.Regex.IsMatch(key, @"(?i)^(systemroot|windir|comspec|path|pathext|appdata|localappdata|userprofile|programfiles(\(x86\))?|programdata|temp|tmp|https?_proxy|no_proxy|node_extra_ca_certs|node_use_env_proxy)$"))
                            info.EnvironmentVariables.Remove(key);
                    info.EnvironmentVariables["LOCALAPPDATA"] = local;
                    using (var child = Process.Start(info)) {
                        var ready = child.StandardOutput.ReadLineAsync();
                        if (!ready.Wait(15000)) child.Kill();
                        else if (ready.Result == "ready") report(child.Id);
                        child.WaitForExit();
                        lastError = "Toolbox exit " + child.ExitCode + " at " + DateTime.UtcNow.ToString("o");
                    }
                } catch (Exception e) { lastError = e.GetType().Name + " at " + DateTime.UtcNow.ToString("o"); }
                failures++;
                report(0);
                Thread.Sleep(Math.Min(30000, failures * 1000));
            }
        }
    }
    static int Listen(string node, bool daemon) {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        var release = new DirectoryInfo(dir).Parent.Parent;
        string root = release.Parent.Parent.FullName;
        bool isolated = !String.Equals(root, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "roblox-cloud-cli-install"), StringComparison.OrdinalIgnoreCase);
        string key = isolated ? @"Local\RBXTest-" + release.Parent.Parent.Name : @"Local\RBXStudioGuard";
        using (var mutex = new Mutex(false, key))
        using (var version = new Mutex(false, key + "-" + release.Name)) {
            try { if (!version.WaitOne(0)) return 0; } catch (AbandonedMutexException) { }
            try { if (!mutex.WaitOne(TimeSpan.FromMinutes(5))) return 0; } catch (AbandonedMutexException) { }
            if (daemon) {
                var toolbox = new Thread(() => Toolbox(node, root, release, isolated)) { IsBackground=true };
                toolbox.Start();
            }
            if (isolated) {
                using (var pointer = Watch(root, "current", () => Wake.Set())) {
                    while (File.ReadAllText(Path.Combine(root, "current")).Trim() == release.Name) Wake.WaitOne();
                }
                return 0;
            }
            var show = SetWinEventHook(0x8002, 0x8005, IntPtr.Zero, Callback, 0, 0, 2);
            var title = SetWinEventHook(0x800C, 0x800C, IntPtr.Zero, Callback, 0, 0, 2);
            if (show == IntPtr.Zero || title == IntPtr.Zero) return 2;
            using (var current = Watch(root, "current", () => Queue(0))) {
                var thread = new Thread(() => Worker(node, dir, root, release.Name)) { IsBackground=true };
                thread.Start();
                Queue(0);
                Application.Run();
                UnhookWinEvent(show); UnhookWinEvent(title);
            }
            mutex.ReleaseMutex(); version.ReleaseMutex();
        }
        return 0;
    }
    static void Startup(string phase, string node, int code) {
        try {
            var release = new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory).Parent.Parent;
            File.WriteAllText(Path.Combine(release.FullName, "daemon-start.json"), Json.Serialize(new {
                at=DateTime.UtcNow.ToString("o"), pid=Process.GetCurrentProcess().Id, phase, code,
                nodePresent=File.Exists(node), workerPresent=File.Exists(Path.Combine(release.FullName, "dist", "assets", "worker.js"))
            }));
        } catch { } // Diagnostics must not prevent startup.
    }
    [STAThread] static int Main(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "snapshot") Snapshot();
            else if (args.Length == 1 && args[0] == "close") CloseBatch();
            else if (args.Length == 1 && args[0] == "enable") Output(Enable());
            else if (args.Length == 2 && args[0] == "watch") return Listen(args[1], false);
            else if (args.Length == 2 && (args[0] == "daemon" || args[0] == "daemon-direct")) {
                DirectLaunch = args[0] == "daemon-direct";
                Startup("entry", args[1], 0);
                try {
                    int code = Listen(args[1], true);
                    Startup("exit", args[1], code);
                    return code;
                } catch (Exception e) {
                    Startup(e.GetType().Name, args[1], e.HResult);
                    return 1;
                }
            }
            else return 2;
            return 0;
        } catch (Exception) { return 1; }
    }
}
