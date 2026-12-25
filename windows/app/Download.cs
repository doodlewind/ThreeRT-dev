// A pinned file from the network, over connections that break. The bytes are kept as they came (still compressed) in a
// `.part` file beside a note of which copy they are of, so a dropped connection, a stall or a closed app goes on from
// where it stopped when the server answers byte ranges, and starts the file again when it does not.
using System.Collections.Concurrent;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json.Nodes;

namespace ThreeRT;

/// `client` must not decompress by itself: a range counts the bytes that travel.
public sealed class Downloader(HttpClient client)
{
    /// No byte for this long: the connection is taken as lost.
    public TimeSpan Stall { get; init; } = TimeSpan.FromSeconds(30);
    /// The wait before the first retry; it doubles up to 16 times this.
    public TimeSpan Pause { get; init; } = TimeSpan.FromMilliseconds(500);
    /// Failures in a row, none of which got further into the file, before giving up.
    public int Attempts { get; init; } = 5;

    static readonly ConcurrentDictionary<string, SemaphoreSlim> busy = new();

    /// Worth another try: the network or the server, not this PC's disk or a file that is not there.
    sealed class Lost(string text, Exception? inner = null) : Exception(text, inner);

    /// Which copy the kept bytes are of. Total: its length as sent, when the server named it.
    sealed record Copy(string? Tag, string Encoding, long? Total);

    /// Downloads `url` and hands the decoded file to `adopt`, which takes it when it is what was asked for (its digest)
    /// and answers whether it did; false when it did not. `part` is where the bytes gather, one path per digest.
    /// `progress` hears the bytes of this file that have travelled, which go back when the file starts again; `received`
    /// hears each arrival. `have` answers whether another download of the same file finished while this one waited.
    public async Task<bool> Fetch(Uri url, string part, Func<string, bool> adopt, CancellationToken cancel,
        Action<long>? progress = null, Action<int>? received = null, Func<bool>? have = null)
    {
        var gate = busy.GetOrAdd(part, _ => new SemaphoreSlim(1));
        await gate.WaitAsync(cancel);
        try
        {
            if (have?.Invoke() == true) return true;
            var resumed = Kept(part) > 0;
            await Complete(url, part, cancel, progress, received);
            if (Finish(part, adopt)) return true;
            // Bytes from an earlier run may be of another copy than the rest. A file from one run is what the server has.
            if (!resumed) return false;
            progress?.Invoke(0);
            await Complete(url, part, cancel, progress, received);
            return Finish(part, adopt);
        }
        finally { gate.Release(); }
    }

    async Task Complete(Uri url, string part, CancellationToken cancel, Action<long>? progress, Action<int>? received)
    {
        long furthest = Kept(part);
        for (var failures = 0; ;)
        {
            try
            {
                await Continue(url, part, cancel, progress, received);
                return;
            }
            catch (Lost e)
            {
                var now = Kept(part);
                // A server without ranges starts over each time: only new ground counts, so this ends.
                failures = now > furthest ? 1 : failures + 1;
                furthest = Math.Max(furthest, now);
                if (failures >= Attempts) throw new Failure($"{Name(url)}: {e.Message}");
                await Task.Delay(Pause * Math.Min(16, 1 << (failures - 1)), cancel);
            }
        }
    }

    /// One request: the rest of the file, or all of it.
    async Task Continue(Uri url, string part, CancellationToken cancel, Action<long>? progress, Action<int>? received)
    {
        var copy = Read(part);
        var offset = copy == null ? 0 : Kept(part);
        if (copy != null && offset > 0 && copy.Total == offset) return;
        if (copy?.Tag == null) offset = 0;

        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, deflate, br");
        if (offset > 0)
        {
            request.Headers.Range = new RangeHeaderValue(offset, null);
            request.Headers.TryAddWithoutValidation("If-Range", copy!.Tag);
        }
        using var watch = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        using var response = await Network(() =>
        {
            watch.CancelAfter(Stall);
            return client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, watch.Token);
        }, cancel);
        var code = (int)response.StatusCode;
        var encoding = string.Join(",", response.Content.Headers.ContentEncoding).ToLowerInvariant();
        var range = response.Content.Headers.ContentRange;
        if (response.StatusCode == HttpStatusCode.PartialContent)
        {
            if (offset == 0 || range?.From != offset || encoding != copy!.Encoding || copy.Total is { } t && range.Length is { } l && t != l)
            {
                Forget(part);
                throw new Lost("the server sent another part than the one asked for");
            }
        }
        else if (response.StatusCode == HttpStatusCode.RequestedRangeNotSatisfiable)
        {
            Forget(part);
            throw new Lost("the server's file has changed");
        }
        else if (response.StatusCode == HttpStatusCode.OK)
        {
            offset = 0;
            Forget(part);
            // Only a strong tag names these very bytes, and without one there is nothing to go on from.
            var tag = response.Headers.ETag is { IsWeak: false } e ? e.Tag : null;
            Write(part, new Copy(tag, encoding, response.Content.Headers.ContentLength));
        }
        else if (code is 408 or 429 or >= 500) throw new Lost($"HTTP {code}");
        else throw new Failure($"HTTP {code} for {Name(url)}");

