using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using ThreeRT;

// Downloads (Download.cs) from a real server on this machine that cuts, stalls and changes its answers.
static class DownloadTest
{
    static void Expect(bool ok, string what) { if (!ok) throw new Exception("Downloads: " + what); }

    /// One answer per connection: `Cut` bytes of the body are sent, then the connection closes (or hangs).
    sealed class Server : IDisposable
    {
        readonly TcpListener listener = new(IPAddress.Loopback, 0);
        public byte[] Body = [];
        public string Tag = "\"1\"", Encoding = "br";
        public bool Ranges = true, Hang;
        public int Status = 0;
        public Func<int, int> Cut = _ => int.MaxValue;
        public readonly List<(long From, string? IfRange)> Asked = [];
        public Uri Url => new($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/scene/block.bin");

        public Server()
        {
            listener.Start();
            _ = Task.Run(async () => { while (true) { var c = await listener.AcceptTcpClientAsync(); _ = Task.Run(() => Answer(c)); } });
        }

        async Task Answer(TcpClient c)
        {
            using (c)
            {
                try
                {
                    using var s = c.GetStream();
                    using var r = new StreamReader(s, System.Text.Encoding.ASCII, leaveOpen: true);
                    long from = 0; string? validator = null;
                    while (await r.ReadLineAsync() is { Length: > 0 } line)
                    {
                        if (line.StartsWith("Range: bytes=")) from = long.Parse(line[13..].TrimEnd('-'));
                        if (line.StartsWith("If-Range: ")) validator = line[10..];
                    }
                    int k;
                    lock (Asked) { Asked.Add((from, validator)); k = Asked.Count - 1; }
                    if (!Ranges || validator != Tag) from = 0;
                    var status = Status != 0 ? $"{Status} No" : from > 0 ? "206 Partial Content" : "200 OK";
                    var rest = Status != 0 ? [] : Body[(int)from..];
                    var head = $"HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {rest.Length}\r\nETag: {Tag}\r\n"
                        + (Encoding != "" ? $"Content-Encoding: {Encoding}\r\n" : "")
                        + (from > 0 ? $"Content-Range: bytes {from}-{Body.Length - 1}/{Body.Length}\r\n" : "") + "\r\n";
                    await s.WriteAsync(System.Text.Encoding.ASCII.GetBytes(head));
                    var n = Math.Min(rest.Length, Cut(k));
                    await s.WriteAsync(rest.AsMemory(0, n));
                    await s.FlushAsync();
                    if (n < rest.Length && Hang) await Task.Delay(3000);
                }
                catch (IOException) { }
            }
        }
        public void Dispose() => listener.Stop();
    }

    public static async Task Run()
    {
        var folder = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        try
        {
            var plain = new byte[3_000_000];
            new Random(7).NextBytes(plain.AsSpan(0, 1_000_000));
            using var packed = new MemoryStream();
            using (var br = new BrotliStream(packed, CompressionLevel.Fastest, true)) br.Write(plain);
            var body = packed.ToArray();
            var sha = Convert.ToHexString(SHA256.HashData(plain));
            var client = new HttpClient(new SocketsHttpHandler { AutomaticDecompression = DecompressionMethods.None, UseProxy = false }) { Timeout = Timeout.InfiniteTimeSpan };
            Downloader Make(int attempts = 5) => new(client) { Stall = TimeSpan.FromMilliseconds(400), Pause = TimeSpan.FromMilliseconds(5), Attempts = attempts };
            var part = Path.Combine(folder, "x.part");
            var good = 0;
            bool Adopt(string file) { var ok = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(file))) == sha; if (ok) good++; return ok; }
            Task<bool> Get(Server s, Downloader? d = null, Action<long>? progress = null, Action<int>? received = null, CancellationToken cancel = default) =>
                (d ?? Make()).Fetch(s.Url, part, Adopt, cancel, progress, received);
            bool Clean() => Directory.GetFiles(folder).Length == 0;
            async Task<string?> Fails(Task t) { try { await t; return null; } catch (Failure e) { return e.Message; } }

