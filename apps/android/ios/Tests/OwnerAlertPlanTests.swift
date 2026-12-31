import Foundation

// swiftc -parse-as-library apps/android/ios/App/App/OwnerAlertPlan.swift \
//   apps/android/ios/Tests/OwnerAlertPlanTests.swift -o /tmp/owner-alert-plan-tests

private let dueAt = "2026-12-24T10:00:00.000Z"
private let due = try! Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(dueAt)
private let slot = "slot:vet:\(Int64(due.timeIntervalSince1970 * 1000))"

/// The iPad and the daemon, with iPadOS showing an armed reminder once its time comes.
private struct Lab {
  var now = due.addingTimeInterval(-60)
  var delivered: Set<String> = []
  var pending: [String: (body: String, at: Date)] = [:]
  var announced: Set<String> = []
  var receipts: Set<String> = []
  var alerted: [String] = []
  var running = true

  mutating func pass(_ seconds: TimeInterval) {
    now += seconds
    for (id, armed) in pending where armed.at <= now && running {
      pending[id] = nil
      delivered.insert(id)
      alerted.append(armed.body)
    }
  }

  mutating func sync(
    due: [(id: String, title: String)] = [], scheduled: [(title: String, at: String)] = [],
    items: String = "", cards: String = "", current: [String] = []
  ) {
    let reminders = due.filter { !receipts.contains("reminder:" + $0.id) }
    let list = """
      {"current": \(json(due.map { "reminder:" + $0.id } + current)),
       "items": [\(items)], "pendingDecisions": [\(cards)],
       "reminders": [\(reminders.map { "{\"id\":\"\($0.id)\"}" }.joined(separator: ","))],
       "due": [\(due.map { "{\"id\":\"\($0.id)\",\"reminderId\":\"vet\",\"title\":\"\($0.title)\",\"dueAt\":\"\(dueAt)\"}" }.joined(separator: ","))],
       "scheduled": [\(scheduled.map { "{\"reminderId\":\"vet\",\"title\":\"\($0.title)\",\"dueAt\":\"\($0.at)\"}" }.joined(separator: ","))]}
      """
    let plan = OwnerAlertPlan(
      try! JSONDecoder().decode(OwnerAlertList.self, from: Data(list.utf8)), delivered: delivered,
      pending: pending.mapValues(\.body), announced: announced, now: now, grace: 10)
    delivered.subtract(plan.takeDown)
    for id in plan.disarm { pending[id] = nil }
    announced = plan.announced
    for alert in plan.arm {
      precondition(alert.target["reminderId"] as? String == "vet@" + Self.iso(alert.at!))
      pending[alert.id] = (alert.body, alert.at!)
      announced.insert(alert.id)
    }
    for alert in plan.post {
      pending[alert.id] = nil
      delivered.insert(alert.id)
      alerted.append(alert.body)
      announced.insert(alert.id)
      receipts.insert(alert.receipt)
    }
    receipts.formUnion(plan.shown)
  }

  private static func iso(_ date: Date) -> String {
    date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
  }

  private func json(_ keys: [String]) -> String {
    String(decoding: try! JSONEncoder().encode(keys), as: UTF8.self)
  }
}

@main
struct OwnerAlertPlanTests {
  static func main() {
    armedAheadAlertsOnce()
    setElsewhereJustBefore()
    dismissedBeforeTheReceipt()
    movedOrDoneElsewhere()
    neverShownWhileOff()
    resultsAndDecisions()
    wordsOfTheDaemon()
    print("Owner alert plan tests passed")
  }

