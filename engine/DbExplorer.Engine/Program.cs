using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using DbExplorer.Engine.Services;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Data.SqlClient;
using Serilog;

var isDevMode = args.Contains("--dev") || Environment.GetEnvironmentVariable("DBEXPLORER_DEV") == "1";
var listenPort = isDevMode
    ? int.TryParse(Environment.GetEnvironmentVariable("DBEXPLORER_PORT"), out var p) ? p : 5142
    : 0; // Ephemeral port when launched by Tauri sidecar

using var diagnosticLogger = EngineDiagnostics.CreateLogger(isDevMode);
Log.Logger = diagnosticLogger;
Log.Information("Engine starting (desktop {DesktopVersion}, runtime {Runtime}, development {Development})",
    Environment.GetEnvironmentVariable("DBEXPLORER_DESKTOP_VERSION"), Environment.Version, isDevMode);
AppDomain.CurrentDomain.UnhandledException += (_, eventArgs) =>
{
    if (eventArgs.ExceptionObject is Exception error) EngineDiagnostics.Failure("Unhandled engine exception", error);
};

string? sessionToken = null;
string? vaultMasterKey = null;

// When launched as a Tauri sidecar, read the desktop handshake from stdin.
if (!isDevMode && Console.IsInputRedirected)
{
    var handshakeLine = await Console.In.ReadLineAsync();
    if (!string.IsNullOrWhiteSpace(handshakeLine))
    {
        using var doc = JsonDocument.Parse(handshakeLine);
        if (doc.RootElement.TryGetProperty("sessionToken", out var tok)) sessionToken = tok.GetString();
        if (doc.RootElement.TryGetProperty("vaultMasterKey", out var key)) vaultMasterKey = key.GetString();
        if (OperatingSystem.IsWindows()
            && doc.RootElement.TryGetProperty("parentWindowHandle", out var handle)
            && handle.ValueKind == JsonValueKind.Number
            && handle.TryGetInt64(out var hwnd)
            && hwnd != 0)
        {
            var provider = new ActiveDirectoryAuthenticationProvider();
            provider.SetParentActivityOrWindowFunc(() => (nint)hwnd);
            SqlAuthenticationProvider.SetProvider(SqlAuthenticationMethod.ActiveDirectoryInteractive, provider);
        }
    }
}

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.ConfigureKestrel(kestrel =>
{
    kestrel.Listen(IPAddress.Loopback, listenPort);
});

builder.Logging.ClearProviders();
if (isDevMode)
{
    builder.Logging.AddConsole();
}

builder.Services.ConfigureHttpJsonOptions(opts =>
{
    opts.SerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
    opts.SerializerOptions.Converters.Add(new JsonStringEnumConverter());
});

builder.Services.AddCors(opts =>
{
    opts.AddDefaultPolicy(policy =>
        policy.AllowAnyHeader().AllowAnyMethod().SetIsOriginAllowed(CorsOriginValidator.IsAllowed));
});

builder.Services.AddSingleton(new VaultService(vaultMasterKey));
builder.Services.AddSingleton(services => new AppDatabase(
    services.GetRequiredService<VaultService>(),
    isDevMode ? Environment.GetEnvironmentVariable("DBEXPLORER_DEV_DATA_DIR") : null));
