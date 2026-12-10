
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace DbExplorer.Engine.Services;

public sealed class ReadOnlyConnectionException(string message) : InvalidOperationException(message);

internal static partial class ConnectionSafeguards
{
    public const string WriteBlocked = "This connection is read-only.";

    public static void RequireWritable(ConnectionConfig config)
    {
        if (config.ReadOnly) throw new ReadOnlyConnectionException(WriteBlocked);
    }

    public static void ValidateReadOnlySql(string sql, DatabaseKind kind)
    {
        var stripped = SqlDialectLexer.StripCommentsAndLiterals(sql, kind);
        if (!QueryExecutionService.IsSingleReadOnlySelect(sql, kind) || SideEffectPattern().IsMatch(stripped) ||
            (kind == DatabaseKind.MySql && ExecutableCommentPattern().IsMatch(sql)) ||
            (kind == DatabaseKind.SqlServer && !IsSqlServerSelect(sql)))
            throw new ReadOnlyConnectionException($"{WriteBlocked} Run a single SELECT statement.");
    }

    private static bool IsSqlServerSelect(string sql)
    {
        using var reader = new StringReader(sql);
        var parsed = new TSql160Parser(initialQuotedIdentifiers: true).Parse(reader, out var errors);
        return errors.Count == 0 && parsed is TSqlScript { Batches: [{ Statements: [SelectStatement] }] };
    }

    [GeneratedRegex(@"\b(?:NEXT\s+VALUE\s+FOR|OPENROWSET|OPENQUERY|OPENDATASOURCE|UPDLOCK|XLOCK|LOAD_EXTENSION|SETVAL|NEXTVAL|LO_EXPORT|LO_IMPORT|PG_ADVISORY_LOCK)\b", RegexOptions.IgnoreCase)]
    private static partial Regex SideEffectPattern();

    [GeneratedRegex(@"/\*(?:!|M!)", RegexOptions.IgnoreCase)]
    private static partial Regex ExecutableCommentPattern();
}
