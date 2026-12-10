using System.Collections.Concurrent;
using DbExplorer.Engine.Models;
using Renci.SshNet;

namespace DbExplorer.Engine.Services;

public sealed record TunnelLease(string LocalHost, int LocalPort, Action Release) : IDisposable
{
    private int _disposed;
    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            Release();
        }
    }
}

public sealed class SshTunnelManager : IDisposable
{
    private sealed class ActiveTunnel
    {
        public required SshClient Client { get; init; }
        public required ForwardedPortLocal ForwardedPort { get; init; }
        public int RefCount;
    }

    private readonly AppDatabase _appDb;
    private readonly ConcurrentDictionary<string, ActiveTunnel> _tunnels = new();
    private readonly SemaphoreSlim _gate = new(1, 1);

    public SshTunnelManager(AppDatabase appDb)
    {
        _appDb = appDb;
    }

    public async Task<TunnelLease> AcquireAsync(SshProfile profile, string remoteHost, int remotePort, CancellationToken ct)
    {
        var key = $"{profile.Id}::{remoteHost}:{remotePort}";
        await _gate.WaitAsync(ct);
        try
        {
            if (_tunnels.TryGetValue(key, out var existing) && existing.Client.IsConnected && existing.ForwardedPort.IsStarted)
            {
                Interlocked.Increment(ref existing.RefCount);
                return new TunnelLease("127.0.0.1", (int)existing.ForwardedPort.BoundPort, () => Release(key));
            }

            if (existing is not null)
            {
                DisposeTunnel(key, existing);
            }

            var secret = _appDb.GetSshSecret(profile);
            var authMethods = new List<AuthenticationMethod>();

            if (profile.AuthType == SshAuthType.PrivateKey)
            {
                if (string.IsNullOrWhiteSpace(profile.PrivateKeyPath) || !File.Exists(profile.PrivateKeyPath))
                {
                    throw new FileNotFoundException($"SSH private key not found: {profile.PrivateKeyPath}");
                }

                var keyFile = string.IsNullOrEmpty(secret)
                    ? new PrivateKeyFile(profile.PrivateKeyPath)
                    : new PrivateKeyFile(profile.PrivateKeyPath, secret);
                authMethods.Add(new PrivateKeyAuthenticationMethod(profile.Username, keyFile));
            }
            else
            {
                authMethods.Add(new PasswordAuthenticationMethod(profile.Username, secret ?? string.Empty));
            }

            var connInfo = new Renci.SshNet.ConnectionInfo(profile.Host, profile.Port, profile.Username, [.. authMethods])
            {
                Timeout = TimeSpan.FromSeconds(15)
            };

            var client = new SshClient(connInfo)
            {
                KeepAliveInterval = TimeSpan.FromSeconds(30)
            };

            await client.ConnectAsync(ct);

            var port = new ForwardedPortLocal("127.0.0.1", 0, remoteHost, (uint)remotePort);
            client.AddForwardedPort(port);
            port.Start();

            var tunnel = new ActiveTunnel
            {
                Client = client,
                ForwardedPort = port,
                RefCount = 1
            };
            _tunnels[key] = tunnel;

            return new TunnelLease("127.0.0.1", (int)port.BoundPort, () => Release(key));
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<SshTestResponse> TestProfileAsync(SshProfile profile, CancellationToken ct)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        try
        {
            var secret = _appDb.GetSshSecret(profile);
            var authMethods = new List<AuthenticationMethod>();

            if (profile.AuthType == SshAuthType.PrivateKey)
            {
                if (string.IsNullOrWhiteSpace(profile.PrivateKeyPath) || !File.Exists(profile.PrivateKeyPath))
                {
                    return new SshTestResponse(false, $"SSH private key not found: {profile.PrivateKeyPath}", sw.ElapsedMilliseconds);
                }

                var keyFile = string.IsNullOrEmpty(secret)
                    ? new PrivateKeyFile(profile.PrivateKeyPath)
                    : new PrivateKeyFile(profile.PrivateKeyPath, secret);
                authMethods.Add(new PrivateKeyAuthenticationMethod(profile.Username, keyFile));
            }
            else
            {
                authMethods.Add(new PasswordAuthenticationMethod(profile.Username, secret ?? string.Empty));
            }

            var connInfo = new Renci.SshNet.ConnectionInfo(profile.Host, profile.Port, profile.Username, [.. authMethods])
            {
                Timeout = TimeSpan.FromSeconds(10)
            };

            using var client = new SshClient(connInfo);
            await client.ConnectAsync(ct);
            var serverInfo = client.ConnectionInfo.ServerVersion;
            client.Disconnect();
            sw.Stop();
            return new SshTestResponse(true, $"Connected ({serverInfo})", sw.ElapsedMilliseconds);
        }
        catch (Exception ex)
        {
            sw.Stop();
            EngineDiagnostics.Failure("Test SSH connection", ex);
            return new SshTestResponse(false, ex.Message, sw.ElapsedMilliseconds);
        }
    }

    private void Release(string key)
    {
        if (!_tunnels.TryGetValue(key, out var tunnel)) return;
        if (Interlocked.Decrement(ref tunnel.RefCount) <= 0)
        {
            // Keep tunnel pooled briefly or close immediately; here we clean up when unused.
            DisposeTunnel(key, tunnel);
        }
    }

    private void DisposeTunnel(string key, ActiveTunnel tunnel)
    {
        _tunnels.TryRemove(key, out _);
        try { tunnel.ForwardedPort.Stop(); } catch { }
        try { tunnel.ForwardedPort.Dispose(); } catch { }
        try { tunnel.Client.Disconnect(); } catch { }
        try { tunnel.Client.Dispose(); } catch { }
    }

    public void Dispose()
    {
        foreach (var (key, tunnel) in _tunnels)
        {
            DisposeTunnel(key, tunnel);
        }
        _gate.Dispose();
    }
}
