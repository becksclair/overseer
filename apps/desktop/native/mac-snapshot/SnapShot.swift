import ApplicationServices
import AppKit
import CoreGraphics
import CryptoKit
import Foundation

// Ephemeral macOS window capture + same-PID visible-only AX reader for Overseer.
// Always unlinks its 0600 temporary PNG before exit and enforces native denylists pre-capture.

struct Bounds: Codable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct WindowMeta: Codable {
    let id: Int
    let title: String
    let bundleId: String?
    let ownerName: String
    let pid: Int32
    let bounds: Bounds
}

struct PointerCoord: Codable {
    let x: Int
    let y: Int
    let insideWindow: Bool
}

struct CaptureSuccess: Codable {
    let status: String
    let window: WindowMeta
    let imageWidth: Int
    let imageHeight: Int
    let pngBase64: String
    let axText: String?
    let axTruncated: Bool
    let pointer: PointerCoord?
    let capturedAt: String
}

struct CaptureFailure: Codable {
    let status: String
    let reason: String
    let message: String
}

struct PreflightResult: Codable {
    let screenCaptureGranted: Bool
    let accessibilityGranted: Bool
}

struct SelectionSuccess: Codable {
    let status: String
    let text: String
    let appName: String
    let windowTitle: String
}

struct EligibleWindowItem: Codable {
    let pid: Int32
    let id: Int
    let bundleId: String
    let ownerName: String
    let title: String
}

let ownAppBundles: Set<String> = [
    "com.heliasar.overseer",
]

let systemChromeBundles: Set<String> = [
    "com.apple.dock",
    "com.apple.windowmanager",
    "com.apple.systemuiserver",
    "com.apple.controlcenter",
    "com.apple.notificationcenterui",
    "com.apple.loginwindow",
    "com.apple.spotlight",
    "com.apple.screencaptureui",
]

let systemChromeOwners: Set<String> = [
    "Dock",
    "Window Server",
    "SystemUIServer",
    "Control Center",
    "Wallpaper",
]

let maxListedWindows = 64

let defaultDeniedBundles: Set<String> = [
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.agilebits.onepassword-osx",
    "com.apple.keychainaccess",
    "com.bitwarden.desktop",
    "com.apple.SecurityAgent",
    "com.apple.UserNotificationCenter",
]

let messagingBundles: Set<String> = [
    "com.apple.MobileSMS",
    "org.whispersystems.signal-desktop",
]

let browserBundles: Set<String> = [
    "com.brave.Browser",
    "com.brave.Browser.beta",
    "com.brave.Browser.nightly",
    "com.google.Chrome",
    "com.google.Chrome.canary",
    "com.apple.Safari",
    "com.apple.SafariTechnologyPreview",
    "company.thebrowser.Browser",
    "org.mozilla.firefox",
    "com.microsoft.edgemac",
    "com.vivaldi.Vivaldi",
]

let maxCaptureWidth: Double = 2560
let maxCaptureHeight: Double = 1600
let maxAxChars = 8000
let maxAxDepth = 14
let maxAxNodes = 600

func writeJson<T: Encodable>(_ value: T) -> Never {
    let encoder = JSONEncoder()
    if let data = try? encoder.encode(value) {
        FileHandle.standardOutput.write(data)
    }
    exit(0)
}

func fail(_ reason: String, _ message: String) -> Never {
    writeJson(CaptureFailure(status: "unavailable", reason: reason, message: message))
}

func parseArgs() -> (command: String, flags: [String: String], bools: Set<String>) {
    let args = Array(CommandLine.arguments.dropFirst())
    let command = args.first ?? "preflight"
    var flags: [String: String] = [:]
    var bools: Set<String> = []
    var i = 1
    while i < args.count {
        let arg = args[i]
        if arg == "--allow-messaging" {
            bools.insert(arg)
            i += 1
        } else if arg.hasPrefix("--"), i + 1 < args.count {
            flags[arg] = args[i + 1]
            i += 2
        } else {
            i += 1
        }
    }
    return (command, flags, bools)
}

func splitCsv(_ raw: String?) -> [String] {
    guard let raw, !raw.isEmpty else { return [] }
    return raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
}

func bundleIdForPid(_ pid: Int32) -> String? {
    NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
}

