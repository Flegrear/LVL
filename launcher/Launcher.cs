// LVL Windows tray launcher (C# 5 / .NET Framework 4.5+).
// It starts the app's local server (node server.js) without a console window, opens the app in
// its own window (app mode of your default Chromium browser, so its extensions and sign-ins work,
// else Edge), and stops the server cleanly on Quit by closing its stdin (server.js listens).
// A second launcher passes its request to the first one: open, --quit or --restart.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Win32;

[assembly: AssemblyTitle("LVL")]
[assembly: AssemblyProduct("LVL")]
[assembly: AssemblyDescription("Starts LVL and opens its local media player")]
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]

namespace LanguageVideoLearner
{
    internal sealed class Options
    {
        public bool Background;
        public bool Quit;
        public bool Restart;
        public bool WhichBrowser;
        public int Port = 4273;

        public static Options Parse(string[] args)
        {
            Options options = new Options();
            for (int index = 0; index < args.Length; index++)
            {
                string arg = args[index].ToLowerInvariant();
                if (arg == "--background") options.Background = true;
                else if (arg == "--quit") options.Quit = true;
                else if (arg == "--restart") options.Restart = true;
                else if (arg == "--which-browser") options.WhichBrowser = true;
                else if (arg == "--port" && index + 1 < args.Length)
                {
                    int port;
                    if (int.TryParse(args[index + 1], out port) && port > 1024 && port < 65536) options.Port = port;
                    index++;
                }
            }
            return options;
        }
    }

    internal static class Program
    {
        public const string Title = "LVL";

