using System.Text;
using DbExplorer.Engine.Models;

namespace DbExplorer.Engine.Services;

public sealed record TopLevelSqlToken(string Text, int StartIndex, int EndIndex);

/// <summary>
/// Dialect-aware SQL lexical utilities supporting MySQL (# comments, backslash escapes, backticks),
/// PostgreSQL (dollar-quoting, E'...' escapes, nested block comments), SQL Server ([...] brackets,
/// nested block comments), SQLite, and Firebird (q'...' alternative quotes, nested block comments).
/// </summary>
public static class SqlDialectLexer
{
    public static bool SupportsHashLineComment(DatabaseKind kind) => kind == DatabaseKind.MySql;

    public static bool SupportsNestedBlockComments(DatabaseKind kind)
        => kind is DatabaseKind.Postgres or DatabaseKind.SqlServer or DatabaseKind.Firebird;

    public static bool SupportsBackslashStringEscapes(DatabaseKind kind) => kind == DatabaseKind.MySql;

    public static bool SupportsDollarQuoting(DatabaseKind kind) => kind == DatabaseKind.Postgres;

    public static bool SupportsBracketIdentifiers(DatabaseKind kind)
        => kind is DatabaseKind.SqlServer or DatabaseKind.Sqlite;

    public static bool SupportsBacktickIdentifiers(DatabaseKind kind)
        => kind is DatabaseKind.MySql or DatabaseKind.Sqlite;

    public static bool SupportsFirebirdAltQuoting(DatabaseKind kind) => kind == DatabaseKind.Firebird;