func isValidBundleId(_ raw: String) -> Bool {
    guard !raw.isEmpty, raw.count <= 255 else { return false }
    guard !raw.hasSuffix("."), !raw.contains("..") else { return false }
    let bytes = raw.utf8
    guard let first = bytes.first,
          (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || (first >= 48 && first <= 57) else {
        return false
    }
    return bytes.allSatisfy { byte in
        (byte >= 65 && byte <= 90) ||
        (byte >= 97 && byte <= 122) ||
        (byte >= 48 && byte <= 57) ||
        byte == 46 || byte == 95 || byte == 45
    }
}

func matchesBundleOrSubBundle(_ bundleLower: String, excluded: Set<String>) -> Bool {
    excluded.contains { prefix in
        bundleLower == prefix || bundleLower.hasPrefix("\(prefix).")
    }
}

func cleanMetadataText(_ raw: String, maxLength: Int) -> String {
    let normalized = raw
        .unicodeScalars
        .map { scalar -> String in
            if CharacterSet.controlCharacters.contains(scalar) || CharacterSet.newlines.contains(scalar) {
                return " "
            }
            return String(scalar)
        }
        .joined()
        .split(whereSeparator: { $0.isWhitespace })
        .joined(separator: " ")
    return String(normalized.prefix(maxLength))
}

/// Windows overlapping `rect`. `forPolicy` keeps every visible window at any layer (including the
/// caller's Electron app, since `screencapture -R` captures its pixels too) and returns `nil` if
/// CoreGraphics fails so callers fail closed; otherwise only app-level windows suitable for
/// labelling the snapshot are returned.
func listOnScreenWindowsIntersecting(_ rect: CGRect, excludePid: Int32, forPolicy: Bool) -> [WindowMeta]? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    let ownPid = ProcessInfo.processInfo.processIdentifier
    var hits: [WindowMeta] = []
    for entry in list {
        guard let pid = entry[kCGWindowOwnerPID as String] as? Int32,
              pid != ownPid,
              forPolicy || pid != excludePid,
              let layer = entry[kCGWindowLayer as String] as? Int,
              forPolicy || (layer >= 0 && layer <= 100),
              let windowId = entry[kCGWindowNumber as String] as? Int,
              let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
              let bx = boundsDict["X"] as? Double,
              let by = boundsDict["Y"] as? Double,
              let bw = boundsDict["Width"] as? Double,
              let bh = boundsDict["Height"] as? Double,
              bw >= 1, bh >= 1 else { continue }
        let alpha = (entry[kCGWindowAlpha as String] as? Double) ?? (forPolicy ? 1.0 : 0.0)
        if alpha <= 0 { continue }
        let winRect = CGRect(x: bx, y: by, width: bw, height: bh)
        if !winRect.intersects(rect) { continue }
        let title = (entry[kCGWindowName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !forPolicy && title == "Window" && bw < 110 && bh < 32 { continue }
        let ownerName = (entry[kCGWindowOwnerName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !forPolicy && ownerName.isEmpty { continue }
        let bundleId = bundleIdForPid(pid)
        hits.append(WindowMeta(
            id: windowId,
            title: title,
            bundleId: bundleId,
            ownerName: ownerName,
            pid: pid,
            bounds: Bounds(x: bx, y: by, width: bw, height: bh)
        ))
    }
    return hits
}

func parseRectFlag(_ raw: String?) -> CGRect? {
    guard let raw, !raw.isEmpty else { return nil }
    let parts = raw.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 4, parts.allSatisfy({ $0.isFinite }), parts[2] >= 8, parts[3] >= 8 else {
        return nil
    }
    return CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
}

/// Borderless windows cannot become key by default, so Escape would never reach the overlay.
final class RegionOverlayWindow: NSWindow {
    override var canBecomeKey: Bool { true }
}

final class RegionOverlayView: NSView {
    var dragStart: NSPoint?
    var dragCurrent: NSPoint?
    var onComplete: ((NSRect?) -> Void)?

    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .crosshair)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Escape
            onComplete?(nil)
        }
    }

    override func mouseDown(with event: NSEvent) {
        dragStart = convert(event.locationInWindow, from: nil)
        dragCurrent = dragStart
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        dragCurrent = convert(event.locationInWindow, from: nil)
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard let start = dragStart else {
            onComplete?(nil)
            return
        }
        let end = convert(event.locationInWindow, from: nil)
        let localRect = NSRect(
            x: min(start.x, end.x),
            y: min(start.y, end.y),
            width: abs(end.x - start.x),
            height: abs(end.y - start.y)
        )
        guard localRect.width >= 8, localRect.height >= 8, let window else {
            onComplete?(nil)
            return
        }
        onComplete?(window.convertToScreen(localRect))
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.black.withAlphaComponent(0.22).setFill()
        bounds.fill()
        guard let start = dragStart, let current = dragCurrent else { return }
        let selection = NSRect(
            x: min(start.x, current.x),
            y: min(start.y, current.y),
            width: abs(current.x - start.x),
            height: abs(current.y - start.y)
        )
        NSColor.clear.setFill()
        selection.fill(using: .copy)
        NSColor.white.withAlphaComponent(0.95).setStroke()
        let border = NSBezierPath(rect: selection.insetBy(dx: 0.5, dy: 0.5))
        border.lineWidth = 1.5
        border.stroke()
    }
}

func selectRegionInteractively() -> CGRect? {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    guard let primaryHeight = NSScreen.screens.first?.frame.height else { return nil }
    var windows: [NSWindow] = []
    var selectedScreenRect: NSRect?
    let finish: (NSRect?) -> Void = { rect in
        selectedScreenRect = rect
        for win in windows {
            win.orderOut(nil)
            win.close()
        }
        windows.removeAll()
        app.stop(nil)
        let dummy = NSEvent.otherEvent(
            with: .applicationDefined,
            location: .zero,
            modifierFlags: [],
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            subtype: 0,
            data1: 0,
            data2: 0
        )
        if let dummy { app.postEvent(dummy, atStart: true) }
    }
    for screen in NSScreen.screens {
        // `NSWindow(contentRect:..., screen:)` interprets `contentRect` relative to `screen.frame.origin`.
        let win = RegionOverlayWindow(
            contentRect: NSRect(origin: .zero, size: screen.frame.size),
            styleMask: .borderless,
            backing: .buffered,
            defer: false,
            screen: screen
        )
        win.isReleasedWhenClosed = false
        win.level = .screenSaver
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = false
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let view = RegionOverlayView(frame: NSRect(origin: .zero, size: screen.frame.size))
        view.onComplete = finish
        win.contentView = view
        win.makeKeyAndOrderFront(nil)
        win.makeFirstResponder(view)
        windows.append(win)
    }
    app.activate(ignoringOtherApps: true)
    app.run()
    // Let the compositor remove the scrim before screencapture reads the framebuffer.
    RunLoop.current.run(until: Date().addingTimeInterval(0.06))
    guard let rect = selectedScreenRect, rect.width >= 8, rect.height >= 8 else { return nil }
    let quartzY = Double(primaryHeight) - Double(rect.origin.y + rect.height)
    return CGRect(x: Double(rect.origin.x), y: quartzY, width: Double(rect.width), height: Double(rect.height))
}

func resolveTargetWindow(excludePid: Int32, preferredPid: Int32?) -> WindowMeta? {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var candidates: [WindowMeta] = []
    for entry in list {
        guard let pid = entry[kCGWindowOwnerPID as String] as? Int32,
              pid != excludePid,
              let layer = entry[kCGWindowLayer as String] as? Int,
              layer == 0,
              let windowId = entry[kCGWindowNumber as String] as? Int,
              let alpha = entry[kCGWindowAlpha as String] as? Double,
              alpha > 0,
              let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
              let bx = boundsDict["X"] as? Double,
              let by = boundsDict["Y"] as? Double,
              let bw = boundsDict["Width"] as? Double,
              let bh = boundsDict["Height"] as? Double,
              bw >= 80, bh >= 60 else { continue }
        let title = (entry[kCGWindowName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        // Skip macOS ScreenCaptureKit sharing-indicator pill windows.
        if title == "Window" && bw < 110 && bh < 32 { continue }
        let ownerName = (entry[kCGWindowOwnerName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if ownerName.isEmpty { continue }
        let bundleId = bundleIdForPid(pid)
        candidates.append(WindowMeta(
            id: windowId,
            title: title,
            bundleId: bundleId,
            ownerName: ownerName,
            pid: pid,
            bounds: Bounds(x: bx, y: by, width: bw, height: bh)
        ))
    }
    if let preferredPid, let match = candidates.first(where: { $0.pid == preferredPid }) {
        return match
    }
    return candidates.first
}

func axAttribute(_ element: AXUIElement, _ attr: String) -> AnyObject? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(element, attr as CFString, &value)
    return err == .success ? value : nil
}

func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let posVal = axAttribute(element, kAXPositionAttribute),
          let sizeVal = axAttribute(element, kAXSizeAttribute) else { return nil }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard CFGetTypeID(posVal) == AXValueGetTypeID(),
          CFGetTypeID(sizeVal) == AXValueGetTypeID(),
          AXValueGetValue(posVal as! AXValue, .cgPoint, &point),
          AXValueGetValue(sizeVal as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: point, size: size)
}

func matchAxWindow(pid: Int32, target: WindowMeta) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    guard let rawWindows = axAttribute(app, kAXWindowsAttribute) as? [AXUIElement], !rawWindows.isEmpty else {
        return nil
    }
    let targetRect = CGRect(x: target.bounds.x, y: target.bounds.y, width: target.bounds.width, height: target.bounds.height)
    let boundsMatch: (AXUIElement, Double) -> Bool = { win, tol in
        guard let frame = axFrame(win) else { return false }
        return abs(frame.origin.x - targetRect.origin.x) <= tol &&
            abs(frame.origin.y - targetRect.origin.y) <= tol &&
            abs(frame.width - targetRect.width) <= tol &&
            abs(frame.height - targetRect.height) <= tol
    }
    let titleMatches: (AXUIElement) -> Bool = { win in
        guard !target.title.isEmpty else { return true }
        let title = (axAttribute(win, kAXTitleAttribute) as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return title == target.title
    }
    // Require a unique match whose title never conflicts with target.title; refuse ambiguous siblings.
    let exactMatches = rawWindows.filter { boundsMatch($0, 4) && titleMatches($0) }
    if exactMatches.count == 1 { return exactMatches[0] }
    if exactMatches.count > 1 { return nil }
    let tightMatches = rawWindows.filter { boundsMatch($0, 8) && titleMatches($0) }
    return tightMatches.count == 1 ? tightMatches[0] : nil
}

// An open Finder directory is the scope, never a path supplied by a tool call.
func localFinderURL(_ url: URL) -> Bool {
    guard url.isFileURL, (url.host ?? "").isEmpty,
          url.user == nil, url.password == nil, url.port == nil,
          url.query == nil, url.fragment == nil, !url.path.contains("\0") else { return false }
    let components = url.pathComponents
    return !components.contains("..") && !components.contains(".")
}

// Finder's path bar consists of static text elements with file URLs.
// A selected child can appear after the folder, so never use the last URL
// alone. Require a single unambiguous directory on a continuous path.
func finderPathFolder(_ urls: [URL], title: String) -> URL? {
    guard !urls.isEmpty, urls.first?.path == "/" else { return nil }
    var previous: URL?
    var folder: URL?
    for url in urls {
        guard localFinderURL(url), url.path.hasPrefix("/") else { return nil }
        if let parent = previous {
            guard parent.hasDirectoryPath, parent.path != url.path,
                  parent.path == url.deletingLastPathComponent().path else { return nil }
        }
        if url.lastPathComponent == title && url.hasDirectoryPath {
            guard folder == nil else { return nil }
            folder = url
        }
        previous = url
    }
    guard let folder, let last = urls.last,
          folder.path == last.path || folder.path == last.deletingLastPathComponent().path
    else { return nil }
    return folder
}

func finderPathBar(_ window: AXUIElement) -> [URL]? {
    // Stay in the window's layout. A file row, sidebar link, search result
    // or text field is not a breadcrumb, even when it also carries AXURL.
    var bars = [[URL]]()
    var stack = [window]
    var visited = Set<AXUIElement>()
    while let layout = stack.popLast() {
        guard visited.insert(layout).inserted else { return [] }
        let children = axAttribute(layout, kAXChildrenAttribute) as? [AXUIElement] ?? []
        for child in children {
            switch axAttribute(child, kAXRoleAttribute) as? String {
            case kAXSplitGroupRole, kAXGroupRole:
                stack.append(child)
            case kAXListRole:
                guard let items = axAttribute(child, kAXChildrenAttribute) as? [AXUIElement],
                      !items.isEmpty,
                      items.allSatisfy({ axAttribute($0, kAXRoleAttribute) as? String == kAXStaticTextRole })
                else { continue }
                let urls = items.compactMap { axAttribute($0, kAXURLAttribute) as? URL }
                if !urls.isEmpty {
                    guard urls.count == items.count else { return [] }
                    bars.append(urls)
                }
            default:
                break
            }
        }
    }
    return bars.count > 1 ? [] : bars.first
}

func finderFolder(_ window: AXUIElement, title: String) -> URL? {
    let document = axAttribute(window, kAXDocumentAttribute)
    if let url = (document as? URL) ?? (document as? String).flatMap(URL.init(string:)) {
        return localFinderURL(url) && url.lastPathComponent == title ? url : nil
    }
    // Read the path directly, including in an empty or very large folder.
    // Malformed or conflicting bars are not a reason to guess from a row.
    if let path = finderPathBar(window) {
        return finderPathFolder(path, title: title)
    }
    // With no path bar, require file rows in the current viewport to agree on the parent.
    var folder: URL?
    var remaining = maxAxNodes
    func visit(_ node: AXUIElement, depth: Int, listing: Bool) -> Bool {
        guard depth <= maxAxDepth, remaining > 0 else { return false }
        remaining -= 1
        let role = axAttribute(node, kAXRoleAttribute) as? String
        let subrole = axAttribute(node, kAXSubroleAttribute) as? String
        if role == kAXToolbarRole || subrole == "AXSourceList" { return true }
        if listing, let name = axAttribute(node, "AXFilename") as? String {
            guard let url = axAttribute(node, kAXURLAttribute) as? URL, localFinderURL(url),
                  url.lastPathComponent == name else { return false }
            let parent = url.deletingLastPathComponent()
            guard parent.lastPathComponent == title,
                  folder == nil || folder?.path == parent.path else { return false }
            folder = parent
            return true
        }
        let rows = listing || role == kAXListRole || role == kAXOutlineRole || role == kAXTableRole
        let visible = (role == kAXOutlineRole || role == kAXTableRole)
            ? axAttribute(node, kAXVisibleRowsAttribute) as? [AXUIElement]
            : axAttribute(node, kAXVisibleChildrenAttribute) as? [AXUIElement]
        let children = visible ?? axAttribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? []
        return children.allSatisfy { visit($0, depth: depth + 1, listing: rows) }
    }
    return visit(window, depth: 0, listing: false) ? folder : nil
}

func currentFinderFolder(_ flags: [String: String]) -> [String: String]? {
    let bundle = "com.apple.finder"
    let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
    guard AXIsProcessTrusted(), candidates.count == 1, let finder = candidates.first,
          !finder.isHidden, finder.bundleURL?.path == "/System/Library/CoreServices/Finder.app",
          !matchesBundleOrSubBundle(bundle, excluded: Set(splitCsv(flags["--denied-bundles"]))),
          let target = resolveTargetWindow(excludePid: getpid(), preferredPid: finder.processIdentifier),
          target.pid == finder.processIdentifier, target.bundleId == bundle,
          let window = matchAxWindow(pid: target.pid, target: target),
          axAttribute(window, kAXMainAttribute) as? Bool == true,
          axAttribute(window, kAXMinimizedAttribute) as? Bool == false,
          axAttribute(window, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
          let title = axAttribute(window, kAXTitleAttribute) as? String, !title.isEmpty,
          !splitCsv(flags["--denied-titles"]).contains(where: { title.lowercased().contains($0) }),
          let folder = finderFolder(window, title: title),
          let account = getpwuid(geteuid()) else { return nil }

    let home = URL(fileURLWithPath: String(cString: account.pointee.pw_dir), isDirectory: true)
    let relative = folder.pathComponents.dropFirst(home.pathComponents.count)
    guard folder.pathComponents.starts(with: home.pathComponents), !relative.isEmpty,
          relative.first?.lowercased() != "library",
          !relative.contains(where: { $0.hasPrefix(".") }),
          axAttribute(window, kAXMainAttribute) as? Bool == true,
          axAttribute(window, kAXTitleAttribute) as? String == title else { return nil }
    var identity = stat()
    guard lstat(folder.path, &identity) == 0, identity.st_mode & S_IFMT == S_IFDIR else { return nil }
    return ["path": folder.path, "dev": String(identity.st_dev), "ino": String(identity.st_ino)]
}

// The mode takes one decimal window and the deny flags. Anything repeated, unpaired or unknown
// fails, so a malformed deny flag can never be dropped without notice.
func finderSelectionWindowId(_ arguments: [String], _ flags: [String: String]) -> Int? {
    let known: Set<String> = ["--window-id", "--denied-bundles", "--denied-titles"]
    guard arguments.count == 1 + flags.count * 2, known.isSuperset(of: flags.keys),
          let raw = flags["--window-id"], let id = UInt32(raw), id > 0, String(id) == raw
    else { return nil }
    return Int(id)
}

/// The one file selected in this window's listing. Reads nothing outside the window, and a second
/// file, an active search, an unreadable item or an exhausted budget leaves no answer.
func finderSelectedFile(_ window: AXUIElement) -> URL? {
    guard let frame = axFrame(window) else { return nil }
    var remaining = maxAxNodes
    var selected = Set<AXUIElement>()

    func collect(_ node: AXUIElement, depth: Int) -> Bool {
        guard depth <= maxAxDepth, remaining > 0 else { return false }
        remaining -= 1
        let role = axAttribute(node, kAXRoleAttribute) as? String
        let subrole = axAttribute(node, kAXSubroleAttribute) as? String
        // Finder's List view can expose the selected sidebar shortcut as a
        // plain outline, without an AXSourceList subrole. Never discard an
        // unknown selected row in the file list to make a selection unique.
        if subrole == "AXSourceList" ||
            (role == kAXOutlineRole && axAttribute(node, kAXDescriptionAttribute) as? String == "sidebar") {
            return true
        }
        if subrole == kAXSearchFieldSubrole {
            return (axAttribute(node, kAXValueAttribute) as? String ?? "").isEmpty
        }
        if axAttribute(node, "AXFilename") != nil {
            if axAttribute(node, kAXSelectedAttribute) as? Bool == true { selected.insert(node) }
            return true
        }
        if role == kAXOutlineRole || role == kAXTableRole {
            selected.formUnion(axAttribute(node, kAXSelectedRowsAttribute) as? [AXUIElement] ?? [])
            return true
        }
        if role == kAXListRole {
            selected.formUnion(axAttribute(node, kAXSelectedChildrenAttribute) as? [AXUIElement] ?? [])
        }
        let children = axAttribute(node, kAXVisibleChildrenAttribute) as? [AXUIElement]
            ?? axAttribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? []
        return children.allSatisfy { collect($0, depth: depth + 1) }
    }

    // A row or an icon's group holds the element that names its file.
    var file: URL?
    func resolve(_ node: AXUIElement, depth: Int) -> Bool {
        guard depth <= maxAxDepth, remaining > 0 else { return false }
        remaining -= 1
        if let name = axAttribute(node, "AXFilename") as? String {
            guard let url = axAttribute(node, kAXURLAttribute) as? URL, localFinderURL(url),
                  !url.hasDirectoryPath, url.lastPathComponent == name,
                  file == nil || file == url else { return false }
            file = url
            return true
        }
        let children = axAttribute(node, kAXChildrenAttribute) as? [AXUIElement] ?? []
        return children.allSatisfy { resolve($0, depth: depth + 1) }
    }

    guard collect(window, depth: 0), !selected.isEmpty else { return nil }
    for item in selected {
        let others = file
        file = nil
        guard let bounds = axFrame(item), bounds.intersects(frame), resolve(item, depth: 0),
              file != nil, others == nil || others == file else { return nil }
    }
    return file
}

func extendedAttribute(_ descriptor: Int32, _ name: String) -> Data? {
    let size = fgetxattr(descriptor, name, nil, 0, 0, 0)
    guard size > 0, size <= 65_536 else { return nil }
    var bytes = [UInt8](repeating: 0, count: size)
    guard fgetxattr(descriptor, name, &bytes, size, 0, 0) == size else { return nil }
    return Data(bytes)
}

/// When Safari quarantined the file, in Unix seconds. Any other agent or shape has no answer.
func safariQuarantineTime(_ record: Data) -> Int? {
    guard let text = String(data: record, encoding: .utf8) else { return nil }
    let fields = text.split(separator: ";", omittingEmptySubsequences: false)
    // `UInt32` alone would also take a leading sign.
    let hex: (Substring) -> UInt32? = { field in
        field.utf8.allSatisfy { isxdigit(Int32($0)) != 0 } ? UInt32(field, radix: 16) : nil
    }
    guard fields.count == 4, hex(fields[0]) != nil, let time = hex(fields[1]), time > 0,
          fields[2] == "Safari" else { return nil }
    return Int(time)
}

/// The browser's form of an HTTPS origin: lowercase ASCII host, and a port only when it is not 443.
func httpsOrigin(_ raw: String) -> (url: URLComponents, origin: String)? {
    let plain = raw.utf8.allSatisfy { $0 > 32 && $0 != 127 && $0 != UInt8(ascii: "\\") }
    guard plain, let url = URLComponents(string: raw), url.scheme?.lowercased() == "https",
          url.user == nil, url.password == nil,
          let host = url.encodedHost?.lowercased(), !host.isEmpty,
          host.utf8.allSatisfy({ $0 < 128 && $0 != UInt8(ascii: "%") }) else { return nil }
    let port = url.port ?? 443
    return (url, "https://" + host + (port == 443 ? "" : ":\(port)"))
}

/// The origin of a page that exported its own blob: the recorded sources are that blob and the page.
func exportOrigin(_ sources: Data) -> String? {
    var format = PropertyListSerialization.PropertyListFormat.xml
    guard let urls = try? PropertyListSerialization.propertyList(from: sources, format: &format) as? [String],
          format == .binary, urls.count == 2, urls[0].hasPrefix("blob:"),
          let blob = httpsOrigin(String(urls[0].dropFirst("blob:".count))),
          let page = httpsOrigin(urls[1]), blob.origin == page.origin,
          blob.url.query == nil, blob.url.fragment == nil, blob.url.path.hasPrefix("/"),
          UUID(uuidString: String(blob.url.path.dropFirst())) != nil else { return nil }
    return page.origin
}

/// Lowercase hex, so the origin can be compared without leaving the helper.
func originDigest(_ origin: String) -> String {
    SHA256.hash(data: Data(origin.utf8)).map { String(format: "%02x", $0) }.joined()
}

struct DownloadIdentity: Codable, Equatable {
    let path: String
    let dev: String
    let ino: String
    let name: String
    let fileDev: String
    let fileIno: String
    let quarantinedAt: Int
    let originHash: String
}

/// A plain file that Safari exported directly into this account's own Downloads folder. The
/// folder is never listed, and the file is opened for its attributes only, never its contents.
func finderDownloadIdentity(folder: URL, file: URL, home: String, uid: uid_t) -> DownloadIdentity? {
    let downloads = URL(fileURLWithPath: home, isDirectory: true)
        .appendingPathComponent("Downloads", isDirectory: true).path
    let name = file.lastPathComponent
    guard folder.path == downloads, file.deletingLastPathComponent().path == downloads,
          !name.hasPrefix(".") else { return nil }
    var volume = statfs()
    var parent = stat()
    guard statfs(downloads, &volume) == 0, volume.f_flags & UInt32(MNT_LOCAL) != 0,
          lstat(downloads, &parent) == 0, parent.st_mode & S_IFMT == S_IFDIR, parent.st_uid == uid
    else { return nil }

    func isPlain(_ item: stat) -> Bool {
        item.st_mode & S_IFMT == S_IFREG && item.st_uid == uid && item.st_nlink == 1 &&
            item.st_dev == parent.st_dev && item.st_flags & UInt32(UF_HIDDEN) == 0
    }
    var listed = stat()
    guard lstat(file.path, &listed) == 0, isPlain(listed) else { return nil }
    // Stays open until the helper exits, so the inode cannot be reused between the two reads.
    let descriptor = open(file.path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK | O_CLOEXEC)
    guard descriptor >= 0,
          let quarantine = extendedAttribute(descriptor, "com.apple.quarantine"),
          let quarantinedAt = safariQuarantineTime(quarantine),
          let sources = extendedAttribute(descriptor, "com.apple.metadata:kMDItemWhereFroms"),
          let origin = exportOrigin(sources) else { return nil }

    // The name must still lead to the file whose attributes were read.
    var opened = stat()
    guard fstat(descriptor, &opened) == 0, isPlain(opened),
          lstat(file.path, &listed) == 0, isPlain(listed), listed.st_ino == opened.st_ino
    else { return nil }
    return DownloadIdentity(
        path: downloads, dev: String(parent.st_dev), ino: String(parent.st_ino),
        name: name, fileDev: String(opened.st_dev), fileIno: String(opened.st_ino),
        quarantinedAt: quarantinedAt, originHash: originDigest(origin)
    )
}

struct FinderSelection: Equatable {
    let window: AXUIElement
    let title: String
    let identity: DownloadIdentity
}

func readFinderSelection(_ windowId: Int, _ flags: [String: String]) -> FinderSelection? {
    let bundle = "com.apple.finder"
    let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
    // CoreGraphics is asked each time. AppKit can keep its first answer in a process with no run loop.
    guard AXIsProcessTrusted(), candidates.count == 1, let finder = candidates.first,
          !finder.isHidden, finder.bundleURL?.path == "/System/Library/CoreServices/Finder.app",
          NSWorkspace.shared.frontmostApplication?.processIdentifier == finder.processIdentifier,
          !matchesBundleOrSubBundle(bundle, excluded: Set(splitCsv(flags["--denied-bundles"]))),
          let target = resolveTargetWindow(excludePid: getpid(), preferredPid: nil),
          target.id == windowId, target.pid == finder.processIdentifier, target.bundleId == bundle,
          let window = matchAxWindow(pid: target.pid, target: target),
          axAttribute(window, kAXMainAttribute) as? Bool == true,
          axAttribute(window, kAXMinimizedAttribute) as? Bool == false,
          axAttribute(window, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
          let title = axAttribute(window, kAXTitleAttribute) as? String, !title.isEmpty,
          !splitCsv(flags["--denied-titles"]).contains(where: { title.lowercased().contains($0) }),
          let folder = finderFolder(window, title: title),
          let file = finderSelectedFile(window),
          let account = getpwuid(geteuid()),
          let identity = finderDownloadIdentity(
              folder: folder, file: file, home: String(cString: account.pointee.pw_dir), uid: geteuid()
          ) else { return nil }
    return FinderSelection(window: window, title: title, identity: identity)
}

/// Two whole reads must agree, so a window, selection or file that moves between them is refused.
func steady<Value: Equatable>(_ observe: () -> Value?) -> Value? {
    guard let first = observe(), let second = observe(), first == second else { return nil }
    return second
}

func extractOriginHost(from raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let normalized = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
    guard let host = URL(string: normalized)?.host?.lowercased(), !host.isEmpty else { return nil }
    return host
}

func readBrowserActiveHost(pid: Int32, target: WindowMeta) -> String? {
    guard AXIsProcessTrusted(), let win = matchAxWindow(pid: pid, target: target) else { return nil }
    return readBrowserActiveHost(window: win)
}

func readBrowserActiveHost(window win: AXUIElement) -> String? {
    if let doc = axAttribute(win, kAXDocumentAttribute) as? String, let host = extractOriginHost(from: doc) {
        return host
    }
    // Bounded BFS for a non-editable loaded AXWebArea exposing AXURL; never trust editable address
    // or search fields, which can hold an unsubmitted or page-controlled URL.
    var queue: [(AXUIElement, Int)] = [(win, 0)]
    var visited = 0
    while !queue.isEmpty && visited < 120 {
        let (node, depth) = queue.removeFirst()
        visited += 1
        let role = axAttribute(node, kAXRoleAttribute) as? String ?? ""
        if role == "AXWebArea" {
            if let url = axAttribute(node, kAXURLAttribute) as? URL, let host = extractOriginHost(from: url.absoluteString) {
                return host
            }
            if let urlStr = axAttribute(node, kAXURLAttribute) as? String, let host = extractOriginHost(from: urlStr) {
                return host
            }
        }
        if depth < 6, let children = axAttribute(node, kAXChildrenAttribute) as? [AXUIElement] {
            for child in children.prefix(24) {
                queue.append((child, depth + 1))
            }
        }
    }
    return nil
}

func hostMatchesDenied(_ host: String, deniedDomains: [String]) -> Bool {
    let lower = host.lowercased()
    return deniedDomains.contains { domain in
        lower == domain || lower.hasSuffix(".\(domain)")
    }
}

func axVisibleString(_ element: AXUIElement) -> String? {
    guard let rangeVal = axAttribute(element, kAXVisibleCharacterRangeAttribute),
          CFGetTypeID(rangeVal) == AXValueGetTypeID() else { return nil }
    var visibleRange = CFRange(location: 0, length: 0)
    guard AXValueGetValue(rangeVal as! AXValue, .cfRange, &visibleRange),
          visibleRange.length > 0 else { return nil }
    var paramRange = visibleRange
    guard let axRange = AXValueCreate(.cfRange, &paramRange) else { return nil }
    var result: AnyObject?
    let err = AXUIElementCopyParameterizedAttributeValue(
        element,
        kAXStringForRangeParameterizedAttribute as CFString,
        axRange,
        &result
    )
    return err == .success ? (result as? String) : nil
}

func readVisibleAxText(pid: Int32, target: WindowMeta) -> (text: String?, truncated: Bool) {
    guard AXIsProcessTrusted(), let win = matchAxWindow(pid: pid, target: target) else {
        return (nil, false)
    }
    let windowRect = CGRect(x: target.bounds.x, y: target.bounds.y, width: target.bounds.width, height: target.bounds.height)
    let viewportRoles: Set<String> = ["AXScrollArea", "AXWebArea", "AXSplitGroup", "AXWindow", "AXSheet"]
    var lines: [String] = []
    var totalChars = 0
    var truncated = false
    var visited = 0

    func walk(_ node: AXUIElement, _ depth: Int, _ clipRect: CGRect) {
        if truncated || depth > maxAxDepth || visited >= maxAxNodes {
            if visited >= maxAxNodes { truncated = true }
            return
        }
        visited += 1
        if let hidden = axAttribute(node, "AXHidden") as? Bool, hidden { return }
        // Require a verified on-screen frame intersecting the clipped viewport; otherwise fall back to pixels.
        guard let frame = axFrame(node),
              frame.width > 0, frame.height > 0,
              frame.intersects(clipRect) else { return }

        let rawRole = axAttribute(node, kAXRoleAttribute) as? String ?? ""
        let role = rawRole.replacingOccurrences(of: "AX", with: "")
        let nextClip = viewportRoles.contains(rawRole) ? clipRect.intersection(frame) : clipRect
        if nextClip.isNull || nextClip.width <= 0 || nextClip.height <= 0 { return }

        var parts: [String] = []
        let appendClean = { (raw: String) in
            let cleaned = raw
                .replacingOccurrences(of: "\r\n", with: " ")
                .replacingOccurrences(of: "\n", with: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty && !parts.contains(cleaned) { parts.append(cleaned) }
        }
        for attr in [kAXTitleAttribute, kAXDescriptionAttribute] {
            if let str = axAttribute(node, attr) as? String { appendClean(str) }
        }
        // For editable/scrollable text controls (including horizontally scrolled text fields),
        // require a verified visible character range; otherwise fall back to pixels.
        let textInputRoles: Set<String> = [
            kAXTextAreaRole as String,
            kAXTextFieldRole as String,
            kAXComboBoxRole as String,
            "AXSearchField",
            "AXWebArea",
        ]
        if let visibleStr = axVisibleString(node) {
            appendClean(visibleStr)
        } else if !textInputRoles.contains(rawRole) {
            // Only accept AXValue on non-scrollable controls whose entire frame fits inside the viewport.
            if clipRect.contains(frame), let str = axAttribute(node, kAXValueAttribute) as? String {
                appendClean(str)
            }
        }
        if !parts.isEmpty {
            let line = role.isEmpty ? parts.joined(separator: " — ") : "[\(role)] \(parts.joined(separator: " — "))"
            if totalChars + line.count + 1 > maxAxChars {
                let remaining = max(0, maxAxChars - totalChars)
                if remaining > 16 { lines.append(String(line.prefix(remaining))) }
                truncated = true
                return
            }
            lines.append(line)
            totalChars += line.count + 1
        }
        if let children = axAttribute(node, kAXChildrenAttribute) as? [AXUIElement] {
            for child in children {
                walk(child, depth + 1, nextClip)
                if truncated { return }
            }
        }
    }

    walk(win, 0, windowRect)
    guard !lines.isEmpty else { return (nil, false) }
    return (lines.joined(separator: "\n"), truncated)
}

func computePointer(target: WindowMeta, imageWidth: Int, imageHeight: Int) -> PointerCoord? {
    guard target.bounds.width > 0, target.bounds.height > 0 else { return nil }
    // NSEvent.mouseLocation is in Cocoa bottom-left space relative to primary display (screens[0]).
    let cocoaPoint = NSEvent.mouseLocation
    guard let primaryHeight = NSScreen.screens.first?.frame.height else { return nil }
    let quartzX = Double(cocoaPoint.x)
    let quartzY = Double(primaryHeight) - Double(cocoaPoint.y)
    let relX = (quartzX - target.bounds.x) / target.bounds.width
    let relY = (quartzY - target.bounds.y) / target.bounds.height
    let inside = relX >= 0 && relX <= 1 && relY >= 0 && relY <= 1
    let px = Int((max(0, min(1, relX)) * Double(imageWidth)).rounded())
    let py = Int((max(0, min(1, relY)) * Double(imageHeight)).rounded())
    return PointerCoord(x: px, y: py, insideWindow: inside)
}

func runScreencapture(arguments: [String]) -> (png: Data, width: Int, height: Int)? {
    let tempUrl = FileManager.default.temporaryDirectory
        .appendingPathComponent("overseer-snap-\(UUID().uuidString).png")
    FileManager.default.createFile(atPath: tempUrl.path, contents: nil, attributes: [.posixPermissions: 0o600])
    defer {
        try? FileManager.default.removeItem(at: tempUrl)
    }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = arguments + [tempUrl.path]
    do {
        try proc.run()
        proc.waitUntilExit()
    } catch {
        return nil
    }
    guard proc.terminationStatus == 0,
          let rawData = try? Data(contentsOf: tempUrl),
          let rep = NSBitmapImageRep(data: rawData),
          rep.pixelsWide > 0, rep.pixelsHigh > 0 else { return nil }

    let width = rep.pixelsWide
    let height = rep.pixelsHigh
    let scale = min(maxCaptureWidth / Double(width), maxCaptureHeight / Double(height), 1.0)
    if scale >= 1.0 {
        return (rawData, width, height)
    }
    let targetW = max(1, Int((Double(width) * scale).rounded()))
    let targetH = max(1, Int((Double(height) * scale).rounded()))
    guard let cgImage = rep.cgImage,
          let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
              data: nil,
              width: targetW,
              height: targetH,
              bitsPerComponent: 8,
              bytesPerRow: 0,
              space: colorSpace,
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return (rawData, width, height)
    }
    ctx.interpolationQuality = .high
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
    guard let scaledCg = ctx.makeImage(),
          let png = NSBitmapImageRep(cgImage: scaledCg).representation(using: .png, properties: [:]) else {
        return (rawData, width, height)
    }
    return (png, targetW, targetH)
}

func captureWindowPng(windowId: Int) -> (png: Data, width: Int, height: Int)? {
    runScreencapture(arguments: ["-l", String(windowId), "-o", "-x", "-t", "png"])
}

func captureRegionPng(rect: CGRect) -> (png: Data, width: Int, height: Int)? {
    let rx = Int(rect.origin.x.rounded())
    let ry = Int(rect.origin.y.rounded())
    let rw = max(1, Int(rect.width.rounded()))
    let rh = max(1, Int(rect.height.rounded()))
    return runScreencapture(arguments: ["-R", "\(rx),\(ry),\(rw),\(rh)", "-x", "-t", "png"])
}

let (command, flags, bools) = parseArgs()

switch command {
case "finder-folder":
    guard let result = currentFinderFolder(flags) else {
        fail("folder_unavailable", "No unambiguous Finder folder is available.")
    }
    writeJson(result)

case "finder-selection":
    guard let windowId = finderSelectionWindowId(Array(CommandLine.arguments.dropFirst()), flags),
          let result = steady({ readFinderSelection(windowId, flags) }) else {
        fail("selection_unavailable", "No single Safari export selected in Downloads is available.")
    }
    writeJson(result.identity)

case "preflight":
    writeJson(PreflightResult(
        screenCaptureGranted: CGPreflightScreenCaptureAccess(),
        accessibilityGranted: AXIsProcessTrusted()
    ))

case "list-windows":
    // CG metadata-only enumeration: no screenshot, no screen capture, no AX reads, no app activation.
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        fail("window_list_unavailable", "Could not enumerate windows for policy verification; declined fail-closed.")
    }
    let ownPid = ProcessInfo.processInfo.processIdentifier
    let excludePid = flags["--exclude-pid"].flatMap { Int32($0) }
    var excludedOwnBundles = ownAppBundles
    if let excludePid,
       let callerBundle = bundleIdForPid(excludePid)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       !callerBundle.isEmpty {
        excludedOwnBundles.insert(callerBundle)
    }
    let defaultDeniedLower = Set(defaultDeniedBundles.map { $0.lowercased() })
    let messagingLower = Set(messagingBundles.map { $0.lowercased() })
    let browserLower = Set(browserBundles.map { $0.lowercased() })
    let extraDeniedBundles = Set(splitCsv(flags["--denied-bundles"]))
    let deniedTitles = splitCsv(flags["--denied-titles"])
    let deniedDomains = splitCsv(flags["--denied-domains"])

    var eligible: [EligibleWindowItem] = []
    var seenKeys: Set<String> = []

    for entry in list {
        if eligible.count >= maxListedWindows { break }
        guard let pid = entry[kCGWindowOwnerPID as String] as? Int32,
              pid > 0,
              pid != ownPid,
              excludePid == nil || pid != excludePid!,
              let layer = entry[kCGWindowLayer as String] as? Int,
              layer == 0,
              let windowId = entry[kCGWindowNumber as String] as? Int,
              windowId > 0, windowId <= 4_294_967_295,
              let alpha = entry[kCGWindowAlpha as String] as? Double,
              alpha > 0,
              let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
              let bw = boundsDict["Width"] as? Double,
              let bh = boundsDict["Height"] as? Double,
              bw >= 80, bh >= 60 else { continue }
        if let sharingState = entry[kCGWindowSharingState as String] as? Int,
           sharingState == Int(CGWindowSharingType.none.rawValue) {
            continue
        }
        let rawOwner = (entry[kCGWindowOwnerName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawOwner.isEmpty, !systemChromeOwners.contains(rawOwner) else { continue }
        // Fail closed on missing or invalid bundle identity.
        guard let bundleId = bundleIdForPid(pid)?.trimmingCharacters(in: .whitespacesAndNewlines),
              isValidBundleId(bundleId) else { continue }
        let bundleIdLower = bundleId.lowercased()
        if matchesBundleOrSubBundle(bundleIdLower, excluded: excludedOwnBundles) { continue }
        if systemChromeBundles.contains(bundleIdLower) { continue }
        if matchesBundleOrSubBundle(bundleIdLower, excluded: defaultDeniedLower) ||
           matchesBundleOrSubBundle(bundleIdLower, excluded: extraDeniedBundles) { continue }
        if matchesBundleOrSubBundle(bundleIdLower, excluded: messagingLower) { continue }

        // Decline browser windows fail-closed when a domain denylist is configured (no AX reads).
        if !deniedDomains.isEmpty && matchesBundleOrSubBundle(bundleIdLower, excluded: browserLower) {
            continue
        }

        let cgTitle = (entry[kCGWindowName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if cgTitle == "Window" && bw < 110 && bh < 32 { continue }

        // Require a verifiable CG title when a title denylist is configured (no AX reads).
        if !deniedTitles.isEmpty {
            let titleLower = cgTitle.lowercased()
            if titleLower.isEmpty { continue }
            if deniedTitles.contains(where: { titleLower.contains($0) }) { continue }
        }

        let key = "\(pid):\(windowId)"
        if seenKeys.contains(key) { continue }
        seenKeys.insert(key)

        let ownerName = cleanMetadataText(rawOwner, maxLength: 160)
        guard !ownerName.isEmpty else { continue }
        let displayTitle = cleanMetadataText(cgTitle, maxLength: 200)
        eligible.append(EligibleWindowItem(
            pid: pid,
            id: windowId,
            bundleId: bundleId,
            ownerName: ownerName,
            title: displayTitle
        ))
    }

    writeJson(eligible)

case "capture-window":
    guard CGPreflightScreenCaptureAccess() else {
        fail("screen_recording_denied", "Allow Screen Recording for Overseer in System Settings.")
    }
    let excludePid = Int32(flags["--exclude-pid"] ?? "") ?? ProcessInfo.processInfo.processIdentifier
    let preferredPid = flags["--preferred-pid"].flatMap { Int32($0) }
    let allowMessaging = bools.contains("--allow-messaging")
    let extraDeniedBundles = Set(splitCsv(flags["--denied-bundles"]))
    let deniedTitles = splitCsv(flags["--denied-titles"])
    let deniedDomains = splitCsv(flags["--denied-domains"])

    guard let target = resolveTargetWindow(excludePid: excludePid, preferredPid: preferredPid) else {
        fail("no_window", "No eligible foreground window is available to capture.")
    }

    let bundleLower = target.bundleId?.lowercased() ?? ""
    if defaultDeniedBundles.contains(where: { $0.lowercased() == bundleLower }) || extraDeniedBundles.contains(bundleLower) {
        fail("denied_app", "Capture is blocked for \(target.ownerName).")
    }
    if !allowMessaging && messagingBundles.contains(where: { $0.lowercased() == bundleLower }) {
        fail("denied_messaging", "Capture for \(target.ownerName) requires an explicit capture gesture.")
    }
    let titleLower = target.title.lowercased()
    if !titleLower.isEmpty && deniedTitles.contains(where: { titleLower.contains($0) }) {
        fail("denied_title", "Capture is blocked by your window-title denylist.")
    }

    let isBrowser = browserBundles.contains(where: { $0.lowercased() == bundleLower })
    var preHost: String?
    if isBrowser && !deniedDomains.isEmpty {
        guard let host = readBrowserActiveHost(pid: target.pid, target: target) else {
            fail("unverified_browser_origin", "Could not verify the active browser domain before capture; declined fail-closed.")
        }
        if hostMatchesDenied(host, deniedDomains: deniedDomains) {
            fail("denied_domain", "Capture is blocked for domain \(host).")
        }
        preHost = host
    }

    guard let captured = captureWindowPng(windowId: target.id) else {
        fail("capture_failed", "Could not capture the target window.")
    }

    let ax = readVisibleAxText(pid: target.pid, target: target)
    let pointer = computePointer(target: target, imageWidth: captured.width, imageHeight: captured.height)

    // TOCTOU re-check covers both pixel capture and AX extraction.
    if isBrowser && !deniedDomains.isEmpty {
        guard let postHost = readBrowserActiveHost(pid: target.pid, target: target),
              postHost == preHost,
              !hostMatchesDenied(postHost, deniedDomains: deniedDomains) else {
            fail("origin_changed_during_capture", "The active browser tab changed during capture; discarded fail-closed.")
        }
    }

    writeJson(CaptureSuccess(
        status: "captured",
        window: target,
        imageWidth: captured.width,
        imageHeight: captured.height,
        pngBase64: captured.png.base64EncodedString(),
        axText: ax.text,
        axTruncated: ax.truncated,
        pointer: pointer,
        capturedAt: ISO8601DateFormatter().string(from: Date())
    ))

case "capture-region":
    guard CGPreflightScreenCaptureAccess() else {
        fail("screen_recording_denied", "Allow Screen Recording for Overseer in System Settings.")
    }
    let excludePid = Int32(flags["--exclude-pid"] ?? "") ?? ProcessInfo.processInfo.processIdentifier
    let allowMessaging = bools.contains("--allow-messaging")
    let extraDeniedBundles = Set(splitCsv(flags["--denied-bundles"]))
    let deniedTitles = splitCsv(flags["--denied-titles"])
    let deniedDomains = splitCsv(flags["--denied-domains"])

    let regionRect: CGRect
    if let rawRect = flags["--rect"] {
        guard let parsed = parseRectFlag(rawRect) else {
            fail("invalid_rect", "Region rect must be x,y,w,h with width and height at least 8.")
        }
        regionRect = parsed
    } else {
        guard let selected = selectRegionInteractively() else {
            fail("cancelled", "Region capture cancelled.")
        }
        regionRect = selected
    }

    let validateIntersecting: ([WindowMeta], [Int: String]?) -> [Int: String] = { windows, expectedHosts in
        var hosts: [Int: String] = [:]
        for win in windows {
            let bundleLower = win.bundleId?.lowercased() ?? ""
            if defaultDeniedBundles.contains(where: { $0.lowercased() == bundleLower }) || extraDeniedBundles.contains(bundleLower) {
                fail("denied_app", "Region capture is blocked because it overlaps \(win.ownerName).")
            }
            if !allowMessaging && messagingBundles.contains(where: { $0.lowercased() == bundleLower }) {
                fail("denied_messaging", "Region capture over \(win.ownerName) requires an explicit capture gesture.")
            }
            if !deniedTitles.isEmpty {
                var effectiveTitle = win.title
                if effectiveTitle.isEmpty && AXIsProcessTrusted(),
                   let axWin = matchAxWindow(pid: win.pid, target: win) {
                    effectiveTitle = (axAttribute(axWin, kAXTitleAttribute) as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                }
                let titleLower = effectiveTitle.lowercased()
                if !titleLower.isEmpty && deniedTitles.contains(where: { titleLower.contains($0) }) {
                    fail("denied_title", "Region capture is blocked by your window-title denylist.")
                }
            }
            let isBrowser = browserBundles.contains(where: { $0.lowercased() == bundleLower })
            if isBrowser && !deniedDomains.isEmpty {
                guard let host = readBrowserActiveHost(pid: win.pid, target: win) else {
                    fail("unverified_browser_origin", "Could not verify an overlapping browser domain; declined fail-closed.")
                }
                if hostMatchesDenied(host, deniedDomains: deniedDomains) {
                    fail("denied_domain", "Region capture is blocked for domain \(host).")
                }
                if let expectedHosts, let prev = expectedHosts[win.id], prev != host {
                    fail("origin_changed_during_capture", "An overlapping browser tab changed during region capture; discarded fail-closed.")
                }
                hosts[win.id] = host
            }
        }
        return hosts
    }

    guard let preIntersecting = listOnScreenWindowsIntersecting(regionRect, excludePid: excludePid, forPolicy: true) else {
        fail("window_list_unavailable", "Could not enumerate overlapping windows for policy verification; declined fail-closed.")
    }
    let preHosts = validateIntersecting(preIntersecting, nil)
    let labelWindows = listOnScreenWindowsIntersecting(regionRect, excludePid: excludePid, forPolicy: false) ?? []

    guard let captured = captureRegionPng(rect: regionRect) else {
        fail("capture_failed", "Could not capture the selected screen region.")
    }

    // TOCTOU post-capture check across EVERY window overlapping the region.
    guard let postIntersecting = listOnScreenWindowsIntersecting(regionRect, excludePid: excludePid, forPolicy: true) else {
        fail("window_list_unavailable", "Could not re-verify overlapping windows after region capture; discarded fail-closed.")
    }
    _ = validateIntersecting(postIntersecting, preHosts)

    let primaryWindow =
        labelWindows.first(where: { !systemChromeOwners.contains($0.ownerName) && $0.bounds.width >= 80 && $0.bounds.height >= 60 }) ??
        labelWindows.first(where: { !systemChromeOwners.contains($0.ownerName) }) ??
        labelWindows.first
    let meta = WindowMeta(
        id: primaryWindow?.id ?? 0,
        title: primaryWindow?.title.isEmpty == false ? "\(primaryWindow!.title) (region)" : "Selected region",
        bundleId: primaryWindow?.bundleId,
        ownerName: primaryWindow?.ownerName ?? "Region",
        pid: primaryWindow?.pid ?? 0,
        bounds: Bounds(x: Double(regionRect.origin.x), y: Double(regionRect.origin.y), width: Double(regionRect.width), height: Double(regionRect.height))
    )

    writeJson(CaptureSuccess(
        status: "captured",
        window: meta,
        imageWidth: captured.width,
        imageHeight: captured.height,
        pngBase64: captured.png.base64EncodedString(),
        axText: nil,
        axTruncated: false,
        pointer: nil,
        capturedAt: ISO8601DateFormatter().string(from: Date())
    ))

case "read-selection":
    guard AXIsProcessTrusted() else {
        fail("accessibility_denied", "Allow Accessibility for Overseer in System Settings to read highlighted text.")
    }
    let excludePid = Int32(flags["--exclude-pid"] ?? "") ?? ProcessInfo.processInfo.processIdentifier
    let preferredPid = flags["--preferred-pid"].flatMap { Int32($0) }
    let extraDeniedBundles = Set(splitCsv(flags["--denied-bundles"]))
    let deniedTitles = splitCsv(flags["--denied-titles"])
    let deniedDomains = splitCsv(flags["--denied-domains"])

    guard let target = resolveTargetWindow(excludePid: excludePid, preferredPid: preferredPid) else {
        fail("no_window", "No eligible foreground window is available.")
    }
    let bundleLower = target.bundleId?.lowercased() ?? ""
    if defaultDeniedBundles.contains(where: { $0.lowercased() == bundleLower }) || extraDeniedBundles.contains(bundleLower) {
        fail("denied_app", "Reading selection is blocked for \(target.ownerName).")
    }
    if messagingBundles.contains(where: { $0.lowercased() == bundleLower }) {
        fail("denied_messaging", "Reading selection from \(target.ownerName) is blocked on voice triggers.")
    }
    let titleLower = target.title.lowercased()
    if !titleLower.isEmpty && deniedTitles.contains(where: { titleLower.contains($0) }) {
        fail("denied_title", "Reading selection is blocked by your window-title denylist.")
    }
    guard let targetWindow = matchAxWindow(pid: target.pid, target: target) else {
        fail("window_changed_during_capture", "Could not verify the authorized window; declined fail-closed.")
    }
    let isBrowser = browserBundles.contains(where: { $0.lowercased() == bundleLower })
    var preHost: String?
    if isBrowser && !deniedDomains.isEmpty {
        guard let host = readBrowserActiveHost(window: targetWindow) else {
            fail("unverified_browser_origin", "Could not verify the active browser domain; declined fail-closed.")
        }
        if hostMatchesDenied(host, deniedDomains: deniedDomains) {
            fail("denied_domain", "Reading selection is blocked for domain \(host).")
        }
        preHost = host
    }
    // Strictly same-PID focused element AXSelectedText bound to the policy-checked target window.
    let resolveTargetAxWindowTitle: (AXUIElement) -> String? = { element in
        guard let winObj = axAttribute(element, kAXWindowAttribute),
              CFGetTypeID(winObj) == AXUIElementGetTypeID(),
              CFEqual(winObj as! AXUIElement, targetWindow) else { return nil }
        return (axAttribute(targetWindow, kAXTitleAttribute) as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    let appElement = AXUIElementCreateApplication(target.pid)
    guard let focusedObj = axAttribute(appElement, kAXFocusedUIElementAttribute),
          CFGetTypeID(focusedObj) == AXUIElementGetTypeID() else {
        fail("no_selection", "No focused text element found in \(target.ownerName).")
    }
    let focused = focusedObj as! AXUIElement
    guard let preAxTitle = resolveTargetAxWindowTitle(focused) else {
        fail("window_changed_during_capture", "Focused element did not match the authorized window; declined fail-closed.")
    }
    if !deniedTitles.isEmpty {
        let candidateTitles = [target.title, preAxTitle].map { $0.lowercased() }.filter { !$0.isEmpty }
        if candidateTitles.isEmpty {
            fail("unverified_window_title", "Could not verify the foreground window title against your denylist; declined fail-closed.")
        }
        if candidateTitles.contains(where: { candidate in deniedTitles.contains(where: { candidate.contains($0) }) }) {
            fail("denied_title", "Reading selection is blocked by your window-title denylist.")
        }
    }
    guard let rawSelected = axAttribute(focused, kAXSelectedTextAttribute) as? String else {
        fail("no_selection", "Nothing is highlighted in \(target.ownerName).")
    }
    let trimmed = rawSelected.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
        fail("no_selection", "Nothing is highlighted in \(target.ownerName).")
    }
    guard let postFocusedTitle = resolveTargetAxWindowTitle(focused),
          postFocusedTitle == preAxTitle,
          let postFocusedObj = axAttribute(appElement, kAXFocusedUIElementAttribute),
          CFGetTypeID(postFocusedObj) == AXUIElementGetTypeID(),
          let postCurrentTitle = resolveTargetAxWindowTitle(postFocusedObj as! AXUIElement),
          postCurrentTitle == preAxTitle else {
        fail("window_changed_during_capture", "Focused window changed while reading selection; discarded fail-closed.")
    }
    if isBrowser && !deniedDomains.isEmpty {
        guard let postHost = readBrowserActiveHost(window: targetWindow),
              postHost == preHost,
              !hostMatchesDenied(postHost, deniedDomains: deniedDomains) else {
            fail("origin_changed_during_capture", "The active browser tab changed while reading selection; discarded fail-closed.")
        }
    }
    writeJson(SelectionSuccess(
        status: "selected_text",
        text: String(trimmed.prefix(maxAxChars)),
        appName: target.ownerName,
        windowTitle: target.title.isEmpty ? preAxTitle : target.title
    ))

default:
    fail("invalid_command", "Unsupported snapshot command: \(command)")
}
