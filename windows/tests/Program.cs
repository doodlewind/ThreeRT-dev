using System.Text.Json.Nodes;
using ThreeRT;

static JsonObject? Input(string column)
{
    if (column == "-") return null;
    var o = new JsonObject();
    foreach (var entry in column.Split(' '))
    {
        var parts = entry.Split(':');
        o[parts[0]] = new JsonObject { ["needs"] = new JsonArray(parts[1].Split(',', StringSplitOptions.RemoveEmptyEntries).Select(id => (JsonNode)JsonValue.Create(id)!).ToArray()) };
    }
    return o;
}

static string Expected(Admission a) => a.Ok
    ? $"ok {a.Scheme}" + (a.Preferred ? "" : " fallback")
    : "no " + string.Join(" ", a.Misses.Select(m => $"{m.Scheme}:{string.Join(",", m.Missing)}"));

static void Check(bool ok, string what) { if (!ok) { Console.Error.WriteLine("admission: " + what); Environment.Exit(1); } }

var path = args.Length > 0 ? args[0] : "android/catalog/test/admission.tsv";
var n = 0;
foreach (var line in File.ReadAllLines(path))
{
    if (line.Length == 0 || line.StartsWith('#')) continue;
    var c = line.Split('\t');
    var caps = c[1] == "-" ? new HashSet<string>() : c[1].Split(',').ToHashSet();
    var got = Expected(InputModel.Admit(Input(c[0]), caps, c[2]));
    Check(got == c[3], $"{line} → {got}");
    n++;
}
Check(n >= 20, $"only {n} fixtures");
var desktop = JsonNode.Parse("""{"gamepad":{"needs":["input.buttons"]},"keyboard":{"needs":["input.text","input.pointer"]}}""");
var phone = InputModel.Admit(desktop, new HashSet<string> { "input.touch" }, "touch");
Check(phone.Badge == "Unavailable" && phone.Detail == "Not available on this device · Needs a controller or a keyboard and a mouse", phone.Detail);
var pad = InputModel.Admit(JsonNode.Parse("""{"gamepad":{"needs":["input.buttons"]}}"""), new HashSet<string> { "input.buttons", "input.pointer", "input.text" }, "keyboard");
Check(pad.Badge == "Controller only" && pad.Detail == "Plays with the controller · This title has no keyboard controls", pad.Detail);
Check(InputModel.Mode(new HashSet<string> { "input.pointer", "input.text", "input.buttons" }, "keyboard") == "keyboard", "a PC's mode");
Console.WriteLine($"admission: {n} fixtures pass");
PackageTest.Run();
await PublishedTest.Run();
ReportTest.Run();
await DownloadTest.Run();
