using DbExplorer.Engine.Services;
using Serilog;
using Serilog.Events;
using Serilog.Parsing;

namespace DbExplorer.Engine.Tests;

public sealed class WeeklyLogFileSinkTests
{
    [Fact]
    public void NewFileStartsAtTheSizeLimitAndOnMondayUtc()
    {
        var directory = Directory.CreateTempSubdirectory("dbexp-logs-");
        try
        {
            var sunday = new DateTimeOffset(2026, 12, 13, 23, 59, 0, TimeSpan.Zero);
            var monday = sunday.AddMinutes(1).ToOffset(TimeSpan.FromHours(-5));

            using (var logger = new LoggerConfiguration().WriteTo.Sink(
                new WeeklyLogFileSink(directory.FullName, fileSizeLimitBytes: 1000)).CreateLogger())
            {
                WriteEvent(logger, sunday, new string('x', 1500));
                WriteEvent(logger, sunday, "Rolled by size");
                WriteEvent(logger, monday, "Rolled by week");
            }

            Assert.Contains("Rolled by size", File.ReadAllText(Path.Combine(directory.FullName, "db-explorer-2026-12-07_001.log")));
            Assert.Contains("Rolled by week", File.ReadAllText(Path.Combine(directory.FullName, "db-explorer-2026-12-14.log")));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public void ExpiredCleanupContinuesPastLockedFilesAndDisposeIgnoresLateEvents()
    {
        var directory = Directory.CreateTempSubdirectory("dbexp-logs-lock-");
        try
        {
            var expiredFirst = Path.Combine(directory.FullName, "db-explorer-2026-01-05.log");
            var expiredSecond = Path.Combine(directory.FullName, "db-explorer-2026-01-12.log");
            File.WriteAllText(expiredFirst, "old 1");
            File.WriteAllText(expiredSecond, "old 2");

            var sink = new WeeklyLogFileSink(directory.FullName);
            using (var lockStream = new FileStream(expiredFirst, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                var current = new DateTimeOffset(2026, 12, 14, 12, 0, 0, TimeSpan.Zero);
                var template = new MessageTemplateParser().Parse("Current week");
                sink.Emit(new LogEvent(current, LogEventLevel.Information, null, template, []));
                sink.Dispose();
                // Late emit after Dispose must not throw.
                sink.Emit(new LogEvent(current, LogEventLevel.Information, null, template, []));
            }

            Assert.False(File.Exists(expiredSecond));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static void WriteEvent(ILogger logger, DateTimeOffset time, string message)
    {
        var template = new MessageTemplateParser().Parse(message);
        logger.Write(new LogEvent(time, LogEventLevel.Information, null, template, []));
    }
}
