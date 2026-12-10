
using System.Data.Common;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using Microsoft.Data.SqlClient;
using Microsoft.Data.Sqlite;
using Microsoft.SqlServer.Dac;
using Npgsql;
using MySqlConnector;
using FirebirdSql.Data.FirebirdClient;
using SQLitePCL;

namespace DbExplorer.Engine.Services;

public sealed record DatabaseTransferRequest(string? Database, string Operation, string Path, string? Target);

public sealed class DatabaseTransferService(ProjectService projects, QueryExecutionService queries)
{
    public async Task TransferAsync(string projectId, string connectionId, DatabaseTransferRequest request, CancellationToken ct)
    {
        if (request.Operation is not ("import" or "export")) throw new ArgumentException("Invalid database transfer operation.");
        var project = projects.GetProject(projectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException("The database connection no longer exists.");
        var export = request.Operation == "export";
        if (!export) ConnectionSafeguards.RequireWritable(config);
        var azure = config.Kind == DatabaseKind.SqlServer && AzureFirewallService.IsAzureSqlHost(config.Host);
        var serverSide = config.Kind == DatabaseKind.SqlServer && !azure;
        if (string.IsNullOrWhiteSpace(request.Path) || (!serverSide && !Path.IsPathFullyQualified(request.Path)))
            throw new ArgumentException(serverSide ? "Enter a path accessible to SQL Server." : "Choose an absolute file path.");

        var database = QueryExecutionService.ResolveEffectiveDatabase(config, request.Database);
        if (string.IsNullOrWhiteSpace(database)) throw new ArgumentException("Choose a target database.");
        var target = request.Target?.Trim();
        if (!export && (azure || serverSide || config.Kind == DatabaseKind.Firebird) && string.IsNullOrWhiteSpace(target))
            throw new ArgumentException("Enter a new destination database name or path.");

        if (serverSide)
        {
            await TransferSqlServerAsync(project, config, database, target, request.Path, export, ct);
            return;
        }

        // Write exports next to the destination and publish only after the provider completes.
        var path = Path.GetFullPath(request.Path);
        var directory = Path.GetDirectoryName(path);
        if (directory is null || string.IsNullOrEmpty(Path.GetFileName(path)) || Directory.Exists(path))
            throw new ArgumentException("Choose a database file rather than a directory.");
        if (!export && !File.Exists(path)) throw new FileNotFoundException("The source file could not be found.", path);

        if (config.Kind == DatabaseKind.Sqlite)
        {
            var sqlitePath = config.FilePath ?? request.Database ?? config.Database;
            if (string.IsNullOrWhiteSpace(sqlitePath) || IsSqliteMemory(sqlitePath) || SameLocalPath(sqlitePath, path))
                throw new InvalidOperationException("Choose a different file for this SQLite transfer.");
        }
        var staged = export
            ? Path.Combine(directory, $".dbexplorer-{Guid.NewGuid():N}{Path.GetExtension(path)}")
            : path;
        try
        {
            var (connection, _, tunnel) = await queries.PrepareConnectionAsync(project, config, ct,
                azure && !export ? "master" : request.Database);
            using (tunnel)
            await using (connection)
            {
                switch (connection)
                {
                    case SqliteConnection sqlite:
                        await Task.Run(() => TransferSqliteAsync(sqlite, staged, export, ct), ct);
                        break;
                    case NpgsqlConnection postgres:
                        await TransferPostgresAsync(postgres, staged, export, ct);
                        break;
                    case MySqlConnection mysql:
                        var mysqlConfig = new MySqlConnectionStringBuilder(mysql.ConnectionString);
                        await mysql.OpenAsync(ct);
                        var mariaDb = mysql.ServerVersion.Contains("MariaDB", StringComparison.OrdinalIgnoreCase);
                        await mysql.CloseAsync();
                        await TransferMySqlAsync(mysqlConfig, staged, export, mariaDb, ct);
                        break;
                    case FbConnection firebird:
                        await TransferFirebirdAsync(new FbConnectionStringBuilder(firebird.ConnectionString), staged, target, export, ct);
                        break;
                    case SqlConnection sql when azure:
                        await TransferBacpacAsync(config, sql, database, staged, target, export, ct);
                        break;
                    default:
                        throw new NotSupportedException("This database provider has no transfer format.");
                }
            }
            if (export) File.Move(staged, path, overwrite: true);
            else if (config.Kind is DatabaseKind.Sqlite or DatabaseKind.Postgres or DatabaseKind.MySql)
                queries.InvalidateSchema(config, request.Database);
        }
        finally
        {
            if (export && File.Exists(staged)) File.Delete(staged);
        }
    }

    private static async Task TransferSqliteAsync(SqliteConnection database, string path, bool export, CancellationToken ct)
    {
        var configuredPath = new SqliteConnectionStringBuilder(database.ConnectionString).DataSource;
        if (IsSqliteMemory(configuredPath) || !File.Exists(configuredPath))
            throw new InvalidOperationException("Choose a file-backed SQLite database before importing or exporting.");
        database.ConnectionString = new SqliteConnectionStringBuilder(database.ConnectionString)
        {
            Mode = export ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWrite,
            Pooling = false
        }.ConnectionString;
        using var file = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = export ? SqliteOpenMode.ReadWriteCreate : SqliteOpenMode.ReadOnly,
            Pooling = false
        }.ConnectionString);
        database.Open();
        file.Open();
        ct.ThrowIfCancellationRequested();
        if (!export)
        {
            if (new FileInfo(path).Length < 100) throw new InvalidOperationException("The source is not a SQLite backup.");
            using var check = file.CreateCommand();
            check.CommandText = "PRAGMA quick_check(1);";
            if (!string.Equals(check.ExecuteScalar() as string, "ok", StringComparison.Ordinal))
                throw new InvalidOperationException("The source SQLite file did not pass its integrity check.");
        }
        await CopySqlitePagesAsync(export ? database : file, export ? file : database, ct);
    }

    private static async Task CopySqlitePagesAsync(SqliteConnection source, SqliteConnection destination, CancellationToken ct)
    {
        var sourceHandle = source.Handle!;
        var destinationHandle = destination.Handle!;
        using var backup = raw.sqlite3_backup_init(destinationHandle, "main", sourceHandle, "main");
        if (backup.IsInvalid)
            SqliteException.ThrowExceptionForRC(raw.sqlite3_errcode(destinationHandle), destinationHandle);

        var wait = new Stopwatch();
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var result = raw.sqlite3_backup_step(backup, 128);
            if (result == raw.SQLITE_DONE) return;
            if (result == raw.SQLITE_OK)
            {
                wait.Reset();
                continue;
            }
            if (result is not (raw.SQLITE_BUSY or raw.SQLITE_LOCKED))
                SqliteException.ThrowExceptionForRC(result, destinationHandle);

            wait.Start();
            if (destination.DefaultTimeout > 0 && wait.Elapsed.TotalSeconds >= destination.DefaultTimeout)
                SqliteException.ThrowExceptionForRC(result, destinationHandle);
            await Task.Delay(50, ct);
        }
    }

    private static bool IsSqliteMemory(string value) => value.Equals(":memory:", StringComparison.OrdinalIgnoreCase);

    private static bool SameLocalPath(string left, string right)
        => string.Equals(Path.GetFullPath(left), Path.GetFullPath(right),
            OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    private static async Task TransferPostgresAsync(NpgsqlConnection connection, string path, bool export, CancellationToken ct)
    {
        var config = new NpgsqlConnectionStringBuilder(connection.ConnectionString);
        var start = Tool(export ? "pg_dump" : "pg_restore");
        start.Environment["PGHOST"] = config.Host;
        start.Environment["PGPORT"] = config.Port.ToString(System.Globalization.CultureInfo.InvariantCulture);
        start.Environment["PGUSER"] = config.Username;
        start.Environment["PGDATABASE"] = config.Database;
        start.Environment["PGPASSWORD"] = config.Password;
        start.Environment["PGSSLMODE"] = config.SslMode switch
        {
            SslMode.VerifyCA => "verify-ca",
            SslMode.VerifyFull => "verify-full",
            _ => config.SslMode.ToString().ToLowerInvariant()
        };
        start.Environment["PGCONNECT_TIMEOUT"] = "15";
        if (export)
        {
            AddArgs(start, ["--no-password", "--format=custom", "--file", path]);
            await ProviderTool.RunAsync(start, ct);
            return;
        }

        await connection.OpenAsync(ct);
        await using var check = new NpgsqlCommand("SELECT to_regnamespace('public') IS NOT NULL;", connection);
        var hasPublicSchema = (bool)(await check.ExecuteScalarAsync(ct))!;
        await connection.CloseAsync();
        AddArgs(start, ["--no-password", "--single-transaction", "--no-owner", "--no-privileges",
            "--dbname", PostgresConnectionOption(config.Database!)]);
        if (!hasPublicSchema)
        {
            AddArgs(start, ["--", path]);
            await ProviderTool.RunAsync(start, ct);
            return;
        }

        // Keep the public schema's objects, but omit its CREATE entry when the target already has it.
        var list = new ProcessStartInfo(start.FileName);
        AddArgs(list, ["--list", "--", path]);
        var contents = await ProviderTool.RunAsync(list, ct);
        var directory = Directory.CreateTempSubdirectory("dbexplorer-pgrestore-");
        var listPath = Path.Combine(directory.FullName, "restore.list");
        try
        {
            var entries = contents.Split('\n').Select(line =>
                Regex.IsMatch(line, @"^\d+;\s+\d+\s+\d+\s+SCHEMA\s+-\s+public(?:\s|$)") ? ";" + line : line);
            await File.WriteAllTextAsync(listPath, string.Join('\n', entries), new UTF8Encoding(false), ct);
            AddArgs(start, ["--use-list", listPath, "--", path]);
            await ProviderTool.RunAsync(start, ct);
        }
        finally
        {
            File.Delete(listPath);
            directory.Delete();
        }
    }

    private static string PostgresConnectionOption(string database)
        => "dbname='" + database.Replace("\\", "\\\\").Replace("'", "\\'") + "'";

    private static async Task TransferMySqlAsync(MySqlConnectionStringBuilder config, string path, bool export, bool mariaDb, CancellationToken ct)
    {
        var primary = export ? "mariadb-dump" : "mariadb";
        var legacy = export ? "mysqldump" : "mysql";
        var mariaPath = mariaDb ? ProviderTool.FindOnPath(primary) : null;
        var executable = mariaPath ?? ProviderTool.FindOnPath(legacy)
            ?? throw new InvalidOperationException($"Install {(mariaDb ? $"{primary} or {legacy}" : legacy)} to use this transfer.");

        // Older MariaDB distributions may only have the MySQL-compatible binary names.
        var mariaClient = mariaPath is not null;
        if (!mariaClient && mariaDb)
        {
            var version = new ProcessStartInfo(executable);
            version.ArgumentList.Add("--version");
            mariaClient = (await ProviderTool.RunAsync(version, ct)).Contains("MariaDB", StringComparison.OrdinalIgnoreCase);
        }

        var start = new ProcessStartInfo(executable);
        var directory = Directory.CreateTempSubdirectory("dbexplorer-mysql-");
        try
        {
            var optionsPath = Path.Combine(directory.FullName, "client.cnf");
            await File.WriteAllTextAsync(optionsPath, "[client]\npassword=" + MySqlOption(config.Password) + "\n",
                new UTF8Encoding(false), ct);
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(optionsPath, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            AddArgs(start, [$"--defaults-file={optionsPath}", "--protocol=TCP", $"--host={config.Server}",
                $"--port={config.Port}", $"--user={config.UserID}", "--default-character-set=utf8mb4"]);
            var useTls = config.SslMode != MySqlSslMode.None;
            if (mariaClient)
                AddArgs(start, useTls ? ["--ssl", "--skip-ssl-verify-server-cert"] : ["--skip-ssl"]);
            else
                start.ArgumentList.Add($"--ssl-mode={(useTls ? "PREFERRED" : "DISABLED")}");
            if (export)
            {
                if (!mariaClient) start.ArgumentList.Add("--set-gtid-purged=OFF");
                AddArgs(start, ["--single-transaction", "--quick", "--hex-blob", "--routines", "--events", "--triggers", "--no-tablespaces",
                    $"--result-file={path}", "--", config.Database]);
            }
            else
            {
                AddArgs(start, ["--binary-mode", "--local-infile=0", $"--database={config.Database}"]);
            }
            await ProviderTool.RunAsync(start, ct, export ? null : path);
        }
        finally
        {
            File.Delete(Path.Combine(directory.FullName, "client.cnf"));
            directory.Delete();
        }
    }

    private static string MySqlOption(string value) => "\"" +
        value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "\\r").Replace("\t", "\\t") + "\"";

    private static async Task TransferFirebirdAsync(FbConnectionStringBuilder config, string path, string? target, bool export, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(config.Database)) throw new ArgumentException("The Firebird database path is required.");
        if (!export && string.Equals(target, config.Database, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Enter a new Firebird database or alias.");
        var start = Tool("gbak");
        start.Environment["ISC_USER"] = config.UserID;
        start.Environment["ISC_PASSWORD"] = config.Password;
        var host = config.DataSource.Contains(':') ? $"[{config.DataSource}]" : config.DataSource;
        var remote = $"{host}/{config.Port}:{(export ? config.Database : target)}";
        AddArgs(start, export ? ["-backup_database", remote, path] : ["-create_database", path, remote]);
        await ProviderTool.RunAsync(start, ct);
    }

    private async Task TransferBacpacAsync(ConnectionConfig config, SqlConnection prepared,
        string database, string path, string? target, bool export, CancellationToken ct)
    {
        // Keep credentials before opening and hold the prepared connection's tunnel throughout the transfer.
        var connectionString = prepared.ConnectionString;
        await queries.OpenPreparedConnectionAsync(prepared, config, ct);
        if (!export) await CheckNewSqlServerDatabase(prepared, target!, ct);
        await prepared.CloseAsync();
        await Task.Run(() =>
        {
            var dac = new DacServices(connectionString);
            if (export)
                dac.ExportBacpac(path, database, new DacExportOptions(), null, ct);
            else
            {
                using var package = BacPackage.Load(path);
                dac.ImportBacpac(package, target!, new DacImportOptions(), ct);
            }
        }, ct);
    }

    private async Task TransferSqlServerAsync(ProjectManifest project, ConnectionConfig config, string database,
        string? target, string path, bool export, CancellationToken ct)
    {
        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, export ? database : "master");
        using (tunnel)
        await using (connection)
        await using (var command = connection.CreateCommand())
        {
            command.CommandTimeout = 0;
            AddParameter(command, "@path", path);
            if (export)
            {
                command.CommandText = $"BACKUP DATABASE {provider.QuoteIdentifier(database)} TO DISK = @path WITH COPY_ONLY, INIT, CHECKSUM;";
            }
            else
            {
                await CheckNewSqlServerDatabase(connection, target!, ct);
                var position = await FindFullBackupAsync(connection, path, ct);
                var moves = await SqlServerRestoreLocations(connection, path, position, ct);
                AddParameter(command, "@position", position);
                command.CommandText = $"RESTORE DATABASE {provider.QuoteIdentifier(target!)} FROM DISK = @path WITH FILE = @position, {string.Join(", ", moves)};";
            }
            await command.ExecuteNonQueryAsync(ct);
        }
    }

    private static async Task CheckNewSqlServerDatabase(DbConnection connection, string target, CancellationToken ct)
    {
        if (target.Length > 128) throw new ArgumentException("SQL Server database names may contain at most 128 characters.");
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT DB_ID(@name);";
        AddParameter(command, "@name", target);
        if (await command.ExecuteScalarAsync(ct) is not (DBNull or null))
            throw new InvalidOperationException("The destination database already exists.");
    }

    private static async Task<int> FindFullBackupAsync(DbConnection connection, string path, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = "RESTORE HEADERONLY FROM DISK = @path;";
        AddParameter(command, "@path", path);
        await using var reader = await command.ExecuteReaderAsync(ct);
        var typeOrdinal = reader.GetOrdinal("BackupType");
        var positionOrdinal = reader.GetOrdinal("Position");
        int? latest = null;
        while (await reader.ReadAsync(ct))
        {
            if (reader.GetInt16(typeOrdinal) != 1) continue;
            latest = Math.Max(latest ?? 0, reader.GetInt16(positionOrdinal));
        }
        return latest ?? throw new InvalidOperationException("The backup does not contain a full database backup set.");
    }

    private static async Task<List<string>> SqlServerRestoreLocations(DbConnection connection, string path, int position, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT CONVERT(nvarchar(4000), SERVERPROPERTY('InstanceDefaultDataPath')),
                   CONVERT(nvarchar(4000), SERVERPROPERTY('InstanceDefaultLogPath'));
            """;
        string dataPath, logPath;
        await using (var paths = await command.ExecuteReaderAsync(ct))
        {
            if (!await paths.ReadAsync(ct) || paths.IsDBNull(0) || paths.IsDBNull(1))
                throw new InvalidOperationException("SQL Server did not report its default data and log directories.");
            dataPath = paths.GetString(0);
            logPath = paths.GetString(1);
        }

        command.CommandTimeout = 0;
        command.CommandText = "RESTORE FILELISTONLY FROM DISK = @path WITH FILE = @position;";
        AddParameter(command, "@path", path);
        AddParameter(command, "@position", position);
        var moves = new List<string>();
        var prefix = $"dbexplorer_{Guid.NewGuid():N}";
        await using var reader = await command.ExecuteReaderAsync(ct);
        var fileIdOrdinal = reader.GetOrdinal("FileId");
        while (await reader.ReadAsync(ct))
        {
            var logical = reader.GetString(0);
            var kind = reader.GetString(2);
            var directory = kind == "L" ? logPath : dataPath;
            var separator = directory.Contains('\\') ? '\\' : '/';
            var extension = kind switch { "L" => ".ldf", "D" when Convert.ToInt64(reader.GetValue(fileIdOrdinal)) == 1 => ".mdf", "D" => ".ndf", _ => "" };
            var destination = $"{directory.TrimEnd('\\', '/')}{separator}{prefix}_{moves.Count}{extension}";
            moves.Add($"MOVE N'{logical.Replace("'", "''")}' TO N'{destination.Replace("'", "''")}'");
        }
        if (moves.Count == 0) throw new InvalidOperationException("The backup does not contain any database files.");
        return moves;
    }

    private static ProcessStartInfo Tool(string name) => new(ProviderTool.FindOnPath(name)
        ?? throw new InvalidOperationException($"Install {name} and make it available on PATH to use this transfer."));

    private static void AddArgs(ProcessStartInfo start, IEnumerable<string> options)
    {
        foreach (var option in options) start.ArgumentList.Add(option);
    }

    private static void AddParameter(DbCommand command, string name, object value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value;
        command.Parameters.Add(parameter);
    }
}
