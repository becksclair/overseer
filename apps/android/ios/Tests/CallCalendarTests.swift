import Foundation

// swiftc -parse-as-library apps/android/ios/App/App/CallCalendar.swift \
//   apps/android/ios/Tests/CallCalendarTests.swift -o /tmp/call-calendar-tests

@main
struct CallCalendarTests {
  static func main() async throws {
    try snapshots()
    scopes()
    await withTaskGroup(of: Void.self) { group in
      for test in WatchTests.all { group.addTask { await test() } }
    }
    print("Call calendar tests passed")
  }

  static func scopes() {
    func scope(_ calendars: [String], _ events: [[String: Any]] = []) -> String {
      CallCalendarSnapshot(calendars: calendars, events: events).scope
    }
    // A fixed value, so that a restart or an update cannot change it unnoticed.
    precondition(scope(["work", "home"]) == "6c6234e0973dfe9c")
    precondition(scope(["home", "work"]) == scope(["work", "home"]))
    precondition(scope(["home", "work"], [["title": "Lunch"]]) == scope(["home", "work"]))
    precondition(scope(["home"]) != scope(["home", "work"]))

    // A calendar that disappears during the read must not leave its scope or its events behind.
    var sets = [["home", "work"], ["home"], ["home"]]
    let read = CallCalendarSnapshot.read(
      { sets.removeFirst() }, id: { $0 }, events: { $0.map { ["title": $0] } })!
    precondition(sets.isEmpty && read.scope == scope(["home"]))
    precondition(read.events.map { $0["title"] as? String } == ["home"])
    let none = CallCalendarSnapshot.read(
      { [String]() }, id: { $0 },
      events: { _ in preconditionFailure("read without a calendar") })
    precondition(none == nil)
  }

  static func snapshots() throws {
    let now = try Date("2026-03-29T12:00:00Z", strategy: .iso8601)
    let window = CallCalendarWindow(now: now, zone: TimeZone(identifier: "Europe/Madrid")!)!
    precondition(window.start.ISO8601Format() == "2026-03-26T23:00:00Z")
    precondition(window.end.ISO8601Format() == "2026-04-01T22:00:00Z")
    let dates = window.event(
      title: nil, begin: window.start, finish: window.end, allDay: true,
      canceled: false, declined: false)!
    precondition(dates["start"] as? String == "2026-03-27")
    precondition(dates["endExclusive"] as? String == "2026-04-02")
    precondition(dates["title"] as? String == "" && dates["allDay"] as? Bool == true)
    precondition(dates.count == 4)

    func timed(_ begin: Date, _ finish: Date, canceled: Bool = false, declined: Bool = false)
      -> [String: Any]?
    {
      window.event(
        title: "Test", begin: begin, finish: finish, allDay: false,
        canceled: canceled, declined: declined)
    }
    let before = window.start.addingTimeInterval(-60)
    precondition(timed(before, window.start) == nil)
    precondition(timed(window.end, window.end.addingTimeInterval(60)) == nil)
    precondition(timed(before, now, canceled: true) == nil)
    precondition(timed(before, now, declined: true) == nil)
    let overlap = timed(before, now)!
    precondition(overlap["start"] as? String == "2026-03-26T22:59:00Z")
    precondition(overlap["endExclusive"] as? String == "2026-03-29T12:00:00Z")

    func frame(_ events: [[String: Any]]?) throws -> [String: Any] {
      let text = try CallCalendarWindow.frame(
        sessionId: "thread", epoch: 5, zone: TimeZone(identifier: "Europe/Madrid")!,
        snapshot: events.map { CallCalendarSnapshot(calendars: ["work", "home"], events: $0) })
      return try JSONSerialization.jsonObject(with: Data(text.utf8)) as! [String: Any]
    }
    var events = Array(repeating: dates, count: 500)
    let snapshot = try frame(events)
    precondition(snapshot["type"] as? String == "call.calendar")
    precondition(snapshot["sessionId"] as? String == "thread")
    precondition(snapshot["connectionEpoch"] as? Int == 5)
    precondition((snapshot["events"] as? [Any])?.count == events.count)
    precondition(snapshot["overflow"] == nil && snapshot["shared"] == nil)
    precondition(snapshot["timeZone"] as? String == "Europe/Madrid")
    let empty = try frame([])
    precondition((empty["events"] as? [Any])?.isEmpty == true && empty["shared"] == nil)
    let withdrawn = try frame(nil)
    precondition((withdrawn["events"] as? [Any])?.isEmpty == true)
    precondition(withdrawn["shared"] as? Bool == false && withdrawn["timeZone"] == nil)
    precondition(withdrawn["scope"] == nil)
    events.append(["title": String(repeating: "日", count: 1_400_000)])
    let overflow = try frame(events)
    precondition(overflow["overflow"] as? Bool == true)
    precondition(overflow["scope"] as? String == snapshot["scope"] as? String)
    precondition((overflow["events"] as? [Any])?.isEmpty == true)
  }
}

/// Drives the watch with a fake calendar. Frames are the plan titles, or "withdrawn".
@MainActor final class WatchTests {
  static let all: [@Sendable () async -> Void] = [
    { await burst() }, { await limit() }, { await deletion() }, { await changeDuringRead() },
    { await optOut() }, { await noSharing() }, { await unreadable() }, { await rollover() },
    { await reconnect() }, { await deselect() },
  ]

