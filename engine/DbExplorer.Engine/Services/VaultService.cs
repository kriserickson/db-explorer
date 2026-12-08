using System.Security.Cryptography;
using System.Text;

namespace DbExplorer.Engine.Services;

public sealed class VaultService
{
    private readonly byte[] _masterKey;

    public VaultService(string? base64MasterKey)
    {
        if (!string.IsNullOrWhiteSpace(base64MasterKey))
        {
            var decoded = Convert.FromBase64String(base64MasterKey);
            if (decoded.Length != 32)
            {
                throw new ArgumentException("Vault master key must be 32 bytes (256-bit).");
            }

            _masterKey = decoded;
        }
        else
        {
            // Dev-only fallback when running the engine directly without Tauri keychain
            _masterKey = SHA256.HashData(Encoding.UTF8.GetBytes($"db-explorer-dev-key:{Environment.MachineName}:{Environment.UserName}"));
        }
    }

    public (byte[] Nonce, byte[] Ciphertext) Encrypt(string plaintext)
    {
        var nonce = RandomNumberGenerator.GetBytes(12);
        var plainBytes = Encoding.UTF8.GetBytes(plaintext);
        var cipher = new byte[plainBytes.Length];
        var tag = new byte[16];

        using var aes = new AesGcm(_masterKey, 16);
        aes.Encrypt(nonce, plainBytes, cipher, tag);

        var combined = new byte[cipher.Length + tag.Length];
        Buffer.BlockCopy(cipher, 0, combined, 0, cipher.Length);
        Buffer.BlockCopy(tag, 0, combined, cipher.Length, tag.Length);
        return (nonce, combined);
    }

    public string Decrypt(byte[] nonce, byte[] combinedCipherAndTag)
    {
        if (combinedCipherAndTag.Length < 16)
        {
            throw new CryptographicException("Invalid ciphertext payload.");
        }

        var cipherLen = combinedCipherAndTag.Length - 16;
        var cipher = combinedCipherAndTag.AsSpan(0, cipherLen);
        var tag = combinedCipherAndTag.AsSpan(cipherLen, 16);
        var plain = new byte[cipherLen];

        using var aes = new AesGcm(_masterKey, 16);
        aes.Decrypt(nonce, cipher, tag, plain);
        return Encoding.UTF8.GetString(plain);
    }
}