        progress?.Invoke(offset);
        using var from = await Network(() => response.Content.ReadAsStreamAsync(watch.Token), cancel);
        using var to = new FileStream(part, FileMode.Append, FileAccess.Write, FileShare.Read);
        var buffer = new byte[1 << 16];
        while (true)
        {
            var n = await Network(() =>
            {
                watch.CancelAfter(Stall);
                return from.ReadAsync(buffer, watch.Token).AsTask();
            }, cancel);
            if (n == 0) break;
            await to.WriteAsync(buffer.AsMemory(0, n), cancel);
            offset += n;
            received?.Invoke(n);
            progress?.Invoke(offset);
        }
        if (Read(part)?.Total is { } total && total != offset) throw new Lost("the connection closed early");
    }

    /// Runs one network step. Its failures are worth a retry, except `cancel`'s.
    static async Task<T> Network<T>(Func<Task<T>> step, CancellationToken cancel)
    {
        try { return await step(); }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { throw; }
        catch (OperationCanceledException e) { throw new Lost("the connection stalled", e); }
        catch (Exception e) when (e is HttpRequestException or IOException) { throw new Lost(e.Message, e); }
    }

    /// Decodes the finished file and offers it. The kept bytes go either way.
    static bool Finish(string part, Func<string, bool> adopt)
    {
        var encoding = Read(part)?.Encoding ?? "";
        var file = part;
        try
        {
            if (encoding is not ("" or "identity"))
            {
                file = part + ".out";
                using var from = File.OpenRead(part);
                using Stream decoded = encoding switch
                {
                    "br" => new BrotliStream(from, CompressionMode.Decompress),
                    "gzip" => new GZipStream(from, CompressionMode.Decompress),
                    "deflate" => new ZLibStream(from, CompressionMode.Decompress),
                    _ => throw new Failure($"Unsupported content encoding {encoding}"),
                };
                using var to = File.Create(file);
                try { decoded.CopyTo(to); }
                catch (Exception e) when (e is InvalidDataException or InvalidOperationException) { return false; }
            }
            return adopt(file);
        }
        finally
        {
            Forget(part);
            Delete(part + ".out");
        }
    }

    static string Name(Uri url) => Path.GetFileName(url.AbsolutePath);
    static string Note(string part) => part + ".json";
    static long Kept(string part) => Read(part) != null && File.Exists(part) ? new FileInfo(part).Length : 0;

    static Copy? Read(string part)
    {
        try
        {
            if (JsonNode.Parse(File.ReadAllText(Note(part))) is not JsonObject o) return null;
            return new Copy(o["tag"]?.GetValue<string>(), o["encoding"]!.GetValue<string>(), o["total"]?.GetValue<long>());
        }
        catch { return null; }
    }

    static void Write(string part, Copy copy) => File.WriteAllText(Note(part),
        new JsonObject { ["tag"] = copy.Tag, ["encoding"] = copy.Encoding, ["total"] = copy.Total }.ToJsonString());

    static void Forget(string part)
    {
        // The note first: bytes without one are never gone on from.
        Delete(Note(part));
        Delete(part);
    }
    static void Delete(string file) { try { File.Delete(file); } catch { } }

    /// Removes what downloads nobody came back to left in `folder`.
    public static void Prune(string folder, DateTime before)
    {
        try
        {
            foreach (var part in Directory.EnumerateFiles(folder, "*.part").ToList())
                if (File.GetLastWriteTimeUtc(part) < before && !(busy.TryGetValue(part, out var gate) && gate.CurrentCount == 0)) Forget(part);
        }
        catch { }
    }
}
