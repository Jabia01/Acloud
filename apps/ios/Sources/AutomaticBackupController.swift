import Foundation
import SwiftUI
import UIKit
import Photos
import BackgroundTasks
import BackupEngine
import DiscoveryCore

// ACL-006 automatic backup, fallback path (every supported iOS version).
//
// It runs only while the account owner's opt-in is on. It reads public PhotoKit
// metadata, queues items through the same server-verified upload path as a manual
// selection, and never modifies, hides or deletes Photos assets. Nothing here logs
// local identifiers, filenames, locations or EXIF.

/// PhotoKit reads for automatic backup: the person's own visible photos and videos only.
struct PhotoKitAutomaticSource {
 enum Failure: Error { case historyUnavailable }
 static let pageSize = 200

 private static func options() -> PHFetchOptions {
  let options = PHFetchOptions()
  options.predicate = NSPredicate(format: "mediaType == %d OR mediaType == %d", PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue)
  options.includeHiddenAssets = false
  options.includeAllBurstAssets = false
  options.includeAssetSourceTypes = [.typeUserLibrary]
  return options
 }
 private static func candidate(_ asset: PHAsset) -> AutomaticCandidate {
  AutomaticCandidate(localID: asset.localIdentifier, mediaType: asset.mediaType == .video ? .video : .image,
                     creationDate: asset.creationDate, hidden: asset.isHidden, userLibrary: asset.sourceType.contains(.typeUserLibrary))
 }
 func currentToken() -> Data? {
  try? NSKeyedArchiver.archivedData(withRootObject: PHPhotoLibrary.shared().currentChangeToken, requiringSecureCoding: true)
 }
 /// Identifiers inserted since the stored token, and the token to store next.
 /// Throws when the history expired or cannot be read; the caller then re-scans.
 func inserted(since data: Data) throws -> (ids: [String], next: Data?) {
  guard let token = try? NSKeyedUnarchiver.unarchivedObject(ofClass: PHPersistentChangeToken.self, from: data) else { throw Failure.historyUnavailable }
  let changes: PHPersistentChangeFetchResult
  do { changes = try PHPhotoLibrary.shared().fetchPersistentChanges(since: token) } catch { throw Failure.historyUnavailable }
  var ids: [String] = [], last: PHPersistentChangeToken = token
  for change in changes {
   guard let details = try? change.changeDetails(for: .asset) else { throw Failure.historyUnavailable }
   ids.append(contentsOf: details.insertedLocalIdentifiers)
   last = change.changeToken
  }
  return (ids, try? NSKeyedArchiver.archivedData(withRootObject: last, requiringSecureCoding: true))
 }
 func candidates(_ ids: [String]) -> [AutomaticCandidate] {
  guard !ids.isEmpty else { return [] }
  var result: [AutomaticCandidate] = []
  let assets = PHAsset.fetchAssets(withLocalIdentifiers: Array(ids.prefix(AutomaticBackupLimits.maxPendingIdentifiers)), options: Self.options())
  assets.enumerateObjects { asset, _, _ in result.append(Self.candidate(asset)) }
  return result
 }
 /// Oldest-first items created strictly after `cursor`. Items without a creation date are not scanned.
 func created(after cursor: Date?) -> [AutomaticCandidate] {
  let options = Self.options()
  var predicates = [options.predicate!, NSPredicate(format: "creationDate != nil")]
  if let cursor { predicates.append(NSPredicate(format: "creationDate > %@", cursor as NSDate)) }
  options.predicate = NSCompoundPredicate(andPredicateWithSubpredicates: predicates)
  options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: true)]
  options.fetchLimit = Self.pageSize
  var result: [AutomaticCandidate] = []
  PHAsset.fetchAssets(with: options).enumerateObjects { asset, _, _ in result.append(Self.candidate(asset)) }
  return result
 }
}

private final class AutomaticLibraryObserver: NSObject, PHPhotoLibraryChangeObserver, @unchecked Sendable {
 func photoLibraryDidChange(_ changeInstance: PHChange) {
  Task { @MainActor in AutomaticBackupController.shared.libraryChanged() }
 }
}

@MainActor final class AutomaticBackupController: ObservableObject {
 static let shared = AutomaticBackupController()
 enum Trigger { case appOpen, libraryChange, periodic, background, turnedOn }

 @Published private(set) var isOn: Bool
 @Published private(set) var scope: AutomaticBackupScope?
 @Published private(set) var status: String
 @Published private(set) var lastQueued: Int = 0
 @Published private(set) var lastPassAt: Date?
 @Published private(set) var working = false

