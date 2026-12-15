import Foundation
// Build flags never grant server authorization. Release blocks development endpoints/adapters.
enum BetaReleaseSafety {
 static var acceptedConfiguration: Bool {
 #if DEBUG
 return true
 #else
 let info=Bundle.main.infoDictionary ?? [:]
 guard info["BetaRelease"] as? Bool == true,
       info["EnableFreeUpSpace"] as? Bool != true,
       info["DisposableCleanupContext"] as? Bool != true,
       info["BackgroundUploadsEnabled"] as? Bool == true,
       let environment=info["BetaEnvironment"] as? String,environment=="staging"||environment=="production",
       let identifier=Bundle.main.bundleIdentifier,!identifier.hasSuffix(".dev") else{return false}
 // The private beta stays bound to its staging deployment fingerprint.
 if environment=="staging" {
  guard let fingerprint=info["BetaDeploymentFingerprint"] as? String,fingerprint.range(of:"^[a-f0-9]{64}$",options:.regularExpression) != nil else{return false}
 }
 for key in ["APIBaseURL","StorageOrigin","WebBaseURL"] {
  guard let value=info[key] as? String,let url=URL(string:value),url.scheme=="https",
        let host=url.host,host != "localhost",host != "127.0.0.1",!host.hasSuffix(".invalid"),
        url.user==nil,url.password==nil,url.query==nil,url.fragment==nil else{return false}
 }
 return true
 #endif
 }
 // ACL-005 production builds send new customers to website sign-up, where the
 // published notices are accepted.
 static var productionRelease: Bool {
 #if DEBUG
 return false
 #else
 return (Bundle.main.infoDictionary?["BetaEnvironment"] as? String)=="production"
 #endif
 }
 // Customer website for recovery, sign-up and deletion; never hard-coded.
 static func websiteURL(_ path:String)->URL? {
  guard let value=Bundle.main.object(forInfoDictionaryKey:"WebBaseURL") as? String,let base=URL(string:value),base.scheme=="https",base.host != nil,base.user==nil,base.query==nil,base.fragment==nil else{return nil}
  return URL(string:path,relativeTo:base)?.absoluteURL
 }
}