  var plans = "Lunch"
  var selection: Set<String> = ["home"]
  var readable = true
  var scoped = false
  var midnight: Date?
  var readTime = Duration.zero
  var changed: (@MainActor () -> Void)?
  var reads = 0
  var registrations = 0
  var sent: [String] = []

  func watch() -> CallCalendarWatch {
    let device = CallCalendarWatch.Device(
      selection: { self.selection },
      observe: { changed in
        precondition(self.changed == nil, "one observer at a time")
        self.registrations += 1
        self.changed = changed
        return { self.changed = nil }
      },
      frame: { selected in
        guard !selected.isEmpty, self.readable else { return "withdrawn" }
        self.reads += 1
        let plans = self.plans
        try? await Task.sleep(for: self.readTime)
        return self.scoped ? plans + " " + selected.sorted().joined(separator: ",") : plans
      },
      midnight: { self.midnight })
    let watch = CallCalendarWatch(device) { self.sent.append($0) }
    watch.update()
    return watch
  }

  func wait(_ milliseconds: Int) async { try? await Task.sleep(for: .milliseconds(milliseconds)) }

  func expect(_ frames: [String], _ line: UInt = #line) {
    precondition(sent == frames, "sent \(sent)", line: line)
  }

  static func burst() async {
    let test = WatchTests()
    let watch = test.watch()
    await test.wait(100)
    for index in 0..<40 {
      test.plans = "Lunch \(index)"
      test.changed?()
      await test.wait(5)
    }
    await test.wait(900)
    test.expect(["Lunch", "Lunch 39"])
    precondition(test.reads == 2)
    test.changed?()
    await test.wait(900)
    test.expect(["Lunch", "Lunch 39"])
    precondition(test.reads == 3)
    watch.stop()
  }

  static func limit() async {
    let test = WatchTests()
    let watch = test.watch()
    await test.wait(100)
    for index in 0..<30 {
      test.plans = "Lunch \(index)"
      test.changed?()
      await test.wait(100)
    }
    precondition(test.sent.count == 2, "\(test.sent)")
    await test.wait(900)
    precondition(test.sent.count == 3 && test.sent.last == "Lunch 29", "\(test.sent)")
    watch.stop()
  }

  static func deletion() async {
    let test = WatchTests()
    let watch = test.watch()
    await test.wait(100)
    test.plans = ""
    test.changed?()
    await test.wait(900)
    test.expect(["Lunch", ""])
    watch.stop()
  }

  static func changeDuringRead() async {
    let test = WatchTests()
    test.readTime = .milliseconds(900)
    let watch = test.watch()
    await test.wait(200)
    test.plans = "Dinner"
    test.changed?()
    await test.wait(2_400)
    test.expect(["Lunch", "Dinner"])
    watch.stop()
  }

  static func optOut() async {
    let test = WatchTests()
    test.readTime = .milliseconds(200)
    let watch = test.watch()
    await test.wait(400)
    test.changed?()
    await test.wait(600)
    test.selection = []
    watch.update()
    await test.wait(400)
    test.expect(["Lunch", "withdrawn"])
    precondition(test.changed == nil)
    test.selection = ["work"]
    watch.update()
    await test.wait(400)
    test.expect(["Lunch", "withdrawn", "Lunch"])
    precondition(test.changed != nil && test.registrations == 2)
    watch.stop()
  }

  static func noSharing() async {
    let test = WatchTests()
    test.selection = []
    let watch = test.watch()
    await test.wait(300)
    test.expect(["withdrawn"])
    precondition(test.reads + test.registrations == 0)
    watch.stop()
  }

  static func unreadable() async {
    let test = WatchTests()
    let watch = test.watch()
    await test.wait(100)
    test.readable = false
    test.changed?()
    await test.wait(900)
    test.expect(["Lunch", "withdrawn"])
    watch.stop()
  }

  static func rollover() async {
    let test = WatchTests()
    test.midnight = Date().addingTimeInterval(1.2)
    let watch = test.watch()
    await test.wait(100)
    test.midnight = Date().addingTimeInterval(86_400)
    test.plans = "New day"
    await test.wait(700)
    test.expect(["Lunch"])
    await test.wait(1_700)
    test.expect(["Lunch", "New day"])
    precondition(test.reads == 2)
    watch.stop()
  }

  static func reconnect() async {
    let test = WatchTests()
    test.midnight = Date().addingTimeInterval(1)
    let first = test.watch()
    await test.wait(100)
    let stale = test.changed
    test.plans = "Dinner"
    stale?()
    first.stop()
    precondition(test.changed == nil)
    stale?()
    first.update()
    await test.wait(2_000)
    test.expect(["Lunch"])
    precondition(test.reads == 1)
    let second = test.watch()
    await test.wait(900)
    test.expect(["Lunch", "Dinner"])
    second.stop()
  }

  static func deselect() async {
    let test = WatchTests()
    test.selection = ["home", "work"]
    test.scoped = true
    let watch = test.watch()
    await test.wait(100)
    test.plans = ""
    test.changed?()
    await test.wait(900)
    test.selection = ["home"]
    watch.update()
    await test.wait(100)
    test.expect(["Lunch home,work", " home,work", " home"])
    precondition(test.registrations == 1)
    watch.stop()
  }
}
