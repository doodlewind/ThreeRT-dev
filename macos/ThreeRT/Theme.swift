// The design language (the site's, threert.dev), native: ink surfaces and hairlines, bone for text and the one primary
// action, tungsten only where light is traced. One control rhythm (36, or 28 inset) with concentric corners
// (6 / 10 / 16). Geist and Geist Mono, the site's type. Shared by ThreeRT for macOS and for iPhone (iphone/).
import CoreText
import SwiftUI
#if os(macOS)
import AppKit
typealias PlatformImage = NSImage
extension Image { init(platform: PlatformImage) { self.init(nsImage: platform) } }
#else
import UIKit
typealias PlatformImage = UIImage
extension Image { init(platform: PlatformImage) { self.init(uiImage: platform) } }
#endif

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xff) / 255, green: Double((hex >> 8) & 0xff) / 255, blue: Double(hex & 0xff) / 255, opacity: alpha)
    }
}

enum Ink {
    static let bg = Color(hex: 0x060709)
    static let raisedTop = Color(hex: 0x111318)
    static let raised = Color(hex: 0x0b0c10)
    static let field = Color(hex: 0x0e1014)
    static let control = Color(hex: 0x1a1d23)
    static let bone = Color(hex: 0xece8e1)
    static let bone2 = Color(hex: 0xbdb8af)
    static let mute = Color(hex: 0x868b94)
    static let faint = Color(hex: 0x5d636d)
    static let hairline = Color(hex: 0xece8e1, alpha: 0.08)
    static let line = Color(hex: 0xece8e1, alpha: 0.12)
    static let lineStrong = Color(hex: 0xece8e1, alpha: 0.2)
    static let ember = Color(hex: 0xff6a13)
    static let tungsten = Color(hex: 0xffb454)
    static let filament = Color(hex: 0xffebc4)
    static let live = Color(hex: 0x5bd08a)
    static let liveText = Color(hex: 0x7fe0a6)
    static let warn = Color(hex: 0xf2b43c)
    static let warnText = Color(hex: 0xf2c45c)
    static let fault = Color(hex: 0xf0605a)
    static let faultText = Color(hex: 0xff8a84)
    static let ray = LinearGradient(colors: [ember, tungsten, filament], startPoint: .leading, endPoint: .trailing)
    static let raisedFill = LinearGradient(colors: [raisedTop, raised], startPoint: .top, endPoint: .bottom)
}

enum Radius {
    static let inset: CGFloat = 6
    static let control: CGFloat = 10
    static let card: CGFloat = 16
}

extension Font {
    /// Geist, as the site sets it: 400, and 600 for headings and labels.
    static func geist(_ size: CGFloat, bold: Bool = false) -> Font { .custom(bold ? "Geist-SemiBold" : "Geist-Regular", fixedSize: size) }
    static func mono(_ size: CGFloat) -> Font { .custom("GeistMono-Regular", fixedSize: size) }
    static let section = geist(20, bold: true)
    static let title = geist(14, bold: true)
    static let body = geist(14)
    static let caption = geist(12)
    static let label = geist(10, bold: true)
}

enum Fonts {
    /// Registers the faces the app carries (Contents/Resources/fonts) for this process.
    static func register() {
        guard let dir = Bundle.main.resourceURL?.appendingPathComponent("fonts"), let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        for f in files where f.pathExtension == "ttf" { CTFontManagerRegisterFontsForURL(f as CFURL, .process, nil) }
    }
}

// ---------------------------------------------------------------------------------------------- buttons

enum ButtonKind { case primary, secondary, ghost }

/// A button: 36 tall, or 28 (`inset`) inside another control.
struct InkButtonStyle: ButtonStyle {
    var kind: ButtonKind = .secondary
    var inset = false
    /// Takes the width it is given (its label centred) instead of its label's.
    var wide = false
    @State private var hover = false
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        let down = configuration.isPressed
        let fill: Color = switch kind {
        case .primary: down ? Color(hex: 0xd4cfc6) : hover ? .white : Ink.bone
        case .secondary: down ? Ink.raised : hover ? Ink.control : Ink.field
        case .ghost: down ? Ink.bone.opacity(0.1) : hover ? Ink.bone.opacity(0.06) : .clear
        }
        return configuration.label
            .font(.geist(inset ? 13 : 14, bold: kind == .primary))
            .lineLimit(1)
            .fixedSize(horizontal: !wide, vertical: false)
            .foregroundStyle(kind == .primary ? Color(hex: 0x08090b) : Ink.bone)
            .padding(.horizontal, inset ? 10 : 14)
            .frame(maxWidth: wide ? .infinity : nil)
            .frame(height: inset ? 28 : 36)
            .background(RoundedRectangle(cornerRadius: inset ? Radius.inset : Radius.control).fill(fill))
            .overlay(RoundedRectangle(cornerRadius: inset ? Radius.inset : Radius.control).strokeBorder(kind == .secondary ? (hover ? Ink.lineStrong : Ink.line) : .clear))
            .scaleEffect(down ? 0.97 : 1)
            .opacity(enabled ? 1 : 0.45)
            .animation(.easeOut(duration: 0.15), value: hover)
            .animation(.easeOut(duration: 0.1), value: down)
            .onHover { hover = $0 }
            .contentShape(Rectangle())
    }
}

