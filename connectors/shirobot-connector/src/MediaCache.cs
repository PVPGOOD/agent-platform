using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AgentPlatform.ShirobotConnector;

public sealed record CachedMedia(
    string MediaId,
    string Kind,
    string FileName,
    string MimeType,
    long Size,
    string LocalPath,
    DateTimeOffset CreatedAt);

public sealed partial class MediaCache : IDisposable
{
    private readonly object _gate = new();
    private readonly string _directory;
    private readonly string _indexPath;
    private readonly HttpClient _http;
    private readonly Dictionary<string, CachedMedia> _entries = new(StringComparer.Ordinal);

    [GeneratedRegex("^[a-f0-9]{16,40}$")]
    private static partial Regex ValidIdRegex();

    public MediaCache(string directory)
    {
        _directory = directory;
        Directory.CreateDirectory(_directory);
        _indexPath = Path.Combine(_directory, "index.json");
        _http = new HttpClient { Timeout = TimeSpan.FromSeconds(25) };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("agent-platform-shirobot-connector/0.1");
        LoadIndex();
    }

    public CachedMedia? TryGet(string mediaId)
    {
        if (!ValidIdRegex().IsMatch(mediaId)) return null;
        lock (_gate)
        {
            if (!_entries.TryGetValue(mediaId, out var entry)) return null;
            return File.Exists(entry.LocalPath) ? entry : null;
        }
    }