 private let settings = AutomaticBackupSettings()
 private let source = PhotoKitAutomaticSource()
 private var observer: AutomaticLibraryObserver?
 private var dirty = true
 private var lastAttempt: Date?

 private init() {
  let stored = AutomaticBackupSettings(), consent = stored.consent
  isOn = consent != nil
  scope = consent?.scope
  status = consent == nil ? Self.revocationText(stored.lastRevocation) : "Waiting to check for new photos."
  if consent != nil { observeLibrary(true) }
 }

 // MARK: Opt-in

 /// Turns automatic backup on. Requires full Photos access and a connected account.
 func turnOn(scope: AutomaticBackupScope) async -> String? {
  var access = PHPhotoLibrary.authorizationStatus(for: .readWrite)
  if access == .notDetermined { access = await PHPhotoLibrary.requestAuthorization(for: .readWrite) }
  guard access == .authorized else {
   return "Automatic backup needs Full Access to Photos. With Limited Access, choose items to back up by hand, or allow Full Access in Settings."
  }
  guard let context = await BackupQueueModel.shared.automaticContext() else {
   return "Sign in and wait for Acloud to connect, then try again."
  }
  let consent = AutomaticBackupConsent(accountID: context.account, deviceID: context.device, libraryID: context.library, scope: scope, startDate: Date())
  do { try settings.grant(consent) } catch { return "Automatic backup could not be saved on this iPhone. Try again." }
  isOn = true; self.scope = scope; lastQueued = 0; lastPassAt = nil
  status = "Turned on. Checking for photos to back up."
  observeLibrary(true)
  AutomaticBackupScheduler.schedule()
  await pass(trigger: .turnedOn)
  return nil
 }

 /// Turning it off stops new queueing at once. Already queued items keep going
 /// unless the person cancels them; nothing is deleted anywhere.
 func turnOff() { revoke(.turnedOff) }

 func revoke(_ reason: AutomaticBackupRevocation) {
  let wasOn = settings.consent != nil
  settings.revoke(reason)
  isOn = false; scope = nil
  status = Self.revocationText(reason)
  observeLibrary(false)
  if wasOn { AutomaticBackupScheduler.cancel() }
 }

 // MARK: Triggers

 func appBecameActive() { dirty = true }
 func libraryChanged() { dirty = true }

 /// Called from the app's foreground loop. Runs soon after a library change or
 /// app open, otherwise every ten minutes while Acloud is open.
 func passIfDue() async {
  guard settings.consent != nil, !working else { return }
  let now = Date()
  if let lastAttempt {
   let wait: TimeInterval = dirty ? 30 : 600
   guard now.timeIntervalSince(lastAttempt) >= wait else { return }
  }
  await pass(trigger: dirty ? .libraryChange : .periodic)
 }

 // MARK: One pass

