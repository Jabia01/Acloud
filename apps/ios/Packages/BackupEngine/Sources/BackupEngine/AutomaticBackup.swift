import Foundation
import DiscoveryCore

// ACL-006 automatic backup (fallback path for every supported iOS version).
//
// This file holds only decisions and stored consent. It never reads media, never
// talks to the network and never changes Photos. Queued items use the same
// server-verified upload path as a manual selection, so "Protected" still comes
// only from server-side size and SHA-256 verification.

public enum AutomaticBackupScope: String, Codable, Sendable, CaseIterable {
 /// Only items that appear in the library after the person turned it on.
 case fromNow
 /// Also the existing library, oldest first, in bounded batches.
 case includeExisting
}

/// The account owner's explicit, revocable opt-in. It is bound to the account,
/// the signed-in device and the local library it was granted for.
public struct AutomaticBackupConsent: Codable, Equatable, Sendable {
 /// A new id per opt-in, so turning it off and on again is never mistaken for
 /// the earlier consent (and dates never need to survive a lossless round trip).
 public let id: UUID
 public let accountID: UUID
 public let deviceID: UUID
 public let libraryID: UUID
 public let scope: AutomaticBackupScope
 public let startDate: Date
 public let grantedAt: Date
 public init(accountID: UUID, deviceID: UUID, libraryID: UUID, scope: AutomaticBackupScope, startDate: Date, grantedAt: Date = Date(), id: UUID = UUID()) {
  self.id = id; self.accountID = accountID; self.deviceID = deviceID; self.libraryID = libraryID
  self.scope = scope; self.startDate = startDate; self.grantedAt = grantedAt
 }
 public static func == (a: Self, b: Self) -> Bool {
  a.id == b.id && a.accountID == b.accountID && a.deviceID == b.deviceID && a.libraryID == b.libraryID && a.scope == b.scope
 }
 public func matches(accountID: UUID, deviceID: UUID, libraryID: UUID) -> Bool {
  self.accountID == accountID && self.deviceID == deviceID && self.libraryID == libraryID
 }
}

/// Why automatic backup turned itself off. Each one needs the person to turn it on again.
public enum AutomaticBackupRevocation: String, Codable, Sendable {
 case turnedOff, signedOut, accountChanged, photosAccessLost
}

/// Why a pass queued nothing this time. These clear on their own.
public enum AutomaticBackupWait: Equatable, Sendable {
 case off
 case serverUnavailable
 case serverPaused(String)
 case quota
 case lowPowerMode
 case lowBattery
 case preparedSpace
 case backlogFull
}

public enum AutomaticBackupDecision: Equatable, Sendable {
 case run(limit: Int)
 case wait(AutomaticBackupWait)
 case revoke(AutomaticBackupRevocation)
}

/// The server's answer from GET /backup/automatic. It can only narrow what the
/// device does; the device clamps every number to its own hard limits.
public struct AutomaticServerPolicy: Decodable, Equatable, Sendable {
 public let enabled: Bool
 public let reason: String
 public let maxItemsPerPass: Int
 public let maxPreparedBytes: Int64
 public let minimumBatteryPercent: Int
 public init(enabled: Bool, reason: String, maxItemsPerPass: Int = AutomaticBackupLimits.maxItemsPerPass,
             maxPreparedBytes: Int64 = AutomaticBackupLimits.maxPreparedBytes, minimumBatteryPercent: Int = AutomaticBackupLimits.minimumBatteryPercent) {
  self.enabled = enabled; self.reason = reason; self.maxItemsPerPass = maxItemsPerPass
  self.maxPreparedBytes = maxPreparedBytes; self.minimumBatteryPercent = minimumBatteryPercent
 }
 public var itemLimit: Int { min(max(0, maxItemsPerPass), AutomaticBackupLimits.maxItemsPerPass) }
 public var preparedByteLimit: Int64 { min(max(0, maxPreparedBytes), AutomaticBackupLimits.maxPreparedBytes) }
 public var batteryFloor: Double { Double(min(100, max(AutomaticBackupLimits.minimumBatteryPercent, minimumBatteryPercent))) / 100 }
}

public enum AutomaticBackupLimits {
 /// At most this many items are queued per pass, and at most this many automatic
 /// items wait unfinished at once, so a large library cannot flood the queue.
 public static let maxItemsPerPass = 200
 /// At most this much prepared original data sits on disk before queueing pauses.
 public static let maxPreparedBytes: Int64 = 2 * 1024 * 1024 * 1024
 public static let minimumBatteryPercent = 20
 /// Inserted items remembered between passes; past this a re-scan replaces the list.
 public static let maxPendingIdentifiers = 5000
}

