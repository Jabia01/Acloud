import XCTest
import Foundation
import CryptoKit
import Darwin
#if canImport(Photos)
import Photos
#endif
@testable import RestoreEngine
final class RestoreTests:RestoreTestBase{
 func testProtectedInventoryDatesDecodeWithoutBreakingOlderResponses()throws{
  let id=UUID().uuidString
  let legacy=Data("{\"id\":\"\(id)\",\"mediaType\":\"image\",\"sizeBytes\":128}".utf8)
  XCTAssertNil(try JSONDecoder().decode(ProtectedRestoreAsset.self,from:legacy).protectedAt)
  let dated=Data("{\"id\":\"\(id)\",\"mediaType\":\"video\",\"sizeBytes\":256,\"protectedAt\":\"2026-10-15T12:00:00.000Z\",\"captureDate\":null,\"durationSeconds\":12.5}".utf8)
  let asset=try JSONDecoder().decode(ProtectedRestoreAsset.self,from:dated)
  XCTAssertEqual(asset.protectedAt,"2026-10-15T12:00:00.000Z")
  XCTAssertEqual(asset.durationSeconds,12.5)
  XCTAssertNil(asset.captureDate)
 }
 func testColdStorageTierDecodesAndOlderResponsesStayReady()throws{
  let id=UUID().uuidString
  func decode(_ tier:String?)throws->ProtectedRestoreAsset{let field=tier.map{",\"storageTier\":\"\($0)\""} ?? "";return try JSONDecoder().decode(ProtectedRestoreAsset.self,from:Data("{\"id\":\"\(id)\",\"mediaType\":\"image\",\"sizeBytes\":128\(field)}".utf8))}
  XCTAssertFalse(try decode(nil).inColdStorage)
  XCTAssertFalse(try decode("HOT").inColdStorage)
  XCTAssertTrue(try decode("ARCHIVED").inColdStorage)
  XCTAssertFalse(try decode("ARCHIVED").returningFromColdStorage)
  XCTAssertTrue(try decode("RESTORING").inColdStorage)
  XCTAssertTrue(try decode("RESTORING").returningFromColdStorage)
 }

