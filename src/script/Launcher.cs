using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.ServiceProcess;
using System.Threading;
using System.Runtime.InteropServices;

// The only process we stop is the Process returned by our own Start call.
class Launcher
{
    static readonly object Gate = new object();
    static Process child;
    static volatile bool stopping;
    static readonly string BaseDir = AppDomain.CurrentDomain.BaseDirectory;
    static string[] arguments;

    public static string ServiceName
    {
        get { return Environment.GetEnvironmentVariable("SNET_SERVICE_NAME") ??
            Path.GetFileNameWithoutExtension(Assembly.GetEntryAssembly().Location); }
    }

    static int Main(string[] args)
    {
        return Execute(args, command => Sc(Path.Combine(Environment.SystemDirectory, "sc.exe"), command));
    }

    internal static int Execute(string[] args, Func<string[], int> serviceCommand)
    {
        arguments = args;
        try
        {
            if (Array.FindAll(args, a => a == "--install-service" || a == "--uninstall-service" || a == "--service").Length > 1)
                throw new ArgumentException("Choose one service command.");
            if (Array.IndexOf(args, "--install-service") >= 0) return Install(serviceCommand);
            if (Array.IndexOf(args, "--uninstall-service") >= 0) return Uninstall(serviceCommand);
            if (Array.IndexOf(args, "--service") >= 0 ||
                (!Environment.UserInteractive && Array.IndexOf(args, "--plain") < 0))
            {
                arguments = Array.FindAll(args, a => a != "--service");
                ServiceBase.Run(new ProxyService());
                return 0;
            }
            Console.CancelKeyPress += (sender, e) => { e.Cancel = true; StopChild(); };
            return Run();
        }
        catch (Exception ex) { Console.Error.WriteLine("[Snet] launcher failed: " + ex.Message); return 1; }
    }

    // Windows argv quoting, including quotes and trailing backslashes.
    static string Quote(string value)
    {
        return "\"" + System.Text.RegularExpressions.Regex.Replace(value,
            @"(\\*)(""|$)", m => m.Groups[1].Value + m.Groups[1].Value +
            (m.Groups[2].Value == "\"" ? "\\\"" : "")) + "\"";
    }