builder.Services.AddSingleton(services => new BackupService(services.GetRequiredService<AppDatabase>().DataDirectory));
builder.Services.AddSingleton<ProjectService>();
builder.Services.AddSingleton<SshTunnelManager>();
builder.Services.AddSingleton<GridEditEngine>();
builder.Services.AddSingleton<IDatabaseProvider, SqliteProvider>();
builder.Services.AddSingleton<IDatabaseProvider, SqlServerProvider>();
builder.Services.AddSingleton<IDatabaseProvider, PostgresProvider>();
builder.Services.AddSingleton<IDatabaseProvider, MySqlProvider>();
builder.Services.AddSingleton<IDatabaseProvider, FirebirdProvider>();
builder.Services.AddSingleton<ProviderRegistry>();
builder.Services.AddSingleton<DatabaseSessionManager>();
builder.Services.AddSingleton<QueryExecutionService>();
builder.Services.AddSingleton<DatabaseObjectService>();
builder.Services.AddSingleton<DatabaseTransferService>();
builder.Services.AddSingleton<SchemaCompareService>();
builder.Services.AddSingleton<DataCompareService>();
builder.Services.AddSingleton<CsvImportService>();
builder.Services.AddSingleton<DatabaseInsightsService>();
builder.Services.AddMemoryCache();
builder.Services.AddHttpClient("azure-arm").ConfigurePrimaryHttpMessageHandler(() =>
    new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddSingleton<AzureFirewallService>();
builder.Services.AddHttpClient("ai");
builder.Services.AddSingleton<AiAssistantService>();

var app = builder.Build();
app.Use(EngineDiagnostics.LogRequestAsync);
app.UseCors();

// Enforce one-time Bearer token when spawned by Tauri
if (!string.IsNullOrWhiteSpace(sessionToken))
{
    app.Use(async (ctx, next) =>
    {
        if (ctx.Request.Method == HttpMethods.Options || ctx.Request.Path == "/api/health")
        {
            await next();
            return;
        }

        var auth = ctx.Request.Headers.Authorization.ToString();
        if (!string.Equals(auth, $"Bearer {sessionToken}", StringComparison.Ordinal))
        {
            ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }

        await next();
    });
}

// Ensure there is at least one sample project on first launch
var projectService = app.Services.GetRequiredService<ProjectService>();
projectService.EnsureDefaultSampleProject();

var api = app.MapGroup("/api");
api.AddEndpointFilter(async (context, next) =>
{
    try
    {
        var result = await next(context);
        EngineDiagnostics.NoteResult(context.HttpContext, result);
        return result;
    }
    catch (ReadOnlyConnectionException ex)
    {
        EngineDiagnostics.Failure("Read-only operation", ex);
        return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status403Forbidden);
    }
    catch (AzureFirewallException ex)
    {
        EngineDiagnostics.Failure("Azure firewall access", ex);
        return Results.Conflict(new { error = ex.Message, azureFirewall = ex.Offer });
    }
    catch (UnreadableCredentialException ex)
    {
        EngineDiagnostics.Failure("Read stored credential", ex);
        return Results.Conflict(new { error = ex.Message });
    }
});

api.MapGet("/health", () => Results.Ok(new { status = "ok", engine = "DbExplorer.Engine", runtime = Environment.Version.ToString() }));
api.MapPost(EngineDiagnostics.FrontendRoute, EngineDiagnostics.RecordFrontendEvent);

api.MapGet("/workspace/state", (AppDatabase db, BackupService backups) => Results.Ok(db.GetWorkspaceState(backups)));
api.MapPut("/workspace/state", (SaveWorkspaceStateRequest req, AppDatabase db, BackupService backups) =>
{
    if (req.State?.TabsByProject is null || req.State.ActiveTabIdByProject is null
        || req.State.TabsByProject.Values.Any(tabs => tabs is null || tabs.Any(t => string.IsNullOrWhiteSpace(t?.TabId))))
        return Results.BadRequest(new { error = "Invalid workspace state." });

    var (conflict, env) = db.SaveWorkspaceState(req, backups);
    if (conflict)
        return Results.Conflict(new { error = "Stale workspace state revision.", env.Revision, env.UpdatedAt, env.State });
    return Results.Ok(env);
});

// Projects & Named SQL Files
api.MapGet("/projects", (ProjectService svc) => Results.Ok(svc.ListProjects()));
api.MapPost("/projects", (CreateProjectRequest req, ProjectService svc) => Results.Ok(svc.CreateProject(req)));
api.MapGet("/projects/{projectId}", (string projectId, ProjectService svc) => Results.Ok(svc.GetProject(projectId)));
api.MapPut("/projects/{projectId}", (string projectId, UpdateProjectRequest req, ProjectService svc)
    => Results.Ok(svc.UpdateProject(projectId, req)));
