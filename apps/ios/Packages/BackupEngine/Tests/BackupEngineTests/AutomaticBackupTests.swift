import XCTest
import Foundation
import DiscoveryCore
@testable import BackupEngine

private final class MemoryStorage: AutomaticSettingsStorage {
 var values: [String: Any] = [:]
 func data(forKey key: String) -> Data? { values[key] as? Data }
 func set(_ value: Any?, forKey key: String) { if let value { values[key] = value } else { values.removeValue(forKey: key) } }
}

final class AutomaticBackupTests: XCTestCase {
 let account = UUID(), device = UUID(), library = UUID()
 let open = AutomaticServerPolicy(enabled: true, reason: "AVAILABLE")
 let consentID = UUID()
 private func consent(_ scope: AutomaticBackupScope = .fromNow) -> AutomaticBackupConsent {
  AutomaticBackupConsent(accountID: account, deviceID: device, libraryID: library, scope: scope, startDate: Date(timeIntervalSince1970: 1_000), id: consentID)
 }
 private func decide(consent: AutomaticBackupConsent?, account: UUID? = nil, photos: LibraryAuthorization = .authorized,
                     server: AutomaticServerPolicy? = nil, conditions: AutomaticDeviceConditions = AutomaticDeviceConditions(batteryLevel: 0.9),
                     queue: AutomaticQueueSnapshot = AutomaticQueueSnapshot()) -> AutomaticBackupDecision {
  AutomaticBackupGate.decide(consent: consent, accountID: account ?? self.account, deviceID: device, libraryID: library,
                             photos: photos, server: server ?? open, conditions: conditions, queue: queue)
 }

