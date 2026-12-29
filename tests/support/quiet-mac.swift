// Run the guarded suite on an isolated macOS desktop. Observe before spawn, not after firstWindow.
import AppKit

let workspace = NSWorkspace.shared
let original = workspace.frontmostApplication?.processIdentifier
var failures = Set<String>()
var samples = 0
func checkFront(_ pid: pid_t?) {
    if pid != original { failures.insert("frontmost changed: \(String(describing: pid))") }
}
let observer = workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                        object: nil, queue: .main) { notification in
    checkFront((notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier)
}
func sample() {
    checkFront(workspace.frontmostApplication?.processIdentifier)
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]], !windows.isEmpty else {
        failures.insert("no window server data")
        return
    }
    samples += 1
    for w in windows {
        let owner = w[kCGWindowOwnerName as String] as? String ?? ""
        if owner.hasPrefix("Electron") || owner.hasPrefix("Vocs Code") {
            failures.insert("on screen: \(owner) pid=\(w[kCGWindowOwnerPID as String] ?? "?") layer=\(w[kCGWindowLayer as String] ?? "?") alpha=\(w[kCGWindowAlpha as String] ?? "?") bounds=\(w[kCGWindowBounds as String] ?? "?")")
        }
    }
}
sample()
let child = Process()
child.executableURL = URL(fileURLWithPath: "/usr/bin/env")
child.arguments = ["node", "scripts/e2e-guard.mjs"] + CommandLine.arguments.dropFirst()
try child.run()
while child.isRunning {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.008))
    sample()
}
print("frontmost PID: \(String(describing: original)); \(samples) samples; \(failures.count) violations")
for failure in failures.prefix(10) { print(failure) }
exit(failures.isEmpty && original != nil ? child.terminationStatus : 1)