 func testTypedPhotoSaveFilePreservesBytesAndVerifiedDownload()throws{let root=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString);try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true);defer{try? FileManager.default.removeItem(at:root)};let original=root.appendingPathComponent("verified.bin"),bytes=Data([137,80,78,71,13,10,26,10,42]);try bytes.write(to:original);let typed=try PhotoSaveFile(file:original,uti:"public.png");XCTAssertEqual(typed.url.pathExtension,"png");XCTAssertEqual(try Data(contentsOf:typed.url),bytes);typed.remove();XCTAssertFalse(FileManager.default.fileExists(atPath:typed.url.path));XCTAssertEqual(try Data(contentsOf:original),bytes);XCTAssertThrowsError(try PhotoSaveFile(file:original,uti:"unknown"))}
 func testRecentRestoreHistoryPagesByDateAndKeepsAccountScope()async throws{
  let f=try await fixture();var newest:UUID?
  for i in 0..<104{let evidence=RestoreEvidence(id:UUID(),cloudVersionId:f.item.evidence.cloudVersionId,mediaType:"image",expectedSize:100,expectedSha256:f.item.evidence.expectedSha256);let id=UUID(uuidString:String(format:"%08X-0000-4000-8000-000000000000",i))!;let item=RestoreItem(accountID:f.item.accountID,libraryID:f.item.libraryID,evidence:evidence,id:id);try await f.queue.enqueue(item);newest=id}
  let first=try await f.queue.recent(account:f.item.accountID,library:f.item.libraryID);XCTAssertEqual(first.count,100);XCTAssertEqual(first.first?.id,newest)
  let second=try await f.queue.recent(account:f.item.accountID,library:f.item.libraryID,after:first.last!.id);XCTAssertEqual(second.count,5);XCTAssertTrue(Set(first.map(\.id)).isDisjoint(with:Set(second.map(\.id))))
  do{_=try await f.queue.recent(account:UUID(),library:f.item.libraryID,after:first.last!.id);XCTFail("Cross-account anchor accepted")}catch{XCTAssertEqual(error as? RestoreFailure,.authorization)}
 }
 func testPhotoRestoreCreatesNewLocalCopy()async throws{let f=try await fixture();try await f.engine.run(f.item.id);try await assertState(f,.restored);let saves=await f.photos.saves;XCTAssertEqual(saves,1)}
 func testVideoRestoreCreatesNewLocalCopy()async throws{let f=try await fixture(media:"video");try await f.engine.run(f.item.id);try await assertState(f,.restored)}
 func testServerRecheckAlwaysRunsBeforeSave()async throws{let f=try await fixture();try await f.engine.run(f.item.id);let count=await f.api.rechecks;XCTAssertEqual(count,1)}
 func testWrongServerVersionNeverSaves()async throws{let f=try await fixture();await f.api.configure(changed:true);await expectFailure{try await f.engine.run(f.item.id)};let saves=await f.photos.saves;XCTAssertEqual(saves,0)}
 func testRevokedSessionCannotSaveVerifiedFile()async throws{let f=try await fixture();await f.api.configure(check:.authorization);await expectFailure{try await f.engine.run(f.item.id)};let saves=await f.photos.saves;XCTAssertEqual(saves,0);XCTAssertTrue(FileManager.default.fileExists(atPath:f.files.url(f.item.id).path))}
 func testRevokedDeviceCannotAuthorize()async throws{let f=try await fixture();await f.api.configure(auth:.authorization);await expectFailure{try await f.engine.run(f.item.id)};let calls=await f.download.calls;XCTAssertEqual(calls,0)}
 func testUrlExpiryRefreshesAuthorization()async throws{let f=try await fixture();await f.download.configure(failure:RestoreFailure.http(403));await expectFailure{try await f.engine.run(f.item.id)};await f.download.configure();try await f.engine.resume(f.item.id);try await f.engine.run(f.item.id);let calls=await f.api.authorizations;XCTAssertEqual(calls,2);try await assertState(f,.restored)}
 func testSizeMismatchNeverSaves()async throws{let f=try await fixture();await f.download.configure(sizeDelta:-1);await expectFailure{try await f.engine.run(f.item.id)};let saves=await f.photos.saves;XCTAssertEqual(saves,0);try await assertState(f,.permanent)}
 func testOversizeNeverSaves()async throws{let f=try await fixture();await f.download.configure(sizeDelta:1);await expectFailure{try await f.engine.run(f.item.id)};let saves=await f.photos.saves;XCTAssertEqual(saves,0)}
 func testShaMismatchNeverSaves()async throws{let f=try await fixture();await f.download.configure(altered:true);await expectFailure{try await f.engine.run(f.item.id)};let saves=await f.photos.saves;XCTAssertEqual(saves,0);XCTAssertFalse(FileManager.default.fileExists(atPath:f.files.url(f.item.id).path))}
 func testMissingCloudObjectFailsClosed()async throws{let f=try await fixture();await f.download.configure(failure:RestoreFailure.http(404));await expectFailure{try await f.engine.run(f.item.id)};try await assertState(f,.permanent);let saves=await f.photos.saves;XCTAssertEqual(saves,0)}
 func testQueueSurvivesProcessRestart()async throws{let f=try await fixture();let queue=try RestoreQueue(url:f.directory.appendingPathComponent("restore.sqlite"));let record=try await queue.read(f.item.id);XCTAssertEqual(record?.evidence,f.item.evidence)}
 func testQueueSurvivesSimulatedDeviceRestart()async throws{let f=try await fixture();try await f.engine.pause(f.item.id);let queue=try RestoreQueue(url:f.directory.appendingPathComponent("restore.sqlite"));let record=try await queue.read(f.item.id);XCTAssertEqual(record?.state,.paused)}
 func testReactivationRunsQueuedRestoreAfterDisconnect()async throws{let f=try await fixture();await f.engine.deactivate();await f.engine.runDue();try await assertState(f,.queued);try await f.engine.activate(account:f.item.accountID,library:f.item.libraryID);await f.engine.runDue();try await assertState(f,.restored)}
 func testCrashDuringAuthorizationRequeues()async throws{let f=try await fixture();_=try await advance(f,to:.authorizing);try await f.engine.reconcile();try await assertState(f,.queued)}
 func testCrashDuringDownloadRestartsCleanly()async throws{let f=try await fixture();_=try await advance(f,to:.downloading);try Data([1,2]).write(to:f.files.url(f.item.id));try await f.engine.reconcile();try await assertState(f,.queued);XCTAssertFalse(FileManager.default.fileExists(atPath:f.files.url(f.item.id).path))}
 func testCrashAfterDownloadRequiresFreshIntegrity()async throws{let f=try await fixture();_=try await advance(f,to:.verifying);try Data([1]).write(to:f.files.url(f.item.id));try await f.engine.reconcile();try await assertState(f,.queued)}
 func testReadyFileSurvivesStartup()async throws{let f=try await fixture();_=try await advance(f,to:.ready);try Data(repeating:0x65,count:100).write(to:f.files.url(f.item.id));try await f.engine.reconcile();try await f.engine.run(f.item.id);try await assertState(f,.restored);let calls=await f.download.calls;XCTAssertEqual(calls,0)}
 func testReadyFileTamperNeverSaves()async throws{let f=try await fixture();_=try await advance(f,to:.ready);try Data(repeating:0x64,count:100).write(to:f.files.url(f.item.id));await expectFailure{try await f.engine.run(f.item.id)};let saves=await f.photos.saves;XCTAssertEqual(saves,0)}
 func testCallbackLossNeverBlindlySavesAgain()async throws{let f=try await fixture();_=try await advance(f,to:.saving);try await f.engine.reconcile();try await assertState(f,.reconcile);try await f.engine.run(f.item.id);let saves=await f.photos.saves;XCTAssertEqual(saves,0)}
 func testKnownSavedIdentifierReconciles()async throws{let f=try await fixture();var item=try await advance(f,to:.saving);item.localIdentifier="generated-local";_=try await f.queue.save(item);await f.photos.add("generated-local");try await f.engine.reconcile();try await assertState(f,.restored)}
 func testUnknownLocalIdentifierDoesNotPretendSuccess()async throws{let f=try await fixture();var item=try await advance(f,to:.saving);item.localIdentifier="generated-local";_=try await f.queue.save(item);await f.photos.configure(unknown:true);try await f.engine.reconcile();try await assertState(f,.reconcile)}
 func testPhotoKitFailurePreservesVerifiedFileAndRequiresReconciliation()async throws{let f=try await fixture();await f.photos.configure(failure:true);await expectFailure{try await f.engine.run(f.item.id)};try await assertState(f,.reconcile);XCTAssertTrue(FileManager.default.fileExists(atPath:f.files.url(f.item.id).path))}
 func testCancelledQueueDoesNotDownload()async throws{let f=try await fixture();try await f.engine.cancel(f.item.id);try await f.engine.run(f.item.id);let calls=await f.download.calls;XCTAssertEqual(calls,0)}
 func testPausedQueueDoesNotDownload()async throws{let f=try await fixture();try await f.engine.pause(f.item.id);try await f.engine.run(f.item.id);let calls=await f.download.calls;XCTAssertEqual(calls,0)}
 func testExplicitResumeRestoresPausedItem()async throws{let f=try await fixture();try await f.engine.pause(f.item.id);try await f.engine.resume(f.item.id);try await f.engine.run(f.item.id);try await assertState(f,.restored)}
 func testTempCleanedAfterCommittedSuccess()async throws{let f=try await fixture();try await f.engine.run(f.item.id);XCTAssertFalse(FileManager.default.fileExists(atPath:f.files.url(f.item.id).path))}
 func testUnknownNeighborFileIsRetained()async throws{let f=try await fixture();let file=f.files.directory.appendingPathComponent("unknown");try Data([1]).write(to:file);try await f.engine.reconcile();XCTAssertTrue(FileManager.default.fileExists(atPath:file.path))}
 func testFailedTransferRetainsOnlyManagedPartialUntilRetry()async throws{let f=try await fixture();await f.download.configure(failure:URLError(.networkConnectionLost));await expectFailure{try await f.engine.run(f.item.id)};try await assertState(f,.retryable);XCTAssertTrue(FileManager.default.fileExists(atPath:f.files.url(f.item.id).path))}
 func testAccountSwitchCannotRunPriorQueue()async throws{let f=try await fixture();try await f.engine.activate(account:UUID(),library:UUID());await expectFailure{try await f.engine.run(f.item.id)};let saves=await f.photos.saves;XCTAssertEqual(saves,0)}
 func testLogoutStopsNewRestore()async throws{let f=try await fixture();await f.engine.deactivate();await expectFailure{try await f.engine.run(f.item.id)};let calls=await f.api.authorizations;XCTAssertEqual(calls,0)}
 func testHistoryIsAccountScoped()async throws{let f=try await fixture();let page=try await f.queue.page(account:UUID(),library:f.item.libraryID);XCTAssertTrue(page.isEmpty)}
 func testHistoryIsLibraryScoped()async throws{let f=try await fixture();let page=try await f.queue.page(account:f.item.accountID,library:UUID());XCTAssertTrue(page.isEmpty)}
 func testDuplicateActiveVersionIsRejected()async throws{let f=try await fixture();await expectFailure{try await f.queue.enqueue(RestoreItem(accountID:f.item.accountID,libraryID:f.item.libraryID,evidence:f.item.evidence))}}
 func testPreviouslyRestoredLocalCopyBlocksImplicitDuplicate()async throws{let f=try await fixture();try await f.engine.run(f.item.id);let planner=RestorePlanner(queue:f.queue,photos:f.photos);await expectFailure{_=try await planner.enqueue(account:f.item.accountID,library:f.item.libraryID,evidence:f.item.evidence)}}
 func testRestoreAgainRequiresExplicitChoice()async throws{let f=try await fixture();try await f.engine.run(f.item.id);let planner=RestorePlanner(queue:f.queue,photos:f.photos);_=try await planner.enqueue(account:f.item.accountID,library:f.item.libraryID,evidence:f.item.evidence,restoreAgain:true)}
 func testLimitedAccessCannotProvePriorCopyAbsent()async throws{let f=try await fixture();try await f.engine.run(f.item.id);await f.photos.configure(unknown:true);let planner=RestorePlanner(queue:f.queue,photos:f.photos);await expectFailure{_=try await planner.enqueue(account:f.item.accountID,library:f.item.libraryID,evidence:f.item.evidence)}}
 func testDeniedPermissionRetainsVerifiedFile()async throws{let f=try await fixture();await f.photos.configure(allowed:false);await expectFailure{try await f.engine.run(f.item.id)};try await assertState(f,.paused);XCTAssertTrue(FileManager.default.fileExists(atPath:f.files.url(f.item.id).path))}
 func testInsufficientStoragePausesBeforeNetwork()async throws{let f=try await fixture(capacity:1);try await f.engine.run(f.item.id);try await assertState(f,.paused);let calls=await f.api.authorizations;XCTAssertEqual(calls,0)}
 func testUnknownCapacityIsNotAbsoluteDenial()async throws{let f=try await fixture(capacity:nil);try await f.engine.run(f.item.id);try await assertState(f,.restored)}
 func testPreviewProofCannotEnterPhotosRestoreQueue()async throws {
  let f=try await fixture();let e=RestoreEvidence(id:UUID(),cloudVersionId:f.item.evidence.cloudVersionId,mediaType:"image",expectedSize:100,expectedSha256:f.item.evidence.expectedSha256,resourcePolicy:"VERIFIED_PREVIEW_RESOURCE")
  XCTAssertTrue(e.previewSupported);XCTAssertFalse(e.supported)
  await expectFailure{try await f.queue.enqueue(RestoreItem(accountID:f.item.accountID,libraryID:f.item.libraryID,evidence:e))}
  let oversized=RestoreEvidence(id:e.id,cloudVersionId:e.cloudVersionId,mediaType:e.mediaType,expectedSize:32*1024*1024+1,expectedSha256:e.expectedSha256,resourcePolicy:e.resourcePolicy)
  XCTAssertFalse(oversized.previewSupported)
 }
 func testPartialLivePhotoIsUnsupported()async throws{let f=try await fixture();let e=RestoreEvidence(id:UUID(),cloudVersionId:f.item.evidence.cloudVersionId,mediaType:"image",expectedSize:100,expectedSha256:f.item.evidence.expectedSha256,resourcePolicy:"LIVE_PHOTO_PARTIAL");await expectFailure{try await f.queue.enqueue(RestoreItem(accountID:f.item.accountID,libraryID:f.item.libraryID,evidence:e))}}
 func testRawPartialIsUnsupported()async throws{let f=try await fixture();let e=RestoreEvidence(id:UUID(),cloudVersionId:f.item.evidence.cloudVersionId,mediaType:"raw",expectedSize:100,expectedSha256:f.item.evidence.expectedSha256);await expectFailure{try await f.queue.enqueue(RestoreItem(accountID:f.item.accountID,libraryID:f.item.libraryID,evidence:e))}}
 func testSidecarBundleIsUnsupported()async throws{let f=try await fixture();let e=RestoreEvidence(id:UUID(),cloudVersionId:f.item.evidence.cloudVersionId,mediaType:"image",expectedSize:100,expectedSha256:f.item.evidence.expectedSha256,resourcePolicy:"MULTI_RESOURCE");XCTAssertFalse(e.supported)}
 func testSignedCapabilityIsAbsentFromPersistentRecord()async throws{let f=try await fixture();let data=try JSONEncoder().encode(f.item);XCTAssertFalse(String(decoding:data,as:UTF8.self).contains("temporary="));XCTAssertFalse(String(decoding:data,as:UTF8.self).contains("https://"))}
 func testPinnedVersionCannotChangeInQueue()async throws{let f=try await fixture();let e=RestoreEvidence(id:f.item.evidence.id,cloudVersionId:String(repeating:"0",count:64),mediaType:"image",expectedSize:100,expectedSha256:f.item.evidence.expectedSha256);let forged=RestoreItem(accountID:f.item.accountID,libraryID:f.item.libraryID,evidence:e,id:f.item.id);await expectFailure{_=try await f.queue.save(forged)}}
 func testClientStateCannotMarkRestored()async throws{let f=try await fixture();var item=f.item;item.state = .restored;await expectFailure{_=try await f.queue.save(item)}}
 func testICloudWarningDoesNotPromiseLocalOnly() {XCTAssertTrue(RestoreCopy.iCloudWarning.contains("may sync to iCloud Photos"));XCTAssertTrue(RestoreCopy.iCloudWarning.contains("other Apple devices"))}
 func testLarge20MiBUsesBoundedChunks()async throws{try await performance(20)}
 func testLarge100MiBUsesBoundedChunks()async throws{try await performance(100)}
 func testLarge500MiBVideoSizedUsesBoundedChunks()async throws{try await performance(500)}
 private func performance(_ mib:Int)async throws{let f=try await fixture(bytes:mib*1024*1024,media:"video"),start=Date();try await f.engine.run(f.item.id);let maxChunk=await f.download.maxChunk;XCTAssertLessThanOrEqual(maxChunk,65536);try await assertState(f,.restored);var usage=rusage();getrusage(RUSAGE_SELF,&usage);print("ACL013 generated \(mib) MiB restore seconds \(Date().timeIntervalSince(start)); peak test RSS \(usage.ru_maxrss); max chunk \(maxChunk)")}
 func testBatchBoundsDownloadsAndSerializesPhotos()async throws{let f=try await fixture(concurrency:2);await f.download.configure(delay:100_000_000);await f.photos.configure(delay:30_000_000);var second=f.item.evidence;second=RestoreEvidence(id:UUID(),cloudVersionId:second.cloudVersionId,mediaType:second.mediaType,expectedSize:second.expectedSize,expectedSha256:second.expectedSha256);let api=MultiRestoreAPI();let engine=RestoreCoordinator(queue:f.queue,files:f.files,api:api,downloader:f.download,photos:f.photos,capacity:FakeCapacity(bytes:nil),concurrency:2);let other=RestoreItem(accountID:f.item.accountID,libraryID:f.item.libraryID,evidence:second);try await f.queue.enqueue(other);try await engine.activate(account:f.item.accountID,library:f.item.libraryID);await engine.runDue();let dp=await f.download.peak,sp=await f.photos.peak,saves=await f.photos.saves;XCTAssertEqual(dp,2);XCTAssertEqual(sp,1);XCTAssertEqual(saves,2)}
 func testThousandItemPaginationIsBounded()async throws{try await pagination(1000)}
 func testTenThousandItemPaginationIsBounded()async throws{try await pagination(10000)}
 private func pagination(_ count:Int)async throws{let f=try await fixture();for _ in 1..<count{let e=RestoreEvidence(id:UUID(),cloudVersionId:f.item.evidence.cloudVersionId,mediaType:"image",expectedSize:100,expectedSha256:f.item.evidence.expectedSha256);try await f.queue.enqueue(RestoreItem(accountID:f.item.accountID,libraryID:f.item.libraryID,evidence:e))};var cursor:UUID?,seen=Set<UUID>();while true{let page=try await f.queue.page(account:f.item.accountID,library:f.item.libraryID,after:cursor,limit:100);XCTAssertLessThanOrEqual(page.count,100);if page.isEmpty{break};for item in page{XCTAssertTrue(seen.insert(item.id).inserted)};cursor=page.last?.id};XCTAssertEqual(seen.count,count)}
 func testLogoutDuringTransferPreventsPhotosSave()async throws{let f=try await fixture();await f.download.configure(delay:300_000_000);let run=Task{try await f.engine.run(f.item.id)};try await Task.sleep(nanoseconds:80_000_000);await f.engine.deactivate();_=try? await run.value;let saves=await f.photos.saves;XCTAssertEqual(saves,0);try await assertState(f,.paused)}
 func testPauseWaitsBeforeImmediateResume()async throws{let f=try await fixture();await f.download.configure(delay:300_000_000);let run=Task{try await f.engine.run(f.item.id)};try await Task.sleep(nanoseconds:80_000_000);try await f.engine.pause(f.item.id);_=try? await run.value;await f.download.configure();try await f.engine.resume(f.item.id);try await f.engine.run(f.item.id);try await assertState(f,.restored)}
 func testCancelDuringTransferDeletesOnlyOwnedTemp()async throws{let f=try await fixture();await f.download.configure(delay:300_000_000);let run=Task{try await f.engine.run(f.item.id)};try await Task.sleep(nanoseconds:80_000_000);try await f.engine.cancel(f.item.id);_=try? await run.value;try await assertState(f,.cancelled);let saves=await f.photos.saves;XCTAssertEqual(saves,0)}
 func testAccountChangeWaitsForSubmittedPhotoSave()async throws{let f=try await fixture();await f.photos.configure(delay:250_000_000);let run=Task{try await f.engine.run(f.item.id)};for _ in 0..<200{if await f.photos.saves>0{break};try await Task.sleep(nanoseconds:5_000_000)};let submitted=await f.photos.saves;XCTAssertEqual(submitted,1);try await f.engine.activate(account:UUID(),library:UUID());_=try await run.value;try await assertState(f,.restored);let saves=await f.photos.saves;XCTAssertEqual(saves,1)}
 func testQueueRejectsStaleRevision()async throws{let f=try await fixture();var old=f.item;old.state = .paused;_=try await f.queue.save(old);old.state = .authorizing;await expectFailure{_=try await f.queue.save(old)}}
 func testManagedFilesRejectSymlinkEscape()async throws{let f=try await fixture();let outside=f.directory.appendingPathComponent("outside");try Data([1]).write(to:outside);try FileManager.default.createSymbolicLink(at:f.files.url(f.item.id),withDestinationURL:outside);XCTAssertThrowsError(try f.files.remove(f.item.id));XCTAssertTrue(FileManager.default.fileExists(atPath:outside.path))}
 func testProtectedOriginRejectsHTTPAndCredentials(){XCTAssertThrowsError(try FileRestoreDownloader(origin:URL(string:"http://storage.example.test")!));XCTAssertThrowsError(try FileRestoreDownloader(origin:URL(string:"https://user:password@storage.example.test")!))}
 func testCapabilityRejectsDifferentOriginBeforeTransfer()async throws{let downloader=try FileRestoreDownloader(origin:URL(string:"https://storage.example.test")!);await expectFailure{try await downloader.download(RestoreCapability(url:URL(string:"https://other.example.test/private")!,expiresAt:"2099-01-01T00:00:00.000Z"),to:FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString),expectedSize:100,progress:{_ in})}}
 func testExpiredCapabilityFailsBeforeTransfer()async throws{let downloader=try FileRestoreDownloader(origin:URL(string:"https://storage.example.test")!);await expectFailure{try await downloader.download(RestoreCapability(url:URL(string:"https://storage.example.test/private")!,expiresAt:"2000-01-01T00:00:00.000Z"),to:FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString),expectedSize:100,progress:{_ in})}}

 #if canImport(Photos)
 func testPublicPhotoSaverAcceptsJPEGResourceHeader()async throws{try await format([0xff,0xd8,0xff,0xe0],media:"image")}
 func testPublicPhotoSaverAcceptsPNGResourceHeader()async throws{try await format([137,80,78,71,13,10,26,10],media:"image")}
 func testPublicPhotoSaverAcceptsHEICResourceHeader()async throws{try await format([0,0,0,20]+Array("ftypheic".utf8),media:"image")}
 func testPublicPhotoSaverAcceptsMP4ResourceHeader()async throws{try await format([0,0,0,20]+Array("ftypisom".utf8),media:"video")}
 func testPublicPhotoSaverAcceptsQuickTimeResourceHeader()async throws{try await format([0,0,0,20]+Array("ftypqt  ".utf8),media:"video")}
 func testPublicPhotoSaverRejectsTIFFAndRAWHeader()async throws{await expectFailure{try await self.format([73,73,42,0],media:"image")}}
 func testPublicPhotoSaverRejectsUnknownImageFormat()async throws{await expectFailure{try await self.format([1,2,3,4],media:"image")}}
 func testPublicPhotoSaverRejectsImageVideoMismatch()async throws{await expectFailure{try await self.format([137,80,78,71,13,10,26,10],media:"video")}}
 private func format(_ prefix:[UInt8],media:String)async throws{let f=try await fixture();try Data(prefix).write(to:f.files.url(f.item.id));try await PhotoKitRestorer().validate(f.files.url(f.item.id),mediaType:media)}
 #endif

 func testPermissionChangeDuringTransferPreventsSave()async throws{let f=try await fixture();await f.download.configure(delay:150_000_000);let run=Task{try await f.engine.run(f.item.id)};try await Task.sleep(nanoseconds:50_000_000);await f.photos.configure(allowed:false);_=try? await run.value;let saves=await f.photos.saves;XCTAssertEqual(saves,0);try await assertState(f,.paused)}
 #if canImport(Photos)
 func testRestrictedPhotoAuthorizationCannotWrite(){XCTAssertFalse(PhotoKitRestorer.writeAllowed(add:.restricted,read:.restricted));XCTAssertFalse(PhotoKitRestorer.writeAllowed(add:.denied,read:.denied));XCTAssertTrue(PhotoKitRestorer.writeAllowed(add:.authorized,read:.denied));XCTAssertTrue(PhotoKitRestorer.writeAllowed(add:.denied,read:.limited))}
 #endif
}

