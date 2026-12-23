import CryptoKit
import Foundation

/// The events of the shared calendars and a fingerprint of which calendars those are. The scope
/// tells a calendar that is no longer shared from cancelled plans, without naming any calendar.
struct CallCalendarSnapshot {
  let scope: String
  let events: [[String: Any]]

  init(calendars: [String], events: [[String: Any]]) {
    let digest = SHA256.hash(data: Data(calendars.sorted().joined(separator: "\n").utf8))
    scope = digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    self.events = events
  }

  /// The scope must cover exactly the calendars the events came from, so a changed set reads again.
  static func read<Source>(
    _ calendars: () -> [Source], id: (Source) -> String, events: ([Source]) -> [[String: Any]]
  ) -> Self? {
    var covered = calendars()
    // Never read events for an empty selection. EventKit would treat it as every calendar.
    while !covered.isEmpty {
      let found = events(covered)
      let now = calendars()
      let identifiers = now.map(id).sorted()
      if identifiers == covered.map(id).sorted() {
        return Self(calendars: identifiers, events: found)
      }
      covered = now
    }
    return nil
  }
}

struct CallCalendarWindow {
  let start: Date
  let end: Date
  private let day: Date.ISO8601FormatStyle

  init?(now: Date, zone: TimeZone) {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    guard let first = calendar.date(byAdding: .day, value: -2, to: now),
      let after = calendar.date(byAdding: .day, value: 4, to: now)
    else { return nil }
    start = calendar.startOfDay(for: first)
    end = calendar.startOfDay(for: after)
    day = Date.ISO8601FormatStyle(timeZone: zone).year().month().day()
  }

  func event(
    title: String?, begin: Date, finish: Date, allDay: Bool, canceled: Bool, declined: Bool
  )
    -> [String: Any]?
  {
    guard !canceled, !declined, finish > begin, finish > start, begin < end else { return nil }
    return [
      "title": title ?? "", "allDay": allDay,
      "start": allDay ? begin.formatted(day) : begin.ISO8601Format(),
      "endExclusive": allDay ? finish.formatted(day) : finish.ISO8601Format(),
    ]
  }

  static let controlBytes = 4 * 1024 * 1024

  /// Without a snapshot, sharing ended or the calendar cannot be read. An empty snapshot means that
  /// no plans are left. Equal calendars produce equal frames.
  static func frame(
    sessionId: String, epoch: Int, zone: TimeZone, snapshot: CallCalendarSnapshot?
  ) throws -> String {
    var frame: [String: Any] = [
      "type": "call.calendar", "sessionId": sessionId, "connectionEpoch": epoch,
      "events": snapshot?.events ?? [],
    ]
    if let snapshot {
      frame["scope"] = snapshot.scope
      frame["timeZone"] = zone.identifier
    } else {
      frame["shared"] = false
    }
    var data = try JSONSerialization.data(withJSONObject: frame, options: .sortedKeys)
    if data.count > controlBytes {
      frame["events"] = []
      frame["overflow"] = true
      data = try JSONSerialization.data(withJSONObject: frame, options: .sortedKeys)
    }
    return String(decoding: data, as: UTF8.self)
  }
}

/// Keeps one private call's calendar current. Sends it at call start and again after a change.
@MainActor final class CallCalendarWatch {
  struct Device {
    /// The chosen calendars. None means that sharing is off.
    var selection: @MainActor () -> Set<String>
    /// Reports calendar, clock and time zone changes until the returned closure runs.
    var observe: @MainActor (_ changed: @escaping @MainActor () -> Void) -> @MainActor () -> Void
    /// The current frame, or a withdrawal when there is no selection or the calendar cannot be read.
    var frame: @MainActor (Set<String>) async -> String?
    var midnight: @MainActor () -> Date?
  }

  // A calendar sync reports many changes. Wait for it to settle, but never longer than the limit.
  static let settle = Duration.milliseconds(500)
  static let limit = Duration.seconds(2)

  private let device: Device
  private let send: @MainActor (String) -> Void
  private var stopObserving: (@MainActor () -> Void)?
  private var pending: Task<Void, Never>?
  private var midnight: Task<Void, Never>?
  private var firstChange: ContinuousClock.Instant?
  private var reading = false
  private var stale = false
  private var stopped = false
  private var sent: String?

