using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.ComponentModel.DataAnnotations;
using Snet.CopilotProxy;
using Snet.CopilotProxy.handler;
using Snet.CopilotProxy.models;

[assembly: CollectionBehavior(DisableTestParallelization = true)]

namespace Snet.CopilotProxy.Tests;

public class DesktopTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "copilot-desktop-tests-" + Guid.NewGuid());

    public DesktopTests() => Directory.CreateDirectory(directory);

    [Fact]
    public void SecondInstanceDoesNotAcquireFirstInstanceOwnership()
    {
        var name = "CopilotProxy.Tests." + Guid.NewGuid();
        using var first = new SingleInstanceHandle(name, out var ownsFirst);
        Assert.True(ownsFirst);
        using (var second = new SingleInstanceHandle(name, out var ownsSecond))
            Assert.False(ownsSecond);
        using var third = new SingleInstanceHandle(name, out var ownsThird);
        Assert.False(ownsThird);
    }

    [Fact]
    public void DebugOutputContainsScriptsAtProductionStartupPaths()
    {
        using var service = new PreservedOutputFile(Path.Combine(App.DistPath, "service.exe"));
        var configPath = Path.Combine(App.ScriptPath, ".env");
        using var config = new PreservedOutputFile(configPath);
        Assert.Equal(Path.Combine(AppContext.BaseDirectory, "script"), App.ScriptPath);
        Assert.True(File.Exists(App.BuildPath));
        Assert.True(File.Exists(App.StartPath));
        Assert.Equal(Path.Combine(App.ScriptPath, "start.cmd"), App.StartPath);
        EnvHandle.Save(new EnvConfigModel { ServerPort = 23456 });
        Assert.Equal(23456, EnvHandle.LoadFrom(configPath).ServerPort);
        Assert.Equal(23456, EnvHandle.Load().ServerPort);
    }

    [Fact]
    public void NewConfigurationLeavesTemperatureToUpstream()
    {
        var path = Path.Combine(directory, "missing.env");
        EnvHandle.SaveTo(EnvHandle.LoadFrom(path), path);
        Assert.Contains("DEFAULT_TEMPERATURE=", File.ReadAllLines(path));
    }

    [Fact]
    public void PartialBuildDirectoryDoesNotRedirectStartupConfiguration()
    {
        using var service = new PreservedOutputFile(Path.Combine(App.DistPath, "service.exe"));
        var distExisted = Directory.Exists(App.DistPath);
        Directory.CreateDirectory(App.DistPath);
        try
        {
            Assert.Equal(Path.Combine(App.ScriptPath, "start.cmd"), App.StartPath);
            Assert.Equal(Path.Combine(App.ScriptPath, ".env"), EnvHandle.GetEnvPath());
        }
        finally { if (!distExisted) Directory.Delete(App.DistPath); }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void ExistingArtifactsSurviveStartupPathScenarios(bool debugScenario)
    {
        var servicePath = Path.Combine(App.DistPath, "service.exe");
        var configPath = Path.Combine(App.ScriptPath, ".env");
        using var originalService = new PreservedOutputFile(servicePath);
        using var originalConfig = new PreservedOutputFile(configPath);
        var distExisted = Directory.Exists(App.DistPath);
        Directory.CreateDirectory(App.DistPath);
        var sentinel = Path.Combine(App.DistPath, "task7-sentinel-" + Guid.NewGuid());
        byte[] serviceBytes = [0x4d, 0x5a, 0, 0x17, 0xff];
        byte[] configBytes = System.Text.Encoding.UTF8.GetBytes("SERVER_PORT=34567\nFUTURE_SETTING=preserve\n");
        byte[] sentinelBytes = [0, 1, 2, 0xff];
        try
        {
            File.WriteAllBytes(servicePath, serviceBytes);
            File.WriteAllBytes(configPath, configBytes);
            File.WriteAllBytes(sentinel, sentinelBytes);
            Assert.Equal(servicePath, App.StartPath);
            Assert.Equal(Path.Combine(App.DistPath, ".env"), EnvHandle.GetEnvPath());

            if (debugScenario) DebugOutputContainsScriptsAtProductionStartupPaths();
            else PartialBuildDirectoryDoesNotRedirectStartupConfiguration();

            Assert.Equal(serviceBytes, File.ReadAllBytes(servicePath));
            Assert.Equal(configBytes, File.ReadAllBytes(configPath));
            Assert.Equal(sentinelBytes, File.ReadAllBytes(sentinel));
            Assert.Equal(servicePath, App.StartPath);
        }
        finally
        {
            File.Delete(sentinel);
            File.Delete(servicePath);
            if (!distExisted) Directory.Delete(App.DistPath);
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task DesktopBuildAndRebuildPreserveSelectedDistributionBytes(bool sourceExists)
    {
        var script = Path.Combine(directory, "script");
        var dist = Path.Combine(script, ".dist");
        Directory.CreateDirectory(dist);
        var sourcePath = Path.Combine(script, ".env");
        var distPath = Path.Combine(dist, ".env");
        byte[] source = System.Text.Encoding.UTF8.GetBytes("SERVER_PORT=11111\nFUTURE_SOURCE=leave-alone\n");
        byte[] active = System.Text.Encoding.UTF8.GetBytes("# active configuration\r\nSERVER_PORT=23456\r\nDEEPSEEK_API_KEY=fixture-dist\r\nFUTURE_SETTING=keep=this\r\n");
        if (sourceExists) File.WriteAllBytes(sourcePath, source);
        File.WriteAllBytes(distPath, active);
        File.WriteAllText(Path.Combine(dist, "service.exe"), "existing");
        File.WriteAllText(Path.Combine(script, "build.cmd"), "@echo off\r\necho generated>.dist\\service.exe\r\nexit /b 0\r\n");
        var controller = new DesktopRuntimeController(script);
        for (var build = 0; build < 2; build++)
        {
            Assert.Equal(0, await controller.BuildAsync(_ => { }, CancellationToken.None));
            Assert.Equal(active, File.ReadAllBytes(distPath));
            if (sourceExists) Assert.Equal(source, File.ReadAllBytes(sourcePath));
            else Assert.False(File.Exists(sourcePath));
        }
        Assert.Equal(Path.Combine(dist, "service.exe"), controller.StartPath);
        Assert.Equal(23456, EnvHandle.LoadFrom(controller.ConfigPath).ServerPort);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void DesktopSettingsUseSelectedRuntimeAndRetainUnknownKeys(bool sourceExists)
    {
        var script = Path.Combine(directory, "script");
        var dist = Path.Combine(script, ".dist");
        Directory.CreateDirectory(dist);
        var sourcePath = Path.Combine(script, ".env");
        var source = "SERVER_PORT=11111\nFUTURE_SOURCE=leave-alone\n";
        if (sourceExists) File.WriteAllText(sourcePath, source);
        File.WriteAllText(Path.Combine(dist, "service.exe"), "existing");
        File.WriteAllText(Path.Combine(dist, ".env"), "SERVER_PORT=23456\nDEEPSEEK_API_KEY=fixture-dist\nFUTURE_SETTING=keep=this\n");
        var controller = new DesktopRuntimeController(script);
        var settings = controller.LoadConfiguration();
        Assert.Equal(23456, settings.ServerPort);
        Assert.Equal("fixture-dist", settings.DeepSeekApiKey);
        settings.RequestLog = false;
        // The property editor can reconstruct the model without JsonIgnore extras.
        settings.ExtraKeys.Clear();
        controller.SaveConfiguration(settings);
        var started = EnvHandle.LoadFrom(controller.ConfigPath);
        Assert.Equal(23456, started.ServerPort);
        Assert.Equal("fixture-dist", started.DeepSeekApiKey);
        Assert.False(started.RequestLog);
        Assert.Equal("keep=this", started.ExtraKeys["FUTURE_SETTING"]);
        if (sourceExists) Assert.Equal(source, File.ReadAllText(sourcePath));
        else Assert.False(File.Exists(sourcePath));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task DesktopInitialBuildSeedsOnlyMissingDistributionConfig(bool sourceExists)
    {
        var script = Path.Combine(directory, "script");
        Directory.CreateDirectory(script);
        var sourcePath = Path.Combine(script, ".env");
        var source = "# source fallback\r\nSERVER_PORT=24567\r\nFUTURE_SETTING=initial\r\n";
        if (sourceExists) File.WriteAllText(sourcePath, source);
        File.WriteAllText(Path.Combine(script, "build.cmd"), "@echo off\r\nmkdir .dist\r\necho generated>.dist\\service.exe\r\nexit /b 0\r\n");
        var controller = new DesktopRuntimeController(script);
        Assert.Equal(Path.Combine(script, "start.cmd"), controller.StartPath);
        Assert.Equal(sourceExists ? 24567 : 11434, controller.LoadConfiguration().ServerPort);
        Assert.Equal(0, await controller.BuildAsync(_ => { }, CancellationToken.None));
        var config = controller.LoadConfiguration();
        Assert.Equal(sourceExists ? 24567 : 11434, config.ServerPort);
        if (sourceExists)
        {
            Assert.Equal(source, File.ReadAllText(controller.ConfigPath));
            Assert.Equal("initial", config.ExtraKeys["FUTURE_SETTING"]);
        }
        else Assert.False(File.Exists(sourcePath));
    }

    private sealed class PreservedOutputFile : IDisposable
    {
        private readonly string path;
        private readonly string backup;

        public PreservedOutputFile(string path)
        {
            this.path = Path.GetFullPath(path);
            var outputRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(AppContext.BaseDirectory)) + Path.DirectorySeparatorChar;
            if (!this.path.StartsWith(outputRoot, StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("Fixture path must stay inside this test output directory.", nameof(path));
            backup = this.path + ".task7-" + Guid.NewGuid() + ".backup";
            if (File.Exists(this.path)) File.Move(this.path, backup);
        }

        public void Dispose()
        {
            if (File.Exists(path)) File.Delete(path);
            if (File.Exists(backup)) File.Move(backup, path);
        }
    }

    [Theory]
    [InlineData("off", true)]
    [InlineData("lite", true)]
    [InlineData("stacked", false)]
    [InlineData("aggressive", false)]
    public void DesktopCompressionRejectsUnsupportedModes(string level, bool allowed)
    {
        var config = new EnvConfigModel { CompressionLevel = level };
        Assert.Equal(allowed, Validator.TryValidateProperty(level,
            new ValidationContext(config) { MemberName = nameof(config.CompressionLevel) }, new List<ValidationResult>()));
    }

    [Fact]
    public void SaveRemovesRetiredDefaultModelEvenFromExtraKeys()
    {
        var path = Path.Combine(directory, ".env");
        EnvHandle.SaveTo(new EnvConfigModel { ExtraKeys = new() { ["DEFAULT_MODEL"] = "retired", ["FUTURE_SETTING"] = "keep=this" } }, path);
        var lines = File.ReadAllLines(path);
        Assert.DoesNotContain(lines, line => line.StartsWith("DEFAULT_MODEL="));
        Assert.Contains("FUTURE_SETTING=keep=this", lines);
    }

    [Theory]
    [InlineData("", null)]
    [InlineData("0.25", 0.25)]
    public void LoadSavePreservesUnknownKeysAndInvariantNullableTemperature(string value, double? expected)
    {
        var oldCulture = CultureInfo.CurrentCulture;
        var input = Path.Combine(directory, "input.env");
        try
        {
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("de-DE");
            File.WriteAllText(input, $"DEFAULT_TEMPERATURE={value}\nFUTURE_SETTING=keep=this\nDEFAULT_MODEL=retired\n");
            var model = EnvHandle.LoadFrom(input);
            Assert.Equal(expected, model.DefaultTemperature);
            var output = Path.Combine(directory, ".env");
            EnvHandle.SaveTo(model, output);
            Assert.Contains("FUTURE_SETTING=keep=this", File.ReadAllLines(output));
            Assert.Contains("DEFAULT_TEMPERATURE=" + value, File.ReadAllLines(output));
        }
        finally
        {
            CultureInfo.CurrentCulture = oldCulture;
            File.Delete(input);
        }
    }

    [Fact]
    public async Task NormalExitNotifiesAfterAllOutputAndExit()
    {
        var path = Script("echo last-line\r\nexit /b 0");
        Process? child = null;
        var lines = new List<string>();
        var callbacks = 0;
        var exit = await CmdHandle.RunAsync(path, line => lines.Add(line), onProcessStarted: p => child = p,
            onExit: code => { Assert.Equal(0, code); Assert.True(child!.HasExited); Assert.Contains("last-line", lines); callbacks++; });
        Assert.Equal(0, exit);
        Assert.Equal(1, callbacks);
    }

    [Fact]
    public async Task CancellationTerminatesAndAwaitsOwnedChild()
    {
        var path = Script("echo ready\r\nping -n 60 127.0.0.1 >nul");
        using var cts = new CancellationTokenSource();
        var started = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var run = CmdHandle.RunAsync(path, line => { if (line == "ready") ready.TrySetResult(); }, cts.Token,
            p => started.SetResult(p.Id));
        var pid = await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        try
        {
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(5));
            cts.Cancel();
            try { await run.WaitAsync(TimeSpan.FromSeconds(5)); } catch (OperationCanceledException) { }
            Assert.False(IsRunning(pid));
        }
        finally { KillOwned(pid); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ShutdownDoesNotRequireTheCallingUiContextToPump(bool throughDesktopController)
    {
        var path = Path.Combine(directory, "build.cmd");
        File.WriteAllText(path, "@echo off\r\npowershell.exe -NoProfile -Command \"Write-Output ('ready:' + $PID); Start-Sleep -Seconds 60\"\r\n");
        await Task.Run(() =>
        {
            var previous = SynchronizationContext.Current;
            var context = new NonPumpingContext();
            using var cts = new CancellationTokenSource();
            using var ready = new ManualResetEventSlim();
            int? pid = null;
            try
            {
                SynchronizationContext.SetSynchronizationContext(context);
                void Output(string line)
                {
                    if (line.StartsWith("ready:")) { pid = int.Parse(line[6..], CultureInfo.InvariantCulture); ready.Set(); }
                }
                // MainWindowModel stores the controller's returned task, not CmdHandle's.
                var run = throughDesktopController
                    ? new DesktopRuntimeController(directory).BuildAsync(Output, cts.Token)
                    : CmdHandle.RunAsync(path, Output, cts.Token);
                Assert.True(ready.Wait(TimeSpan.FromSeconds(5)), "Owned child did not become ready.");
                cts.Cancel();
                var completed = SpinWait.SpinUntil(() => run.IsCompleted, TimeSpan.FromSeconds(3));
                Assert.False(IsRunning(pid!.Value));
                Assert.True(completed, $"Build task needs the blocked UI context; queued continuations: {context.Posts}");
                run.GetAwaiter().GetResult();
                Assert.Equal(0, context.Posts);
            }
            finally
            {
                cts.Cancel();
                SynchronizationContext.SetSynchronizationContext(previous);
                if (pid.HasValue) KillOwned(pid.Value);
            }
        });
    }

    private sealed class NonPumpingContext : SynchronizationContext
    {
        private int posts;
        public int Posts => Volatile.Read(ref posts);
        public override void Post(SendOrPostCallback d, object? state) => Interlocked.Increment(ref posts);
    }

    [Fact]
    public async Task StopWithoutStartedChildDoesNotTouchUnrelatedListener()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        await using var owner = new OwnedProxyProcess(new Uri($"http://127.0.0.1:{port}/"));
        await owner.StopAsync();
        await owner.SetLanguageAsync("en");
        Assert.False(listener.Pending()); // No HTTP /stop connection was sent.
        using var client = new TcpClient();
        await client.ConnectAsync(IPAddress.Loopback, port);
        Assert.True(client.Connected);
    }

    [Fact]
    public async Task ConfigPortEditStopsOldOwnedListenerAndPreservesUnrelatedListener()
    {
        using var oldPortReservation = new TcpListener(IPAddress.Loopback, 0);
        oldPortReservation.Start();
        var oldPort = ((IPEndPoint)oldPortReservation.LocalEndpoint).Port;
        oldPortReservation.Stop();
        using var unrelated = new TcpListener(IPAddress.Loopback, 0);
        unrelated.Start();
        var newPort = ((IPEndPoint)unrelated.LocalEndpoint).Port;
        var fixture = Path.Combine(directory, "listener.ps1");
        File.WriteAllText(fixture, $"$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, {oldPort})\n" +
            "$listener.Start()\nWrite-Output ready\nwhile ($true) {\n" +
            "$client = $listener.AcceptTcpClient()\n$reader = [System.IO.StreamReader]::new($client.GetStream())\n" +
            "Write-Output ('request:' + $reader.ReadLine())\nwhile ($reader.ReadLine() -ne '') {}\n" +
            "$writer = [System.IO.StreamWriter]::new($client.GetStream())\n$writer.Write(\"HTTP/1.1 200 OK`r`nContent-Length: 2`r`nConnection: close`r`n`r`n{}\")\n" +
            "$writer.Flush()\n$client.Dispose()\n}\n");
        var path = Script($"powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"{fixture}\"");
        var config = new EnvConfigModel { ServerPort = oldPort };
        await using var owner = new OwnedProxyProcess(new Uri($"http://127.0.0.1:{config.ServerPort}/"));
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var request = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = owner.Start(path, line =>
        {
            if (line == "ready") ready.TrySetResult();
            if (line.StartsWith("request:")) request.TrySetResult(line);
        });
        try
        {
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
            config.ServerPort = newPort;
            Assert.Equal(oldPort, owner.Endpoint.Port);
            await owner.SetLanguageAsync("en");
            Assert.Equal("request:POST /api/language HTTP/1.1", await request.Task.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.False(unrelated.Pending());
            await owner.StopAsync().WaitAsync(TimeSpan.FromSeconds(5));
            Assert.True(owner.Completion!.IsCompleted);
            using var oldClient = new TcpClient();
            await Assert.ThrowsAsync<SocketException>(() => oldClient.ConnectAsync(IPAddress.Loopback, oldPort));
            using var newClient = new TcpClient();
            await newClient.ConnectAsync(IPAddress.Loopback, newPort);
            Assert.True(newClient.Connected);
        }
        finally { if (owner.Process is { } p) KillOwned(p.Id); }
    }

    private string Script(string body)
    {
        var path = Path.Combine(directory, Guid.NewGuid() + ".cmd");
        File.WriteAllText(path, "@echo off\r\n" + body + "\r\n");
        return path;
    }

    private static bool IsRunning(int pid)
    {
        try { using var p = Process.GetProcessById(pid); return !p.HasExited; }
        catch (ArgumentException) { return false; }
    }

    private static void KillOwned(int pid)
    {
        try { using var p = Process.GetProcessById(pid); if (!p.HasExited) { p.Kill(true); p.WaitForExit(); } }
        catch (ArgumentException) { }
    }

    public void Dispose() => Directory.Delete(directory, true);
}
