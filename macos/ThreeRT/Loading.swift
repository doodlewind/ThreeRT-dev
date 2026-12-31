// The player before its first frame, shared by ThreeRT for macOS and for iPhone (iphone/): the title's poster and what
// the page is doing, never a black screen. It sits behind the page's view, which stays clear until the first frame
// (PlayerState.drawn), so a HUD the page lays out early (a CSS menu, hints) shows over it; then the line moves to the
// bottom, out of the menu's way.
//
// What takes the time (EdinburghRT on an M3 Max, the package on disk): reading the package, 0.2–2.6 s; the first frame,
// about 6 s, which compiles the shaders and builds the ray tracing structures. A phone takes longer for both.
import SwiftUI

struct LoadingCard: View {
    let name: String
    let cover: PlatformImage?
    @ObservedObject var state: PlayerState

    var body: some View {
        ZStack {
            Cover(image: cover).blur(radius: 10).opacity(0.55)
            LinearGradient(colors: [.black.opacity(0.35), .black.opacity(0.75)], startPoint: .top, endPoint: .bottom)
            VStack(spacing: 14) {
                if !state.presented {
                    Mark(size: 44, mono: false)
                    Text(name).font(.geist(22, bold: true)).foregroundStyle(Ink.bone).lineLimit(1)
                }
                status
            }
            .padding(.horizontal, 24)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: state.presented ? .bottom : .center)
            .padding(.bottom, state.presented ? 24 : 0)
        }
        .allowsHitTesting(false)
    }

    private var reading: Bool { state.reading && state.expected > 0 }

    private var status: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small).tint(Ink.bone2)
                Text(state.preparation?.label ?? state.stage).font(.caption).foregroundStyle(Ink.bone2).lineLimit(1)
                if let job = state.preparation {
                    Text("\(job.percent)%").font(.mono(11)).foregroundStyle(Ink.mute).fixedSize()
                } else if reading {
                    Text("\(bytes(state.served)) of \(bytes(state.expected))").font(.mono(11)).foregroundStyle(Ink.mute).lineLimit(1).fixedSize()
                } else if state.expected == 0, state.received > 0 {
                    Text(bytes(state.received)).font(.mono(11)).foregroundStyle(Ink.mute).lineLimit(1).fixedSize()
                }
            }
            if let job = state.preparation {
                ProgressView(value: Double(job.percent), total: 100)
                    .progressViewStyle(.linear).tint(Ink.tungsten).frame(width: 280)
            } else if reading {
                ProgressView(value: Double(state.served), total: Double(max(state.expected, 1)))
                    .progressViewStyle(.linear).tint(Ink.tungsten).frame(width: 280)
            }
        }
    }
}
