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

    private static void WriteEvent(ILogger logger, DateTimeOffset time, string message)
    {
        var template = new MessageTemplateParser().Parse(message);
        logger.Write(new LogEvent(time, LogEventLevel.Information, null, template, []));
    }
}
