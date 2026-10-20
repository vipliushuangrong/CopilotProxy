using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http;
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
        Assert.Equal(Path.Combine(AppContext.BaseDirectory, "script"), App.ScriptPath);
        Assert.True(File.Exists(App.BuildPath));
        Assert.True(File.Exists(App.StartPath));
        Assert.Equal(Path.Combine(App.ScriptPath, "start.cmd"), App.StartPath);
        var configPath = Path.Combine(App.ScriptPath, ".env");
        try
        {
            EnvHandle.Save(new EnvConfigModel { ServerPort = 23456 });
            Assert.Equal(23456, EnvHandle.LoadFrom(configPath).ServerPort);
            Assert.Equal(23456, EnvHandle.Load().ServerPort);
        }
        finally { File.Delete(configPath); }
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
        Directory.CreateDirectory(App.DistPath);
        try
        {
            Assert.Equal(Path.Combine(App.ScriptPath, "start.cmd"), App.StartPath);
            Assert.Equal(Path.Combine(App.ScriptPath, ".env"), EnvHandle.GetEnvPath());
        }
        finally { Directory.Delete(App.DistPath); }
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

    [Fact]
    public async Task ShutdownDoesNotRequireTheCallingUiContextToPump()
    {
        var path = Script("ping -n 60 127.0.0.1 >nul");
        await Task.Run(() =>
        {
            var previous = SynchronizationContext.Current;
            using var cts = new CancellationTokenSource();
            int? pid = null;
            try
            {
                SynchronizationContext.SetSynchronizationContext(new NonPumpingContext());
                var run = CmdHandle.RunAsync(path, _ => { }, cts.Token, p => pid = p.Id);
                cts.Cancel();
                run.WaitAsync(TimeSpan.FromSeconds(3)).GetAwaiter().GetResult();
                Assert.False(IsRunning(pid!.Value));
            }
            finally
            {
                SynchronizationContext.SetSynchronizationContext(previous);
                if (pid.HasValue) KillOwned(pid.Value);
            }
        });
    }

    private sealed class NonPumpingContext : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state) { }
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