    public static List<string> SplitTopLevelStatements(string sql, DatabaseKind kind = DatabaseKind.Sqlite)
    {
        var statements = new List<string>();
        var current = new StringBuilder();
        var i = 0;
        var n = sql.Length;
        var delimiter = ";";
        var compoundDepth = 0;
        var pendingCompoundHeader = false;
        var prevKeyword = string.Empty;
        var prevPrevKeyword = string.Empty;

        void FinalizeCurrent()
        {
            pendingCompoundHeader = false;
            compoundDepth = 0;
            prevKeyword = string.Empty;
            prevPrevKeyword = string.Empty;
            var trimmed = current.ToString().Trim();
            if (!string.IsNullOrEmpty(trimmed) && !IsCommentsOnly(trimmed, kind))
            {
                statements.Add(trimmed);
            }
            current.Clear();
        }

        while (i < n)
        {
            var atLineStart = i == 0 || sql[i - 1] == '\n';
            if (atLineStart && compoundDepth == 0 && (kind == DatabaseKind.MySql || kind == DatabaseKind.Firebird))
            {
                var lineEnd = sql.IndexOf('\n', i);
                if (lineEnd < 0) lineEnd = n;
                var lineText = sql[i..lineEnd].TrimEnd('\r');

                if (kind == DatabaseKind.MySql && TryMatchMySqlDelimiterDirective(lineText, out var nextMysqlDelim))
                {
                    FinalizeCurrent();
                    delimiter = nextMysqlDelim;
                    i = lineEnd < n ? lineEnd + 1 : n;
                    continue;
                }

                if (kind == DatabaseKind.Firebird && TryMatchFirebirdSetTerm(lineText, delimiter, out var nextFbDelim))
                {
                    FinalizeCurrent();
                    delimiter = nextFbDelim;
                    i = lineEnd < n ? lineEnd + 1 : n;
                    continue;
                }
            }

            if (TrySkipComment(sql, i, kind, out var commentEnd, out _))
            {
                current.Append(sql, i, commentEnd - i);
                i = commentEnd;
                continue;
            }

            if (TrySkipQuotedOrLiteral(sql, i, kind, out var quotedEnd))
            {
                current.Append(sql, i, quotedEnd - i);
                i = quotedEnd;
                continue;
            }

            if (compoundDepth == 0 && !(kind == DatabaseKind.Firebird && pendingCompoundHeader) && MatchesAt(sql, i, delimiter))
            {
                FinalizeCurrent();
                i += delimiter.Length;
                continue;
            }

            var ch = sql[i];

            if (char.IsLetter(ch) || ch == '_')
            {
                var wordStart = i;
                while (i < n && (char.IsLetterOrDigit(sql[i]) || sql[i] is '_' or '$'))
                {
                    if (delimiter != ";" && MatchesAt(sql, i, delimiter))
                    {
                        break;
                    }
                    i++;
                }
                var word = sql[wordStart..i];
                var upper = word.ToUpperInvariant();
                current.Append(word);

                if (kind == DatabaseKind.Sqlite)
                {
                    if (upper == "TRIGGER" && prevKeyword is "CREATE" or "TEMP" or "TEMPORARY" or "EXISTS")
                    {
                        pendingCompoundHeader = true;
                    }
                    else if (pendingCompoundHeader && upper == "BEGIN")
                    {
                        compoundDepth++;
                        pendingCompoundHeader = false;
                    }
                    else if (compoundDepth > 0 && upper == "CASE")
                    {
                        compoundDepth++;
                    }
                    else if (compoundDepth > 0 && upper == "END")
                    {
                        compoundDepth--;
                    }
                }
                else if (kind == DatabaseKind.Firebird)
                {
                    // Firebird PSQL blocks can contain `DECLARE VARIABLE ...;` semicolons between header and `BEGIN`
                    if ((upper == "BLOCK" && prevKeyword == "EXECUTE") ||
                        (upper is "PROCEDURE" or "TRIGGER" or "FUNCTION" &&
                         (prevKeyword is "CREATE" or "RECREATE" or "ALTER" or "OR" ||
                          prevPrevKeyword is "CREATE" or "RECREATE" or "ALTER")))
                    {
                        pendingCompoundHeader = true;
                    }
                    else if (upper == "BEGIN")
                    {
                        compoundDepth++;
                        pendingCompoundHeader = false;
                    }
                    else if (compoundDepth > 0 && upper == "CASE")
                    {
                        compoundDepth++;
                    }
                    else if (compoundDepth > 0 && upper == "END")
                    {
                        compoundDepth--;
                    }
                }
                else if (kind == DatabaseKind.MySql)
                {
                    if (upper is "TRIGGER" or "PROCEDURE" or "FUNCTION" or "EVENT" &&
                        (prevKeyword is "CREATE" or "TEMP" or "TEMPORARY" or "EXISTS" || prevPrevKeyword == "CREATE"))
                    {
                        pendingCompoundHeader = true;
                    }
                    else if (upper == "BEGIN" && (pendingCompoundHeader || compoundDepth > 0))
                    {
                        compoundDepth++;
                        pendingCompoundHeader = false;
                    }
                    else if (compoundDepth > 0 && upper == "CASE")
                    {
                        compoundDepth++;
                    }
                    else if (compoundDepth > 0 && upper == "END")
                    {
                        var nextWord = PeekNextWordUpper(sql, i, delimiter);
                        if (nextWord is not ("IF" or "LOOP" or "WHILE" or "REPEAT"))
                        {
                            compoundDepth--;
                        }
                    }
                }
                else if (kind == DatabaseKind.SqlServer)
                {
                    if (upper == "BEGIN")
                    {
                        var nextWord = PeekNextWordUpper(sql, i, delimiter);
                        if (nextWord is not ("TRAN" or "TRANSACTION" or "DISTRIBUTED"))
                        {
                            compoundDepth++;
                        }
                    }
                    else if (compoundDepth > 0 && upper == "CASE")
                    {
                        compoundDepth++;
                    }
                    else if (compoundDepth > 0 && upper == "END")
                    {
                        compoundDepth--;
                    }
                }

                prevPrevKeyword = prevKeyword;
                prevKeyword = upper;
                continue;
            }

            current.Append(ch);
            i++;
        }

        FinalizeCurrent();
        return statements;
    }

    private static bool MatchesAt(string sql, int index, string value)
        => index + value.Length <= sql.Length &&
           sql.AsSpan(index, value.Length).Equals(value.AsSpan(), StringComparison.Ordinal);

