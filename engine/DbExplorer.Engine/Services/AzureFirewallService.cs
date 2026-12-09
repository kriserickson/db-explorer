using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.Caching.Memory;

namespace DbExplorer.Engine.Services;

public sealed class AzureFirewallException(Exception cause, AzureFirewallOffer offer) : Exception(cause.Message, cause)
{
    public AzureFirewallOffer Offer { get; } = offer;
}

public sealed partial class AzureFirewallService(IHttpClientFactory clients, IMemoryCache cache)
{
    private const string FirewallWrite = "Microsoft.Sql/servers/firewallRules/write";
    private const string SqlApiVersion = "2023-08-01";

    private sealed record Cloud(string Suffix, string Management, string Resource);
    private sealed record Grant(string Server, string Address, Guid Subscription, string ResourceId, Cloud Cloud);
    private sealed record Account(Guid Id, string Name, string State, string CloudName, bool IsDefault);

    private readonly object _ticketLock = new();

    private static readonly Dictionary<string, Cloud> Clouds = new()
    {
        ["AzureCloud"] = new("database.windows.net", "https://management.azure.com", "https://management.core.windows.net/"),
        ["AzureUSGovernment"] = new("database.usgovcloudapi.net", "https://management.usgovcloudapi.net", "https://management.core.usgovcloudapi.net/"),
        ["AzureChinaCloud"] = new("database.chinacloudapi.cn", "https://management.chinacloudapi.cn", "https://management.core.chinacloudapi.cn/")
    };

    public static bool IsAzureSqlHost(string? host) => TryGetServer(host, out _, out _);

    private static bool TryGetServer(string? host, out string server, out string cloudName)
    {
        server = cloudName = "";
        if (string.IsNullOrWhiteSpace(host)) return false;
        var match = HostPattern().Match(host.Trim());
        if (!match.Success) return false;
        foreach (var (name, cloud) in Clouds)
        {
            if (!string.Equals(match.Groups[2].Value, cloud.Suffix, StringComparison.OrdinalIgnoreCase)) continue;
            server = match.Groups[1].Value.ToLowerInvariant();
            cloudName = name;
            return true;
        }
        return false;
    }