api.MapDelete("/projects/{projectId}", (string projectId, ProjectService svc) =>
{
    svc.DeleteProject(projectId);
    return Results.NoContent();
});

api.MapPost("/projects/{projectId}/files", (string projectId, CreateSqlFileRequest req, ProjectService svc)
    => Results.Ok(svc.CreateSqlFile(projectId, req)));
api.MapGet("/projects/{projectId}/files/{fileId}", (string projectId, string fileId, ProjectService svc)
    => Results.Ok(svc.GetSqlFile(projectId, fileId)));
api.MapPut("/projects/{projectId}/files/{fileId}", (string projectId, string fileId, UpdateSqlFileRequest req, ProjectService svc)
    => Results.Ok(svc.UpdateSqlFile(projectId, fileId, req)));
api.MapPatch("/projects/{projectId}/files/{fileId}/meta", (string projectId, string fileId, UpdateSqlFileMetaRequest req, ProjectService svc)
    => Results.Ok(svc.UpdateSqlFileMeta(projectId, fileId, req)));
api.MapDelete("/projects/{projectId}/files/{fileId}", (string projectId, string fileId, bool? deleteFromDisk, ProjectService svc) =>
{
    svc.DeleteSqlFile(projectId, fileId, deleteFromDisk == true);
    return Results.NoContent();
});
api.MapPost("/projects/{projectId}/files/inspect-external", (string projectId, ExternalSqlFileInspectRequest req, ProjectService svc) =>
{
    try
    {
        return Results.Ok(svc.InspectExternalSqlFile(projectId, req.FilePath));
    }
    catch (FileNotFoundException ex)
    {
        return Results.NotFound(new { error = ex.Message });
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});
api.MapPost("/projects/{projectId}/files/register-existing", (string projectId, RegisterProjectFileRequest req, ProjectService svc) =>
{
    try
    {
        return Results.Ok(svc.RegisterExistingProjectFile(projectId, req.FilePath, req.DisplayName));
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});
api.MapPut("/files/external", (SaveExternalSqlFileRequest req, ProjectService svc) =>
{
    try
    {
        var key = svc.SaveExternalSqlFile(req.FilePath, req.Content, req.ProjectId);
        return Results.Ok(new { historyKey = key });
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

// File History (Right-click -> History -> Diff -> Revert -> Checkpoints -> Prune)
api.MapPost("/projects/{projectId}/files/{fileId}/autosave", (
    string projectId, string fileId, AutosaveSnapshotRequest req, AppDatabase db, BackupService backups) =>
{
    var result = db.RecordAutosaveSnapshot(projectId, fileId, req.Content, req.MinIntervalSeconds);
    backups.MirrorDraft(projectId, fileId, req.Content);
    return Results.Ok(result);
});
api.MapPost("/projects/{projectId}/drafts/{fileId}/revert/{historyId:long}", (
    string projectId, string fileId, long historyId, RevertSqlFileRequest? req, AppDatabase db, BackupService backups) =>
{
    try
    {
        var result = db.RevertDraftSnapshot(projectId, fileId, historyId, req?.CurrentBufferContent);
        backups.MirrorDraft(projectId, fileId, result.Content);
        return Results.Ok(result);
    }
    catch (KeyNotFoundException ex) { return Results.NotFound(new { error = ex.Message }); }
    catch (InvalidOperationException ex) { return Results.BadRequest(new { error = ex.Message }); }
});
api.MapGet("/projects/{projectId}/files/{fileId}/history", (string projectId, string fileId, AppDatabase db)
    => Results.Ok(db.ListFileHistory(projectId, fileId)));
api.MapGet("/history/{historyId:long}", (long historyId, AppDatabase db) =>
{
    var detail = db.GetFileHistoryDetail(historyId);
    return detail is null ? Results.NotFound() : Results.Ok(detail);
});
api.MapPost("/projects/{projectId}/files/{fileId}/checkpoints", (string projectId, string fileId, CreateCheckpointRequest req, AppDatabase db) =>
{
    var label = string.IsNullOrWhiteSpace(req.Label) ? "Manual checkpoint" : req.Label.Trim();
    var item = db.RecordFileSnapshot(projectId, fileId, req.Content, "checkpoint", label);
    return Results.Ok(item);
});
api.MapDelete("/projects/{projectId}/files/{fileId}/history/prune", (string projectId, string fileId, int? keep, AppDatabase db)
    => Results.Ok(db.PruneFileHistory(projectId, fileId, keep ?? 50)));
api.MapPost("/projects/{projectId}/files/{fileId}/revert/{historyId:long}", (string projectId, string fileId, long historyId, RevertSqlFileRequest? req, ProjectService svc)
    => Results.Ok(svc.RevertSqlFile(projectId, fileId, historyId, req?.CurrentBufferContent)));

// Connections, SSH Profiles, Multi-DB Listing & Schema
api.MapPost("/projects/{projectId}/connections", async (
    string projectId, UpsertConnectionRequest req, ProjectService svc, DatabaseSessionManager sessions) =>
{
    var connection = svc.UpsertConnection(projectId, req);
    if (connection.ReadOnly) await sessions.CloseConnectionSessionsAsync(projectId, connection.Id);
    return Results.Ok(connection);
});
api.MapPost("/projects/{projectId}/connections/{connectionId}/duplicate", (string projectId, string connectionId, ProjectService svc) =>
{
    try
    {
        return Results.Ok(svc.DuplicateConnection(projectId, connectionId));
    }
    catch (KeyNotFoundException ex)
    {
        return Results.NotFound(new { error = ex.Message });
    }
});
api.MapDelete("/projects/{projectId}/connections/{connectionId}", (string projectId, string connectionId, ProjectService svc) =>
{
    svc.DeleteConnection(projectId, connectionId);
    return Results.NoContent();
});
api.MapPost("/projects/{projectId}/ssh-profiles", (string projectId, UpsertSshProfileRequest req, ProjectService svc)
    => Results.Ok(svc.UpsertSshProfile(projectId, req)));
api.MapDelete("/projects/{projectId}/ssh-profiles/{sshProfileId}", (string projectId, string sshProfileId, ProjectService svc) =>
{
    try
    {
        svc.DeleteSshProfile(projectId, sshProfileId);
        return Results.NoContent();
    }
    catch (InvalidOperationException ex)
    {
        return Results.Conflict(new { error = ex.Message });
    }
});
api.MapPost("/projects/{projectId}/ssh-profiles/{sshProfileId}/test", (string projectId, string sshProfileId, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.TestSshProfileAsync(projectId, sshProfileId, ct));
api.MapPost("/projects/{projectId}/connections/test", (string projectId, UpsertConnectionRequest req, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.TestAdHocConnectionAsync(projectId, req, ct));
api.MapPost("/projects/{projectId}/connections/databases", (string projectId, UpsertConnectionRequest req, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.ListAdHocDatabasesAsync(projectId, req, ct));
api.MapPost("/projects/{projectId}/connections/{connectionId}/test", (string projectId, string connectionId, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.TestConnectionAsync(projectId, connectionId, ct));
api.MapGet("/projects/{projectId}/connections/{connectionId}/databases", (string projectId, string connectionId, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.ListDatabasesAsync(projectId, connectionId, ct));
api.MapGet("/projects/{projectId}/connections/{connectionId}/schema", (string projectId, string connectionId, bool? refresh, string? database, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.GetSchemaAsync(projectId, connectionId, refresh == true, ct, database));

var databaseActions = api.MapGroup("").AddEndpointFilter(async (context, next) =>
{
    try { return await next(context); }
    catch (TimeoutException ex)
    {
        EngineDiagnostics.Failure("Database action", ex);
        return Results.Json(new { error = ex.Message }, statusCode: StatusCodes.Status504GatewayTimeout);
    }
    catch (Exception ex) when (ex is not (AzureFirewallException or UnreadableCredentialException or OperationCanceledException or ReadOnlyConnectionException))
    {
        EngineDiagnostics.Failure("Database action", ex);
        return Results.BadRequest(new { error = ex.GetBaseException().Message });
    }
});
databaseActions.MapPost("/projects/{projectId}/connections/{connectionId}/ddl",
    async (string projectId, string connectionId, DatabaseObjectRequest req, DatabaseObjectService svc, CancellationToken ct) =>
        Results.Ok(new { sql = await svc.GetDdlAsync(projectId, connectionId, req, ct) }));
databaseActions.MapPost("/projects/{projectId}/connections/{connectionId}/object",
    async (string projectId, string connectionId, ChangeDatabaseObjectRequest req, DatabaseObjectService svc, CancellationToken ct) =>
    {
        await svc.ChangeAsync(projectId, connectionId, req, ct);
        return Results.NoContent();
    });
databaseActions.MapPost("/projects/{projectId}/connections/{connectionId}/transfer",
    async (string projectId, string connectionId, DatabaseTransferRequest req, DatabaseTransferService svc, CancellationToken ct) =>
    {
        await svc.TransferAsync(projectId, connectionId, req, ct);
        return Results.NoContent();
    });
databaseActions.MapPost("/azure/firewall", async (AddAzureFirewallRequest req, AzureFirewallService svc, CancellationToken ct) =>
{
    await svc.AddRuleAsync(req.Ticket, ct);
    return Results.NoContent();
});

databaseActions.MapPost("/projects/{projectId}/schema/compare",
    async (string projectId, SchemaCompareRequest request, SchemaCompareService svc, CancellationToken ct) =>
        Results.Ok(await svc.CompareAsync(projectId, request, ct)));
databaseActions.MapPost("/projects/{projectId}/data/compare",
    async (string projectId, DataCompareRequest request, DataCompareService svc, CancellationToken ct) =>
        Results.Ok(await svc.CompareAsync(projectId, request, ct)));
databaseActions.MapPost("/projects/{projectId}/connections/{connectionId}/csv/preview",
    async (string projectId, string connectionId, CsvImportRequest request, CsvImportService svc, CancellationToken ct) =>
        Results.Ok(await svc.PreviewAsync(projectId, connectionId, request, ct)));
databaseActions.MapPost("/projects/{projectId}/connections/{connectionId}/csv/import",
    async (string projectId, string connectionId, CsvImportRequest request, CsvImportService svc, CancellationToken ct) =>
        Results.Ok(new { importedRows = await svc.ImportAsync(projectId, connectionId, request, ct) }));

databaseActions.MapPost("/projects/{projectId}/connections/{connectionId}/explain",
    async (string projectId, string connectionId, QueryPlanRequest request, DatabaseInsightsService svc, CancellationToken ct) =>
        Results.Ok(await svc.ExplainAsync(projectId, connectionId, request, ct)));
databaseActions.MapGet("/projects/{projectId}/connections/{connectionId}/monitor",
    async (string projectId, string connectionId, string? database, DatabaseInsightsService svc, CancellationToken ct) =>
        Results.Ok(await svc.MonitorAsync(projectId, connectionId, database, ct)));

databaseActions.MapPost("/projects/{projectId}/connections/{connectionId}/test-data/preview",
    async (string projectId, string connectionId, SandboxDataRequest request, CsvImportService svc, CancellationToken ct) =>
        Results.Ok(await svc.PreviewSandboxAsync(projectId, connectionId, request, ct)));
databaseActions.MapPost("/projects/{projectId}/connections/{connectionId}/test-data/insert",
    async (string projectId, string connectionId, SandboxDataRequest request, CsvImportService svc, CancellationToken ct) =>
        Results.Ok(new { insertedRows = await svc.InsertSandboxAsync(projectId, connectionId, request, ct) }));

// Query Execution, Persistent Sessions, Cancellation & History
api.MapPost("/queries/execute", (ExecuteQueryRequest req, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.ExecuteAsync(req, ct));
api.MapPost("/queries/{queryId}/cancel", (string queryId, QueryExecutionService qsvc)
    => Results.Ok(new { cancelled = qsvc.CancelQuery(queryId) }));
api.MapGet("/sessions/{sessionId}", (string sessionId, QueryExecutionService qsvc) =>
{
    var status = qsvc.GetSessionStatus(sessionId);
    return status is null ? Results.NotFound() : Results.Ok(status);
});
api.MapPost("/sessions/{sessionId}/transaction", (string sessionId, SessionTransactionRequest req, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.ExecuteSessionTransactionAsync(sessionId, req, ct));
api.MapDelete("/sessions/{sessionId}", async (string sessionId, QueryExecutionService qsvc) =>
{
    var closed = await qsvc.CloseSessionAsync(sessionId);
    return Results.Ok(new { closed });
});
api.MapGet("/projects/{projectId}/query-runs", (string projectId, int? limit, AppDatabase db)
    => Results.Ok(db.ListQueryRuns(projectId, limit ?? 100)));

// Editable Results Grid (Preview & Apply)
api.MapPost("/grid/preview", (GridChangesetRequest req, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.ApplyGridChangesAsync(req, dryRun: true, ct));
api.MapPost("/grid/apply", (GridChangesetRequest req, QueryExecutionService qsvc, CancellationToken ct)
    => qsvc.ApplyGridChangesAsync(req, dryRun: false, ct));

// Database-Aware AI Assistant (Settings, Models, Streaming SSE, Approval Gate)
api.MapGet("/ai/settings", (AppDatabase db) => Results.Ok(db.GetAiSettingsWithKey().Public));
api.MapPut("/ai/settings", (UpdateAiSettingsRequest req, AppDatabase db) => Results.Ok(db.SaveAiSettings(req)));
api.MapPost("/ai/models", (AiModelsRequest req, AiAssistantService ai, CancellationToken ct)
    => ai.ListModelsAsync(req, ct));
api.MapPost("/ai/test", (AiTestRequest req, AiAssistantService ai, CancellationToken ct)
    => ai.TestConnectionAsync(req, ct));
api.MapPost("/ai/chat", (AiChatRequest req, AiAssistantService ai, CancellationToken ct)
    => ai.ChatAsync(req, ct));
api.MapPost("/ai/chat/stream", async (AiChatRequest req, HttpContext ctx, AiAssistantService ai, CancellationToken ct)
    => await ai.StreamChatAsync(req, ctx.Response, ct));
api.MapPost("/ai/approvals/{approvalId}", (string approvalId, AiApprovalDecisionRequest req, AiAssistantService ai, CancellationToken ct)
    => ai.ResolveSamplingApprovalAsync(approvalId, req.Approved, ct));

await app.StartAsync();
Log.Information("Engine ready");

var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()?.Addresses;
var boundUri = addresses?.Select(a => new Uri(a)).FirstOrDefault();
var boundPort = boundUri?.Port ?? listenPort;

// Sidecar readiness announcement consumed by Tauri Rust shell
Console.Out.WriteLine(JsonSerializer.Serialize(new { port = boundPort, ready = true }));
await Console.Out.FlushAsync();

// Monitor stdin EOF when spawned by Tauri so we exit cleanly if parent dies
if (!isDevMode && Console.IsInputRedirected)
{
    _ = Task.Run(async () =>
    {
        try
        {
            while (await Console.In.ReadLineAsync() is not null) { }
        }
        catch (Exception error) { EngineDiagnostics.Failure("Read desktop pipe", error); }
        await app.StopAsync();
    });
}

await app.WaitForShutdownAsync();
Log.Information("Engine stopped");