public struct AutomaticDeviceConditions: Equatable, Sendable {
 public var lowPowerMode: Bool
 /// 0...1, or nil when iOS does not report it (for example in the simulator).
 public var batteryLevel: Double?
 public var charging: Bool
 public var preparedBytes: Int64
 public init(lowPowerMode: Bool = false, batteryLevel: Double? = nil, charging: Bool = false, preparedBytes: Int64 = 0) {
  self.lowPowerMode = lowPowerMode; self.batteryLevel = batteryLevel; self.charging = charging; self.preparedBytes = preparedBytes
 }
}

/// What the local queue says right now, read once per pass.
public struct AutomaticQueueSnapshot: Equatable, Sendable {
 public var unfinishedAutomatic: Int
 public var quotaBlocked: Bool
 public init(unfinishedAutomatic: Int = 0, quotaBlocked: Bool = false) {
  self.unfinishedAutomatic = unfinishedAutomatic; self.quotaBlocked = quotaBlocked
 }
}

public enum AutomaticBackupGate {
 /// Error codes that mean the plan is full or payment is needed. Automatic
 /// queueing stops until the person acts; nothing is ever deleted to make room.
 public static let quotaCodes: Set<String> = ["CLOUD_QUOTA_REQUIRED", "HTTP_402"]

 /// Every queueing path calls this first. Order matters: consent and identity
 /// checks come before any server or device condition.
 public static func decide(consent: AutomaticBackupConsent?, accountID: UUID?, deviceID: UUID?, libraryID: UUID?,
                           photos: LibraryAuthorization, server: AutomaticServerPolicy?,
                           conditions: AutomaticDeviceConditions, queue: AutomaticQueueSnapshot) -> AutomaticBackupDecision {
  guard let consent else { return .wait(.off) }
  guard let accountID, let deviceID, let libraryID else { return .revoke(.signedOut) }
  guard consent.matches(accountID: accountID, deviceID: deviceID, libraryID: libraryID) else { return .revoke(.accountChanged) }
  // Limited access never runs automatic backup; any loss of full access turns it off.
  guard photos == .authorized else { return .revoke(.photosAccessLost) }
  guard let server else { return .wait(.serverUnavailable) }
  guard server.enabled else { return .wait(.serverPaused(server.reason)) }
  if queue.quotaBlocked { return .wait(.quota) }
  if conditions.lowPowerMode { return .wait(.lowPowerMode) }
  if let level = conditions.batteryLevel, level >= 0, level < server.batteryFloor, !conditions.charging { return .wait(.lowBattery) }
  if conditions.preparedBytes >= server.preparedByteLimit { return .wait(.preparedSpace) }
  let room = min(server.itemLimit, AutomaticBackupLimits.maxItemsPerPass - max(0, queue.unfinishedAutomatic))
  guard room > 0 else { return .wait(.backlogFull) }
  return .run(limit: room)
 }
}

/// Public PhotoKit metadata only: never a filename, location or EXIF.
public struct AutomaticCandidate: Equatable, Sendable {
 public let localID: String
 public let mediaType: DiscoveredMediaType
 public let creationDate: Date?
 public let hidden: Bool
 public let userLibrary: Bool
 public init(localID: String, mediaType: DiscoveredMediaType, creationDate: Date?, hidden: Bool = false, userLibrary: Bool = true) {
  self.localID = localID; self.mediaType = mediaType; self.creationDate = creationDate; self.hidden = hidden; self.userLibrary = userLibrary
 }
}

public enum AutomaticCandidateFilter {
 /// Keeps the person's own visible photos and videos, drops anything already
 /// queued or backed up, and returns at most `limit`, oldest first.
 public static func select(_ candidates: [AutomaticCandidate], excluded: Set<String>, limit: Int) -> [AutomaticCandidate] {
  guard limit > 0 else { return [] }
  var seen = Set<String>()
  let eligible = candidates.filter { c in
   !c.localID.isEmpty && c.localID.utf8.count <= 1024 && c.userLibrary && !c.hidden
    && !excluded.contains(c.localID) && seen.insert(c.localID).inserted
  }
  let ordered = eligible.enumerated().sorted { a, b in
   switch (a.element.creationDate, b.element.creationDate) {
   case let (x?, y?) where x != y: return x < y
   case (nil, _?): return false
   case (_?, nil): return true
   default: return a.offset < b.offset
   }
  }.map(\.element)
  return Array(ordered.prefix(limit))
 }
}

