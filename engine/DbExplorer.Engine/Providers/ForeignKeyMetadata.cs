
using System.Data.Common;
using DbExplorer.Engine.Models;

namespace DbExplorer.Engine.Providers;

internal static class ForeignKeyMetadata
{
    // Each metadata query returns the complete ordered set of columns for a foreign key.
    public static async Task LoadAsync(DbConnection connection,
        Dictionary<(string Schema, string Name), SchemaTableInfo> tables, string sql, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            if (tables.TryGetValue((reader.GetString(1), reader.GetString(2)), out var table))
                table.ForeignKeys.Add(new(reader.GetString(0), reader.GetString(3), reader.GetString(4),
                    reader.GetString(5), reader.GetString(6)));
        }
    }
}