    public async Task<CachedMedia?> DownloadAsync(
        string kind,
        string sourceUri,
        string? suggestedFileName,
        int maxMegabytes,
        int retentionHours,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(sourceUri)) return null;
        var maxBytes = Math.Clamp(maxMegabytes, 1, 100) * 1024L * 1024L;
        var mediaId = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(12));

        if (Uri.TryCreate(sourceUri, UriKind.Absolute, out var parsedUri) && parsedUri.IsFile)
        {
            return await CopyLocalFileAsync(mediaId, kind, parsedUri.LocalPath, suggestedFileName, maxBytes, retentionHours, ct);
        }

        if (!Uri.TryCreate(sourceUri, UriKind.Absolute, out var httpUri) ||
            (httpUri.Scheme != Uri.UriSchemeHttp && httpUri.Scheme != Uri.UriSchemeHttps))
        {
            return null;
        }

        using var response = await _http.GetAsync(httpUri, HttpCompletionOption.ResponseHeadersRead, ct);
        if (!response.IsSuccessStatusCode) return null;

        if (response.Content.Headers.ContentLength is { } expected && expected > maxBytes)
        {
            return null;
        }

        var mimeType = response.Content.Headers.ContentType?.MediaType ?? GuessMimeByKind(kind);
        var headerName = response.Content.Headers.ContentDisposition?.FileNameStar
            ?? response.Content.Headers.ContentDisposition?.FileName?.Trim('"');
        var fileName = SanitizeFileName(
            suggestedFileName ?? headerName ?? Path.GetFileName(httpUri.AbsolutePath),
            kind,
            mimeType);
        var ext = Path.GetExtension(fileName);
        if (string.IsNullOrEmpty(ext)) ext = ExtensionFromMime(mimeType, kind);
        var localPath = Path.Combine(_directory, $"{mediaId}{ext}");

        long total = 0;
        try
        {
            await using var remoteStream = await response.Content.ReadAsStreamAsync(ct);
            await using var fileStream = File.Create(localPath);
            var buffer = new byte[16 * 1024];
            while (true)
            {
                var read = await remoteStream.ReadAsync(buffer, ct);
                if (read == 0) break;
                total += read;
                if (total > maxBytes)
                {
                    fileStream.Close();
                    TryDelete(localPath);
                    return null;
                }
                await fileStream.WriteAsync(buffer.AsMemory(0, read), ct);
            }
        }
        catch
        {
            TryDelete(localPath);
            throw;
        }

        var entry = new CachedMedia(mediaId, kind, fileName, mimeType, total, localPath, DateTimeOffset.UtcNow);
        Record(entry, retentionHours);
        return entry;
    }

    public async Task<CachedMedia?> SaveStreamAsync(
        Stream sourceStream,
        string kind,
        string? suggestedFileName,
        string? rawMimeType,
        int maxMegabytes,
        int retentionHours,
        CancellationToken ct)
    {
        var maxBytes = Math.Clamp(maxMegabytes, 1, 100) * 1024L * 1024L;
        var mediaId = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(12));
        var normalizedKind = kind is "image" or "audio" or "video" or "file" ? kind : "file";
        var mimeType = string.IsNullOrWhiteSpace(rawMimeType)
            ? GuessMimeByKind(normalizedKind)
            : rawMimeType.Split(';', 2)[0].Trim();
        var fileName = SanitizeFileName(suggestedFileName, normalizedKind, mimeType);
        var ext = Path.GetExtension(fileName);
        if (string.IsNullOrEmpty(ext)) ext = ExtensionFromMime(mimeType, normalizedKind);
        var localPath = Path.Combine(_directory, $"{mediaId}{ext}");

        long total = 0;
        try
        {
            await using var fileStream = File.Create(localPath);
            var buffer = new byte[16 * 1024];
            while (true)
            {
                var read = await sourceStream.ReadAsync(buffer, ct);
                if (read == 0) break;
                total += read;
                if (total > maxBytes)
                {
                    fileStream.Close();
                    TryDelete(localPath);
                    return null;
                }
                await fileStream.WriteAsync(buffer.AsMemory(0, read), ct);
            }
        }
        catch
        {
            TryDelete(localPath);
            throw;
        }

        var entry = new CachedMedia(mediaId, normalizedKind, fileName, mimeType, total, localPath, DateTimeOffset.UtcNow);
        Record(entry, retentionHours);
        return entry;
    }

    private async Task<CachedMedia?> CopyLocalFileAsync(
        string mediaId,
        string kind,
        string sourcePath,
        string? suggestedFileName,
        long maxBytes,
        int retentionHours,
        CancellationToken ct)
    {
        if (!File.Exists(sourcePath)) return null;
        var info = new FileInfo(sourcePath);
        if (info.Length > maxBytes) return null;

        var ext = Path.GetExtension(suggestedFileName ?? sourcePath);
        var mimeType = GuessMimeByExtension(ext, kind);
        var fileName = SanitizeFileName(suggestedFileName ?? Path.GetFileName(sourcePath), kind, mimeType);
        if (string.IsNullOrEmpty(ext)) ext = ExtensionFromMime(mimeType, kind);
        var localPath = Path.Combine(_directory, $"{mediaId}{ext}");

        await using var src = File.OpenRead(sourcePath);
        await using var dst = File.Create(localPath);
        await src.CopyToAsync(dst, ct);

        var entry = new CachedMedia(mediaId, kind, fileName, mimeType, info.Length, localPath, DateTimeOffset.UtcNow);
        Record(entry, retentionHours);
        return entry;
    }

    private void Record(CachedMedia entry, int retentionHours)
    {
        lock (_gate)
        {
            _entries[entry.MediaId] = entry;
            PruneLocked(TimeSpan.FromHours(Math.Clamp(retentionHours, 1, 720)));
            SaveIndexLocked();
        }
    }

    private void PruneLocked(TimeSpan retention)
    {
        var cutoff = DateTimeOffset.UtcNow - retention;
        var expired = _entries.Values
            .Where(item => item.CreatedAt < cutoff || !File.Exists(item.LocalPath))
            .Select(item => item.MediaId)
            .ToArray();
        foreach (var id in expired)
        {
            if (_entries.Remove(id, out var item))
            {
                TryDelete(item.LocalPath);
            }
        }
    }

    private void LoadIndex()
    {
        lock (_gate)
        {
            if (!File.Exists(_indexPath)) return;
            try
            {
                var items = JsonSerializer.Deserialize<List<CachedMedia>>(
                    File.ReadAllText(_indexPath),
                    ProtocolJson.Options);
                if (items is null) return;
                foreach (var item in items)
                {
                    if (ValidIdRegex().IsMatch(item.MediaId) && File.Exists(item.LocalPath))
                    {
                        _entries[item.MediaId] = item;
                    }
                }
            }
            catch
            {
                // Ignore corrupted index.
            }
        }
    }

    private void SaveIndexLocked()
    {
        var tmp = _indexPath + ".tmp";
        File.WriteAllText(tmp, ProtocolJson.Serialize(_entries.Values.ToArray()));
        File.Move(tmp, _indexPath, overwrite: true);
    }

    private static string SanitizeFileName(string? raw, string kind, string mimeType)
    {
        var name = string.IsNullOrWhiteSpace(raw) ? "" : Path.GetFileName(raw.Trim());
        foreach (var invalid in Path.GetInvalidFileNameChars())
        {
            name = name.Replace(invalid, '_');
        }
        if (string.IsNullOrWhiteSpace(name) || name is "." or "..")
        {
            return $"{kind}{ExtensionFromMime(mimeType, kind)}";
        }
        if (string.IsNullOrEmpty(Path.GetExtension(name)))
        {
            name += ExtensionFromMime(mimeType, kind);
        }
        return name.Length > 120 ? name[^120..] : name;
    }

    private static string GuessMimeByKind(string kind) => kind switch
    {
        "image" => "image/png",
        "audio" => "audio/mpeg",
        "video" => "video/mp4",
        _ => "application/octet-stream",
    };

    private static string GuessMimeByExtension(string? ext, string kind) =>
        (ext ?? "").ToLowerInvariant() switch
        {
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".gif" => "image/gif",
            ".webp" => "image/webp",
            ".mp3" => "audio/mpeg",
            ".wav" => "audio/wav",
            ".ogg" => "audio/ogg",
            ".amr" => "audio/amr",
            ".silk" => "audio/silk",
            ".mp4" => "video/mp4",
            ".pdf" => "application/pdf",
            ".txt" => "text/plain",
            ".md" or ".markdown" => "text/markdown",
            ".json" => "application/json",
            ".yaml" or ".yml" => "application/yaml",
            ".csv" => "text/csv",
            ".zip" => "application/zip",
            _ => GuessMimeByKind(kind),
        };

    private static string ExtensionFromMime(string mime, string kind) =>
        mime.ToLowerInvariant() switch
        {
            "image/jpeg" => ".jpg",
            "image/png" => ".png",
            "image/gif" => ".gif",
            "image/webp" => ".webp",
            "audio/mpeg" => ".mp3",
            "audio/wav" => ".wav",
            "audio/ogg" => ".ogg",
            "audio/amr" => ".amr",
            "video/mp4" => ".mp4",
            "application/pdf" => ".pdf",
            "text/plain" => ".txt",
            "text/markdown" => ".md",
            "application/json" => ".json",
            "text/csv" => ".csv",
            "application/zip" => ".zip",
            _ => kind switch
            {
                "image" => ".png",
                "audio" => ".audio",
                "video" => ".mp4",
                _ => ".bin",
            },
        };

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            // Ignore cleanup failure.
        }
    }

    public void Dispose() => _http.Dispose();
}
