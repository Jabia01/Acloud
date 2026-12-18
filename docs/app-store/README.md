# App Store release: Acloud for iPhone and iPad

Prepared December 2026 while the Apple Developer Program membership was under
review. Companion files:

- [listing.md](listing.md): App Store listing text, review notes, screenshot plan.
- [privacy-label.md](privacy-label.md): answers for App Store Connect "App Privacy".
- Privacy policy text: [../legal/PRIVACY_POLICY_DRAFT.md](../legal/PRIVACY_POLICY_DRAFT.md)
  (published at `https://useacloud.com/privacy` once the bracketed fields are filled).

## Release identity (decided in the repo)

| Setting | Value | Where |
| --- | --- | --- |
| Bundle ID (App Store) | `com.useacloud.app` | `apps/ios/Configuration/Beta.xcconfig` |
| Bundle ID (Debug) | `com.useacloud.app.dev` | `apps/ios/project.yml` |
| Version / build | `1.0.0` / `1` | `apps/ios/project.yml` base settings (only place) |
| Devices | iPhone and iPad, iOS 17+ | `TARGETED_DEVICE_FAMILY`, `deploymentTarget` |
| Orientations | iPhone portrait; iPad all four (needed for iPad multitasking) | Info plists |
| Encryption export | `ITSAppUsesNonExemptEncryption = NO` (HTTPS and hashing only) | Info plists |
| App icon | 1024 px opaque PNG plus dark and tinted variants | `Assets.xcassets/AppIcon.appiconset` |
| Launch screen | Navy `#08315A` with the Acloud "A" | `LaunchBackground`, `LaunchLogo` assets |

The bundle ID cannot be changed after the first upload to App Store Connect.
Change it now if `com.useacloud.app` is not wanted.

Every new upload needs a higher `CURRENT_PROJECT_VERSION`. Raise
`MARKETING_VERSION` for each App Store release.

## Building the App Store configuration

Apple requires Xcode 26 or later (iOS 26 SDK) for uploads since 28 April 2026.

The Release configuration reads `Configuration/Beta.xcconfig`. For an App Store
build set:

```
BETA_ENVIRONMENT = production
BETA_DEVELOPMENT_TEAM = <10-character Team ID from the membership>
BETA_API_BASE_URL = https://api.useacloud.com
BETA_WEB_BASE_URL = https://useacloud.com
BETA_STORAGE_ORIGIN = <production B2 S3 endpoint>
BETA_DEPLOYMENT_FINGERPRINT =            (leave empty for production)
```

Then on a Mac: `cd apps/ios && xcodegen generate`, archive the `BackupClient`
scheme (Release), and run the preflight against the archive:

```
BETA_ARCHIVE_PATH=<path>.xcarchive BETA_ENVIRONMENT=production ... node scripts/beta-release-preflight.mjs
```

The preflight refuses staging hosts, a leftover staging fingerprint, a missing
website origin, a missing export-compliance answer and ad-hoc signing.

## Fixed in this change

- Production builds could not sign in, back up or restore: the empty
  deployment fingerprint was treated as a broken staging binding. Production
  builds now skip the staging fingerprint; staging betas still require it.
- The API answered `/beta/admission` from the beta flags, which are always off
  in production, so the Release app refused every backup there. It now answers
  from the enabled launch (integration test in `apps/api/test/launch.integration.ts`).
- Login sent a fixed app version `0.1.0`; it now sends the installed version,
  so `LAUNCH_MIN_APP_VERSION` works.
- "This iPad" copy changed to "this device"; permission prompts no longer say
  "beta".
- Privacy manifest declares the file-timestamp API (reason C617.1) used by the
  preview cache. Missing reasons are rejected at upload.
- CI compiles the production Release configuration as well as Debug.
- `scripts/test/app-store-readiness.test.mjs` checks the above and fails if any
  price, subscribe, upgrade or checkout wording appears in the app.

## App Review guideline 3.1.1 / 3.1.3 (no in-app purchase)

Billing is web-only through Paystack and the iOS app is free. Under the
multiplatform services rule (3.1.3(b)) the app may unlock what the customer
bought on the website, but the app, its listing and its screenshots must not
show prices, plan offers, "subscribe/upgrade on our website" wording or links to
checkout.

Audit result (December 2026): no prices, purchase wording or checkout links in
`apps/ios`. The app shows the customer's current plan name and capacity, which
is allowed. It links to the website only for sign-up (free account), password
recovery, account deletion and the privacy policy; none of those pages link to
pricing from their header. Residual risk: the website logo links to the home
page, which may show plans. Re-check the guidelines before submitting; Apple
changes them often.

## Before submitting: owner and operations items

App Review uses the live production service, so these must be true first.

