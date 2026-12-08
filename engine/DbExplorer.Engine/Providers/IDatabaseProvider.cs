using System.Data.Common;
using DbExplorer.Engine.Models;

namespace DbExplorer.Engine.Providers;

public interface IDatabaseProvider
{
    DatabaseKind Kind { get; }
    int DefaultPort { get; }
    bool SupportsDatabaseEnforcedReadOnly { get; }

    DbConnection CreateConnection(ConnectionConfig config, string? password, string? hostOverride, int? portOverride, string? databaseOverride = null);
    DbConnection CreateReadOnlyConnection(ConnectionConfig config, string? password, string? hostOverride, int? portOverride, string? databaseOverride = null)
        => CreateConnection(config, password, hostOverride, portOverride, databaseOverride);
    Task<DbTransaction> BeginReadOnlyTransactionAsync(DbConnection connection, CancellationToken ct);
    Task<List<string>> ListDatabasesAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct);
    Task<DatabaseSchemaResponse> IntrospectSchemaAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct);
    string QuoteIdentifier(string identifier);
    string ParameterName(int index);
    string FormatQualifiedTable(string? schema, string table);
}

public sealed class ProviderRegistry
{
    private readonly Dictionary<DatabaseKind, IDatabaseProvider> _providers;

    public ProviderRegistry(IEnumerable<IDatabaseProvider> providers)
    {
        _providers = providers.ToDictionary(p => p.Kind);
    }

    public IDatabaseProvider Resolve(DatabaseKind kind)
    {
        if (!_providers.TryGetValue(kind, out var provider))
        {
            throw new NotSupportedException($"Database provider '{kind}' is not registered.");
        }
        return provider;
    }
}