 func testNothingQueuesWithoutOptIn() {
  XCTAssertEqual(decide(consent: nil), .wait(.off))
  XCTAssertEqual(AutomaticBackupGate.decide(consent: nil, accountID: nil, deviceID: nil, libraryID: nil, photos: .authorized, server: open, conditions: AutomaticDeviceConditions(), queue: AutomaticQueueSnapshot()), .wait(.off))
 }
 func testRunsWithFullConsentAndConditions() { XCTAssertEqual(decide(consent: consent()), .run(limit: 200)) }
 func testAccountSwitchSignOutAndAccessLossRevoke() {
  XCTAssertEqual(decide(consent: consent(), account: UUID()), .revoke(.accountChanged))
  XCTAssertEqual(AutomaticBackupGate.decide(consent: consent(), accountID: nil, deviceID: nil, libraryID: nil, photos: .authorized, server: open, conditions: AutomaticDeviceConditions(), queue: AutomaticQueueSnapshot()), .revoke(.signedOut))
  XCTAssertEqual(AutomaticBackupGate.decide(consent: consent(), accountID: account, deviceID: UUID(), libraryID: library, photos: .authorized, server: open, conditions: AutomaticDeviceConditions(), queue: AutomaticQueueSnapshot()), .revoke(.accountChanged))
  for state in [LibraryAuthorization.limited, .denied, .restricted, .notDetermined] {
   XCTAssertEqual(decide(consent: consent(), photos: state), .revoke(.photosAccessLost))
  }
 }
 func testServerKillSwitchAndQuotaStopQueueing() {
  XCTAssertEqual(AutomaticBackupGate.decide(consent: consent(), accountID: account, deviceID: device, libraryID: library, photos: .authorized, server: nil, conditions: AutomaticDeviceConditions(), queue: AutomaticQueueSnapshot()), .wait(.serverUnavailable))
  XCTAssertEqual(decide(consent: consent(), server: AutomaticServerPolicy(enabled: false, reason: "PAUSED")), .wait(.serverPaused("PAUSED")))
  XCTAssertEqual(decide(consent: consent(), queue: AutomaticQueueSnapshot(quotaBlocked: true)), .wait(.quota))
 }
 func testPowerAndPreparedSpacePause() {
  XCTAssertEqual(decide(consent: consent(), conditions: AutomaticDeviceConditions(lowPowerMode: true, batteryLevel: 1)), .wait(.lowPowerMode))
  XCTAssertEqual(decide(consent: consent(), conditions: AutomaticDeviceConditions(batteryLevel: 0.19)), .wait(.lowBattery))
  XCTAssertEqual(decide(consent: consent(), conditions: AutomaticDeviceConditions(batteryLevel: 0.19, charging: true)), .run(limit: 200))
  XCTAssertEqual(decide(consent: consent(), conditions: AutomaticDeviceConditions(batteryLevel: nil)), .run(limit: 200))
  XCTAssertEqual(decide(consent: consent(), conditions: AutomaticDeviceConditions(batteryLevel: 1, preparedBytes: AutomaticBackupLimits.maxPreparedBytes)), .wait(.preparedSpace))
 }
 func testServerCannotRaiseDeviceLimits() {
  let generous = AutomaticServerPolicy(enabled: true, reason: "AVAILABLE", maxItemsPerPass: 10_000, maxPreparedBytes: .max, minimumBatteryPercent: 0)
  XCTAssertEqual(decide(consent: consent(), server: generous), .run(limit: 200))
  XCTAssertEqual(decide(consent: consent(), server: generous, conditions: AutomaticDeviceConditions(batteryLevel: 0.1)), .wait(.lowBattery))
  XCTAssertEqual(decide(consent: consent(), server: AutomaticServerPolicy(enabled: true, reason: "AVAILABLE", maxItemsPerPass: 25)), .run(limit: 25))
 }
 func testBacklogIsBounded() {
  XCTAssertEqual(decide(consent: consent(), queue: AutomaticQueueSnapshot(unfinishedAutomatic: 150)), .run(limit: 50))
  XCTAssertEqual(decide(consent: consent(), queue: AutomaticQueueSnapshot(unfinishedAutomatic: 200)), .wait(.backlogFull))
 }
 func testFilterKeepsOwnVisibleMediaOldestFirstWithinLimit() {
  let d = { (s: Double) in Date(timeIntervalSince1970: s) }
  let candidates = [
   AutomaticCandidate(localID: "c", mediaType: .image, creationDate: d(30)),
   AutomaticCandidate(localID: "hidden", mediaType: .image, creationDate: d(1), hidden: true),
   AutomaticCandidate(localID: "shared", mediaType: .video, creationDate: d(2), userLibrary: false),
   AutomaticCandidate(localID: "a", mediaType: .video, creationDate: d(10)),
   AutomaticCandidate(localID: "undated", mediaType: .image, creationDate: nil),
   AutomaticCandidate(localID: "done", mediaType: .image, creationDate: d(5)),
   AutomaticCandidate(localID: "b", mediaType: .image, creationDate: d(20)),
   AutomaticCandidate(localID: "a", mediaType: .video, creationDate: d(10)),
  ]
  XCTAssertEqual(AutomaticCandidateFilter.select(candidates, excluded: ["done"], limit: 10).map(\.localID), ["a", "b", "c", "undated"])
  XCTAssertEqual(AutomaticCandidateFilter.select(candidates, excluded: ["done"], limit: 2).map(\.localID), ["a", "b"])
  XCTAssertEqual(AutomaticCandidateFilter.select(candidates, excluded: [], limit: 0), [])
 }
 func testConsentIsStoredRevocableAndBound() throws {
  let storage = MemoryStorage(), settings = AutomaticBackupSettings(storage: storage)
  XCTAssertNil(settings.consent)
  try settings.grant(consent(.includeExisting))
  XCTAssertEqual(settings.consent, consent(.includeExisting))
  // A later opt-in with the same scope is a different consent.
  XCTAssertNotEqual(settings.consent, AutomaticBackupConsent(accountID: account, deviceID: device, libraryID: library, scope: .includeExisting, startDate: Date(timeIntervalSince1970: 1_000)))
  var progress = settings.progress(for: consent(.includeExisting))
  XCTAssertFalse(progress.backlogComplete)
  progress.remember(["x", "y", "x"]); settings.save(progress)
  XCTAssertEqual(settings.progress(for: consent(.includeExisting)).pending, ["x", "y"])
  settings.revoke(.photosAccessLost)
  XCTAssertNil(settings.consent)
  XCTAssertEqual(settings.lastRevocation, .photosAccessLost)
  // Progress cannot be written back after revocation, and a new grant starts fresh.
  settings.save(progress)
  try settings.grant(consent(.fromNow))
  XCTAssertNil(settings.lastRevocation)
  let fresh = settings.progress(for: consent(.fromNow))
  XCTAssertEqual(fresh.pending, []); XCTAssertTrue(fresh.backlogComplete); XCTAssertNil(fresh.changeToken)
 }
 func testProgressForAnotherAccountIsNeverReused() throws {
  let settings = AutomaticBackupSettings(storage: MemoryStorage())
  try settings.grant(consent())
  var progress = settings.progress(for: consent()); progress.pending = ["mine"]; settings.save(progress)
  let other = AutomaticBackupConsent(accountID: UUID(), deviceID: device, libraryID: library, scope: .fromNow, startDate: Date())
  XCTAssertEqual(settings.progress(for: other).pending, [])
 }
 func testPendingListOverflowRequestsRescan() {
  var progress = AutomaticBackupProgress(accountID: account, deviceID: device, libraryID: library, backlogComplete: true)
  progress.remember((0...AutomaticBackupLimits.maxPendingIdentifiers).map(String.init))
  XCTAssertTrue(progress.needsRescan); XCTAssertEqual(progress.pending, [])
  progress.needsRescan = false; progress.remember(["a", "b", "c"]); progress.forget(["b"])
  XCTAssertEqual(progress.pending, ["a", "c"])
 }
 func testServerPolicyDecodesAndOldRecordsStayManual() throws {
  let json = #"{"enabled":false,"reason":"QUOTA_FULL","maxItemsPerPass":200,"maxPreparedBytes":2147483648,"minimumBatteryPercent":20}"#
  let policy = try JSONDecoder().decode(AutomaticServerPolicy.self, from: Data(json.utf8))
  XCTAssertFalse(policy.enabled); XCTAssertEqual(policy.reason, "QUOTA_FULL")
  var item = BackupItem(libraryID: library, localAssetIdentifier: "local", mediaType: "image")
  var object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(item)) as! [String: Any]
  object.removeValue(forKey: "automatic")
  XCTAssertNil(try JSONDecoder().decode(BackupItem.self, from: JSONSerialization.data(withJSONObject: object)).automatic)
  item.automatic = true
  XCTAssertEqual(try JSONDecoder().decode(BackupItem.self, from: JSONEncoder().encode(item)).automatic, true)
 }
 func testQueueSnapshotCountsAutomaticWorkAndQuotaFailures() async throws {
  let dir = FileManager.default.temporaryDirectory.appendingPathComponent("auto-" + UUID().uuidString, isDirectory: true)
  defer { try? FileManager.default.removeItem(at: dir) }
  let queue = try SQLiteBackupQueue(url: dir.appendingPathComponent("queue.sqlite"))
  var manual = BackupItem(libraryID: library, localAssetIdentifier: "manual", mediaType: "image")
  manual.accountID = account; manual.deviceID = device
  var automatic = BackupItem(libraryID: library, localAssetIdentifier: "auto", mediaType: "image")
  automatic.accountID = account; automatic.deviceID = device; automatic.automatic = true
  _ = try await queue.enqueue(manual); let autoID = try await queue.enqueue(automatic)
  var snapshot = try await queue.automaticSnapshot()
  XCTAssertEqual(snapshot, AutomaticQueueSnapshot(unfinishedAutomatic: 1, quotaBlocked: false))
  let known = try await queue.knownSourceIDs(library: library), elsewhere = try await queue.knownSourceIDs(library: UUID())
  XCTAssertEqual(known, ["manual", "auto"])
  XCTAssertEqual(elsewhere, [])
  let read = try await queue.read(autoID)
  var stored = try XCTUnwrap(read)
  stored.state = .failedRetryable; stored.lastErrorCode = "CLOUD_QUOTA_REQUIRED"
  _ = try await queue.save(stored)
  snapshot = try await queue.automaticSnapshot()
  XCTAssertTrue(snapshot.quotaBlocked)
 }
}