 func pass(trigger: Trigger) async {
  guard !working, let consent = settings.consent else { return }
  working = true; dirty = false; lastAttempt = Date()
  defer { working = false }

  guard let context = await BackupQueueModel.shared.automaticContext() else {
   // No connection or not signed in yet. Sign-out revokes explicitly elsewhere.
   status = "Waiting for a connection to Acloud."
   return
  }
  let photos = Self.authorization(PHPhotoLibrary.authorizationStatus(for: .readWrite))
  let server = try? await context.api.automaticPolicy()
  guard let queueState = try? await context.queue.automaticSnapshot() else { status = "Waiting for the backup queue."; return }
  let decision = AutomaticBackupGate.decide(consent: consent, accountID: context.account, deviceID: context.device, libraryID: context.library,
                                            photos: photos, server: server, conditions: Self.conditions(context.temporaryDirectory), queue: queueState)
  let limit: Int
  switch decision {
  case .revoke(let reason): revoke(reason); return
  case .wait(let reason): status = Self.waitText(reason); return
  case .run(let room): limit = room
  }

  var progress = settings.progress(for: consent)
  if let token = progress.changeToken {
   do { let changes = try source.inserted(since: token); progress.remember(changes.ids); progress.changeToken = changes.next ?? source.currentToken() }
   catch { progress.needsRescan = true; progress.changeToken = source.currentToken() }
  } else {
   // First pass after turning on: the baseline is now, so "From now on" means
   // only items that appear after this point.
   progress.changeToken = source.currentToken()
  }
  if progress.needsRescan {
   // The change history was lost. Re-scan by creation date from the start point.
   if progress.backlogComplete { progress.backlogCursor = consent.startDate.addingTimeInterval(-1); progress.backlogComplete = false }
   progress.needsRescan = false
  }
  guard let known = try? await context.queue.knownSourceIDs(library: context.library) else { status = "Waiting for the backup queue."; return }

  // Inserted items first, then the existing-library backlog, oldest first.
  let pendingCandidates = source.candidates(progress.pending)
  var selected = AutomaticCandidateFilter.select(pendingCandidates, excluded: known, limit: limit)
  let stillEligible = Set(AutomaticCandidateFilter.select(pendingCandidates, excluded: known, limit: AutomaticBackupLimits.maxPendingIdentifiers).map(\.localID))
  progress.forget(Set(progress.pending).subtracting(stillEligible)) // deleted, hidden or already known
  var rounds = 0
  while selected.count < limit, !progress.backlogComplete, rounds < 10 {
   rounds += 1
   let page = source.created(after: progress.backlogCursor)
   if page.isEmpty { progress.backlogComplete = true; break }
   let chosen = AutomaticCandidateFilter.select(page, excluded: known.union(selected.map(\.localID)), limit: limit - selected.count)
   selected.append(contentsOf: chosen)
   progress.remember(chosen.map(\.localID))
   // Never move past an item that was not chosen because the pass was full.
   if selected.count >= limit, let last = chosen.last?.creationDate { progress.backlogCursor = last }
   else { progress.backlogCursor = page.last?.creationDate ?? progress.backlogCursor }
   if page.count < PhotoKitAutomaticSource.pageSize { progress.backlogComplete = true }
  }
  settings.save(progress)

  let result = await BackupQueueModel.shared.enqueueAutomatic(selected.map(\.localID), context: context, stillAllowed: { [settings] in settings.consent == consent })
  progress.forget(result.handled)
  progress.lastPassAt = Date(); progress.lastQueuedCount = result.added
  settings.save(progress)
  guard settings.consent == consent else { return }
  lastQueued = result.added; lastPassAt = progress.lastPassAt
  if result.added > 0 { status = "Added \(result.added) to your transfers. Protected appears only after the server checks each file." }
  else if result.stoppedEarly { status = "Paused for now. Acloud will try again later." }
  else if progress.pending.isEmpty && progress.backlogComplete { status = "Up to date. New photos and videos will be added automatically." }
  else { status = "Checking more of your library next time." }
 }

 // MARK: Helpers

 private func observeLibrary(_ on: Bool) {
  if on, observer == nil, PHPhotoLibrary.authorizationStatus(for: .readWrite) == .authorized {
   let created = AutomaticLibraryObserver(); observer = created; PHPhotoLibrary.shared().register(created)
  } else if !on, let observer {
   PHPhotoLibrary.shared().unregisterChangeObserver(observer); self.observer = nil
  }
 }

 static func authorization(_ status: PHAuthorizationStatus) -> LibraryAuthorization {
  switch status {
  case .authorized: return .authorized
  case .limited: return .limited
  case .denied: return .denied
  case .notDetermined: return .notDetermined
  default: return .restricted
  }
 }

 static func conditions(_ temporary: URL?) -> AutomaticDeviceConditions {
  let device = UIDevice.current
  device.isBatteryMonitoringEnabled = true
  let level = device.batteryLevel
  return AutomaticDeviceConditions(lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled,
                                   batteryLevel: level < 0 ? nil : Double(level),
                                   charging: device.batteryState == .charging || device.batteryState == .full,
                                   preparedBytes: directoryBytes(temporary))
 }

 private static func directoryBytes(_ url: URL?) -> Int64 {
  guard let url, let files = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.totalFileAllocatedSizeKey, .isRegularFileKey]) else { return 0 }
  var total: Int64 = 0
  for case let file as URL in files {
   guard let values = try? file.resourceValues(forKeys: [.totalFileAllocatedSizeKey, .isRegularFileKey]), values.isRegularFile == true else { continue }
   total += Int64(values.totalFileAllocatedSize ?? 0)
  }
  return total
 }

 static func waitText(_ reason: AutomaticBackupWait) -> String {
  switch reason {
  case .off: return "Off."
  case .serverUnavailable: return "Waiting for a connection to Acloud."
  case .serverPaused(let code):
   switch code {
   case "QUOTA_FULL": return "Your Acloud storage is full. Automatic backup is paused; nothing has been deleted."
   case "DISABLED", "PAUSED": return "Automatic backup is paused by Acloud for now. Your existing backups are safe."
   default: return "Automatic backup is paused for now. Acloud will try again later."
   }
  case .quota: return "Your plan has no room for more backups. Automatic backup is paused until you make room or upgrade; nothing is deleted."
  case .lowPowerMode: return "Paused while Low Power Mode is on."
  case .lowBattery: return "Paused below 20% battery. Connect to power to continue."
  case .preparedSpace: return "Paused while earlier items finish uploading."
  case .backlogFull: return "Waiting for queued items to finish before adding more."
  }
 }

 static func revocationText(_ reason: AutomaticBackupRevocation?) -> String {
  switch reason {
  case .photosAccessLost?: return "Turned off because Acloud no longer has Full Access to Photos."
  case .accountChanged?: return "Turned off because a different account is signed in."
  case .signedOut?: return "Turned off when you signed out."
  case .turnedOff?, nil: return "Off. Choose photos and videos by hand, or turn this on."
  }
 }
}