  static func armedAheadAlertsOnce() {
    var lab = Lab()
    lab.sync(scheduled: [("Call the vet", dueAt)])
    precondition(Set(lab.pending.keys) == [slot])
    lab.sync(scheduled: [("Call the vet!", dueAt)])
    precondition(lab.pending[slot]?.body == "Call the vet!")
    lab.pass(61)
    lab.sync(due: [("run", "Call the vet!")])
    precondition(lab.alerted == ["Call the vet!"] && lab.receipts == ["reminder:run"])
    lab.pass(5)
    lab.sync(due: [("run", "Call the vet!")])
    precondition(lab.alerted.count == 1 && lab.delivered == [slot])
    lab.sync()
    precondition(lab.delivered.isEmpty && lab.announced.isEmpty)
  }

  static func setElsewhereJustBefore() {
    var lab = Lab(now: due.addingTimeInterval(2))
    lab.sync(due: [("run", "Call the vet")])
    precondition(lab.alerted == ["Call the vet"] && lab.receipts == ["reminder:run"])
    // iPadOS is a moment late with one that was armed.
    lab = Lab()
    lab.sync(scheduled: [("Call the vet", dueAt)])
    lab.running = false
    lab.pass(61)
    lab.sync(due: [("run", "Call the vet")])
    precondition(lab.alerted.isEmpty && lab.receipts.isEmpty)
    lab.running = true
    lab.pass(1)
    lab.sync(due: [("run", "Call the vet")])
    precondition(lab.alerted.count == 1 && lab.receipts == ["reminder:run"])
  }

  static func dismissedBeforeTheReceipt() {
    var lab = Lab()
    lab.sync(scheduled: [("Call the vet", dueAt)])
    lab.pass(61)
    lab.delivered = []
    lab.sync(due: [("run", "Call the vet")])
    precondition(lab.alerted.count == 1 && lab.receipts == ["reminder:run"])
  }

  static func movedOrDoneElsewhere() {
    var lab = Lab()
    lab.sync(scheduled: [("Call the vet", dueAt)])
    lab.sync(scheduled: [("Call the vet", "2026-12-24T11:00:00.000Z")])
    precondition(lab.pending.count == 1 && lab.pending[slot] == nil)
    lab.sync()
    precondition(lab.pending.isEmpty)
    lab.pass(7200)
    precondition(lab.alerted.isEmpty)
  }

  /// iPadOS did not show an armed reminder in time, so the next read does.
  static func neverShownWhileOff() {
    var lab = Lab()
    lab.sync(scheduled: [("Call the vet", dueAt)])
    lab.running = false
    lab.pass(600)
    lab.sync(due: [("run", "Call the vet")])
    precondition(lab.alerted.count == 1 && lab.pending.isEmpty)
  }

  static func resultsAndDecisions() {
    var lab = Lab()
    let item = { (id: String, job: String) in "{\"itemId\":\"\(id)\"\(job)}" }
    let current = ["item:a", "item:b", "item:d", "card:c:2"]
    for _ in 1...2 {
      lab.sync(
        items: [
          item("a", ",\"errandId\":\"e\""), item("b", ",\"job\":\"finished\""), item("d", ""),
        ].joined(separator: ","),
        cards: "{\"cardId\":\"c\",\"revision\":2}", current: current)
      // The receipt was lost, and the owner dismissed one.
      lab.delivered.remove("item:a")
    }
    precondition(
      lab.alerted == [
        "A phone errand needs your decision.", "A phone errand has a result for you.",
        "A job you handed over is finished.", "Open Overseer to review this update.",
      ])
    lab.sync(current: ["card:c:2"])
    precondition(lab.delivered == ["card:c:2"])
  }

  static func wordsOfTheDaemon() {
    var lab = Lab()
    lab.sync(
      items:
        "{\"itemId\":\"a\",\"job\":\"finished\",\"alert\":{\"title\":\"Marta\",\"text\":\"Ya hay limones.\"}}",
      cards:
        "{\"cardId\":\"c\",\"revision\":2,\"alert\":{\"title\":\"Marta\",\"text\":\"¿A las nueve?\"}}",
      current: ["item:a", "card:c:2"])
    precondition(lab.alerted == ["¿A las nueve?", "Ya hay limones."])
  }
}
