import Foundation

/// What `GET /v1/alerts` answers. `reminders`, `items` and `pendingDecisions` leave out what this
/// iPad reported as shown. `due` lists every due reminder, and `scheduled` the next ones.
struct OwnerAlertList: Decodable {
  /// Who wrote and what, as the daemon worded it. An older one leaves it out.
  struct Alert: Decodable { let title: String, text: String }
  struct Item: Decodable { let itemId: String, errandId: String?, job: String?, alert: Alert? }
  struct Card: Decodable { let cardId: String, revision: Int, alert: Alert? }
  struct Reminder: Decodable { let id: String }
  struct Due: Decodable { let id: String, reminderId: String, title: String, dueAt: String }
  struct Slot: Decodable { let reminderId: String, title: String, dueAt: String }

  let current: [String]
  let items: [Item]
  let pendingDecisions: [Card]
  let reminders: [Reminder]
  let due: [Due]
  let scheduled: [Slot]
}

struct OwnerAlert {
  /// A reminder keeps one ID for one due time, whether iPadOS or the daemon announces it first.
  let id: String
  let receipt: String
  let title: String
  let body: String
  var at: Date?
  /// Where a tap leads. The ID of a due reminder is not known before it is due, so one that was
  /// scheduled names the reminder and the time instead.
  let target: [String: Any]
}

/// Decides what to post, arm and take down, so that each entry alerts once on this iPad.
struct OwnerAlertPlan {
  private(set) var post: [OwnerAlert] = []
  private(set) var arm: [OwnerAlert] = []
  private(set) var shown: [String] = []
  private(set) var takeDown: [String] = []
  private(set) var disarm: [String] = []
  /// What this iPad already announced or handed to iPadOS, as far as it still matters.
  private(set) var announced: Set<String> = []

  init(
    _ alerts: OwnerAlertList, delivered: Set<String>, pending: [String: String],
    announced earlier: Set<String>, now: Date, grace: TimeInterval
  ) {
    var keep = Set(alerts.current)
    let unreported = Set(alerts.reminders.map(\.id))
    for due in alerts.due {
      let id = Self.slot(due.reminderId, due.dueAt)
      keep.insert(id)
      let receipt = "reminder:" + due.id
      let late = Self.date(due.dueAt).map { now.timeIntervalSince($0) } ?? .infinity
      if pending[id] != nil, late < grace {
        // iPadOS is about to show it. The next read reports it.
        continue
      }
      let fired = delivered.contains(id) || (earlier.contains(id) && pending[id] == nil)
      guard unreported.contains(due.id) else { continue }
      if fired {
        shown.append(receipt)
      } else {
        post.append(
          OwnerAlert(
            id: id, receipt: receipt, title: "Reminder", body: due.title,
            target: ["reminderId": due.id]))
      }
    }
    for slot in alerts.scheduled {
      guard let at = Self.date(slot.dueAt) else { continue }
      let id = Self.slot(slot.reminderId, slot.dueAt)
      keep.insert(id)
      if pending[id] == slot.title || delivered.contains(id) { continue }
      if at <= now, pending[id] == nil, earlier.contains(id) { continue }
      arm.append(
        OwnerAlert(
          id: id, receipt: "", title: "Reminder", body: slot.title, at: at,
          target: ["reminderId": "\(slot.reminderId)@\(slot.dueAt)"]))
    }
    for card in alerts.pendingDecisions {
      add(
        "card:\(card.cardId):\(card.revision)", card.alert, "A phone errand needs your decision.",
        delivered.union(earlier),
        ["cardId": card.cardId, "revision": card.revision])
    }
    for item in alerts.items {
      let body =
        switch item.job {
        case "finished": "A job you handed over is finished."
        case "failed": "A job you handed over could not be finished."
        case "needs_decision": "A job you handed over needs your decision."
        default:
          item.errandId == nil
            ? "Open Overseer to review this update." : "A phone errand has a result for you."
        }
      add("item:" + item.itemId, item.alert, body, delivered.union(earlier), ["itemId": item.itemId])
    }
    takeDown = delivered.subtracting(keep).sorted()
    disarm = Set(pending.keys).subtracting(keep).sorted()
    announced = earlier.intersection(keep)
  }

  private mutating func add(
    _ key: String, _ alert: OwnerAlertList.Alert?, _ body: String, _ announced: Set<String>, _ target: [String: Any]
  ) {
    if announced.contains(key) {
      shown.append(key)
    } else {
      post.append(
        OwnerAlert(
          id: key, receipt: key, title: alert?.title ?? "Overseer", body: alert?.text ?? body,
          target: target))
    }
  }

  private static func slot(_ reminderId: String, _ dueAt: String) -> String {
    let ms = date(dueAt).map { String(Int64(($0.timeIntervalSince1970 * 1000).rounded())) }
    return "slot:\(reminderId):\(ms ?? dueAt)"
  }

  private static func date(_ value: String) -> Date? {
    try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value)
  }
}