/// BGProcessingTask windows for iOS versions without the Photos background upload extension.
enum AutomaticBackupScheduler {
 static var identifier: String { (Bundle.main.bundleIdentifier ?? "com.example.backupclient.dev") + ".automatic-backup" }
 private static var permitted: Bool {
  (Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String])?.contains(identifier) == true
 }
 private final class Completion: @unchecked Sendable {
  private let lock = NSLock(); private var done = false
  func finish(_ task: BGTask, success: Bool) { lock.lock(); defer { lock.unlock() }; guard !done else { return }; done = true; task.setTaskCompleted(success: success) }
 }
 /// Must run before the app finishes launching.
 static func register() {
  guard permitted else { return }
  _ = BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) { task in
   let completion = Completion()
   let work = Task { @MainActor in
    await AutomaticBackupController.shared.pass(trigger: .background)
    await BackupQueueModel.shared.drainForBackgroundTask()
    completion.finish(task, success: true)
   }
   task.expirationHandler = { work.cancel(); completion.finish(task, success: false) }
   AutomaticBackupScheduler.schedule()
  }
 }
 static func schedule() {
  guard permitted, AutomaticBackupSettings().consent != nil else { return }
  let request = BGProcessingTaskRequest(identifier: identifier)
  request.requiresNetworkConnectivity = true
  request.requiresExternalPower = false
  request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
  try? BGTaskScheduler.shared.submit(request)
 }
 static func cancel() {
  guard permitted else { return }
  BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
 }
}

struct AutomaticBackupSettingsView: View {
 @ObservedObject private var controller = AutomaticBackupController.shared
 @State private var choosingScope = false
 @State private var notice: String?
 @State private var busy = false

 var body: some View {
  Form {
   Section {
    Toggle("Back up new photos automatically", isOn: Binding(get: { controller.isOn }, set: { on in
     if on { choosingScope = true } else { controller.turnOff() }
    })).disabled(busy)
    Text(controller.status).font(.footnote).foregroundStyle(.secondary)
    if let notice { Text(notice).font(.footnote).foregroundStyle(.orange) }
    if controller.isOn, let scope = controller.scope {
     LabeledContent("Includes", value: scope == .fromNow ? "New items from now on" : "New items and your existing library")
    }
    if let last = controller.lastPassAt {
     LabeledContent("Last checked", value: last.formatted(.dateTime.hour().minute()))
    }
   } footer: {
    Text("Acloud adds photos and videos to your transfers on its own. Originals stay in Photos and are never removed.")
   }
   Section("How it works") {
    Label("Uses Wi-Fi only.", systemImage: "wifi")
    Label("Pauses in Low Power Mode and below 20% battery unless charging.", systemImage: "battery.25")
    Label("Needs Full Access to Photos. Shared albums and hidden items are skipped.", systemImage: "photo.on.rectangle")
    Label("An item shows Protected only after the Acloud server checks its size and fingerprint.", systemImage: "checkmark.shield")
    Label("Turning this off stops adding new items. Items already queued keep going unless you cancel them.", systemImage: "pause.circle")
    Label("When your storage is full it stops and tells you. It never deletes anything to make room.", systemImage: "externaldrive")
    Label("iPhone decides when background time is available. Opening Acloud speeds things up.", systemImage: "clock")
   }.font(.footnote)
  }
  .navigationTitle("Automatic backup")
  .confirmationDialog("What should Acloud back up?", isPresented: $choosingScope, titleVisibility: .visible) {
   Button("From now on") { start(.fromNow) }
   Button("Include my existing library") { start(.includeExisting) }
   Button("Cancel", role: .cancel) {}
  } message: {
   Text("Existing items are added oldest first, a few hundred at a time, never all at once.")
  }
 }

 private func start(_ scope: AutomaticBackupScope) {
  busy = true; notice = nil
  Task { notice = await controller.turnOn(scope: scope); busy = false }
 }
}