    private static string PeekNextWordUpper(string sql, int index, string delimiter)
    {
        var i = index;
        var n = sql.Length;
        while (i < n && char.IsWhiteSpace(sql[i])) i++;
        if (i >= n || (!char.IsLetter(sql[i]) && sql[i] != '_')) return string.Empty;
        var start = i;
        while (i < n && (char.IsLetterOrDigit(sql[i]) || sql[i] is '_' or '$'))
        {
            if (delimiter != ";" && MatchesAt(sql, i, delimiter)) break;
            i++;
        }
        return sql[start..i].ToUpperInvariant();
    }

    private static bool TryMatchMySqlDelimiterDirective(string line, out string nextDelimiter)
    {
        var trimmed = line.Trim();
        if (trimmed.StartsWith("DELIMITER", StringComparison.OrdinalIgnoreCase) &&
            trimmed.Length > 9 &&
            char.IsWhiteSpace(trimmed[9]))
        {
            var rest = trimmed[9..].Trim();
            if (!string.IsNullOrEmpty(rest) && !rest.Any(char.IsWhiteSpace))
            {
                nextDelimiter = rest;
                return true;
            }
        }
        nextDelimiter = string.Empty;
        return false;
    }

    private static bool TryMatchFirebirdSetTerm(string line, string currentDelimiter, out string nextDelimiter)
    {
        var trimmed = line.Trim();
        if (trimmed.EndsWith(currentDelimiter, StringComparison.Ordinal))
        {
            var withoutDelim = trimmed[..^currentDelimiter.Length].TrimEnd();
            var parts = withoutDelim.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 3 &&
                parts[0].Equals("SET", StringComparison.OrdinalIgnoreCase) &&
                parts[1].Equals("TERM", StringComparison.OrdinalIgnoreCase))
            {
                nextDelimiter = parts[2];
                return true;
            }
        }
        nextDelimiter = string.Empty;
        return false;
    }

    public static string StripComments(string sql, DatabaseKind kind = DatabaseKind.Sqlite)
    {
        var sb = new StringBuilder(sql.Length);
        var i = 0;
        var n = sql.Length;

        while (i < n)
        {
            if (TrySkipComment(sql, i, kind, out var commentEnd, out var isLineComment))
            {
                sb.Append(isLineComment && commentEnd > 0 && sql[commentEnd - 1] == '\n' ? '\n' : ' ');
                i = commentEnd;
                continue;
            }

            if (TrySkipQuotedOrLiteral(sql, i, kind, out var quotedEnd))
            {
                sb.Append(sql, i, quotedEnd - i);
                i = quotedEnd;
                continue;
            }

            sb.Append(sql[i]);
            i++;
        }

        return sb.ToString();
    }

    public static string StripCommentsAndLiterals(string sql, DatabaseKind kind = DatabaseKind.Sqlite)
    {
        var sb = new StringBuilder(sql.Length);
        var i = 0;
        var n = sql.Length;

        while (i < n)
        {
            if (TrySkipComment(sql, i, kind, out var commentEnd, out _))
            {
                sb.Append(' ');
                i = commentEnd;
                continue;
            }

            if (TrySkipStringLiteral(sql, i, kind, out var literalEnd))
            {
                sb.Append(' ');
                i = literalEnd;
                continue;
            }

            if (TrySkipIdentifierQuote(sql, i, kind, out var identEnd))
            {
                sb.Append(sql, i, identEnd - i);
                i = identEnd;
                continue;
            }

            sb.Append(sql[i]);
            i++;
        }

        return sb.ToString();
    }

    public static bool IsCommentsOnly(string sql, DatabaseKind kind = DatabaseKind.Sqlite)
        => string.IsNullOrWhiteSpace(StripComments(sql, kind));

    public static bool EndsInLineComment(string sql, DatabaseKind kind = DatabaseKind.Sqlite)
    {
        var i = 0;
        var n = sql.Length;
        var endedInLineComment = false;

        while (i < n)
        {
            if (TrySkipComment(sql, i, kind, out var commentEnd, out var isLineComment))
            {
                endedInLineComment = isLineComment && (commentEnd == n && (n == 0 || sql[n - 1] != '\n'));
                i = commentEnd;
                continue;
            }

            endedInLineComment = false;

            if (TrySkipQuotedOrLiteral(sql, i, kind, out var quotedEnd))
            {
                i = quotedEnd;
                continue;
            }

            i++;
        }

        return endedInLineComment;
    }

    public static List<TopLevelSqlToken> TokenizeTopLevelWords(string sql, DatabaseKind kind = DatabaseKind.Sqlite)
    {
        var tokens = new List<TopLevelSqlToken>();
        var depth = 0;
        var i = 0;
        var n = sql.Length;

        while (i < n)
        {
            if (TrySkipComment(sql, i, kind, out var commentEnd, out _))
            {
                i = commentEnd;
                continue;
            }

            if (TrySkipQuotedOrLiteral(sql, i, kind, out var quotedEnd))
            {
                i = quotedEnd;
                continue;
            }

            var ch = sql[i];
            if (ch == '(') { depth++; i++; continue; }
            if (ch == ')') { depth = Math.Max(0, depth - 1); i++; continue; }

            if (depth == 0 && (char.IsLetter(ch) || ch == '_'))
            {
                var start = i;
                while (i + 1 < n && (char.IsLetterOrDigit(sql[i + 1]) || sql[i + 1] == '_'))
                {
                    i++;
                }
                tokens.Add(new TopLevelSqlToken(sql[start..(i + 1)], start, i + 1));
            }

            i++;
        }

        return tokens;
    }

    /// <summary>
    /// Tracks approximate transaction state changes caused by SQL statements (used as a fallback
    /// for MySQL/PostgreSQL when server-side transaction introspection views are unavailable).
    /// </summary>
    public static bool UpdateTrackedTransactionState(
        string sql,
        DatabaseKind kind,
        bool currentInTransaction,
        bool currentAutoCommit)
    {
        var inTx = currentInTransaction;
        var autoCommit = currentAutoCommit;
        var statements = SplitTopLevelStatements(sql, kind);

        foreach (var stmt in statements)
        {
            var words = TokenizeTopLevelWords(stmt, kind);
            if (words.Count == 0) continue;

            var first = words[0].Text.ToUpperInvariant();
            var second = words.Count > 1 ? words[1].Text.ToUpperInvariant() : string.Empty;
            var third = words.Count > 2 ? words[2].Text.ToUpperInvariant() : string.Empty;

            if (first == "BEGIN")
            {
                // Avoid treating T-SQL `BEGIN TRY` / `BEGIN CATCH` / `BEGIN ... END` blocks as BEGIN TRANSACTION
                if (kind == DatabaseKind.SqlServer)
                {
                    if (second is "TRAN" or "TRANSACTION" or "DISTRIBUTED")
                    {
                        inTx = true;
                    }
                }
                else if (second is "" or "WORK" or "TRANSACTION" or "DEFERRED" or "IMMEDIATE" or "EXCLUSIVE" or "ISOLATION" or "READ")
                {
                    inTx = true;
                }
                continue;
            }

            if (first == "START" && second == "TRANSACTION")
            {
                inTx = true;
                continue;
            }

            if (first is "COMMIT" or "END")
            {
                // `END` alone is a synonym for COMMIT in PostgreSQL
                if (first == "COMMIT" || (kind == DatabaseKind.Postgres && second is "" or "WORK" or "TRANSACTION"))
                {
                    inTx = false;
                }
                continue;
            }

            if (first == "ROLLBACK")
            {
                // `ROLLBACK TO [SAVEPOINT] name` does NOT end the outer transaction
                var isSavepointRollback = second == "TO" ||
                    (second is "WORK" or "TRANSACTION" && third == "TO");
                if (!isSavepointRollback)
                {
                    inTx = false;
                }
                continue;
            }

            if (kind == DatabaseKind.MySql)
            {
                // SET [SESSION] autocommit = 0/1
                if (first == "SET")
                {
                    var normalized = StripComments(stmt, kind);
                    if (System.Text.RegularExpressions.Regex.IsMatch(normalized, @"\bautocommit\s*=\s*(0|OFF|FALSE)\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
                    {
                        autoCommit = false;
                    }
                    else if (System.Text.RegularExpressions.Regex.IsMatch(normalized, @"\bautocommit\s*=\s*(1|ON|TRUE)\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
                    {
                        autoCommit = true;
                        inTx = false;
                    }
                    continue;
                }

                // MySQL DDL implicitly commits EXCEPT CREATE/DROP TEMPORARY TABLE
                if (first is "ALTER" or "TRUNCATE" or "RENAME" or "LOCK")
                {
                    inTx = false;
                    continue;
                }
                if (first is "CREATE" or "DROP" && second != "TEMPORARY")
                {
                    inTx = false;
                    continue;
                }
                if (!autoCommit && first is "INSERT" or "UPDATE" or "DELETE" or "REPLACE" or "SELECT")
                {
                    inTx = true;
                }
            }
        }

        return inTx;
    }

    public static bool TrySkipComment(string sql, int i, DatabaseKind kind, out int endIndex, out bool isLineComment)
    {
        var n = sql.Length;
        var ch = sql[i];
        var next = i + 1 < n ? sql[i + 1] : '\0';

        // `--` single-line comment
        if (ch == '-' && next == '-')
        {
            var j = i + 2;
            while (j < n && sql[j] != '\n') j++;
            if (j < n && sql[j] == '\n') j++;
            endIndex = j;
            isLineComment = true;
            return true;
        }

        // MySQL `#` single-line comment
        if (SupportsHashLineComment(kind) && ch == '#')
        {
            var j = i + 1;
            while (j < n && sql[j] != '\n') j++;
            if (j < n && sql[j] == '\n') j++;
            endIndex = j;
            isLineComment = true;
            return true;
        }

        // `/* ... */` block comment
        if (ch == '/' && next == '*')
        {
            var allowNesting = SupportsNestedBlockComments(kind);
            var depth = 1;
            var j = i + 2;
            while (j < n && depth > 0)
            {
                if (allowNesting && sql[j] == '/' && j + 1 < n && sql[j + 1] == '*')
                {
                    depth++;
                    j += 2;
                }
                else if (sql[j] == '*' && j + 1 < n && sql[j + 1] == '/')
                {
                    depth--;
                    j += 2;
                }
                else
                {
                    j++;
                }
            }
            endIndex = j;
            isLineComment = false;
            return true;
        }

        endIndex = i;
        isLineComment = false;
        return false;
    }

    public static bool TrySkipQuotedOrLiteral(string sql, int i, DatabaseKind kind, out int endIndex)
    {
        if (TrySkipStringLiteral(sql, i, kind, out endIndex)) return true;
        if (TrySkipIdentifierQuote(sql, i, kind, out endIndex)) return true;
        endIndex = i;
        return false;
    }

    public static bool TrySkipStringLiteral(string sql, int i, DatabaseKind kind, out int endIndex)
    {
        var n = sql.Length;
        var ch = sql[i];
        var next = i + 1 < n ? sql[i + 1] : '\0';

        // PostgreSQL dollar-quoted string ($tag$...$tag$)
        if (SupportsDollarQuoting(kind) && ch == '$')
        {
            if (TryMatchDollarTag(sql, i, out var tag))
            {
                var closeIdx = sql.IndexOf(tag, i + tag.Length, StringComparison.Ordinal);
                endIndex = closeIdx >= 0 ? closeIdx + tag.Length : n;
                return true;
            }
        }

        // PostgreSQL E'...' C-style escaped string
        if (kind == DatabaseKind.Postgres && (ch == 'e' || ch == 'E') && next == '\'' && !IsPrecededByIdentChar(sql, i))
        {
            endIndex = ScanSingleQuotedString(sql, i + 1, allowBackslashEscape: true);
            return true;
        }

        // Firebird q'<delim>...<closing_delim>' alternative string literal
        if (SupportsFirebirdAltQuoting(kind) && (ch == 'q' || ch == 'Q') && next == '\'' && !IsPrecededByIdentChar(sql, i) && i + 2 < n)
        {
            var openDelim = sql[i + 2];
            var closeDelim = openDelim switch
            {
                '{' => '}',
                '[' => ']',
                '(' => ')',
                '<' => '>',
                _ => openDelim
            };
            var closeSeq = $"{closeDelim}'";
            var closeIdx = sql.IndexOf(closeSeq, i + 3, StringComparison.Ordinal);
            endIndex = closeIdx >= 0 ? closeIdx + 2 : n;
            return true;
        }

        // Standard single-quoted string
        if (ch == '\'')
        {
            endIndex = ScanSingleQuotedString(sql, i, allowBackslashEscape: SupportsBackslashStringEscapes(kind));
            return true;
        }

        endIndex = i;
        return false;
    }

    public static bool TrySkipIdentifierQuote(string sql, int i, DatabaseKind kind, out int endIndex)
    {
        var n = sql.Length;
        var ch = sql[i];

        if (ch == '"')
        {
            var allowBackslash = SupportsBackslashStringEscapes(kind);
            var j = i + 1;
            while (j < n)
            {
                if (allowBackslash && sql[j] == '\\' && j + 1 < n) { j += 2; continue; }
                if (sql[j] == '"')
                {
                    if (j + 1 < n && sql[j + 1] == '"') { j += 2; continue; }
                    j++;
                    break;
                }
                j++;
            }
            endIndex = j;
            return true;
        }

        if (SupportsBacktickIdentifiers(kind) && ch == '`')
        {
            var j = i + 1;
            while (j < n)
            {
                if (sql[j] == '`')
                {
                    if (j + 1 < n && sql[j + 1] == '`') { j += 2; continue; }
                    j++;
                    break;
                }
                j++;
            }
            endIndex = j;
            return true;
        }

        if (SupportsBracketIdentifiers(kind) && ch == '[')
        {
            var j = i + 1;
            while (j < n)
            {
                if (sql[j] == ']')
                {
                    if (j + 1 < n && sql[j + 1] == ']') { j += 2; continue; }
                    j++;
                    break;
                }
                j++;
            }
            endIndex = j;
            return true;
        }

        endIndex = i;
        return false;
    }

    private static int ScanSingleQuotedString(string sql, int quoteStart, bool allowBackslashEscape)
    {
        var n = sql.Length;
        var j = quoteStart + 1;
        while (j < n)
        {
            if (allowBackslashEscape && sql[j] == '\\' && j + 1 < n)
            {
                j += 2;
                continue;
            }
            if (sql[j] == '\'')
            {
                if (j + 1 < n && sql[j + 1] == '\'') { j += 2; continue; }
                j++;
                break;
            }
            j++;
        }
        return j;
    }

    private static bool TryMatchDollarTag(string sql, int i, out string tag)
    {
        var n = sql.Length;
        if (i + 1 < n && sql[i + 1] == '$')
        {
            tag = "$$";
            return true;
        }

        if (i + 1 < n && (char.IsLetter(sql[i + 1]) || sql[i + 1] == '_'))
        {
            var j = i + 2;
            while (j < n && (char.IsLetterOrDigit(sql[j]) || sql[j] == '_')) j++;
            if (j < n && sql[j] == '$')
            {
                tag = sql[i..(j + 1)];
                return true;
            }
        }

        tag = string.Empty;
        return false;
    }

    private static bool IsPrecededByIdentChar(string sql, int i)
        => i > 0 && (char.IsLetterOrDigit(sql[i - 1]) || sql[i - 1] is '_' or '$');

    private static string ExtractPrecedingWord(string text, int endExclusive)
    {
        var j = endExclusive - 1;
        while (j >= 0 && char.IsWhiteSpace(text[j])) j--;
        var wordEnd = j + 1;
        while (j >= 0 && (char.IsLetterOrDigit(text[j]) || text[j] == '_')) j--;
        var wordStart = j + 1;
        return wordEnd > wordStart ? text[wordStart..wordEnd].ToUpperInvariant() : string.Empty;
    }
}
