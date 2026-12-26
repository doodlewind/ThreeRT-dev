// Draws the panel's letters (Geist Mono, OFL) into coverage maps of 4 bits a pixel: src/font.bin and the table in src/font.rs.
//   swift runtime/crates/stats/tools/font.swift macos/ThreeRT/Resources/fonts/GeistMono-Regular.ttf runtime/crates/stats/src
import AppKit
import CoreText

let args = CommandLine.arguments
guard let provider = CGDataProvider(url: URL(fileURLWithPath: args[1]) as CFURL), let cg = CGFont(provider) else { fatalError("no font") }
let all = String((32...126).map { Character(UnicodeScalar($0)!) }) + "·×→—°"
let digits = "0123456789.—"
var bytes = Data(), table = ""
// Widths that are whole pixels, so that nothing is ever placed between two.
for (name, width, set) in [("text", 7, all), ("text", 11, all), ("text", 14, all), ("figure", 16, digits), ("figure", 24, digits), ("figure", 32, digits)] {
    var font = CTFontCreateWithGraphicsFont(cg, 1000, nil, nil)
    var glyph = CTFontGetGlyphWithName(font, "zero" as CFString), advance = CGSize.zero
    CTFontGetAdvancesForGlyphs(font, .horizontal, &glyph, &advance, 1)
    let size = CGFloat(width) * 1000 / advance.width
    font = CTFontCreateWithGraphicsFont(cg, size, nil, nil)
    let ascent = Int((size * 0.80).rounded(.up)), height = ascent + Int((size * 0.24).rounded(.up))
    table += "    Face { width: \(width), height: \(height), ascent: \(ascent), offset: \(bytes.count), set: \(name == "text" ? "TEXT" : "FIGURES") },\n"
    for c in set {
        var units = Array(String(c).utf16), g: CGGlyph = 0
        guard CTFontGetGlyphsForCharacters(font, &units, &g, 1) else { fatalError("no glyph for \(c)") }
        var gray = [UInt8](repeating: 0, count: width * height)
        let context = CGContext(data: &gray, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)!
        context.setFillColor(gray: 1, alpha: 1)
        context.setShouldSmoothFonts(false)
        var at = CGPoint(x: 0, y: height - ascent)
        CTFontDrawGlyphs(font, &g, &at, 1, context)
        // Two pixels a byte, rows without a gap.
        for i in stride(from: 0, to: gray.count, by: 2) {
            let a = (Int(gray[i]) * 15 + 127) / 255, b = i + 1 < gray.count ? (Int(gray[i + 1]) * 15 + 127) / 255 : 0
            bytes.append(UInt8(a << 4 | b))
        }
    }
}
let out = URL(fileURLWithPath: args[2])
try! bytes.write(to: out.appendingPathComponent("font.bin"))
print(table, bytes.count)
