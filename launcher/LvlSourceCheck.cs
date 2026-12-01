// Source check in an ordinary WebView2 window (Windows' Edge engine), started
// only when someone selects Verify. The person completes the site's own check
// and selects Done; LVL then receives that site's cookies and this window's
// user agent, which its requests to the same site use from then on.
// No LVL bridge, page scripting, DevTools or saved profile: the profile is a
// fresh temporary folder, removed when the window closes.
// Protocol: stdout lines {"native":"ready"} | {"native":"done",...} | {"native":"closed",...};
// stdin "STOP" (or end of input) closes the window.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class LvlSourceCheck {
    const int MaxCookies = 64, MaxCookieText = 4096;
    static readonly object WriteLock = new object();
    static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    static void Emit(Dictionary<string, object> message) {
        string line = new JavaScriptSerializer { MaxJsonLength = 1024 * 1024 }.Serialize(message);
        lock (WriteLock) {
            try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch { }
        }
    }

    // The site itself, or one of its own subdomains (www., a login host...).
    static bool OnSite(string value, Uri target) {
        Uri uri;
        if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Scheme != "https" || uri.UserInfo.Length != 0) return false;
        string host = uri.IdnHost.ToLowerInvariant(), site = target.IdnHost.ToLowerInvariant();
        return host == site || host.EndsWith("." + site, StringComparison.Ordinal);
    }

    static bool SameOrigin(string value, Uri target) {
        Uri uri;
        return Uri.TryCreate(value, UriKind.Absolute, out uri) && uri.Scheme == "https" && uri.Port == 443
            && uri.UserInfo.Length == 0 && String.Equals(uri.IdnHost, target.IdnHost, StringComparison.OrdinalIgnoreCase);
    }

    // A cookie the site would receive: set for its host or a parent domain of it.
    static bool CookieForHost(string domain, string host) {
        string d = (domain ?? "").TrimStart('.').ToLowerInvariant(), h = host.ToLowerInvariant();
        return d.Length > 0 && d.IndexOf('.') > 0 && (h == d || h.EndsWith("." + d, StringComparison.Ordinal));
    }

    static bool PlainText(string value) {
        if (value == null || value.Length > MaxCookieText) return false;
        foreach (char c in value) if (c < 0x20 || c == 0x7f || c == ';') return false;
        return true;
    }

    static async Task<Dictionary<string, object>> Export(CoreWebView2 core, Uri target) {
        var list = await core.CookieManager.GetCookiesAsync(target.AbsoluteUri);
        var cookies = new List<object>();
        foreach (var cookie in list) {
            if (cookies.Count >= MaxCookies) break;
            if (!CookieForHost(cookie.Domain, target.IdnHost) || !PlainText(cookie.Name) || cookie.Name.Length == 0
                || cookie.Name.IndexOf('=') >= 0 || !PlainText(cookie.Value) || !PlainText(cookie.Path)) continue;
            long expires = cookie.IsSession ? 0 : (long)Math.Max(0, (cookie.Expires.ToUniversalTime() - Epoch).TotalSeconds);
            cookies.Add(new Dictionary<string, object> {
                { "name", cookie.Name }, { "value", cookie.Value }, { "domain", cookie.Domain }, { "path", cookie.Path },
                { "expires", expires }, { "secure", cookie.IsSecure }, { "httpOnly", cookie.IsHttpOnly },
            });
        }
        return new Dictionary<string, object> {
            { "native", "done" }, { "origin", target.GetLeftPart(UriPartial.Authority) },
            { "userAgent", core.Settings.UserAgent }, { "cookies", cookies },
        };
    }

    static bool RemoveProfile(string folder) {
        for (int attempt = 0; attempt < 20; attempt++) {
            try {
                if (!Directory.Exists(folder)) return true;
                Directory.Delete(folder, true);
                return true;
            } catch { Thread.Sleep(250); }
        }
        return !Directory.Exists(folder);
    }

    [STAThread] static int Main(string[] args) {
        Uri target;
        bool probe = args.Length == 2 && args[1] == "--probe";
        if (args.Length != 1 && !probe) return 3;
        try {
            if (!Uri.TryCreate(Encoding.UTF8.GetString(Convert.FromBase64String(args[0])), UriKind.Absolute, out target)
                || target.Scheme != "https" || target.Port != 443 || target.UserInfo.Length != 0 || target.AbsolutePath != "/"
                || target.Query.Length != 0 || target.Fragment.Length != 0 || target.HostNameType != UriHostNameType.Dns) return 3;
        } catch { return 3; }
        // The automatic probe exists only for the controlled test page.
        if (probe && target.AbsoluteUri != "https://example.com/") return 3;
        string profile = Path.Combine(Path.GetTempPath(), "lvl-source-check-" + Guid.NewGuid().ToString("N"));
        var browserGone = new ManualResetEvent(true);
        CoreWebView2Environment environment = null;
        int result = 2;
        bool closing = false, loaded = false, exporting = false;
        Application.EnableVisualStyles();
        // TopMost: LVL usually runs full screen, and Windows doesn't let a
        // background process bring its window to the front. It is dropped once
        // the person activates the window, so it then behaves like any other.
        using (var form = new Form { Text = "LVL source check - " + target.IdnHost, Width = 980, Height = 760,
            MinimumSize = new Size(480, 360), StartPosition = FormStartPosition.CenterScreen,
            ShowInTaskbar = !probe, Opacity = probe ? 0 : 1, TopMost = !probe })
        using (var view = new WebView2 { Dock = DockStyle.Fill })
        using (var bar = new Panel { Dock = DockStyle.Top, Height = 64, BackColor = Color.Black })
        using (var label = new Label { Dock = DockStyle.Fill, ForeColor = Color.White, Padding = new Padding(12, 8, 8, 6),
            Text = target.IdnHost + "\r\nComplete the site's check, then select Done. Don't sign in or enter passwords here." })
        using (var done = new Button { Dock = DockStyle.Right, Width = 110, Text = "Done", Enabled = false,
            FlatStyle = FlatStyle.Flat, ForeColor = Color.White, BackColor = Color.FromArgb(35, 35, 35) })
        using (var expiry = new System.Windows.Forms.Timer { Interval = 300000 }) {
            bar.Controls.Add(label); bar.Controls.Add(done);
            form.Controls.Add(view); form.Controls.Add(bar);
            Action close = () => { if (!closing && form.IsHandleCreated) form.BeginInvoke((Action)(() => form.Close())); };
            form.FormClosing += delegate { closing = true; expiry.Stop(); };
            form.Activated += delegate { if (form.TopMost) form.TopMost = false; };
            expiry.Tick += delegate { result = 4; form.Close(); };
            // LVL closes the window by sending STOP, or by going away.
            var control = new Thread(() => {
                try { string line; while ((line = Console.In.ReadLine()) != null) if (line.Trim() == "STOP") break; } catch { }
                try { close(); } catch { }
            }) { IsBackground = true };
            Func<Task> complete = async () => {
                var core = view.CoreWebView2;
                if (exporting || closing || core == null || !loaded || !SameOrigin(core.Source, target)) return;
                exporting = true; done.Enabled = false;
                try { Emit(await Export(core, target)); result = 0; }
                catch { result = 5; }
                form.Close();
            };
            done.Click += async delegate { await complete(); };
            form.Shown += async delegate {
                expiry.Start();
                control.Start();
                if (!probe) form.Activate();
                try {
                    Directory.CreateDirectory(profile);
                    var options = new CoreWebView2EnvironmentOptions("--disable-background-networking --disable-component-update");
                    var env = await CoreWebView2Environment.CreateAsync(null, profile, options);
                    environment = env;
                    if (closing) return;
                    browserGone.Reset();
                    env.BrowserProcessExited += delegate { browserGone.Set(); };
                    await view.EnsureCoreWebView2Async(env);
                    if (closing) return;
                    var core = view.CoreWebView2;
                    core.Settings.AreHostObjectsAllowed = false;
                    core.Settings.IsWebMessageEnabled = false;
                    core.Settings.AreDevToolsEnabled = false;
                    core.Settings.AreBrowserAcceleratorKeysEnabled = false;
                    core.Settings.AreDefaultScriptDialogsEnabled = false;
                    core.Settings.AreDefaultContextMenusEnabled = false;
                    core.Settings.IsGeneralAutofillEnabled = false;
                    core.Settings.IsPasswordAutosaveEnabled = false;
                    core.NewWindowRequested += (s, e) => e.Handled = true;
                    core.DownloadStarting += (s, e) => e.Cancel = true;
                    core.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
                    core.LaunchingExternalUriScheme += (s, e) => e.Cancel = true;
                    core.NavigationStarting += (s, e) => {
                        if (!OnSite(e.Uri, target)) {
                            e.Cancel = true;
                            label.Text = target.IdnHost + "\r\nThis window only opens " + target.IdnHost + ".";
                            return;
                        }
                        loaded = false; done.Enabled = false;
                    };
                    core.NavigationCompleted += async (s, e) => {
                        if (closing) return;
                        loaded = SameOrigin(core.Source, target);
                        done.Enabled = loaded && !exporting;
                        if (probe && loaded && e.IsSuccess) await complete();
                    };
                    core.ProcessFailed += (s, e) => { if (!closing) { result = 6; form.Close(); } };
                    Emit(new Dictionary<string, object> { { "native", "ready" } });
                    core.Navigate(target.AbsoluteUri);
                } catch { if (!closing) { result = 7; form.Close(); } }
            };
            Application.Run(form);
        }
        // The WebView's processes leave once the window is gone; then the
        // temporary profile (and the site's cookies in it) can be removed.
        // The exit event arrives through this thread's messages, so keep
        // pumping them while waiting.
        DateTime deadline = DateTime.UtcNow.AddSeconds(8);
        while (!browserGone.WaitOne(0) && DateTime.UtcNow < deadline) { Application.DoEvents(); Thread.Sleep(20); }
        GC.KeepAlive(environment);
        bool removed = RemoveProfile(profile);
        Emit(new Dictionary<string, object> { { "native", "closed" }, { "result", result }, { "profileRemoved", removed } });
        return result;
    }
}
