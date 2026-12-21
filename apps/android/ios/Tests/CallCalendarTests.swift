import Foundation

@main
struct CallCalendarTests {
  static func main() throws {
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

    func frame(_ events: [[String: Any]]) throws -> [String: Any] {
      let text = try CallCalendarWindow.frame(sessionId: "thread", epoch: 5, events: events)
      return try JSONSerialization.jsonObject(with: Data(text.utf8)) as! [String: Any]
    }
    var events = Array(repeating: dates, count: 500)
    let snapshot = try frame(events)
    precondition(snapshot["type"] as? String == "call.calendar")
    precondition(snapshot["sessionId"] as? String == "thread")
    precondition(snapshot["connectionEpoch"] as? Int == 5)
    precondition((snapshot["events"] as? [Any])?.count == events.count)
    precondition(snapshot["overflow"] == nil)
    events.append(["title": String(repeating: "日", count: 1_400_000)])
    let overflow = try frame(events)
    precondition(overflow["overflow"] as? Bool == true)
    precondition((overflow["events"] as? [Any])?.isEmpty == true)
    print("Call calendar tests passed")
  }
}
