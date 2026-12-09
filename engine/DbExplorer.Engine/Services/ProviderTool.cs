
using System.ComponentModel;
using System.Diagnostics;

namespace DbExplorer.Engine.Services;

internal static class ProviderTool
{
    private static readonly string[] MacToolDirectories =
    [
        "/opt/homebrew/bin",
        "/opt/homebrew/opt/libpq/bin",
        "/usr/local/bin",
        "/usr/local/opt/libpq/bin",
        "/Library/Frameworks/Firebird.framework/Resources/bin"
    ];

    public static string? FindOnPath(string name, bool allowWindowsBatch = false)
    {
        var extensions = OperatingSystem.IsWindows()
            ? (allowWindowsBatch ? new[] { ".exe", ".cmd", ".bat" } : new[] { ".exe" })
            : new[] { "" };
        IEnumerable<string> directories = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator);
        if (OperatingSystem.IsMacOS()) directories = directories.Concat(MacToolDirectories);
        foreach (var directory in directories)
        {
            var path = directory.Trim().Trim('"');
            if (!Path.IsPathFullyQualified(path)) continue;
            foreach (var extension in extensions)
            {
                var file = Path.Combine(path, name + extension);
                if (!File.Exists(file)) continue;
                if (OperatingSystem.IsWindows() ||
                    (File.GetUnixFileMode(file) & (UnixFileMode.UserExecute | UnixFileMode.GroupExecute | UnixFileMode.OtherExecute)) != 0)
                    return file;
            }
        }
        return null;
    }

    public static async Task<string> RunAsync(ProcessStartInfo start, CancellationToken ct, string? inputFile = null)
    {
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardInput = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        await using var input = inputFile is null ? null : File.OpenRead(inputFile);
        using var process = new Process { StartInfo = start };
        try
        {
            process.Start();
        }
        catch (Win32Exception ex)
        {
            throw new InvalidOperationException($"Could not start {Path.GetFileName(start.FileName)}.", ex);
        }

        try
        {
            var output = process.StandardOutput.ReadToEndAsync(ct);
            var errors = process.StandardError.ReadToEndAsync(ct);
            Exception? inputFailure = null;
            using (process.StandardInput)
            {
                if (input is not null)
                {
                    try { await input.CopyToAsync(process.StandardInput.BaseStream, ct); }
                    catch (IOException ex) { inputFailure = ex; }
                }
            }
            await process.WaitForExitAsync(ct);
            var error = (await errors).Trim();
            var result = await output;
            if (process.ExitCode != 0)
            {
                if (error.Length > 2000) error = error[^2000..];
                throw new InvalidOperationException(error.Length == 0
                    ? $"{Path.GetFileName(start.FileName)} exited with code {process.ExitCode}."
                    : error);
            }
            if (inputFailure is not null) throw new IOException("Could not send the entire input file to the database tool.", inputFailure);
            return result;
        }
        finally
        {
            if (!process.HasExited)
            {
                try { process.Kill(entireProcessTree: true); }
                catch (InvalidOperationException) { }
            }
        }
    }
}