using System.Diagnostics;
using System.Net.Http;

namespace Snet.CopilotProxy.handler;

/// <summary>Owns only the child it starts; endpoint health never grants process ownership.</summary>
public sealed class OwnedProxyProcess : IAsyncDisposable
{
    private readonly CancellationTokenSource cancellation = new();
    public Uri Endpoint { get; }
    public Process? Process { get; private set; }
    public Task<int>? Completion { get; private set; }
    public CancellationToken Token => cancellation.Token;

    public OwnedProxyProcess(Uri endpoint) => Endpoint = endpoint;

    public Task<int> Start(string path, Action<string> output, string? args = null, Dictionary<string, string>? env = null)
    {
        if (Completion != null) throw new InvalidOperationException("This child has already been started.");
        return Completion = RunAsync(path, output, args, env);
    }

    private async Task<int> RunAsync(string path, Action<string> output, string? args, Dictionary<string, string>? env)
    {
        try
        {
            return await CmdHandle.RunAsync(path, output, cancellation.Token, p => Process = p, args, env).ConfigureAwait(false);
        }
        finally { Process = null; }
    }

    public async Task StopAsync()
    {
        cancellation.Cancel();
        if (Completion != null) await Completion.ConfigureAwait(false);
    }

    public async Task SetLanguageAsync(string language)
    {
        if (Process == null || Completion is not { IsCompleted: false } || cancellation.IsCancellationRequested) return;
        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
        using var content = new StringContent(System.Text.Json.JsonSerializer.Serialize(new { language }), System.Text.Encoding.UTF8, "application/json");
        using var response = await http.PostAsync(new Uri(Endpoint, "api/language"), content, cancellation.Token).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
    }

    public async ValueTask DisposeAsync()
    {
        try { await StopAsync().ConfigureAwait(false); }
        finally { cancellation.Dispose(); }
    }
}