            // Cut four times: every byte travels once.
            using (var s = new Server { Body = body, Cut = k => k < 4 ? 200_000 : int.MaxValue })
            {
                long at = 0, wire = 0;
                Expect(await Get(s, null, n => at = n, n => wire += n), "resumed");
                Expect(s.Asked.Count == 5 && s.Asked[4].From == 800_000 && s.Asked[4].IfRange == s.Tag, "from where it stopped");
                Expect(at == body.Length && wire == body.Length && Clean(), "nothing sent twice");
            }
            // The app closes in the middle; the next one goes on.
            using (var s = new Server { Body = body, Cut = k => k == 0 ? 300_000 : k == 1 ? 0 : int.MaxValue })
            {
                Expect(await Fails(Get(s, Make(1))) != null && new FileInfo(part).Length == 300_000, "kept");
                Expect(await Get(s) && s.Asked[^1].From == 300_000 && Clean(), "resumed across launches");
            }
            // A connection that goes quiet.
            using (var s = new Server { Body = body, Hang = true, Cut = k => k == 0 ? 100_000 : int.MaxValue })
                Expect(await Get(s) && s.Asked[1].From == 100_000, "stalled");
            // No ranges: from the start, and progress says so.
            using (var s = new Server { Body = body, Ranges = false, Cut = k => k == 0 ? 500_000 : int.MaxValue })
            {
                var back = false; long at = 0;
                Expect(await Get(s, null, n => { back |= n < at; at = n; }) && back && at == body.Length, "started again");
            }
            // ... and it ends when the server never gets further.
            using (var s = new Server { Body = body, Ranges = false, Cut = _ => 500_000 })
                Expect((await Fails(Get(s)))?.StartsWith("block.bin: ") == true && s.Asked.Count <= 6, "gives up");
            foreach (var f in Directory.GetFiles(folder)) File.Delete(f);
            // Replaced between two tries: the new copy, whole.
            using (var s = new Server { Body = body, Tag = "\"old\"", Cut = k => k == 0 ? 400_000 : int.MaxValue })
            {
                Expect(await Fails(Get(s, Make(1))) != null, "first copy cut");
                s.Tag = "\"new\"";
                Expect(await Get(s) && s.Asked[1].IfRange == "\"old\"" && Clean(), "replaced");
            }
            // Kept bytes that went bad: once more from the start, then right.
            using (var s = new Server { Body = body, Cut = k => k == 0 ? 400_000 : int.MaxValue })
            {
                Expect(await Fails(Get(s, Make(1))) != null, "cut");
                var bytes = File.ReadAllBytes(part); bytes[1000] ^= 255; File.WriteAllBytes(part, bytes);
                Expect(await Get(s) && s.Asked.Count == 3 && s.Asked[2].From == 0 && Clean(), "healed");
            }
            // A weak tag names no bytes: never gone on from.
            using (var s = new Server { Body = body, Tag = "W/\"1\"", Cut = k => k == 0 ? 400_000 : int.MaxValue })
                Expect(await Get(s) && s.Asked[1].From == 0, "weak tag");
            // The wrong file, a missing one, a busy server.
            using (var s = new Server { Body = plain[..1000], Encoding = "" })
                Expect(!await Get(s) && s.Asked.Count == 1 && Clean(), "wrong file");
            using (var s = new Server { Status = 404 })
                Expect(await Fails(Get(s)) == "HTTP 404 for block.bin" && s.Asked.Count == 1, "missing");
            using (var s = new Server { Status = 503 })
                Expect(await Fails(Get(s)) == "block.bin: HTTP 503" && s.Asked.Count == 5, "busy");
            // Stopping is not a failure to retry, and the bytes stay.
            using (var s = new Server { Body = body, Hang = true, Cut = _ => 100_000 })
            {
                using var stop = new CancellationTokenSource();
                try { await Get(s, null, n => { if (n >= 100_000) stop.Cancel(); }, null, stop.Token); Expect(false, "cancelled"); }
                catch (OperationCanceledException) { }
                Expect(s.Asked.Count == 1 && new FileInfo(part).Length == 100_000, "kept when cancelled");
                Downloader.Prune(folder, DateTime.UtcNow.AddDays(-1));
                Expect(!Clean(), "recent parts stay");
                Downloader.Prune(folder, DateTime.UtcNow.AddDays(1));
                Expect(Clean(), "old parts go");
            }
            // Two paths with the same content share one download.
            using (var s = new Server { Body = body })
            {
                good = 0;
                Task<bool> Twin() => Make().Fetch(s.Url, part, Adopt, default, have: () => good > 0);
                Expect((await Task.WhenAll(Twin(), Twin())).All(ok => ok) && s.Asked.Count == 1, "shared");
            }
            Console.WriteLine("Download tests passed");
        }
        finally { try { Directory.Delete(folder, true); } catch { } }
    }
}
