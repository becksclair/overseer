import AppKit
import CoreLocation

// One request per process. Only the invoking desktop app receives the result on stdout.
final class LocationRequest: NSObject, CLLocationManagerDelegate {
    let manager = CLLocationManager()
    var requestedPermission = false
    let localityOnly = CommandLine.arguments.dropFirst().first == "local_context"
    let geocoder = CLGeocoder()

    func start() {
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        switch manager.authorizationStatus {
        case .notDetermined:
            if localityOnly { finish(["status": "unavailable", "message": "Mac location permission has not been granted."]) }
            guard !requestedPermission else { return }
            requestedPermission = true
            NSApp.activate(ignoringOtherApps: true)
            manager.requestWhenInUseAuthorization()
        case .authorizedAlways, .authorizedWhenInUse:
            manager.startUpdatingLocation()
        case .denied, .restricted:
            finish(["status": "unavailable", "message": "Allow Overseer location access in System Settings → Privacy & Security → Location Services, or provide a starting location."])
        @unknown default:
            finish(["status": "unavailable", "message": "Mac location permission is unavailable."])
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let fix = locations.last, fix.horizontalAccuracy >= 0,
              abs(fix.timestamp.timeIntervalSinceNow) <= 60,
              CLLocationCoordinate2DIsValid(fix.coordinate) else { return }
        if localityOnly {
            guard !geocoder.isGeocoding else { return }
            manager.stopUpdatingLocation()
            geocoder.reverseGeocodeLocation(fix) { places, _ in
                guard let place = places?.first, let town = place.locality ?? place.subAdministrativeArea else {
                    self.finish(["status": "unavailable", "message": "Could not resolve a locality."])
                }
                var parts = [town]
                for part in [place.administrativeArea, place.country].compactMap({ $0 }) where !parts.contains(part) {
                    parts.append(part)
                }
                self.finish(["status": "local_context", "locality": parts.joined(separator: ", "),
                             "observedAt": ISO8601DateFormatter().string(from: fix.timestamp),
                             "weatherCenter": ["latitude": (fix.coordinate.latitude * 10).rounded() / 10,
                                               "longitude": (fix.coordinate.longitude * 10).rounded() / 10]])
            }
            return
        }
        finish(["status": "location", "latitude": fix.coordinate.latitude,
                "longitude": fix.coordinate.longitude, "accuracyMeters": fix.horizontalAccuracy])
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if (error as? CLError)?.code == .locationUnknown { return } // Transient while finding a fix.
        finish(["status": "unavailable", "message": "Mac Location Services could not provide a location. Check Location Services or provide a starting location."])
    }

    func finish(_ result: [String: Any]) -> Never {
        manager.stopUpdatingLocation()
        if let data = try? JSONSerialization.data(withJSONObject: result) {
            FileHandle.standardOutput.write(data)
        }
        exit(0)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let request = LocationRequest()
request.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 30) {
    request.finish(["status": "unavailable", "message": "Timed out waiting for a current Mac location or location permission."])
}
app.run()