    internal static int Sc(string executable, string[] args)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(ServiceName, @"^[A-Za-z0-9_.-]{1,256}$"))
            throw new ArgumentException("Invalid SNET_SERVICE_NAME.");
        using (var process = Process.Start(new ProcessStartInfo(executable,
            String.Join(" ", Array.ConvertAll(args, Quote))) { UseShellExecute = false, CreateNoWindow = true }))
        {
            process.WaitForExit();
            return process.ExitCode;
        }
    }
    static int Install(Func<string[], int> execute)
    {
        string start = Environment.GetEnvironmentVariable("SNET_SERVICE_START") ?? "auto";
        if (start != "auto" && start != "demand" && start != "disabled")
            throw new ArgumentException("Invalid SNET_SERVICE_START.");
        string binary = Quote(Assembly.GetEntryAssembly().Location) + " --service";
        string extra = Environment.GetEnvironmentVariable("SNET_SERVICE_ARGS") ?? "";
        if (extra.Contains("\r") || extra.Contains("\n") || extra.Contains("--service") ||
            extra.Contains("--install-service") || extra.Contains("--uninstall-service"))
            throw new ArgumentException("Invalid SNET_SERVICE_ARGS.");
        if (extra.Length > 0) binary += " " + extra;
        string name = ServiceName;
        int code = execute(new[] { "create", name, "binPath=", binary, "start=", start,
            "DisplayName=", Environment.GetEnvironmentVariable("SNET_SERVICE_DISPLAY") ?? "Snet Proxy" });
        if (code != 0) return code;
        bool configured = false;
        try
        {
            code = execute(new[] { "description", name, Environment.GetEnvironmentVariable("SNET_SERVICE_DESC") ?? "Snet Copilot Proxy" });
            if (code != 0) return code;
            code = execute(new[] { "failure", name, "reset=", "86400", "actions=", "restart/5000/restart/10000/restart/30000" });
            configured = code == 0;
            return code;
        }
        finally
        {
            if (!configured)
            {
                try
                {
                    int cleanup = execute(new[] { "delete", name });
                    if (cleanup != 0) Console.Error.WriteLine("[Snet] Failed to remove newly created service " + name + " (exit " + cleanup + ").");
                }
                catch (Exception error) { Console.Error.WriteLine("[Snet] Failed to remove newly created service " + name + ": " + error.Message); }
            }
        }
    }
    static int Uninstall(Func<string[], int> execute)
    {
        int code = execute(new[] { "stop", ServiceName });
        if (code != 0 && code != 1062) return code;
        return execute(new[] { "delete", ServiceName });
    }

    public static int Run()
    {
        while (true)
        {
            string runtime = File.ReadAllText(Path.Combine(BaseDir, "runtime.txt")).Trim();
            if (runtime != "node" && runtime != "bun") throw new InvalidDataException("Unknown distribution runtime.");
            string exe = Path.Combine(BaseDir, runtime == "bun" ? "snet.exe" : "node.exe");
            string command = runtime == "bun" ? "" : "--expose-gc --max-old-space-size=4096 src/server.js ";
            command += String.Join(" ", Array.ConvertAll(arguments, Quote));
            var info = new ProcessStartInfo(exe, command) { WorkingDirectory = BaseDir, UseShellExecute = false };
            info.EnvironmentVariables["SNET_WRAPPED"] = "1";
            // Managed launcher is the SCM participant; the runtime child stays in foreground.
            info.EnvironmentVariables["SNET_MANAGED_CHILD"] = "1";
            Process running;
            using (var job = new ChildJob())
            {
                lock (Gate)
                {
                    if (stopping) return 0;
                    child = running = Process.Start(info);
                    try { job.Assign(running); }
                    catch { if (!running.HasExited) running.Kill(); running.WaitForExit(); child = null; running.Dispose(); throw; }
                }
                running.WaitForExit();
                int code = running.ExitCode;
                lock (Gate) { child = null; }
                running.Dispose();
                if (stopping) return 0;
                if (code == 42) continue;
                // A distribution has no updater. Preserve its public request exit code.
                return code;
            }
        }
    }

    // Closing the owner (including forced WPF/console termination) closes this
    // non-inherited handle. Windows then stops only the assigned runtime tree.
    sealed class ChildJob : IDisposable
    {
        IntPtr handle;
        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcesses;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Limits {
            public BasicLimits Basic;
            public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits info, uint length);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);
        public ChildJob()
        {
            handle = CreateJobObject(IntPtr.Zero, null);
            var limits = new Limits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (handle == IntPtr.Zero || !SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(typeof(Limits))))
            {
                int error = Marshal.GetLastWin32Error();
                Dispose();
                throw new System.ComponentModel.Win32Exception(error);
            }
        }
        public void Assign(Process process)
        {
            if (!AssignProcessToJobObject(handle, process.Handle) && !process.HasExited)
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
        public void Dispose() { if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; } }
    }

    public static void StopChild()
    {
        lock (Gate)
        {
            stopping = true;
            if (child != null && !child.HasExited) { child.Kill(); child.WaitForExit(); }
        }
    }

    class ProxyService : ServiceBase
    {
        Thread worker;
        public ProxyService() { ServiceName = Launcher.ServiceName; CanStop = true; CanShutdown = true; }
        protected override void OnStart(string[] args)
        {
            worker = new Thread(() => {
                try { ExitCode = Launcher.Run(); }
                catch { ExitCode = 1; }
                if (!stopping) Stop();
            });
            worker.IsBackground = true;
            worker.Start();
        }
        protected override void OnStop()
        {
            StopChild();
            if (worker != null && worker != Thread.CurrentThread) worker.Join();
        }
        protected override void OnShutdown() { OnStop(); }
    }
}
