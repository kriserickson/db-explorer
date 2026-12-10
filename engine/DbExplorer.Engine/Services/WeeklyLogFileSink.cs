using System.Globalization;
using Serilog;
using Serilog.Core;
using Serilog.Events;

namespace DbExplorer.Engine.Services;

internal sealed class WeeklyLogFileSink(string directory, long fileSizeLimitBytes = 100_000_000) : ILogEventSink, IDisposable
{
    private const string FilePrefix = "db-explorer-";
    private const int RetainedWeeks = 7;
    private readonly object _gate = new();
    private DateOnly _week;
    private Logger? _logger;
    private bool _disposed;

    public void Emit(LogEvent logEvent)
    {
        var date = DateOnly.FromDateTime(logEvent.Timestamp.UtcDateTime);
        var week = date.AddDays(-((int)date.DayOfWeek + 6) % 7);
        lock (_gate)
        {
            if (_disposed) return;
            if (_logger is null || week > _week)
            {
                _logger?.Dispose();
                var dateStamp = week.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                _logger = new LoggerConfiguration()
                    .MinimumLevel.Verbose()
                    .WriteTo.File(Path.Combine(directory, $"{FilePrefix}{dateStamp}.log"),
                        rollOnFileSizeLimit: true, fileSizeLimitBytes: fileSizeLimitBytes,
                        retainedFileCountLimit: 7, shared: true,
                        outputTemplate: "{Timestamp:O} [{Level:u3}] {Message:lj} {Properties:j}{NewLine}")
                    .CreateLogger();
                _week = week;
                RemoveExpiredWeeks(week.AddDays(-7 * (RetainedWeeks - 1)));
            }

            _logger.Write(logEvent);
        }
    }

    private void RemoveExpiredWeeks(DateOnly earliestWeek)
    {
        if (!Directory.Exists(directory)) return;
        try
        {
            foreach (var path in Directory.EnumerateFiles(directory, $"{FilePrefix}*.log"))
            {
                var name = Path.GetFileNameWithoutExtension(path).AsSpan(FilePrefix.Length);
                if (name.Length < 10 || (name.Length > 10 &&
                    (name[10] != '_' || name.Length == 11 || !IsDigits(name[11..])))) continue;
                if (DateOnly.TryParseExact(name[..10], "yyyy-MM-dd", CultureInfo.InvariantCulture,
                    DateTimeStyles.None, out var week) && week < earliestWeek)
                {
                    try { File.Delete(path); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static bool IsDigits(ReadOnlySpan<char> text)
    {
        foreach (var ch in text)
            if (!char.IsAsciiDigit(ch)) return false;
        return true;
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            _logger?.Dispose();
            _logger = null;
        }
    }
}
