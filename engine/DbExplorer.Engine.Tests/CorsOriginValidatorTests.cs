using DbExplorer.Engine.Services;

namespace DbExplorer.Engine.Tests;

public sealed class CorsOriginValidatorTests
{
    [Theory]
    [InlineData("http://tauri.localhost")]
    [InlineData("https://tauri.localhost")]
    [InlineData("tauri://localhost")]
    [InlineData("http://localhost:5173")]
    [InlineData("http://localhost")]
    [InlineData("http://127.0.0.1:5173")]
    [InlineData("http://127.0.0.1")]
    public void IsAllowed_AcceptsTauriAndLoopbackOrigins(string origin)
    {
        Assert.True(CorsOriginValidator.IsAllowed(origin));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("not-a-url")]
    [InlineData("http://tauri.localhost.evil.com")]
    [InlineData("https://tauri.localhost.evil.com")]
    [InlineData("http://localhost.evil.com:5173")]
    [InlineData("https://example.com")]
    [InlineData("tauri://evil.com")]
    [InlineData("http://user@tauri.localhost")]
    public void IsAllowed_RejectsUntrustedOrMalformedOrigins(string? origin)
    {
        Assert.False(CorsOriginValidator.IsAllowed(origin));
    }
}
