import Foundation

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

  static func frame(sessionId: String, epoch: Int, events: [[String: Any]]) throws -> String {
    var frame: [String: Any] = [
      "type": "call.calendar", "sessionId": sessionId, "connectionEpoch": epoch, "events": events,
    ]
    var data = try JSONSerialization.data(withJSONObject: frame)
    if data.count > controlBytes {
      frame["events"] = []
      frame["overflow"] = true
      data = try JSONSerialization.data(withJSONObject: frame)
    }
    return String(decoding: data, as: UTF8.self)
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

    static func snapshot(sessionId: String, epoch: Int, selected: Set<String>) throws -> String {
      var events: [[String: Any]] = []
      if !selected.isEmpty, selected == selection,
        let window = CallCalendarWindow(now: Date(), zone: .current)
      {
        let store = EKEventStore()
        let calendars = store.calendars(for: .event).filter {
          selected.contains($0.calendarIdentifier)
        }
        // Never pass a missing or empty selection as an unrestricted EventKit predicate.
        if !calendars.isEmpty {
          let predicate = store.predicateForEvents(
            withStart: window.start, end: window.end, calendars: calendars)
          events = store.events(matching: predicate).compactMap { event in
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
      return try CallCalendarWindow.frame(sessionId: sessionId, epoch: epoch, events: events)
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
        UserDefaults.standard.removeObject(forKey: CallCalendar.key)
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
      UserDefaults.standard.set(
        chooser.selectedCalendars.map(\.calendarIdentifier), forKey: CallCalendar.key)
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