/// Where automatic discovery has got to. Bound to the same account, device and
/// library as the consent; a mismatch starts again from a fresh token.
public struct AutomaticBackupProgress: Codable, Equatable, Sendable {
 public let accountID: UUID
 public let deviceID: UUID
 public let libraryID: UUID
 /// Archived PHPersistentChangeToken.
 public var changeToken: Data?
 /// Inserted local identifiers seen but not yet queued (bounded).
 public var pending: [String]
 /// True when the change history expired or the pending list overflowed.
 public var needsRescan: Bool
 /// Existing-library scan position: creation date of the last queued item.
 public var backlogCursor: Date?
 public var backlogComplete: Bool
 public var lastPassAt: Date?
 public var lastQueuedCount: Int
 public init(accountID: UUID, deviceID: UUID, libraryID: UUID, backlogComplete: Bool) {
  self.accountID = accountID; self.deviceID = deviceID; self.libraryID = libraryID
  changeToken = nil; pending = []; needsRescan = false; backlogCursor = nil
  self.backlogComplete = backlogComplete; lastPassAt = nil; lastQueuedCount = 0
 }
 public mutating func remember(_ inserted: [String]) {
  var known = Set(pending)
  for id in inserted where known.insert(id).inserted { pending.append(id) }
  if pending.count > AutomaticBackupLimits.maxPendingIdentifiers { pending = []; needsRescan = true }
 }
 public mutating func forget(_ handled: Set<String>) { pending.removeAll { handled.contains($0) } }
}

public protocol AutomaticSettingsStorage: AnyObject {
 func data(forKey key: String) -> Data?
 func set(_ value: Any?, forKey key: String)
}
extension UserDefaults: AutomaticSettingsStorage {}

/// Stores the opt-in and discovery progress on this device only. Turning it off
/// or any revocation removes both, so nothing keeps queueing afterwards.
public final class AutomaticBackupSettings {
 private let storage: AutomaticSettingsStorage
 private static let consentKey = "automatic_backup_consent_v1"
 private static let progressKey = "automatic_backup_progress_v1"
 private static let revocationKey = "automatic_backup_revocation_v1"
 public init(storage: AutomaticSettingsStorage = UserDefaults.standard) { self.storage = storage }

 public var consent: AutomaticBackupConsent? {
  storage.data(forKey: Self.consentKey).flatMap { try? JSONDecoder().decode(AutomaticBackupConsent.self, from: $0) }
 }
 public var lastRevocation: AutomaticBackupRevocation? {
  storage.data(forKey: Self.revocationKey).flatMap { try? JSONDecoder().decode(AutomaticBackupRevocation.self, from: $0) }
 }
 public func grant(_ consent: AutomaticBackupConsent) throws {
  storage.set(try JSONEncoder().encode(consent), forKey: Self.consentKey)
  storage.set(nil, forKey: Self.revocationKey)
  let fresh = AutomaticBackupProgress(accountID: consent.accountID, deviceID: consent.deviceID, libraryID: consent.libraryID,
                                      backlogComplete: consent.scope == .fromNow)
  storage.set(try JSONEncoder().encode(fresh), forKey: Self.progressKey)
 }
 /// Stops new queueing at once. Items already queued are left to the person.
 public func revoke(_ reason: AutomaticBackupRevocation) {
  storage.set(nil, forKey: Self.consentKey)
  storage.set(nil, forKey: Self.progressKey)
  storage.set(try? JSONEncoder().encode(reason), forKey: Self.revocationKey)
 }
 public func progress(for consent: AutomaticBackupConsent) -> AutomaticBackupProgress {
  if let data = storage.data(forKey: Self.progressKey), let stored = try? JSONDecoder().decode(AutomaticBackupProgress.self, from: data),
     stored.accountID == consent.accountID, stored.deviceID == consent.deviceID, stored.libraryID == consent.libraryID { return stored }
  return AutomaticBackupProgress(accountID: consent.accountID, deviceID: consent.deviceID, libraryID: consent.libraryID, backlogComplete: consent.scope == .fromNow)
 }
 /// Saves progress only while the matching consent is still on.
 public func save(_ progress: AutomaticBackupProgress) {
  guard let consent, consent.matches(accountID: progress.accountID, deviceID: progress.deviceID, libraryID: progress.libraryID),
        let data = try? JSONEncoder().encode(progress) else { return }
  storage.set(data, forKey: Self.progressKey)
 }
}