        [STAThread]
        private static int Main(string[] args)
        {
            // Native process identity is a no-UI, no-server, no-recovery CLI.
            // It must run before any installed-app dependency or mutation.
            if (args.Length > 0 && args[0] == "--inspect-process")
                return WindowsProcessIdentityProof.Run(args);
            // Installer/uninstaller uses the same shipped binary's native,
            // read-only OS image boundary to await exact owned process exit.
            // Never open a tray or start the server in this CLI.
            if (args.Length > 0 && args[0] == "--await-stopped")
                return WindowsProcessIdentityProof.AwaitStopped(args);
            Options options = Options.Parse(args);
            int recoveryResult;
            if (TryStartInterruptedFullRecovery(options, out recoveryResult))
                return recoveryResult;
            string root = FindRoot();
            if (root == null)
            {
                MessageBox.Show("Couldn't find LVL next to this launcher (server.js missing). Reinstall LVL Setup.", Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 1;
            }
            // Signals belong to the physical installation and selected port.
            // A separate installation trying the same port gets an explicit
            // occupied-port failure; it cannot quit or restart this one.
            string prefix;
            try { prefix = Signals.Prefix(options.Port, PackagedUpdater.CanonicalInstallTarget(root)); }
            catch (Exception error)
            {
                ReportRecoveryError(options, "LVL couldn't verify its installation folder: " + error.Message);
                return 1;
            }
            bool installed = File.Exists(Path.Combine(root, "installed-app.json"));
            // Never honor an inherited data-root override for the installed
            // application. Installed LVL data always lives in its own folder.
            string dataRoot = installed
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LVL", "data")
                : Environment.GetEnvironmentVariable("LANGUAGE_VIDEO_LEARNER_DATA_ROOT");
            if (string.IsNullOrEmpty(dataRoot)) dataRoot = Path.Combine(root, "data");
            Log log = new Log(Path.Combine(dataRoot, "logs"));
            string url = "http://127.0.0.1:" + options.Port + "/";
            if (options.WhichBrowser)
            {
                BrowserChoice browser = Browsers.AppCapable();
                log.Write("launcher", browser != null ? "Would open " + url + " in " + browser.Name + " (" + browser.Path + ") as an app window" : "Would open " + url + " in a browser tab");
                return 0;
            }
            bool createdNew;
            using (Mutex mutex = new Mutex(true, prefix, out createdNew))
            {
                if (!createdNew)
                {
                    // Another launcher runs the app: pass the request on to it.
                    string signal = options.Quit ? "quit" : options.Restart ? "restart" : options.Background ? "" : "open";
                    if (signal.Length > 0 && !Signals.Send(prefix, signal)) log.Write("launcher", "The running launcher didn't answer (" + signal + ")");
                    return 0;
                }
                if (options.Quit || options.Restart) return 0;
                string node = FindNode();
                if (node == null)
                {
                    MessageBox.Show("LVL requires Node.js 22 or newer. Reinstall LVL Setup if the bundled runtime is missing.", Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return 1;
                }
                if (!Directory.Exists(Path.Combine(root, "node_modules")))
                {
                    bool installedCopy = File.Exists(Path.Combine(root, "installed-app.json"));
                    string message = installedCopy
                        ? "This installed copy is incomplete because its packaged dependencies are missing. Reinstall the app with the latest setup file."
                        : "The app's packages aren't installed yet. Open a terminal in " + root + " and run: npm install";
                    MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return 1;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (LauncherContext context = new LauncherContext(options, prefix, root, dataRoot, node, url, log))
                {
                    Application.Run(context);
                }
                GC.KeepAlive(mutex);
            }
            return 0;
        }

        // Runs BEFORE FindRoot(), package/runtime resolution, tray initialization
        // and the local server. A hard crash can leave server.js/package.json or
        // runtime/node.exe absent while a full-install journal is still durable.
        // The new launcher was atomically promoted before any such directories
        // were touched, and its standalone recovery Node lives in that journal.
        private static bool TryStartInterruptedFullRecovery(Options options, out int result)
        {
            result = 0;
            string root = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
            string tx = Path.Combine(root, ".lvl-full-transaction");
            string journal = Path.Combine(tx, "journal.json");
            if (!File.Exists(journal)) return false;
            string state;
            Dictionary<string, object> record;
            try
            {
                RequireOrdinaryRecoveryPath(tx, true);
                RequireOrdinaryRecoveryPath(journal, false);
                record = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(journal));
                object value;
                if (record == null || !record.TryGetValue("state", out value) || !(value is string))
                    throw new InvalidDataException("Installation recovery journal is invalid");
                state = (string)value;
            }
            catch (Exception problem)
            {
                ReportRecoveryError(options, "LVL installation recovery is unavailable: " + problem.Message);
                result = 1;
                return true;
            }
            // After final verification the new app may start normally and
            // acknowledge its own healthy server. 'preparing' may mean the
            // verified new bootstrap was atomically installed just before a
            // hard exit; the helper distinguishes old/new executable hashes.
            if (state == "awaiting-restart" ||
                state == "acknowledged" || state == "rolled-back") return false;
            // During an active Inno full setup, the old installed launcher is
            // asked only to QUIT after the new attempt has written its
            // 'preparing' journal. A quit request may never impersonate a
            // crashed-startup recovery and retire the live setup's journal.
            if (options.Quit && state == "preparing") return false;
            if (state != "preparing" && state != "bootstrap-ready" && state != "backing-up" &&
                state != "installing" && state != "restoring" &&
                state != "rollback-ready")
            {
                ReportRecoveryError(options, "LVL installation recovery journal has an unknown state.");
                result = 1;
                return true;
            }
            try
            {
                string recovery = Path.Combine(tx, "recovery");
                string node = Path.Combine(recovery, "node.exe");
                string helper = Path.Combine(recovery, "windows-install-transaction.mjs");
                VerifyRecoveryPair(root, record, recovery, node, helper);
                string ready = Path.Combine(recovery, "launch-" + Guid.NewGuid().ToString("N") + ".ready");
                using (Process self = Process.GetCurrentProcess())
                {
                    string arguments = QuoteRecovery(helper) + " recover-startup"
                        + " --app-root " + QuoteRecovery(root)
                        + " --launcher-pid " + self.Id
                        + " --launcher-start-ticks " + self.StartTime.ToUniversalTime().Ticks
                        + " --launcher-port " + options.Port
                        + " --ready-file " + QuoteRecovery(ready)
                        + " --relaunch " + (options.Quit || options.Restart || options.WhichBrowser ? "no" : "yes");
                    using (Process child = Process.Start(new ProcessStartInfo(node, arguments) {
                        WorkingDirectory = root, CreateNoWindow = true, UseShellExecute = false,
                        WindowStyle = ProcessWindowStyle.Hidden,
                    }))
                    {
                        if (child == null) throw new IOException("Could not start the recovery worker");
                        DateTime deadline = DateTime.UtcNow.AddSeconds(6);
                        while (!File.Exists(ready) && !child.HasExited && DateTime.UtcNow < deadline)
                            Thread.Sleep(25);
                        if (!File.Exists(ready) || File.ReadAllText(ready).Trim() != "READY")
                            throw new IOException("The recovery worker did not confirm this launcher");
                        File.Delete(ready);
                        // Recovery must replace the old launcher only AFTER
                        // this process exits. The independent worker owns its
                        // PID+birth identity, lease, journal and eventual relaunch.
                    }
                }
                result = 0;
            }
            catch (Exception problem)
            {
                ReportRecoveryError(options, "LVL could not start installation recovery: " + problem.Message);
                result = 1;
            }
            return true;
        }

        private static void ReportRecoveryError(Options options, string message)
        {
            // --quit and background processes need a truthful noninteractive
            // failure; a hidden modal dialog would leave the updater hanging.
            try { Console.Error.WriteLine(message); } catch (Exception) { }
            if (!options.Quit && !options.Background && !options.WhichBrowser)
                MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        private static void RequireOrdinaryRecoveryPath(string location, bool directory)
        {
            FileAttributes attributes = File.GetAttributes(location);
            if ((attributes & FileAttributes.ReparsePoint) != 0
                || (((attributes & FileAttributes.Directory) != 0) != directory))
                throw new InvalidDataException("Recovery path is redirected or has an unexpected type");
        }

        private static string RecoveryFileHash(string location)
        {
            // The binary and script are read through absolute expected paths
            // after checking each component for Windows reparse-point redirects.
            using (FileStream input = new FileStream(location, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (SHA256 checksum = SHA256.Create())
                return BitConverter.ToString(checksum.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
        }

        private static void VerifyRecoveryPair(string root, Dictionary<string, object> journal,
            string recovery, string node, string helper)
        {
            string basePath = Path.GetFullPath(Path.Combine(root, ".lvl-full-transaction", "recovery"));
            if (!string.Equals(Path.GetFullPath(recovery), basePath, StringComparison.OrdinalIgnoreCase)
                || !string.Equals(Path.GetFullPath(node), Path.Combine(basePath, "node.exe"), StringComparison.OrdinalIgnoreCase)
                || !string.Equals(Path.GetFullPath(helper), Path.Combine(basePath, "windows-install-transaction.mjs"), StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Recovery executable paths are not the expected private paths");
            RequireOrdinaryRecoveryPath(recovery, true);
            RequireOrdinaryRecoveryPath(node, false);
            RequireOrdinaryRecoveryPath(helper, false);
            object rawPair;
            if (journal == null || !journal.TryGetValue("recoveryPair", out rawPair))
                throw new InvalidDataException("Recovery executable identities are missing");
            Dictionary<string, object> pair = rawPair as Dictionary<string, object>;
            object expectedNode, expectedHelper;
            if (pair == null || !pair.TryGetValue("nodeSha256", out expectedNode)
                || !pair.TryGetValue("helperSha256", out expectedHelper)
                || !(expectedNode is string) || !(expectedHelper is string)
                || !Regex.IsMatch((string)expectedNode, @"\A[0-9a-f]{64}\z")
                || !Regex.IsMatch((string)expectedHelper, @"\A[0-9a-f]{64}\z"))
                throw new InvalidDataException("Recovery executable identities are malformed");
            if (!string.Equals(RecoveryFileHash(node), (string)expectedNode, StringComparison.Ordinal)
                || !string.Equals(RecoveryFileHash(helper), (string)expectedHelper, StringComparison.Ordinal))
                throw new InvalidDataException("Recovery executable SHA-256 integrity check failed");
        }

        private static string QuoteRecovery(string value)
        {
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }

        // The app folder: this launcher's folder or one above it, the one with server.js and package.json.
        private static string FindRoot()
        {
            string folder = AppDomain.CurrentDomain.BaseDirectory;
            for (int step = 0; step < 4 && !string.IsNullOrEmpty(folder); step++)
            {
                if (File.Exists(Path.Combine(folder, "server.js")) && File.Exists(Path.Combine(folder, "package.json"))) return folder.TrimEnd('\\');
                DirectoryInfo parent = Directory.GetParent(folder.TrimEnd('\\'));
                folder = parent == null ? null : parent.FullName;
            }
            return null;
        }

        private static string FindNode()
        {
            // Installers bundle Node. Always prefer the trusted executable next
            // to the installed app, rather than global PATH or another project.
            string root = FindRoot();
            if (!string.IsNullOrEmpty(root))
            {
                string bundled = Path.Combine(root, "runtime", "node.exe");
                if (File.Exists(bundled)) return bundled;
                if (File.Exists(Path.Combine(root, "installed-app.json"))) return null;
            }
            string chosen = Environment.GetEnvironmentVariable("LANGUAGE_VIDEO_LEARNER_NODE");
            if (!string.IsNullOrEmpty(chosen) && File.Exists(chosen)) return chosen;
            string paths = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string entry in paths.Split(';'))
            {
                try
                {
                    string folder = entry.Trim().Trim('"');
                    if (folder.Length == 0) continue;
                    string candidate = Path.Combine(folder, "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch (ArgumentException) { }
            }
            string[] folders =
            {
                Environment.GetEnvironmentVariable("ProgramW6432"),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs"),
            };
            foreach (string folder in folders)
            {
                if (string.IsNullOrEmpty(folder)) continue;
                string candidate = Path.Combine(Path.Combine(folder, "nodejs"), "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            return null;
        }
    }

    /// <summary>
    /// One bounded read-only process query for the installed Node transaction
    /// helper. QueryFullProcessImageName and GetProcessTimes use the SAME
    /// kernel handle: a reused numeric PID cannot splice another birth/path
    /// into the result. This CLI never opens a tray, browser, child or socket.
    /// </summary>
    internal static class WindowsProcessIdentityProof
    {
        private const uint ProcessQueryLimitedInformation = 0x1000;
        private const uint Synchronize = 0x00100000;
        private const uint WaitObjectZero = 0;
        private const uint WaitTimeout = 258;
        private const int MaxImageCharacters = 2048;
        private const string Format = "lvl-windows-process-proof-v1";

        [StructLayout(LayoutKind.Sequential)]
        private struct FileTime
        {
            public uint Low;
            public uint High;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", EntryPoint = "GetProcessTimes", SetLastError = true)]
        private static extern bool GetProcessTimes(IntPtr handle, out FileTime created,
            out FileTime exited, out FileTime kernel, out FileTime user);

        [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW",
            CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool QueryProcessImage(IntPtr handle, uint flags,
            StringBuilder image, ref uint characters);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        private static bool Write(object value)
        {
            // WinForms SUBSYSTEM:WINDOWS does not promise Console.Out, but
            // redirected standard handles still work for this explicit CLI.
            string line = new JavaScriptSerializer().Serialize(value) + "\n";
            byte[] data = new UTF8Encoding(false).GetBytes(line);
            if (data.Length > 4096) return false;
            using (Stream output = Console.OpenStandardOutput())
            {
                output.Write(data, 0, data.Length);
                output.Flush();
            }
            return true;
        }

        // The installer extracts the reviewed shipped LVL.exe before {app}
        // exists. Its own SHA-256 cannot assert a publisher signature: this
        // checks the live executing image against Inno's embedded-byte digest.
        // Setup provenance must separately be established by the signed payload.
        private static bool CheckBootstrap(string expected, string executing,
            string image, string digest)
        {
            if (string.IsNullOrWhiteSpace(image) || !Path.IsPathRooted(image)
                || string.IsNullOrWhiteSpace(digest)
                || !Regex.IsMatch(digest, @"\A[a-f0-9]{64}\z", RegexOptions.CultureInvariant)
                || !string.Equals(executing, PackagedUpdater.CanonicalInstallTarget(image),
                    StringComparison.OrdinalIgnoreCase)
                || !string.Equals(Path.GetFileName(executing), "lvl.exe",
                    StringComparison.OrdinalIgnoreCase)
                || string.Equals(executing, expected, StringComparison.OrdinalIgnoreCase)
                || (File.GetAttributes(image) & FileAttributes.ReparsePoint) != 0)
                return false;
            byte[] bytes;
            using (FileStream input = new FileStream(image, FileMode.Open,
                FileAccess.Read, FileShare.Read))
            using (SHA256 hash = SHA256.Create())
                bytes = hash.ComputeHash(input);
            return string.Equals(BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant(),
                digest, StringComparison.Ordinal);
        }

        // A process name is NEVER authority to prove a running owner or to
        // terminate anything. It is only a conservative risk filter if Windows
        // denies the handle/image query: a potentially owned inaccessible
        // process blocks replacement, while unrelated protected OS processes
        // do not make every installer permanently unusable.
        private static bool PlausibleOwnedImageName(string name, HashSet<string> riskNames)
        {
            return string.IsNullOrWhiteSpace(name) || riskNames.Contains(name);
        }

        private static bool MayOwnInaccessibleImage(Process candidate, HashSet<string> riskNames)
        {
            try { return PlausibleOwnedImageName(candidate.ProcessName, riskNames); }
            catch (Exception) { return true; } // Unknown name is not proof of unrelatedness.
        }

        private static HashSet<string> OwnedImageNames(string expected, bool underDirectory)
        {
            HashSet<string> names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!underDirectory)
            {
                names.Add(Path.GetFileNameWithoutExtension(expected));
                return names;
            }
            if (!Directory.Exists(expected)) return names;
            Stack<string> directories = new Stack<string>();
            directories.Push(expected);
            int examined = 0;
            while (directories.Count > 0)
            {
                string directory = directories.Pop();
                if (++examined > 512 ||
                    (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException("Unbounded or redirected runner image directory");
                foreach (string file in Directory.EnumerateFiles(directory, "*.exe"))
                {
                    if (++examined > 512 ||
                        (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0)
                        throw new InvalidDataException("Unbounded or redirected runner image");
                    names.Add(Path.GetFileNameWithoutExtension(file));
                }
                foreach (string child in Directory.EnumerateDirectories(directory))
                    directories.Push(child);
            }
            return names;
        }

        // All positive ownership matches still require a synchronized native
        // OS handle for image and birth queries. A denied, plausibly matching
        // owner fails closed, with no basename-based permission or kill.
        private static bool HasMatchingLiveImage(string expected, bool underDirectory,
            HashSet<string> riskNames)
        {
            int ownPid = Process.GetCurrentProcess().Id;
            Process[] candidates = Process.GetProcesses();
            if (candidates.Length > 4096)
                throw new InvalidDataException("Process ownership observation exceeds bounds");
            foreach (Process candidate in candidates)
            {
                using (candidate)
                {
                    int pid;
                    try { pid = candidate.Id; }
                    catch (InvalidOperationException) { continue; }
                    if (pid == ownPid) continue; // The read-only installed CLI itself.
                    IntPtr handle = OpenProcess(ProcessQueryLimitedInformation | Synchronize,
                        false, pid);
                    if (handle == IntPtr.Zero)
                    {
                        int error = Marshal.GetLastWin32Error();
                        // Only a definitely missing PID can be ignored without
                        // considering whether this was the protected app owner.
                        if (error != 87 && error != 1168 &&
                            MayOwnInaccessibleImage(candidate, riskNames))
                            throw new InvalidDataException("Inaccessible possible LVL owner PID " + pid);
                        continue;
                    }
                    try
                    {
                        uint state = WaitForSingleObject(handle, 0);
                        if (state == WaitObjectZero) continue;
                        if (state != WaitTimeout)
                        {
                            if (MayOwnInaccessibleImage(candidate, riskNames))
                                throw new InvalidDataException("Uncertain owner wait PID " + pid);
                            continue;
                        }
                        FileTime created, exited, kernel, user;
                        if (!GetProcessTimes(handle, out created, out exited,
                            out kernel, out user))
                        {
                            if (MayOwnInaccessibleImage(candidate, riskNames))
                                throw new InvalidDataException("Uncertain owner birth PID " + pid);
                            continue;
                        }
                        ulong fileTime = ((ulong)created.High << 32) | created.Low;
                        if (fileTime == 0 || fileTime > long.MaxValue)
                        {
                            if (MayOwnInaccessibleImage(candidate, riskNames))
                                throw new InvalidDataException("Invalid owner birth PID " + pid);
                            continue;
                        }
                        StringBuilder image = new StringBuilder(MaxImageCharacters);
                        uint size = (uint)image.Capacity;
                        if (!QueryProcessImage(handle, 0, image, ref size)
                            || size == 0 || size >= MaxImageCharacters)
                        {
                            if (MayOwnInaccessibleImage(candidate, riskNames))
                                throw new InvalidDataException("Uncertain owner image PID " + pid);
                            continue;
                        }
                        string physical;
                        try { physical = PackagedUpdater.CanonicalInstallTarget(image.ToString()); }
                        catch (Exception)
                        {
                            // An unrelated process may reside under an unreadable
                            // redirected directory. Unknown physical ownership of
                            // a plausible LVL image is fatal; unrelated images
                            // must not blanket-deny an upgrade.
                            if (MayOwnInaccessibleImage(candidate, riskNames))
                                throw new InvalidDataException("Uncertain physical owner PID " + pid);
                            continue;
                        }
                        bool matches = underDirectory
                            ? physical.StartsWith(expected + Path.DirectorySeparatorChar,
                                StringComparison.OrdinalIgnoreCase)
                            : string.Equals(physical, expected, StringComparison.OrdinalIgnoreCase);
                        if (matches)
                        {
                            state = WaitForSingleObject(handle, 0);
                            if (state == WaitTimeout) return true;
                            if (state != WaitObjectZero)
                                throw new InvalidDataException("Uncertain matching owner exit PID " + pid);
                        }
                    }
                    finally { CloseHandle(handle); }
                }
            }
            return false;
        }

        private static bool ExactLauncherMutexHeld(string physicalRoot)
        {
            Mutex mutex;
            if (!Mutex.TryOpenExisting(Signals.Prefix(4273, physicalRoot), out mutex))
                return false;
            using (mutex)
            {
                try
                {
                    if (!mutex.WaitOne(0)) return true;
                    mutex.ReleaseMutex();
                    return false;
                }
                catch (AbandonedMutexException)
                {
                    // The previous owner died; this caller now owns the
                    // abandoned mutex. Release it without claiming a PID.
                    mutex.ReleaseMutex();
                    return false;
                }
            }
        }

        // Native source-only replacement for installer PowerShell process scans.
        // Inno first requests its installed launcher's own normal --quit, then
        // this exact-image observer waits. No global-name kills or force stops:
        // a runner that will not exit causes an explicit setup failure instead.
        public static int AwaitStopped(string[] args)
        {
            bool bootstrap = args.Length == 7;
            if ((!bootstrap && args.Length != 3) || args[0] != "--await-stopped"
                || args[1] != "--app-root"
                || (bootstrap && (args[3] != "--bootstrap-image"
                    || args[5] != "--bootstrap-sha256")))
                return 3;
            try
            {
                if (!Path.IsPathRooted(args[2])) return 3;
                string root = PackagedUpdater.CanonicalInstallTarget(args[2]);
                string expected = PackagedUpdater.CanonicalInstallTarget(Path.Combine(root, "LVL.exe"));
                string executing = PackagedUpdater.CanonicalInstallTarget(
                    Assembly.GetExecutingAssembly().Location);
                if (bootstrap)
                {
                    if (!CheckBootstrap(expected, executing, args[4], args[6])) return 3;
                }
                else if (!string.Equals(executing, expected,
                    StringComparison.OrdinalIgnoreCase)) return 3;
                string runner = PackagedUpdater.CanonicalInstallTarget(
                    Path.Combine(root, "ext-runner"));
                HashSet<string> launcherNames = OwnedImageNames(expected, false);
                HashSet<string> runnerNames = OwnedImageNames(runner, true);
                DateTime endLauncher = DateTime.UtcNow.AddSeconds(20);
                DateTime launcherQuietSince = DateTime.MinValue;
                while (DateTime.UtcNow < endLauncher)
                {
                    if (HasMatchingLiveImage(expected, false, launcherNames) || ExactLauncherMutexHeld(root))
                        launcherQuietSince = DateTime.MinValue;
                    else if (launcherQuietSince == DateTime.MinValue)
                        launcherQuietSince = DateTime.UtcNow;
                    else if ((DateTime.UtcNow - launcherQuietSince).TotalMilliseconds >= 1500)
                        break; // Detect a concurrently starting --quit child.
                    Thread.Sleep(100);
                }
                if (launcherQuietSince == DateTime.MinValue
                    || (DateTime.UtcNow - launcherQuietSince).TotalMilliseconds < 1500) return 3;
                DateTime endRunner = DateTime.UtcNow.AddSeconds(10);
                DateTime runnerQuietSince = DateTime.MinValue;
                while (DateTime.UtcNow < endRunner)
                {
                    if (HasMatchingLiveImage(runner, true, runnerNames))
                        runnerQuietSince = DateTime.MinValue;
                    else if (runnerQuietSince == DateTime.MinValue)
                        runnerQuietSince = DateTime.UtcNow;
                    else if ((DateTime.UtcNow - runnerQuietSince).TotalMilliseconds >= 500)
                        break;
                    Thread.Sleep(100);
                }
                if (runnerQuietSince == DateTime.MinValue
                    || (DateTime.UtcNow - runnerQuietSince).TotalMilliseconds < 500) return 3;
                // Recheck after the runner exit; never approve a restarted
                // launcher at the same path while setup is swapping files.
                return HasMatchingLiveImage(expected, false, launcherNames)
                    || ExactLauncherMutexHeld(root) ||
                    HasMatchingLiveImage(runner, true, runnerNames) ? 3 : 0;
            }
            catch (Exception)
            {
                // No full image path, token or unbounded exception text in diagnostics.
                try { Console.Error.WriteLine("LVL native stop: possible owner could not be verified."); }
                catch (Exception) { }
                return 3;
            }
        }

        public static int Run(string[] args)
        {
            // Normal proof: the exact installed root/LVL.exe. A setup bootstrap
            // may instead invoke the same C# launcher extracted by Inno beside
            // its private bundled Node/helper, but MUST provide its independently
            // issued SHA-256. A copied candidate is never trusted by path alone.
            bool bootstrap = args.Length == 9;
            if ((!bootstrap && args.Length != 5) || args[0] != "--inspect-process"
                || args[1] != "--pid" || args[3] != "--app-root"
                || (bootstrap && (args[5] != "--bootstrap-image"
                    || args[7] != "--bootstrap-sha256"))) return 3;
            int pid;
            if (!int.TryParse(args[2], out pid) || pid <= 0
                || string.IsNullOrWhiteSpace(args[4]) || !Path.IsPathRooted(args[4]))
                return 3;
            try
            {
                string root = PackagedUpdater.CanonicalInstallTarget(args[4]);
                string expected = PackagedUpdater.CanonicalInstallTarget(Path.Combine(root, "LVL.exe"));
                string executing = PackagedUpdater.CanonicalInstallTarget(Assembly.GetExecutingAssembly().Location);
                if (bootstrap)
                {
                    if (!CheckBootstrap(expected, executing, args[6], args[8])) return 3;
                }
                else if (!string.Equals(executing, expected, StringComparison.OrdinalIgnoreCase))
                    return 3;
                IntPtr handle = OpenProcess(ProcessQueryLimitedInformation | Synchronize, false, pid);
                if (handle == IntPtr.Zero)
                {
                    int error = Marshal.GetLastWin32Error();
                    // Only the OS's unambiguous invalid/missing PID is stale.
                    // Access denied, unavailable image or transient failures
                    // stay UNKNOWN to Node and cannot authorize lease cleanup.
                    if (error != 87 && error != 1168) return 3;
                    return Write(new { format = Format, pid, alive = false }) ? 0 : 3;
                }
                try
                {
                    uint state = WaitForSingleObject(handle, 0);
                    if (state == WaitObjectZero)
                        return Write(new { format = Format, pid, alive = false }) ? 0 : 3;
                    if (state != WaitTimeout) return 3;
                    FileTime created, exited, kernel, user;
                    if (!GetProcessTimes(handle, out created, out exited, out kernel, out user))
                        return 3;
                    ulong fileTime = ((ulong)created.High << 32) | created.Low;
                    if (fileTime == 0 || fileTime > long.MaxValue) return 3;
                    long birthTicks = DateTime.FromFileTimeUtc((long)fileTime).Ticks;
                    StringBuilder image = new StringBuilder(MaxImageCharacters);
                    uint size = (uint)image.Capacity;
                    if (!QueryProcessImage(handle, 0, image, ref size)
                        || size == 0 || size >= MaxImageCharacters) return 3;
                    string physicalImage = PackagedUpdater.CanonicalInstallTarget(image.ToString());
                    if (physicalImage.Length > MaxImageCharacters
                        || birthTicks < 100000000000000L) return 3;
                    // Do not report a process that exited during image/birth
                    // retrieval as an active lease owner.
                    state = WaitForSingleObject(handle, 0);
                    if (state == WaitObjectZero)
                        return Write(new { format = Format, pid, alive = false }) ? 0 : 3;
                    if (state != WaitTimeout) return 3;
                    return Write(new { format = Format, pid, alive = true,
                        startTicks = birthTicks.ToString(System.Globalization.CultureInfo.InvariantCulture),
                        executablePath = physicalImage }) ? 0 : 3;
                }
                finally { CloseHandle(handle); }
            }
            catch (Exception)
            {
                // No guessed birth, basename, process-name kill or shell fallback.
                return 3;
            }
        }
    }

    /** A plain text log in the data folder (data\logs\launcher.log), the app's own output included. */
    internal sealed class Log
    {
        private const long MaxBytes = 4L * 1024 * 1024;
        private readonly object gate = new object();
        private readonly string folder;
        private readonly string path;
        private int writes;

        public Log(string folder)
        {
            this.folder = folder;
            path = Path.Combine(folder, "launcher.log");
            try { Directory.CreateDirectory(folder); } catch (Exception) { }
            Rotate();
        }

        public string FilePath { get { return path; } }

        public void Write(string source, string message)
        {
            lock (gate)
            {
                try
                {
                    if (++writes % 500 == 0) Rotate();
                    File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + source.PadRight(8) + " " + message + Environment.NewLine, Encoding.UTF8);
                }
                catch (Exception) { }
            }
        }

        // One older log is kept (launcher.old.log).
        private void Rotate()
        {
            try
            {
                if (!File.Exists(path) || new FileInfo(path).Length < MaxBytes) return;
                string old = Path.Combine(folder, "launcher.old.log");
                if (File.Exists(old)) File.Delete(old);
                File.Move(path, old);
            }
            catch (Exception) { }
        }
    }

    /** Requests from a second launcher (open, quit, restart), as named events per port. */
    internal static class Signals
    {
        public static readonly string[] Names = { "open", "quit", "restart" };

        public static string Prefix(int port, string physicalRoot)
        {
            if (port <= 1024 || port > 65535 || string.IsNullOrEmpty(physicalRoot))
                throw new ArgumentException("Invalid launcher signal owner");
            byte[] digest;
            using (SHA256 hash = SHA256.Create())
                digest = hash.ComputeHash(Encoding.UTF8.GetBytes(physicalRoot.ToLowerInvariant()));
            return "Local\\LVL-Public-" + port + "-" +
                BitConverter.ToString(digest).Replace("-", "").Substring(0, 32).ToLowerInvariant();
        }

        public static bool Send(string prefix, string name)
        {
            for (int attempt = 0; attempt < 40; attempt++)
            {
                EventWaitHandle handle;
                if (EventWaitHandle.TryOpenExisting(prefix + "-" + name, out handle))
                {
                    using (handle) handle.Set();
                    return true;
                }
                Thread.Sleep(100);
            }
            return false;
        }
    }

    internal sealed class BrowserChoice
    {
        public string Name;
        public string Path;
    }

    // Chromium app-mode windows can reuse a saved show state and geometry.
    // Do not request browser fullscreen as part of starting LVL: a user may
    // still use the player's fullscreen control after the window is visible.
    internal static class AppWindowStartup
    {
        public static Rectangle BoundsFor(Rectangle workArea)
        {
            int width = Math.Min(1440, workArea.Width - workArea.Width / 12);
            int height = Math.Min(960, workArea.Height - workArea.Height / 12);
            return new Rectangle(workArea.X + (workArea.Width - width) / 2,
                workArea.Y + (workArea.Height - height) / 2, width, height);
        }

        public static string AppArguments(string url, string profile, Rectangle workArea)
        {
            string arguments = "--app=" + url;
            if (!string.IsNullOrWhiteSpace(profile))
            {
                Rectangle bounds = BoundsFor(workArea);
                arguments = string.Format(System.Globalization.CultureInfo.InvariantCulture,
                    "--user-data-dir=\"{0}\" --window-position={1},{2} --window-size={3},{4} {5}",
                    profile.Replace("\"", ""), bounds.X, bounds.Y, bounds.Width, bounds.Height, arguments);
            }
            return arguments;
        }
    }

    /** The browser for the app window: your default one if it's Chromium-based (app mode), else Edge or Chrome. */
    internal static class Browsers
    {
        private static readonly string[] Chromium = { "brave.exe", "chrome.exe", "msedge.exe", "vivaldi.exe", "chromium.exe", "thorium.exe" };

        public static BrowserChoice AppCapable()
        {
            BrowserChoice chosen = FromPath(Environment.GetEnvironmentVariable("LANGUAGE_VIDEO_LEARNER_BROWSER"));
            if (chosen != null) return chosen;
            chosen = FromPath(ReadValue(Registry.CurrentUser, "Software\\LVL", "Browser"));
            if (chosen != null) return chosen;
            string progId = ReadValue(Registry.CurrentUser, "Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice", "ProgId");
            if (!string.IsNullOrEmpty(progId))
            {
                chosen = FromPath(ExeFromCommand(ReadValue(Registry.ClassesRoot, progId + "\\shell\\open\\command", "")));
                if (chosen != null) return chosen;
            }
            foreach (string exe in new[] { "msedge.exe", "chrome.exe", "brave.exe" })
            {
                foreach (RegistryKey hive in new[] { Registry.CurrentUser, Registry.LocalMachine })
                {
                    chosen = FromPath(ReadValue(hive, "Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + exe, ""));
                    if (chosen != null) return chosen;
                }
            }
            return null;
        }

        private static BrowserChoice FromPath(string path)
        {
            if (string.IsNullOrEmpty(path)) return null;
            path = path.Trim().Trim('"');
            try
            {
                if (!File.Exists(path)) return null;
                string name = System.IO.Path.GetFileName(path).ToLowerInvariant();
                if (Array.IndexOf(Chromium, name) < 0) return null;
                BrowserChoice choice = new BrowserChoice();
                choice.Name = name;
                choice.Path = path;
                return choice;
            }
            catch (ArgumentException) { return null; }
        }

        // "C:\...\brave.exe" --single-argument %1  →  C:\...\brave.exe
        private static string ExeFromCommand(string command)
        {
            if (string.IsNullOrEmpty(command)) return null;
            command = command.Trim();
            if (command.StartsWith("\""))
            {
                int end = command.IndexOf('"', 1);
                return end > 1 ? command.Substring(1, end - 1) : null;
            }
            int exe = command.ToLowerInvariant().IndexOf(".exe");
            return exe > 0 ? command.Substring(0, exe + 4) : null;
        }

        public static string ReadValue(RegistryKey hive, string keyPath, string name)
        {
            try
            {
                using (RegistryKey key = hive.OpenSubKey(keyPath))
                {
                    object value = key == null ? null : key.GetValue(name);
                    return value == null ? null : value.ToString();
                }
            }
            catch (Exception) { return null; }
        }
    }

    /** The tray icon, its menu and the app's server process. */
    internal sealed class LauncherContext : ApplicationContext
    {
        private const string RunKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
        private const string SettingsKey = "Software\\LVL";
        private readonly Options options;
        private readonly string prefix;
        private readonly string root;
        private readonly string dataRoot;
        private readonly string node;
        private readonly string url;
        private readonly Log log;
        private readonly object gate = new object();
        private readonly NotifyIcon tray;
        private readonly Control invoker;
        private readonly ToolStripMenuItem statusItem;
        private readonly ToolStripMenuItem restartItem;
        private readonly ToolStripMenuItem startupItem;
        private readonly ToolStripMenuItem quitItem;
        private readonly PackagedUpdater updater;
        private readonly string updateBridge;
        private readonly ManualResetEvent stopListening = new ManualResetEvent(false);
        private Process server;
        private Process stoppingServer;
        private Process intentionalStop;
        private volatile bool ownServer;
        private volatile bool quitting;
        private volatile bool busy;
        private volatile bool openWhenReady;
        private int crashes;
        private DateTime firstCrashAt = DateTime.MinValue;
        private DateTime lastOpenAt = DateTime.MinValue;

        public LauncherContext(Options options, string prefix, string root, string dataRoot, string node, string url, Log log)
        {
            this.options = options;
            this.prefix = prefix;
            this.root = root;
            this.dataRoot = dataRoot;
            this.node = node;
            this.url = url;
            this.log = log;
            // Work done on other threads reaches the menu and the tray icon through this control.
            invoker = new Control();
            IntPtr handle = invoker.Handle;
            if (handle == IntPtr.Zero) throw new InvalidOperationException("No window handle");

            statusItem = new ToolStripMenuItem("Starting…");
            statusItem.Enabled = false;
            ToolStripMenuItem openItem = new ToolStripMenuItem("Open " + Program.Title, null, delegate { Open(false); });
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            ToolStripMenuItem tabItem = new ToolStripMenuItem("Open in a browser tab", null, delegate { Open(true); });
            restartItem = new ToolStripMenuItem("Restart the app", null, delegate { Restart(); });
            ToolStripMenuItem dataItem = new ToolStripMenuItem("Open the data folder", null, delegate { OpenFolder(dataRoot); });
            ToolStripMenuItem logItem = new ToolStripMenuItem("Show the log", null, delegate { OpenLog(); });
            ToolStripMenuItem reportItem = new ToolStripMenuItem("Save problem report...", null, delegate { SaveProblemReport(); });
            startupItem = new ToolStripMenuItem("Start with Windows", null, delegate { ToggleStartup(); });
            quitItem = new ToolStripMenuItem("Quit", null, delegate { Quit(); });
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.AddRange(new ToolStripItem[] { statusItem, new ToolStripSeparator(), openItem, tabItem, new ToolStripSeparator(), restartItem, dataItem, logItem, reportItem });
            if (PackagedUpdater.IsInstalled(root))
            {
                // Restart acknowledgement must check the actual server port
                // selected for this same installation, including --port.
                updater = new PackagedUpdater(root, log, invoker, Notify, options.Port);
                updater.AddTo(menu);
                // Native updater bridge is a compile-time contract; reflection
                // could silently hide a missing or renamed method at startup.
                try { updateBridge = updater.BeginBridge(); }
                catch (Exception error) { log.Write("updater", "Couldn't start update bridge: " + error.Message); }
            }
            menu.Items.AddRange(new ToolStripItem[] { new ToolStripSeparator(), startupItem, new ToolStripSeparator(), quitItem });
            menu.Opening += delegate
            {
                startupItem.Checked = StartsWithWindows();
                restartItem.Enabled = ownServer && !quitting && !busy;
                quitItem.Text = ownServer ? "Quit" : "Close the launcher";
            };

            tray = new NotifyIcon();
            tray.Icon = LoadIcon(root);
            tray.Text = Program.Title;
            tray.ContextMenuStrip = menu;
            tray.MouseClick += delegate(object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) Open(false); };
            tray.Visible = true;

            SystemEvents.SessionEnding += OnSessionEnding;
            ListenForSignals();
            if (updater != null) updater.CheckOnStartup();
            Begin();
        }

        // ------------------------------------------------------------------ starting

        private void Begin()
        {
            log.Write("launcher", "Launcher started for " + url + " (app folder " + root + ")");
            ThreadPool.QueueUserWorkItem(delegate
            {
                if (IsAppRunning())
                {
                    log.Write("launcher", "The app is already running at " + url);
                    Ui(delegate
                    {
                        SetState("Running (started outside the launcher)");
                        if (!options.Background) OpenWindow(false);
                    });
                    return;
                }
                if (IsPortTaken())
                {
                    Ui(delegate { Fail("Port " + options.Port + " is used by another program, so the app can't start. Close that program and start the app again."); });
                    return;
                }
                StartAndWait(!options.Background);
            });
        }

        private void StartServer()
        {
            ProcessStartInfo info = new ProcessStartInfo(node, "server.js");
            info.WorkingDirectory = root;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            info.EnvironmentVariables["PORT"] = options.Port.ToString();
            info.EnvironmentVariables["LANGUAGE_VIDEO_LEARNER_LAUNCHER"] = "1";
            info.EnvironmentVariables["LANGUAGE_VIDEO_LEARNER_DATA_ROOT"] = dataRoot;
            if (!string.IsNullOrEmpty(updateBridge))
                info.EnvironmentVariables["LANGUAGE_VIDEO_LEARNER_UPDATE_BRIDGE"] = updateBridge;
            info.EnvironmentVariables["NO_COLOR"] = "1";
            Process process = new Process();
            process.StartInfo = info;
            process.EnableRaisingEvents = true;
            process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) log.Write("app", e.Data); };
            process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) log.Write("app", e.Data); };
            process.Exited += OnServerExited;
            process.Start();
            // Record the actual process before output setup can fail.
            server = process;
            intentionalStop = null;
            ownServer = true;
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            log.Write("launcher", "Started the app (process " + process.Id + ", " + node + ")");
        }

        /** Starts the app unless it's starting already, then waits until it answers. */
        private void StartAndWait(bool open)
        {
            Process started;
            lock (gate)
            {
                if (quitting || stoppingServer != null) return;
                if (open) openWhenReady = true;
                if (server != null && !server.HasExited) return;
                try
                {
                    StartServer();
                }
                catch (Exception error)
                {
                    log.Write("launcher", "Couldn't start the app: " + error.Message);
                    Ui(delegate { SetState("Stopped"); Notify("Couldn't start the app: " + error.Message); });
                    return;
                }
                started = server;
            }
            Ui(delegate { SetState("Starting…"); });
            Stopwatch watch = Stopwatch.StartNew();
            while (watch.ElapsedMilliseconds < 60000)
            {
                if (quitting || started.HasExited || !ReferenceEquals(started, server)) return;
                if (IsAppRunning())
                {
                    log.Write("launcher", "The app is running at " + url);
                    Ui(delegate
                    {
                        SetState("Running at " + url.TrimEnd('/'));
                        if (openWhenReady)
                        {
                            openWhenReady = false;
                            OpenWindow(false);
                        }
                        FirstRunTip();
                    });
                    return;
                }
                Thread.Sleep(300);
            }
            Ui(delegate { Notify("The app is taking long to start. Show the log to see why."); });
        }

        private void OnServerExited(object sender, EventArgs e)
        {
            Process process = sender as Process;
            int code = -1;
            try { code = process.ExitCode; } catch (Exception) { }
            lock (gate)
            {
                // Stopped on purpose (Quit or Restart): nothing to do.
                if (process == null || !ReferenceEquals(process, server)) return;
                if (ReferenceEquals(process, stoppingServer)) return;
                if (ReferenceEquals(process, intentionalStop))
                {
                    server = null;
                    intentionalStop = null;
                    return;
                }
                server = null;
            }
            log.Write("launcher", "The app stopped by itself (exit code " + code + ")");
            if (quitting) return;
            DateTime now = DateTime.UtcNow;
            if ((now - firstCrashAt).TotalMinutes > 2)
            {
                firstCrashAt = now;
                crashes = 0;
            }
            crashes++;
            if (crashes <= 2)
            {
                Ui(delegate { SetState("Restarting…"); });
                ThreadPool.QueueUserWorkItem(delegate
                {
                    Thread.Sleep(1500);
                    if (!quitting) StartAndWait(false);
                });
                return;
            }
            Ui(delegate
            {
                SetState("Stopped");
                Notify("Language Video Learner stopped. Use Restart the app in this menu, or Show the log to see why.");
            });
        }

        /** Closes the app's stdin so it shuts down cleanly (it deletes its downloads); ends it if it hangs. */
        private bool StopServer(int waitMs)
        {
            Process process;
            lock (gate)
            {
                if (stoppingServer != null) return false;
                process = server;
                if (process == null) return true;
                stoppingServer = process;
                intentionalStop = process;
            }
            bool exited = false;
            try
            {
                if (!process.HasExited)
                {
                    try { process.StandardInput.Close(); } catch (Exception) { }
                    if (!process.WaitForExit(waitMs))
                    {
                        log.Write("launcher", "The app didn't stop in time; ending it");
                        EndTree(process.Id);
                        if (!process.WaitForExit(3000))
                        {
                            log.Write("launcher", "The previous app is still running; retaining process ownership");
                            return false;
                        }
                    }
                }
                exited = process.HasExited;
                if (exited) log.Write("launcher", "Stopped the app (exit code " + process.ExitCode + ")");
                return exited;
            }
            catch (Exception error)
            {
                log.Write("launcher", "Stopping the app: " + error.Message);
                return false;
            }
            finally
            {
                lock (gate)
                {
                    if (exited && ReferenceEquals(server, process))
                    {
                        server = null;
                        intentionalStop = null;
                    }
                    if (ReferenceEquals(stoppingServer, process)) stoppingServer = null;
                }
            }
        }

        // The app and anything it started (video conversions).
        private static void EndTree(int processId)
        {
            try
            {
                ProcessStartInfo info = new ProcessStartInfo("taskkill.exe", "/T /F /PID " + processId);
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                using (Process taskkill = Process.Start(info)) taskkill.WaitForExit(5000);
            }
            catch (Exception) { }
        }

        // ------------------------------------------------------------------ menu actions

        private void Open(bool tab)
        {
            // One click, one window (a double click arrives as two clicks).
            if ((DateTime.UtcNow - lastOpenAt).TotalMilliseconds < 1500) return;
            lastOpenAt = DateTime.UtcNow;
            ThreadPool.QueueUserWorkItem(delegate
            {
                if (IsAppRunning())
                {
                    Ui(delegate { OpenWindow(tab); });
                    return;
                }
                if (quitting) return;
                Process current = server;
                if (current != null && !current.HasExited)
                {
                    openWhenReady = true;
                    return;
                }
                if (IsPortTaken())
                {
                    Ui(delegate { Notify("Port " + options.Port + " is used by another program."); });
                    return;
                }
                StartAndWait(true);
            });
        }

        // Brave writes a cache file next to an unpacked theme. Load a copy from
        // %LOCALAPPDATA%\LVL\window-theme so the install folder holds only the
        // installed files. A changed manifest replaces the copy and its cache.
        private static string CopyWindowTheme(string source)
        {
            try
            {
                string manifest = Path.Combine(source, "manifest.json");
                if (!File.Exists(manifest)) return null;
                string copy = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LVL", "window-theme");
                string copiedManifest = Path.Combine(copy, "manifest.json");
                Directory.CreateDirectory(copy);
                if (!File.Exists(copiedManifest) || File.ReadAllText(copiedManifest) != File.ReadAllText(manifest))
                {
                    string cache = Path.Combine(copy, "Cached Theme.pak");
                    if (File.Exists(cache)) File.Delete(cache);
                    File.Copy(manifest, copiedManifest, true);
                }
                return copy;
            }
            catch (Exception)
            {
                return null;
            }
        }

        private void OpenWindow(bool tab)
        {
            BrowserChoice browser = tab ? null : Browsers.AppCapable();
            try
            {
                string isolatedProfile = File.Exists(Path.Combine(root, "installed-app.json"))
                    ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LVL", "browser-profile")
                    : Environment.GetEnvironmentVariable("LANGUAGE_VIDEO_LEARNER_BROWSER_PROFILE_DIR");
                if (browser != null && !string.IsNullOrWhiteSpace(isolatedProfile))
                    Directory.CreateDirectory(isolatedProfile);
                string appArguments = browser == null ? null : AppWindowStartup.AppArguments(url, isolatedProfile,
                    Screen.FromPoint(Cursor.Position).WorkingArea);
                // The packaged alpha uses its own Brave profile. A local theme
                // colors Brave's *native window frame*, which CSS/theme-color
                // cannot color in a --app window on Windows 10. Never load it
                // into the user's normal browser profile or another browser.
                string nativeFrameTheme = Environment.GetEnvironmentVariable("LANGUAGE_VIDEO_LEARNER_BROWSER_THEME_DIR");
                if (string.IsNullOrWhiteSpace(nativeFrameTheme) && File.Exists(Path.Combine(root, "installed-app.json")))
                    nativeFrameTheme = CopyWindowTheme(Path.Combine(root, "assets", "platform", "alpha-window-theme"));
                if (browser != null && browser.Name == "brave.exe" &&
                    !string.IsNullOrWhiteSpace(isolatedProfile) &&
                    !string.IsNullOrWhiteSpace(nativeFrameTheme) &&
                    File.Exists(Path.Combine(nativeFrameTheme, "manifest.json")))
                {
                    appArguments = "--load-extension=\"" + nativeFrameTheme.Replace("\"", "") + "\" " + appArguments;
                }
                ProcessStartInfo info = browser != null ? new ProcessStartInfo(browser.Path, appArguments) : new ProcessStartInfo(url);
                info.UseShellExecute = true;
                if (browser != null) info.WindowStyle = ProcessWindowStyle.Normal;
                using (Process started = Process.Start(info)) { }
                log.Write("launcher", browser != null ? "Opened the app window in " + browser.Name : "Opened the app in a browser tab");
            }
            catch (Exception error)
            {
                log.Write("launcher", "Couldn't open the browser: " + error.Message);
                Notify("Couldn't open the browser. The app is at " + url);
            }
        }

        private void Restart()
        {
            if (busy || quitting) return;
            if (!ownServer)
            {
                Notify("This copy of the app was started outside the launcher, so it can't be restarted from here.");
                return;
            }
            busy = true;
            SetState("Restarting…");
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (!StopServer(10000))
                    {
                        Ui(delegate { SetState("Stop incomplete"); Notify("The previous LVL process has not stopped. Retry Restart after it exits."); });
                        return;
                    }
                    crashes = 0;
                    StartAndWait(false);
                }
                finally
                {
                    busy = false;
                }
            });
        }

        private void Quit()
        {
            if (quitting) return;
            quitting = true;
            SetState("Stopping…");
            ThreadPool.QueueUserWorkItem(delegate
            {
                if (!StopServer(10000))
                {
                    quitting = false;
                    Ui(delegate { SetState("Stop incomplete"); Notify("The previous LVL process has not stopped. Retry Quit."); });
                    return;
                }
                log.Write("launcher", "Launcher closed");
                Ui(delegate { ExitThread(); });
            });
        }

        private void OnSessionEnding(object sender, SessionEndingEventArgs e)
        {
            // Windows is signing out or shutting down: stop the app now, cleanly if it can.
            quitting = true;
            StopServer(5000);
        }

        private void OpenFolder(string folder)
        {
            try
            {
                Directory.CreateDirectory(folder);
                Process.Start("explorer.exe", "\"" + folder + "\"");
            }
            catch (Exception error) { Notify(error.Message); }
        }

        private void OpenLog()
        {
            try { Process.Start("notepad.exe", "\"" + log.FilePath + "\""); }
            catch (Exception error) { Notify(error.Message); }
        }

        private string RunName()
        {
            return "LVL";
        }

        private bool StartsWithWindows()
        {
            return !string.IsNullOrEmpty(Browsers.ReadValue(Registry.CurrentUser, RunKey, RunName()));
        }

        private void ToggleStartup()
        {
            try
            {
                bool on = !StartsWithWindows();
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (on) key.SetValue(RunName(), "\"" + Application.ExecutablePath + "\" --background --port " + options.Port);
                    else key.DeleteValue(RunName(), false);
                }
                Notify(on ? "The app will start with Windows, in the tray." : "The app won't start with Windows.");
            }
            catch (Exception error) { Notify("Couldn't change that: " + error.Message); }
        }

        // ------------------------------------------------------------------ helpers

        private void ListenForSignals()
        {
            EventWaitHandle[] handles = new EventWaitHandle[Signals.Names.Length];
            for (int index = 0; index < handles.Length; index++)
            {
                handles[index] = new EventWaitHandle(false, EventResetMode.AutoReset, prefix + "-" + Signals.Names[index]);
            }
            WaitHandle[] all = new WaitHandle[handles.Length + 1];
            Array.Copy(handles, all, handles.Length);
            all[handles.Length] = stopListening;
            Thread thread = new Thread(delegate ()
            {
                try
                {
                    while (true)
                    {
                        int index = WaitHandle.WaitAny(all);
                        if (index >= handles.Length) return;
                        string name = Signals.Names[index];
                        Ui(delegate
                        {
                            if (name == "open") Open(false);
                            else if (name == "quit") Quit();
                            else Restart();
                        });
                    }
                }
                catch (Exception) { }
                finally
                {
                    foreach (EventWaitHandle handle in handles) handle.Close();
                }
            });
            thread.IsBackground = true;
            thread.Name = "Launcher requests";
            thread.Start();
        }

        // Available even when the browser or local API is unavailable. Never
        // read launcher.log, library state, user details or process arguments.
        internal static string ProblemReport(string version, string processState)
        {
            var report = new Dictionary<string, object> {
                { "schema", "lvl.problem.v1" }, { "surface", "launcher" }, { "code", "user-request" },
                { "stage", "health" }, { "os", "windows" }, { "backend", "unchecked" },
                { "process", processState == "running" || processState == "stopped" ? processState : "unknown" }
            };
            if (version != null && Regex.IsMatch(version, @"\A[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\z"))
                report.Add("version", version);
            return new JavaScriptSerializer().Serialize(report);
        }

        private void SaveProblemReport()
        {
            string version = null, observed = "unknown";
            try {
                var package = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(root, "package.json")));
                version = GetValue(package, "version");
            } catch { }
            try { var owned = server; if (ownServer && owned != null) observed = owned.HasExited ? "stopped" : "running"; }
            catch (InvalidOperationException) { }
            var report = ProblemReport(version, observed);
            if (MessageBox.Show(report + "\n\nSave a local copy? Nothing is sent.", "LVL problem report",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Information, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            using (var save = new SaveFileDialog { FileName = "lvl-problem-report.json", Filter = "JSON (*.json)|*.json",
                    DefaultExt = "json", AddExtension = true, OverwritePrompt = true, RestoreDirectory = true }) {
                if (save.ShowDialog() != DialogResult.OK) return;
                try { File.WriteAllText(save.FileName, report, new UTF8Encoding(false)); }
                catch (Exception error) {
                    if (!(error is IOException) && !(error is UnauthorizedAccessException)) throw;
                    MessageBox.Show("Couldn't save the file. Choose a different location.", Program.Title);
                }
            }
        }

        private bool IsAppRunning()
        {
            // Never adopt a same-port server launched by another installation.
            // The only eligible child is the exact process object we spawned.
            Process expected = server;
            if (expected == null || expected.HasExited || !ownServer) return false;
            if (!IsListening(400)) return false;
            try
            {
                string response = Get(url + "api/health", 1500);
                Dictionary<string, object> health =
                    new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(response);
                object pid, launched;
                bool publicInstall = File.Exists(Path.Combine(root, "installed-app.json"));
                string version;
                if (health == null || !health.TryGetValue("pid", out pid)
                    || !health.TryGetValue("launcher", out launched) || !(launched is bool) || !(bool)launched
                    || !string.Equals(GetValue(health, "app"), "language-video-learner", StringComparison.Ordinal)
                    || (publicInstall && !string.Equals(GetValue(health, "appId"), "lvl-public", StringComparison.Ordinal))
                    || (!publicInstall && GetValue(health, "appId") != null)
                    || !Regex.IsMatch(version = GetValue(health, "version") ?? "", @"\A\d+\.\d+\.\d+\z"))
                    return false;
                int runningPid;
                if (!int.TryParse(Convert.ToString(pid), out runningPid) || runningPid != expected.Id) return false;
                if (publicInstall)
                {
                    if (string.IsNullOrEmpty(updateBridge)) return false;
                    string challenge = WindowsHealthProof.NewChallenge();
                    string signed = Get(url + "api/app-updates/status", 1500, challenge, updateBridge);
                    Dictionary<string, object> status =
                        new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(signed);
                    object installed;
                    if (status == null || !status.TryGetValue("installed", out installed)
                        || !(installed is bool) || !(bool)installed
                        || GetValue(status, "installedVersion") != version) return false;
                }
                return ReferenceEquals(expected, server) && !expected.HasExited;
            }
            catch (Exception) { }
            return false;
        }

        private static string GetValue(Dictionary<string, object> source, string key)
        {
            object value;
            return source != null && source.TryGetValue(key, out value) && value is string
                ? (string)value : null;
        }

        private bool IsPortTaken()
        {
            return IsListening(800);
        }

        private bool IsListening(int timeoutMs)
        {
            try
            {
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult attempt = client.BeginConnect("127.0.0.1", options.Port, null, null);
                    if (!attempt.AsyncWaitHandle.WaitOne(timeoutMs)) return false;
                    client.EndConnect(attempt);
                    return true;
                }
            }
            catch (Exception) { return false; }
        }

        private static string Get(string address, int timeoutMs, string challenge = null, string bridge = null)
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(address);
            request.Proxy = null;
            request.Timeout = timeoutMs;
            request.ReadWriteTimeout = timeoutMs;
            request.KeepAlive = false;
            if (challenge != null) request.Headers["X-LVL-Windows-Challenge"] = challenge;
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                if (challenge != null &&
                    !WindowsHealthProof.Verify(challenge, response.Headers["X-LVL-Windows-Proof"], bridge))
                    throw new InvalidDataException("The local server did not prove its launcher owner");
                StringBuilder bounded = new StringBuilder();
                char[] buffer = new char[2048];
                int read;
                while ((read = reader.Read(buffer, 0, buffer.Length)) > 0)
                {
                    if (bounded.Length + read > 16384) throw new InvalidDataException("Local status is too large");
                    bounded.Append(buffer, 0, read);
                }
                return bounded.ToString();
            }
        }

        private void Ui(MethodInvoker action)
        {
            try
            {
                if (invoker.IsDisposed) return;
                if (invoker.InvokeRequired) invoker.BeginInvoke(action);
                else action();
            }
            catch (InvalidOperationException) { }
        }

        private void SetState(string text)
        {
            statusItem.Text = text;
            string tip = Program.Title + ": " + text;
            tray.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        }

        private void Notify(string text)
        {
            log.Write("launcher", text);
            if (tray.Visible) tray.ShowBalloonTip(6000, Program.Title, text, ToolTipIcon.Info);
        }

        private void FirstRunTip()
        {
            if (Browsers.ReadValue(Registry.CurrentUser, SettingsKey, "TrayTipShown") == "1") return;
            try
            {
                using (RegistryKey settings = Registry.CurrentUser.CreateSubKey(SettingsKey)) settings.SetValue("TrayTipShown", "1");
            }
            catch (Exception) { }
            Notify("LVL runs from this icon. Click it to open the app; right-click to quit.");
        }

        private void Fail(string message)
        {
            log.Write("launcher", message);
            quitting = true;
            tray.Visible = false;
            MessageBox.Show(message, Program.Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            ExitThread();
        }

        private static Icon LoadIcon(string root)
        {
            try
            {
                string file = Path.Combine(root, "assets", "platform", "favicon.ico");
                if (File.Exists(file)) return new Icon(file, SystemInformation.SmallIconSize);
            }
            catch (Exception) { }
            try { return Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch (Exception) { return SystemIcons.Application; }
        }

        protected override void ExitThreadCore()
        {
            stopListening.Set();
            EndUpdateBridge();
            tray.Visible = false;
            base.ExitThreadCore();
        }

        private void EndUpdateBridge()
        {
            if (updater == null) return;
            try { updater.EndBridge(); }
            catch (Exception error) { log.Write("updater", "Couldn't stop update bridge: " + error.Message); }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                SystemEvents.SessionEnding -= OnSessionEnding;
                stopListening.Set();
                EndUpdateBridge();
                tray.Visible = false;
                tray.Dispose();
                invoker.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
