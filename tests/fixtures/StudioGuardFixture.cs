using System;
using System.IO;
using System.Text;

static class StudioGuardFixture {
    static void Check(bool ok) { if (!ok) throw new Exception("Studio settings fixture failed"); }
    static void Main(string[] args) {
        long ms = 1700000000000L, edit = (ms + 11644473600000L) * 10000L;
        long sec = TimeSpan.TicksPerSecond, listener = edit - 60*sec;
        const string stock = "RobloxStudioBeta";
        Check(StudioGuard.StartupTarget(stock, edit-5*sec, listener, ms, edit+sec));
        Check(!StudioGuard.StartupTarget(stock+"_INTERNAL", edit-5*sec, listener, ms, edit+sec));
        Check(!StudioGuard.StartupTarget(stock, edit-5*sec, edit, ms, edit+sec));
        Check(!StudioGuard.StartupTarget(stock, edit-5*sec, listener, ms, edit+9*sec));
        Check(!StudioGuard.StartupTarget(stock, edit-20*sec, listener, ms, edit+sec));
        var dir = args[0];
        var path = Path.Combine(dir, "123.json");
        const string off = "{\"mcp-server\":{\"enabled\":false},\"other\":\"测试\"}";
        const string on = "{\"mcp-server\":{\"enabled\":true},\"other\":\"测试\"}";
        var change = new StudioGuard.SettingsChange { user = "123", before = off, after = on };
        File.WriteAllText(path, "{}", new UTF8Encoding(false));
        Check(!StudioGuard.ApplySettings(dir,change));
        Check(File.ReadAllText(path) == "{}");
        File.WriteAllText(path,off,new UTF8Encoding(false));
        using (var busy = new FileStream(path,FileMode.Open,FileAccess.Write,FileShare.ReadWrite)) {
            try { StudioGuard.ApplySettings(dir,change); throw new Exception("Active writer ignored"); }
            catch (IOException) { }
        }
        Check(StudioGuard.ApplySettings(dir,change));
        Check(File.ReadAllText(path) == on);
        Check(File.ReadAllText(path + ".guard-backup") == off);
        Check(!StudioGuard.ApplySettings(dir,change));
        change.user = "456";
        change.before = null;
        Check(StudioGuard.ApplySettings(dir,change));
        Check(File.ReadAllText(Path.Combine(dir,"456.json")) == on);
        Check(Directory.GetFiles(dir,"*.tmp").Length == 0);
    }
}