    public async Task<AzureFirewallOffer?> FindOfferAsync(ConnectionConfig config, Exception exception, CancellationToken ct)
    {
        if (config.Kind != DatabaseKind.SqlServer || !TryGetServer(config.Host, out var server, out var cloudName) ||
            exception is not SqlException sql || !sql.Errors.Cast<SqlError>().Any(error => error.Number == 40615))
            return null;

        var ipMatch = AddressPattern().Match(sql.Message);
        if (!ipMatch.Success || !IPAddress.TryParse(ipMatch.Groups[1].Value, out var ip) ||
            ip.AddressFamily != AddressFamily.InterNetwork || ip.Equals(IPAddress.Any))
            return null;

        var cli = ProviderTool.FindOnPath("az", allowWindowsBatch: true);
        if (cli is null) return null;

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(25));
        try
        {
            var cancellation = timeout.Token;
            using var accountsJson = await AzAsync(cli, cancellation, "account", "list", "--output", "json", "--only-show-errors");
            var accounts = accountsJson.RootElement.Deserialize<List<Account>>(new JsonSerializerOptions(JsonSerializerDefaults.Web)) ?? [];
            var cloud = Clouds[cloudName];
            using var client = clients.CreateClient("azure-arm");
            foreach (var account in accounts.Where(a => a.State == "Enabled" && a.CloudName == cloudName).OrderByDescending(a => a.IsDefault))
            {
                try
                {
                    var token = await GetTokenAsync(cli, cloud, account.Id, cancellation);
                    var serversUrl = $"{cloud.Management}/subscriptions/{account.Id}/providers/Microsoft.Sql/servers?api-version={SqlApiVersion}";
                    await foreach (var item in ListAsync(client, cloud, token, serversUrl, cancellation))
                    {
                        if (!string.Equals(item.GetProperty("name").GetString(), server, StringComparison.OrdinalIgnoreCase))
                            continue;
                        var resourceId = item.GetProperty("id").GetString();
                        if (resourceId is null || !ResourceIdPattern().IsMatch(resourceId) ||
                            !resourceId.StartsWith($"/subscriptions/{account.Id}/", StringComparison.OrdinalIgnoreCase) ||
                            !resourceId.EndsWith($"/servers/{server}", StringComparison.OrdinalIgnoreCase) ||
                            !string.Equals(item.GetProperty("properties").GetProperty("fullyQualifiedDomainName").GetString(),
                                $"{server}.{cloud.Suffix}", StringComparison.OrdinalIgnoreCase))
                            continue;
                        var permissionsUrl = $"{cloud.Management}{resourceId}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01";
                        await foreach (var permission in ListAsync(client, cloud, token, permissionsUrl, cancellation))
                        {
                            if (!AllowsFirewallWrite(permission)) continue;
                            var ticket = Guid.NewGuid().ToString("N");
                            cache.Set($"azure-firewall:{ticket}", new Grant(server, ip.ToString(), account.Id, resourceId, cloud), TimeSpan.FromMinutes(5));
                            return new AzureFirewallOffer(ticket, ip.ToString(), $"{server}.{cloud.Suffix}", account.Name);
                        }
                    }
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    // A cached CLI login can list subscriptions it can no longer access.
                }
            }
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            // The original SQL connection error is still shown if the CLI or ARM is unavailable.
        }
        return null;
    }

    public async Task AddRuleAsync(string ticket, CancellationToken ct)
    {
        if (!Guid.TryParseExact(ticket, "N", out _)) throw new ArgumentException("Invalid Azure firewall request.");
        var cacheKey = $"azure-firewall:{ticket}";
        Grant grant;
        lock (_ticketLock)
        {
            if (!cache.TryGetValue<Grant>(cacheKey, out var saved) || saved is null)
                throw new ArgumentException("The Azure firewall request expired. Connect again to request a new rule.");
            grant = saved;
            cache.Remove(cacheKey);
        }
        var cli = ProviderTool.FindOnPath("az", allowWindowsBatch: true)
            ?? throw new InvalidOperationException("Azure CLI is no longer available on PATH.");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(40));
        try
        {
            await PutRuleAsync(cli, grant, ticket, timeout.Token);
        }
        catch (OperationCanceledException ex) when (timeout.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            throw new TimeoutException("Azure did not confirm the firewall rule within 40 seconds. Check the server's firewall rules before trying again.", ex);
        }
    }

    private async Task PutRuleAsync(string cli, Grant grant, string ticket, CancellationToken ct)
    {
        var token = await GetTokenAsync(cli, grant.Cloud, grant.Subscription, ct);
        var name = $"DbExplorer-{grant.Address.Replace('.', '-')}-{ticket[..8]}";
        var url = $"{grant.Cloud.Management}{grant.ResourceId}/firewallRules/{name}?api-version={SqlApiVersion}";
        using var client = clients.CreateClient("azure-arm");
        using var request = new HttpRequestMessage(HttpMethod.Put, url);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        request.Content = JsonContent.Create(new { properties = new { startIpAddress = grant.Address, endIpAddress = grant.Address } });
        using var response = await client.SendAsync(request, ct);
        if (!response.IsSuccessStatusCode)
            throw new InvalidOperationException($"Azure could not add the firewall rule (HTTP {(int)response.StatusCode}). Check the account permissions and server networking settings.");
    }

    internal static bool AllowsFirewallWrite(JsonElement permission)
    {
        static bool Matches(JsonElement item) => Regex.IsMatch(FirewallWrite,
            "^" + Regex.Escape(item.GetString() ?? "").Replace("\\*", ".*") + "$", RegexOptions.IgnoreCase);
        return permission.GetProperty("actions").EnumerateArray().Any(Matches) &&
            (!permission.TryGetProperty("notActions", out var exclude) || !exclude.EnumerateArray().Any(Matches));
    }

    private static async IAsyncEnumerable<JsonElement> ListAsync(HttpClient client, Cloud cloud, string token, string url,
        [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
    {
        while (Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.GetLeftPart(UriPartial.Authority).Equals(cloud.Management, StringComparison.OrdinalIgnoreCase))
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, uri);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using var response = await client.SendAsync(request, ct);
            response.EnsureSuccessStatusCode();
            using var result = await JsonDocument.ParseAsync(await response.Content.ReadAsStreamAsync(ct), cancellationToken: ct);
            foreach (var item in result.RootElement.GetProperty("value").EnumerateArray()) yield return item;
            if (!result.RootElement.TryGetProperty("nextLink", out var next) || next.GetString() is not { } nextUrl) yield break;
            url = nextUrl;
        }
    }

    private static async Task<string> GetTokenAsync(string cli, Cloud cloud, Guid subscription, CancellationToken ct)
    {
        using var result = await AzAsync(cli, ct, "account", "get-access-token", "--subscription", subscription.ToString(),
            "--resource", cloud.Resource, "--output", "json", "--only-show-errors");
        return result.RootElement.GetProperty("accessToken").GetString() ?? throw new InvalidOperationException("Azure CLI sign-in is required.");
    }

    private static async Task<JsonDocument> AzAsync(string cli, CancellationToken ct, params string[] args)
    {
        ProcessStartInfo start;
        if (OperatingSystem.IsWindows() && !cli.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"));
            start.Environment["DBEXPLORER_AZ_CLI"] = cli;
            // The arguments are constants, trusted cloud endpoints and formatted GUIDs.
            start.Arguments = $"/d /v:off /s /c \"\"%DBEXPLORER_AZ_CLI%\" {string.Join(' ', args)}\"";
        }
        else
        {
            start = new ProcessStartInfo(cli);
            foreach (var arg in args) start.ArgumentList.Add(arg);
        }
        start.Environment["AZURE_CORE_COLLECT_TELEMETRY"] = "no";
        return JsonDocument.Parse(await ProviderTool.RunAsync(start, ct));
    }

    [GeneratedRegex(@"^(?:tcp:)?([a-z0-9][a-z0-9-]{0,62})\.(database\.[a-z]+(?:\.[a-z]+)?)(?:,\d+)?$", RegexOptions.IgnoreCase)]
    private static partial Regex HostPattern();

    [GeneratedRegex(@"'(\d{1,3}(?:\.\d{1,3}){3})'")]
    private static partial Regex AddressPattern();

    [GeneratedRegex(@"^/subscriptions/[0-9a-f-]+/resourceGroups/[\w.()-]+/providers/Microsoft\.Sql/servers/[a-z0-9-]+$", RegexOptions.IgnoreCase)]
    private static partial Regex ResourceIdPattern();
}
