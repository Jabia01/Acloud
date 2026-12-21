import Foundation
import MediaPreservation
import HealthClient
// Staging beta builds carry a deployment fingerprint; production builds leave it
// empty, which means the request is not fingerprint-bound.
private func restoreDeploymentFingerprint()->String?{guard let value=Bundle.main.object(forInfoDictionaryKey:"BetaDeploymentFingerprint") as? String,!value.isEmpty else{return nil};return value}
private final class RestoreNoRedirect:NSObject,URLSessionTaskDelegate,@unchecked Sendable{func urlSession(_ session:URLSession,task:URLSessionTask,willPerformHTTPRedirection response:HTTPURLResponse,newRequest request:URLRequest,completionHandler:@escaping(URLRequest?)->Void){completionHandler(nil)}}
public struct ProtectedRestoreAsset:Decodable,Identifiable,Sendable{public let id:UUID,mediaType:String,sizeBytes:Int?;public let protectedAt:String?,captureDate:String?,durationSeconds:Double?,thumbnailKey:String?
 // ACL-007: where the full-quality file lives. HOT (or absent, older servers): ready now.
 // ARCHIVED: only in cold storage, requested on the website. RESTORING: on its way back.
 public let storageTier:String?
 public var inColdStorage:Bool{storageTier=="ARCHIVED"||storageTier=="RESTORING"}
 public var returningFromColdStorage:Bool{storageTier=="RESTORING"}
}
public struct ProtectedRestorePage:Decodable,Sendable{public let items:[ProtectedRestoreAsset],nextCursor:String?}
public actor HTTPRestoreAPI:RestoreAPI,CompoundRestoreAPI{
 private let base:URL,tokens:any SessionTokenStore,session:URLSession
 public init(base:URL,tokens:any SessionTokenStore,allowLocalHTTP:Bool=false,wifiOnly:Bool=false)throws{guard base.user==nil,base.password==nil,base.query==nil,base.fragment==nil,["","/"].contains(base.path),base.scheme=="https"||(allowLocalHTTP&&base.scheme=="http"&&(["localhost","127.0.0.1"].contains(base.host ?? "") || base.host?.hasSuffix(".local") == true)) else{throw RestoreFailure.authorization};self.base=base;self.tokens=tokens;let config=URLSessionConfiguration.ephemeral;config.httpCookieStorage=nil;config.urlCredentialStorage=nil;config.urlCache=nil;if wifiOnly{config.allowsCellularAccess=false;config.allowsConstrainedNetworkAccess=false;config.allowsExpensiveNetworkAccess=false};session=URLSession(configuration:config,delegate:RestoreNoRedirect(),delegateQueue:nil)}
 private func request<T:Decodable>(_ path:String,method:String="GET",body:[String:Any]?=nil,query:[URLQueryItem]=[])async throws->T{
  let fingerprint=restoreDeploymentFingerprint()
  if let fingerprint{guard fingerprint.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil,base.scheme=="https" else{throw RestoreFailure.authorization};var probe=URLRequest(url:base.appendingPathComponent("health"));probe.timeoutInterval=10;let(_,response)=try await session.data(for:probe);guard let http=response as? HTTPURLResponse,http.statusCode==200,http.value(forHTTPHeaderField:"X-Environment-Fingerprint")==fingerprint else{throw RestoreFailure.authorization}}
  guard let token=try tokens.read() else{throw RestoreFailure.authorization};var components=URLComponents(url:base.appendingPathComponent(path),resolvingAgainstBaseURL:false)!;components.queryItems=query.isEmpty ? nil:query;var request=URLRequest(url:components.url!);request.httpMethod=method;request.timeoutInterval=30;request.setValue("Bearer \(token)",forHTTPHeaderField:"Authorization");request.setValue("application/json",forHTTPHeaderField:"Content-Type");if let fingerprint{request.setValue(fingerprint,forHTTPHeaderField:"X-Environment-Fingerprint")};if let body{request.httpBody=try JSONSerialization.data(withJSONObject:body)};let(data,response)=try await session.data(for:request);guard let http=response as? HTTPURLResponse else{throw RestoreFailure.http(503)};if let fingerprint,http.value(forHTTPHeaderField:"X-Environment-Fingerprint") != fingerprint{throw RestoreFailure.authorization};guard (200..<300).contains(http.statusCode) else{if http.statusCode==401{throw RestoreFailure.authorization};throw RestoreFailure.http(http.statusCode)};return try JSONDecoder().decode(T.self,from:data)
 }
 public func evidence(_ id:UUID)async throws->RestoreEvidence{try await request("restore/assets/\(id)")}
 public func authorize(_ evidence:RestoreEvidence)async throws->RestoreAuthorization{try await request("restore/assets/\(evidence.id)/authorize",method:"POST",body:["cloudVersionId":evidence.cloudVersionId])}
 public func recheck(_ evidence:RestoreEvidence)async throws->RestoreEvidence{try await request("restore/assets/\(evidence.id)/recheck",method:"POST",body:["cloudVersionId":evidence.cloudVersionId])}
 public func thumbnail(_ id:UUID)async throws->SavedThumbnail{try await request("restore/assets/\(id)/thumbnail")}
 public func thumbnailEvidence(_ id:UUID)async throws->RestoreEvidence{try await request("restore/assets/\(id)/thumbnail-evidence")}
 public func saveThumbnail(_ evidence:RestoreEvidence,data:Data)async throws{struct Receipt:Decodable{let stored:Bool};guard data.count<=40*1024 else{throw RestoreFailure.unsupported};let receipt:Receipt=try await request("restore/assets/\(evidence.id)/thumbnail",method:"POST",body:["cloudVersionId":evidence.cloudVersionId,"sourceSha256":evidence.expectedSha256,"dataBase64":data.base64EncodedString()]);guard receipt.stored else{throw RestoreFailure.storage}}
 public func previewEvidence(_ id:UUID)async throws->RestoreEvidence{try await request("restore/assets/\(id)/preview")}
 public func previewAuthorize(_ evidence:RestoreEvidence)async throws->RestoreAuthorization{try await request("restore/assets/\(evidence.id)/preview/authorize",method:"POST",body:["cloudVersionId":evidence.cloudVersionId])}
 public func previewRecheck(_ evidence:RestoreEvidence)async throws->RestoreEvidence{try await request("restore/assets/\(evidence.id)/preview/recheck",method:"POST",body:["cloudVersionId":evidence.cloudVersionId])}
 public func report(_ code:String,retry:Int,durationMs:Int?)async{struct Receipt:Decodable{let recorded:Bool};var body:[String:Any]=["code":code,"retryCount":retry];if let durationMs{body["durationMs"]=durationMs};let _:Receipt?=try? await request("restore/events",method:"POST",body:body)}
 public func inventory(cursor:String?=nil)async throws->ProtectedRestorePage{var query=[URLQueryItem(name:"limit",value:"50")];if let cursor{query.append(URLQueryItem(name:"cursor",value:cursor))};return try await request("assets",query:query)}
 public func manifestForAsset(_ id:UUID)async throws->ServerManifestProof?{try await request("media-manifests/for-asset/\(id)")}
 public func compoundPlan(_ id:UUID,fingerprint:String,choice:ManifestRestoreChoice)async throws->CompoundRestorePlan{try await request("media-manifests/\(id)/restore-plan",method:"POST",body:["manifestFingerprint":fingerprint,"choice":choice.rawValue])}
 public func compoundAuthorization(manifest:UUID,resource:CompoundPlanResource,fingerprint:String)async throws->RestoreAuthorization{try await request("media-manifests/\(manifest)/resources/\(resource.id)/restore-authorization",method:"POST",body:["manifestFingerprint":fingerprint,"cloudVersionId":resource.evidence.cloudVersionId])}
}
