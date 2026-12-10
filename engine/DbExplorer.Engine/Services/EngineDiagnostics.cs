using System.Data.Common;
using System.Diagnostics;
using System.Net.Sockets;
using DbExplorer.Engine.Models;
using FirebirdSql.Data.FirebirdClient;
using Microsoft.Data.SqlClient;
using Microsoft.Data.Sqlite;
using MySqlConnector;
using Serilog;
using Serilog.Context;
using Serilog.Core;
using Serilog.Events;

namespace DbExplorer.Engine.Services;

internal static class EngineDiagnostics
{
    public const string FrontendRoute = "/diagnostics/frontend";

    public static Logger CreateLogger(bool isDevMode)
    {
        var directory = Environment.GetEnvironmentVariable("DBEXPLORER_LOG_DIR");
        if (string.IsNullOrWhiteSpace(directory))
        {
            var devData = isDevMode ? Environment.GetEnvironmentVariable("DBEXPLORER_DEV_DATA_DIR") : null;
            directory = Path.Combine(
                string.IsNullOrWhiteSpace(devData)
                    ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DbExplorer")
                    : devData,
                "logs");
        }

        return new LoggerConfiguration()
            .Enrich.FromLogContext()
            .Enrich.WithProperty("PID", Environment.ProcessId)
            .WriteTo.Sink(new WeeklyLogFileSink(directory))
            .CreateLogger();
    }

    public static async Task LogRequestAsync(HttpContext context, RequestDelegate next)
    {
        var route = (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText;
        // The frontend event has its own log entry. Browser preflights do not execute app operations.
        if (route == "/api" + FrontendRoute || HttpMethods.IsOptions(context.Request.Method))
        {
            await next(context);
            return;
        }

        using var scope = LogContext.PushProperty("RequestId", context.TraceIdentifier);
        var started = Stopwatch.GetTimestamp();
        var status = StatusCodes.Status500InternalServerError;
        var outcome = "completed";
        try
        {
            await next(context);
            status = context.Response.StatusCode;
            if (status >= 400 || context.Items.ContainsKey(typeof(EngineDiagnostics))) outcome = "failed";
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            status = 499;
            outcome = "cancelled";
            throw;
        }
        catch (Exception error)
        {
            outcome = "failed";
            Failure("HTTP request", error);
            throw;
        }
        finally
        {
            var method = context.Request.Method is "GET" or "POST" or "PUT" or "PATCH" or "DELETE" or "HEAD"
                ? context.Request.Method : "OTHER";
            Log.Write(status >= 400 || outcome == "failed" ? LogEventLevel.Warning : LogEventLevel.Information,
                "{Method} {Route} {Status} {Outcome} in {ElapsedMs} ms",
                method, route ?? "(unmatched route)", status, outcome,
                (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        }
    }

    public static void NoteResult(HttpContext context, object? result)
    {
        // Several endpoints use HTTP 200 for a failed operation so the UI can read the typed response.
        if (result is ConnectionTestResponse { Success: false } or SshTestResponse { Success: false }
            or AiTestResponse { Success: false } or AiModelsResponse { Warning: not null }
            or AiApprovalResultResponse { Error: not null } or ExecuteQueryResponse { Error: not null }
            or SessionTransactionResponse { Error: not null } or GridApplyResponse { Error: not null })
            context.Items[typeof(EngineDiagnostics)] = true;
    }

    public static void Failure(string operation, Exception error, DatabaseKind? kind = null, string? phase = null)
    {
        var level = error is OperationCanceledException ? LogEventLevel.Information : LogEventLevel.Warning;
        if (!Log.IsEnabled(level)) return;

        // Driver messages can include SQL, input values, credentials, hostnames, and file paths.
        var source = error;
        while (source is not DbException and not SocketException && source.InnerException is not null)
            source = source.InnerException;

        int[] codes = source switch
        {
            FbException fb => fb.Errors.Select(item => item.Number).Take(10).ToArray(),
            SqlException sql => [sql.Number],
            SqliteException sqlite => [sqlite.SqliteExtendedErrorCode],
            MySqlException mysql => [mysql.Number],
            SocketException socket => [(int)socket.SocketErrorCode],
            _ => [source.HResult]
        };
        var state = source is FbException firebird ? firebird.SQLSTATE : (source as DbException)?.SqlState;
        if (state is null || state.Length != 5 || !state.All(char.IsAsciiLetterOrDigit)) state = null;

        var frames = new StackTrace(source, fNeedFileInfo: false).GetFrames().Take(12)
            .Select(frame => frame.GetMethod())
            .Where(method => method is not null)
            .Select(method => $"{method!.DeclaringType?.FullName}.{method.Name}").ToArray();

        Log.ForContext("DatabaseKind", kind)
            .ForContext("Phase", phase)
            .ForContext("ErrorCodes", codes, destructureObjects: true)
            .ForContext("SqlState", state)
            .ForContext("Frames", frames, destructureObjects: true)
            .Write(level, "{Operation} {Outcome} ({ExceptionType})",
                operation, error is OperationCanceledException ? "cancelled" : "failed", source.GetType().FullName);
    }

    public static IResult RecordFrontendEvent(FrontendEvent report)
    {
        switch (report.Event)
        {
            case "ready":
                Log.Information("Frontend loaded");
                break;
            case "uncaught-error":
            case "unhandled-rejection":
            case "request-failed":
            case "invalid-response":
            case "stream-interrupted":
                Log.ForContext("Line", report.Line is > 0 ? report.Line : null)
                    .ForContext("Column", report.Column is > 0 ? report.Column : null)
                    .Warning("Frontend reported {FrontendEvent}", report.Event);
                break;
            default:
                return Results.BadRequest();
        }

        return Results.NoContent();
    }

    internal sealed record FrontendEvent(string Event, int? Line = null, int? Column = null);
}