/// A 28 square icon button (in a toolbar group); `on`: a pressed toggle.
struct IconButton: View {
    let symbol: String
    var on = false
    var help: String = ""
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 13, weight: .medium)).foregroundStyle(on ? Ink.bone : hover ? Ink.bone : Ink.bone2)
                .frame(width: 28, height: 28)
                .background(RoundedRectangle(cornerRadius: Radius.inset).fill(on ? Ink.bone.opacity(0.11) : hover ? Ink.bone.opacity(0.08) : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(help)
    }
}

/// A toolbar group: 36 tall, ink with a line edge, holding 28 tall controls inset 4.
struct ToolGroup<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        HStack(spacing: 2) { content }
            .padding(.horizontal, 3)
            .frame(height: 36)
            .background(RoundedRectangle(cornerRadius: Radius.control).fill(Ink.field))
            .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(Ink.line))
    }
}

enum Tone { case live, warn, fault, light, plain }

/// A label on a signal's wash (22).
struct Badge: View {
    let text: String
    var tone: Tone = .plain
    var symbol: String? = nil
    var body: some View {
        let (wash, ink): (Color, Color) = switch tone {
        case .live: (Ink.live, Ink.liveText)
        case .warn: (Ink.warn, Ink.warnText)
        case .fault: (Ink.fault, Ink.faultText)
        case .light: (Ink.tungsten, Ink.tungsten)
        case .plain: (Ink.bone, Ink.bone2)
        }
        HStack(spacing: 5) {
            if let symbol { Image(systemName: symbol).font(.system(size: 8, weight: .bold)) } else if tone != .plain { Circle().fill(wash).frame(width: 5, height: 5) }
            Text(text.uppercased()).font(.label).tracking(0.6)
        }
        .foregroundStyle(ink)
        .padding(.horizontal, 8)
        .frame(height: 22)
        .background(RoundedRectangle(cornerRadius: Radius.inset).fill(wash.opacity(tone == .plain ? 0.05 : 0.09)))
        .overlay(RoundedRectangle(cornerRadius: Radius.inset).strokeBorder(wash.opacity(tone == .plain ? 0.1 : 0.25)))
        .fixedSize()
    }
}

/// A raised surface: light from above, a hairline edge.
struct Raised: ViewModifier {
    var radius: CGFloat = Radius.card
    var lit = false
    func body(content: Content) -> some View {
        content
            .background(RoundedRectangle(cornerRadius: radius).fill(Ink.raisedFill))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(lit ? Ink.lineStrong : Ink.hairline))
    }
}

extension View {
    func raised(_ radius: CGFloat = Radius.card, lit: Bool = false) -> some View { modifier(Raised(radius: radius, lit: lit)) }
}

/// The mark, "Three bounces" (MarkShape, from brand/mark.ts), for places without a picture.
struct Mark: View {
    var size: CGFloat = 40
    var mono = true
    var body: some View {
        Canvas { ctx, s in
            let k = s.width / 64, shape = size < 40 ? MarkShape.small : .regular
            func line(_ v: [Double], _ width: Double, _ color: GraphicsContext.Shading) {
                ctx.stroke(Path { $0.addLines([0, 2, 4].map { CGPoint(x: v[$0] * k, y: v[$0 + 1] * k) }); $0.closeSubpath() }, with: color, style: StrokeStyle(lineWidth: width * k, lineJoin: .round))
            }
            let p = shape.path.map { $0 * k }
            line(shape.mesh, shape.meshLine, .color(mono ? Ink.faint : Color(hex: MarkShape.bone)))
            line(shape.path, shape.pathLine, mono ? .color(Ink.faint.opacity(0.6))
                : .linearGradient(Gradient(colors: MarkShape.light.map { Color(hex: $0) }), startPoint: CGPoint(x: p[0], y: p[1]), endPoint: CGPoint(x: p[2], y: p[3])))
        }
        .frame(width: size, height: size)
    }
}