private final class ChangingSpace:DeviceCapacity,@unchecked Sendable{
 private let lock=NSLock();private var count=0
 func available(at:URL)throws->Int64?{lock.lock();defer{lock.unlock()};count+=1;return count==2 ? 0:Int64.max}
}
extension RestoreTests {
 func testSpaceLostBeforeSavePausesAndReusesVerifiedDownloadAfterResume()async throws {
  let f=try await fixture(),capacity=ChangingSpace(),engine=RestoreCoordinator(queue:f.queue,files:f.files,api:f.api,downloader:f.download,photos:f.photos,capacity:capacity)
  try await engine.activate(account:f.item.accountID,library:f.item.libraryID)
  do{try await engine.run(f.item.id);XCTFail("Expected space failure")}catch{XCTAssertEqual(error as? RestoreFailure,.deviceSpace)}
  let paused=try await f.queue.read(f.item.id),saves=await f.photos.saves;XCTAssertEqual(paused?.state,.paused);XCTAssertEqual(paused?.lastErrorCode,"DEVICE_SPACE_REQUIRED");XCTAssertEqual(saves,0)
  try await engine.resume(f.item.id);try await engine.run(f.item.id)
  let done=try await f.queue.read(f.item.id),downloads=await f.download.calls;XCTAssertEqual(done?.state,.restored);XCTAssertEqual(downloads,1)
 }
 func testDiskFullDuringDownloadPausesWithoutClaimingProtectionOrSaving()async throws {
  let f=try await fixture();await f.download.configure(failure:NSError(domain:NSCocoaErrorDomain,code:NSFileWriteOutOfSpaceError))
  do{try await f.engine.run(f.item.id);XCTFail("Expected download failure")}catch{}
  let saved=try await f.queue.read(f.item.id),saves=await f.photos.saves;XCTAssertEqual(saved?.state,.paused);XCTAssertEqual(saved?.lastErrorCode,"DEVICE_SPACE_REQUIRED");XCTAssertEqual(saves,0)
 }
}