1. **Production is running and open** (`LAUNCH_ENABLED=true`, gates recorded),
   with real-media evidence so `/beta/admission` admits backups.
2. **Demo account for App Review**: a verified production account that has
   accepted the notice, with a few generated test photos already Protected.
   Put the credentials in App Review Information (see listing.md). Do not use a
   personal account.
3. **Account deletion works from the app** (guideline 5.1.1(v)). The app links
   to `/account/delete`; production must have `ACCOUNT_DELETION_ENABLED`,
   `PRIVACY_RETENTION_APPROVED` and `ACCOUNT_DELETION_EXECUTION_ENABLED` set,
   or the reviewer will see deletion as unavailable and reject the build.
4. **Privacy policy published** at `https://useacloud.com/privacy` (the site
   refuses to show it while bracketed fields remain) and the support page live
   at `https://useacloud.com/support`.
5. **Restore**: `RESTORE_ENABLED=true` and the RESTORE admission recorded, or
   the Saved tab will say restore is unavailable during review.
6. **Physical iPhone test** of a Release build against production. PhotoKit
   upload on a physical iPhone is still UNVALIDATED (AGENTS.md).

## After Apple approves the membership: TestFlight

The membership was approved on 15 December 2026. Builds are made and uploaded
by the **iOS TestFlight upload** GitHub Actions workflow
(`.github/workflows/ios-testflight.yml`) on a GitHub Mac, so no local Mac is
needed. It archives the production configuration, signs it with an App Store
Connect API key, runs the release preflight on the signed app and uploads it.
The build number is the workflow run number, so every upload is higher.

Owner steps, in order:

1. **Agreements.** App Store Connect > Business: accept the latest Program
   License Agreement. The Free Apps agreement is enough (the app is free); no
   bank or tax forms are needed for a free app.
2. **Team ID.** developer.apple.com > Account > Membership details. Save it as
   the repository variable `IOS_DEVELOPMENT_TEAM`.
3. **App ID.** Certificates, Identifiers & Profiles > Identifiers > + > App IDs:
   explicit bundle ID `com.useacloud.app`, description "Acloud". Tick no extra
   capabilities.
4. **App record.** App Store Connect > Apps > + > New App: platform iOS, name
   "Acloud: Photo & Video Backup", primary language English, bundle ID
   `com.useacloud.app`, SKU `acloud-ios`, full access.
5. **API key.** App Store Connect > Users and Access > Integrations > App Store
   Connect API > Team Keys > +, access **Admin** (needed so the workflow can
   create the distribution certificate and profile). Download the `.p8` once.
   Add repository secrets `APP_STORE_CONNECT_KEY_ID`,
   `APP_STORE_CONNECT_ISSUER_ID` and `APP_STORE_CONNECT_KEY_P8` (the whole file
   text). Never paste the key into chat or commit it.
6. **Backend variables.** Repository variables `IOS_API_BASE_URL`,
   `IOS_WEB_BASE_URL` and `IOS_STORAGE_ORIGIN`, pointing at production. The
   preflight refuses staging hosts.
7. **Run the workflow.** GitHub > Actions > iOS TestFlight upload > Run
   workflow. Untick "Upload" for a dry run first.
8. **TestFlight.** When the build finishes processing, answer the export
   compliance question if asked (the build already declares no non-exempt
   encryption), add yourself to an internal testing group and install from the
   TestFlight app. External testers need Beta App Review and the review notes
   in listing.md.

### What a TestFlight build needs from the server

The build talks only to production. Staging cannot serve it: the staging
Railway wrapper keeps beta mode off, so staging refuses backups from Release
builds (Debug builds use the owner device test mode instead).

| To... | Production needs |
| --- | --- |
| Install and open the app | Nothing |
| Sign in | Production API and website deployed, all 20 migrations run, grants applied, and an account. Accounts can only be created once `LAUNCH_ENABLED=true` (use `LAUNCH_ADMISSION=INVITE` to keep it to invited emails while testing) |
| Back up | `LAUNCH_ENABLED=true`, every launch gate recorded for the production environment and release, the uploads and multipart switches open, the account verified and the current notice accepted |
| Restore | The above plus `RESTORE_ENABLED=true` and the RESTORE admission |

Open question: the launch gates include `IPHONE` and `DISTRIBUTION`, which
describe this very TestFlight test, yet backups are refused until every gate is
recorded. So the first real-iPhone backup test cannot run without recording
those two first. This needs an owner decision (for example, an invite-only
owner test window that does not require them) before code changes.

## Submitting for App Store review

1. Fill in App Privacy from privacy-label.md, the age rating questionnaire,
   pricing "Free", and availability (start with Nigeria, add others when the
   legal review allows).
2. Add screenshots and listing text, attach a TestFlight build, submit.