  init(_ device: Device, send: @escaping @MainActor (String) -> Void) {
    self.device = device
    self.send = send
  }

  /// Also applies a change of the chosen calendars at once.
  func update() { schedule(after: .zero) }

  func stop() {
    stopped = true
    pending?.cancel()
    ignore()
  }

  private func changed() {
    let now = ContinuousClock.now
    let first = firstChange ?? now
    firstChange = first
    schedule(after: min(Self.settle, max(.zero, now.duration(to: first + Self.limit))))
  }

  private func schedule(after delay: Duration) {
    guard !stopped else { return }
    pending?.cancel()
    pending = Task { [weak self] in
      if delay > .zero { try? await Task.sleep(for: delay) }
      guard !Task.isCancelled else { return }
      await self?.refresh()
    }
  }

  private func refresh() async {
    guard !stopped else { return }
    firstChange = nil
    // Reads never overlap, so an older state cannot arrive after a newer one.
    guard !reading else {
      stale = true
      return
    }
    reading = true
    repeat {
      stale = false
      let selection = device.selection()
      // Observe before the read, so that a change during it is not missed.
      if selection.isEmpty { ignore() } else { observe() }
      let frame = await device.frame(selection)
      if stopped { break }
      if selection != device.selection() {
        stale = true
      } else if let frame, frame != sent {
        sent = frame
        send(frame)
      }
    } while stale
    reading = false
  }

  private func observe() {
    if stopObserving == nil { stopObserving = device.observe { [weak self] in self?.changed() } }
    midnight?.cancel()
    midnight = Task { [weak self, next = device.midnight()] in
      guard let next else { return }
      try? await Task.sleep(for: .seconds(max(1, next.timeIntervalSinceNow)))
      if !Task.isCancelled { self?.changed() }
    }
  }

  private func ignore() {
    midnight?.cancel()
    midnight = nil
    stopObserving?()
    stopObserving = nil
  }
}