/// The lockup as the site draws it: a picture brand/build.ts makes.
struct Lockup: View {
    // The picture's canvas is 128 x 32 points; the lockup is its top left 112 x 31.
    static let image: PlatformImage? = {
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("brand/lockup@2x.png") else { return nil }
        #if os(macOS)
        guard let img = NSImage(contentsOf: url) else { return nil }
        img.size = NSSize(width: 128, height: 32)
        return img
        #else
        guard let data = try? Data(contentsOf: url) else { return nil }
        return UIImage(data: data, scale: 2)
        #endif
    }()
    var body: some View {
        if let img = Lockup.image {
            Image(platform: img).frame(width: 112, height: 31, alignment: .topLeading).clipped()
        } else {
            Text("ThreeRT").font(.geist(20, bold: true)).foregroundStyle(Ink.bone)
        }
    }
}

// ---------------------------------------------------------------------------------------------- the store's parts

/// A choice of a few (a sort, a kind): a toolbar group of 28 tall segments, the chosen one a pressed toggle. The
/// arrow keys move the choice while it has the keyboard.
struct Segmented<Value: Hashable & Identifiable>: View {
    let options: [Value]
    @Binding var selection: Value
    let title: (Value) -> String
    @FocusState private var focused: Bool
    /// The keyboard brought the focus here (a click that did leaves no ring).
    @State private var keys = false

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options) { o in Segment(title: title(o), on: o == selection) { keys = false; selection = o } }
        }
        .padding(.horizontal, 3)
        .frame(height: 36)
        .background(RoundedRectangle(cornerRadius: Radius.control).fill(Ink.field))
        .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(focused && keys ? Ink.bone.opacity(0.45) : Ink.line))
        .focusable()
        .focused($focused)
        .focusEffectDisabled()
        .onChange(of: focused) { _, on in keys = on }
        .onKeyPress(.leftArrow) { step(-1) }
        .onKeyPress(.rightArrow) { step(1) }
        .accessibilityElement(children: .contain)
    }

    private func step(_ d: Int) -> KeyPress.Result {
        keys = true
        guard let i = options.firstIndex(of: selection) else { return .ignored }
        let j = min(options.count - 1, max(0, i + d))
        if j != i { selection = options[j] }
        return .handled
    }

    private struct Segment: View {
        let title: String
        let on: Bool
        let action: () -> Void
        @State private var hover = false
        var body: some View {
            Button(action: action) {
                Text(title).font(.geist(13, bold: on)).foregroundStyle(on || hover ? Ink.bone : Ink.mute)
                    .lineLimit(1).fixedSize()
                    .padding(.horizontal, 11).frame(height: 28)
                    .background(RoundedRectangle(cornerRadius: Radius.inset).fill(on ? Ink.bone.opacity(0.11) : hover ? Ink.bone.opacity(0.05) : .clear))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .focusable(false)
            .onHover { hover = $0 }
            .animation(.easeOut(duration: 0.15), value: on)
            .accessibilityAddTraits(on ? .isSelected : [])
        }
    }
}

/// The edge of what has the keyboard: bone, inside the shape, over its resting edge.
struct FocusRing: ViewModifier {
    let on: Bool
    var radius: CGFloat = Radius.card
    func body(content: Content) -> some View {
        content.overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(Ink.bone.opacity(on ? 0.55 : 0), lineWidth: 1.5).allowsHitTesting(false))
    }
}

extension View {
    func focusRing(_ on: Bool, radius: CGFloat = Radius.card) -> some View { modifier(FocusRing(on: on, radius: radius)) }
}

/// What stands where something is still arriving: the surface it will sit on, breathing.
struct Skeleton: View {
    var radius: CGFloat = Radius.inset
    @State private var dim = false
    var body: some View {
        RoundedRectangle(cornerRadius: radius).fill(Ink.control.opacity(dim ? 0.35 : 0.7))
            .onAppear { withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { dim = true } }
    }
}

/// A line that something is not as it should be, with what to do about it (offline, a failed request).
struct Notice: View {
    let symbol: String
    let text: String
    var tone: Tone = .warn
    var action: String? = nil
    var perform: () -> Void = {}
    var body: some View {
        let (wash, ink): (Color, Color) = tone == .fault ? (Ink.fault, Ink.faultText) : tone == .warn ? (Ink.warn, Ink.warnText) : (Ink.bone, Ink.bone2)
        HStack(spacing: 10) {
            Image(systemName: symbol).font(.system(size: 12, weight: .medium)).foregroundStyle(ink)
            Text(text).font(.caption).foregroundStyle(Ink.bone2).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
            if let action { Button(action, action: perform).buttonStyle(InkButtonStyle(kind: .ghost, inset: true)) }
        }
        .padding(.leading, 12).padding(.trailing, action == nil ? 12 : 4)
        .frame(minHeight: 36)
        .background(RoundedRectangle(cornerRadius: Radius.control).fill(wash.opacity(tone == .plain ? 0.04 : 0.07)))
        .overlay(RoundedRectangle(cornerRadius: Radius.control).strokeBorder(wash.opacity(tone == .plain ? 0.1 : 0.22)))
    }
}
