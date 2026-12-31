import Foundation

/// The page's thread: a run loop for the page's calls (in the order they were posted) and, on iPhone, its display link.
final class PageThread: Thread {
    static let shared: PageThread = {
        let thread = PageThread()
        thread.name = "ThreeRT page"
        thread.qualityOfService = .userInteractive
        // JavaScriptCore without a JIT and naga recurse deeply; a secondary thread's stack is 512 KB by default.
        thread.stackSize = 16 << 20
        thread.start()
        thread.ready.wait()
        return thread
    }()

    private var loop: CFRunLoop?
    private let ready = DispatchSemaphore(value: 0)

    override func main() {
        loop = CFRunLoopGetCurrent()
        RunLoop.current.add(Port(), forMode: .default)
        ready.signal()
        while true { _ = autoreleasepool { RunLoop.current.run(mode: .default, before: .distantFuture) } }
    }

    /// Runs `block` on the page's thread after what was posted before it.
    func post(_ block: @escaping () -> Void) {
        CFRunLoopPerformBlock(loop, CFRunLoopMode.commonModes.rawValue) { autoreleasepool { block() } }
        CFRunLoopWakeUp(loop)
    }
}
