using Snet.CopilotProxy.models;
using System.IO;

namespace Snet.CopilotProxy.handler;

// Shared desktop build/settings/startup configuration policy, independent of WPF dialogs.
public sealed class DesktopRuntimeController(string scriptPath)
{
    private string SourceConfigPath => Path.Combine(scriptPath, ".env");
    private string DistPath => Path.Combine(scriptPath, ".dist");
    public string StartPath => File.Exists(Path.Combine(DistPath, "service.exe"))
        ? Path.Combine(DistPath, "service.exe") : Path.Combine(scriptPath, "start.cmd");
    public string ConfigPath => Path.Combine(Path.GetDirectoryName(StartPath)!, ".env");

    public EnvConfigModel LoadConfiguration() => EnvHandle.LoadFrom(ConfigPath);

    public void SaveConfiguration(EnvConfigModel config)
    {
        // Property editors may omit hidden/JsonIgnore fields when rebuilding a model.
        foreach (var pair in LoadConfiguration().ExtraKeys) config.ExtraKeys.TryAdd(pair.Key, pair.Value);
        EnvHandle.SaveTo(config, ConfigPath);
    }

    public async Task<int> BuildAsync(Action<string> output, CancellationToken cancellationToken)
    {
        var code = await CmdHandle.RunAsync(Path.Combine(scriptPath, "build.cmd"), output, cancellationToken).ConfigureAwait(false);
        var distConfig = Path.Combine(DistPath, ".env");
        if (code == 0 && !cancellationToken.IsCancellationRequested && File.Exists(Path.Combine(DistPath, "service.exe")) && !File.Exists(distConfig))
        {
            if (File.Exists(SourceConfigPath)) File.Copy(SourceConfigPath, distConfig);
            else EnvHandle.SaveTo(new EnvConfigModel(), distConfig);
        }
        return code;
    }
}
