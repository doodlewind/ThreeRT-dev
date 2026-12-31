// swiftc -parse-as-library macos/ThreeRT/PageThread.swift macos/tests/page-thread.swift -o /tmp/page-thread
import Foundation

@main struct ThreadTest {
    static func main() {
        precondition(Thread.isMainThread)
        let worker = PageThread.shared
        let entered = DispatchSemaphore(value: 0), resume = DispatchSemaphore(value: 0)
        let finished = DispatchSemaphore(value: 0)
        var order = [String]()
        worker.post {
            precondition(!Thread.isMainThread && Thread.current === worker)
            order.append("start")
            entered.signal()
            precondition(resume.wait(timeout: .now() + 3) == .success)
        }
        precondition(entered.wait(timeout: .now() + 3) == .success)
        // A slow first frame holds the native page. Its host can still enqueue
        // stop and reopen, which must execute in order on the same thread.
        for name in ["stop", "start", "frame"] {
            worker.post {
                precondition(Thread.current === worker)
                order.append(name)
            }
        }
        worker.post { finished.signal() }
        resume.signal()
        precondition(finished.wait(timeout: .now() + 3) == .success)
        precondition(order == ["start", "stop", "start", "frame"])
        print("Page thread kept a slow frame off the main thread and preserved order.")
    }
}