#if canImport(EventKitUI)
  import Capacitor
  import EventKit
  import EventKitUI
  import UIKit

  enum CallCalendar {
    static let key = "selectedCallCalendarIDs"

    static var allowed: Bool { EKEventStore.authorizationStatus(for: .event) == .fullAccess }

    static var selection: Set<String> {
      guard allowed else { return [] }
      return Set(UserDefaults.standard.stringArray(forKey: key) ?? [])
    }

    static let selectionChanged = Notification.Name("CallCalendarSelectionChanged")

    static func select(_ identifiers: [String]) {
      UserDefaults.standard.set(identifiers, forKey: key)
      NotificationCenter.default.post(name: selectionChanged, object: nil)
    }

    @MainActor static func device(sessionId: String, epoch: Int) -> CallCalendarWatch.Device {
      // One store for the call. EventKit reports a store's changes only while it exists.
      var store: EKEventStore?
      return .init(
        selection: { selection },
        observe: { changed in
          let current = EKEventStore()
          store = current
          let center = NotificationCenter.default
          let observers = [
            (Notification.Name.EKEventStoreChanged, current as AnyObject?),
            (.NSSystemTimeZoneDidChange, nil), (.NSSystemClockDidChange, nil),
          ].map { name, object in
            center.addObserver(forName: name, object: object, queue: .main) { _ in
              MainActor.assumeIsolated { changed() }
            }
          }
          return {
            observers.forEach(center.removeObserver)
            store = nil
          }
        },
        frame: { selected in
          let current = store
          return await Task.detached(priority: .utility) {
            let zone = TimeZone.current
            return try? CallCalendarWindow.frame(
              sessionId: sessionId, epoch: epoch, zone: zone,
              snapshot: current.flatMap { read($0, selected: selected, zone: zone) })
          }.value
        },
        midnight: {
          Calendar.current.nextDate(
            after: Date(), matching: DateComponents(hour: 0), matchingPolicy: .nextTime)
        })
    }

    private static func read(_ store: EKEventStore, selected: Set<String>, zone: TimeZone)
      -> CallCalendarSnapshot?
    {
      guard !selected.isEmpty, allowed,
        let window = CallCalendarWindow(now: Date(), zone: zone)
      else { return nil }
      return CallCalendarSnapshot.read(
        { store.calendars(for: .event).filter { selected.contains($0.calendarIdentifier) } },
        id: { $0.calendarIdentifier },
        events: { events(store, in: $0, window: window) })
    }

    private static func events(
      _ store: EKEventStore, in calendars: [EKCalendar], window: CallCalendarWindow
    ) -> [[String: Any]] {
      let predicate = store.predicateForEvents(
        withStart: window.start, end: window.end, calendars: calendars)
      // EventKit returns no fixed order. The same calendar must not look changed.
      let events = store.events(matching: predicate).sorted {
        ($0.startDate, $0.endDate, $0.isAllDay ? 1 : 0, $0.title ?? "")
          < ($1.startDate, $1.endDate, $1.isAllDay ? 1 : 0, $1.title ?? "")
      }
      return events.compactMap { event in
        guard let begin = event.startDate, let finish = event.endDate else { return nil }
        let declined =
          event.attendees?.contains {
            $0.isCurrentUser && $0.participantStatus == .declined
          } == true
        return window.event(
          title: event.title, begin: begin, finish: finish, allDay: event.isAllDay,
          canceled: event.status == .canceled, declined: declined)
      }
    }
  }

  // EventKit does not expose Calendar.app's visibility switches. Only explicitly chosen calendars
  // are visible to Overseer, including after a new account is added to the iPad.
  @MainActor final class CallCalendarSettings: NSObject, @MainActor EKCalendarChooserDelegate {
    private var pending: CAPPluginCall?

    private var preferences: [String: Any] {
      [
        "enabled": !CallCalendar.selection.isEmpty,
        "permission": CallCalendar.allowed ? "allowed" : "off",
      ]
    }

    func configure(_ call: CAPPluginCall, from parent: UIViewController?) async {
      if call.getBool("settings") == true,
        let url = URL(string: UIApplication.openSettingsURLString)
      {
        await UIApplication.shared.open(url)
      }
      guard let enabled = call.getBool("enabled") else {
        call.resolve(preferences)
        return
      }
      guard pending == nil else {
        call.reject("Finish choosing calendars first.")
        return
      }
      guard enabled else {
        CallCalendar.select([])
        call.resolve(preferences)
        return
      }
      pending = call
      let store = EKEventStore()
      if !CallCalendar.allowed {
        do { _ = try await store.requestFullAccessToEvents() } catch {
          pending = nil
          call.reject("Calendar access is unavailable. Check iPadOS Settings.")
          return
        }
      }
      guard CallCalendar.allowed else {
        pending = nil
        call.resolve(preferences)
        return
      }
      guard let parent, parent.viewIfLoaded?.window != nil, parent.presentedViewController == nil
      else {
        pending = nil
        call.reject("Open Overseer to choose calendars.")
        return
      }
      let chooser = EKCalendarChooser(
        selectionStyle: .multiple, displayStyle: .allCalendars, entityType: .event,
        eventStore: store)
      chooser.title = "Calendars for private calls"
      let selected = CallCalendar.selection
      chooser.selectedCalendars = Set(
        store.calendars(for: .event).filter {
          selected.contains($0.calendarIdentifier)
        })
      chooser.delegate = self
      chooser.showsDoneButton = true
      chooser.showsCancelButton = true
      let navigation = UINavigationController(rootViewController: chooser)
      navigation.isModalInPresentation = true
      parent.present(navigation, animated: true)
    }

    func calendarChooserDidFinish(_ chooser: EKCalendarChooser) {
      CallCalendar.select(chooser.selectedCalendars.map(\.calendarIdentifier))
      finish(chooser)
    }

    func calendarChooserDidCancel(_ chooser: EKCalendarChooser) { finish(chooser) }

    private func finish(_ chooser: EKCalendarChooser) {
      chooser.dismiss(animated: true)
      pending?.resolve(preferences)
      pending = nil
    }
  }
#endif
