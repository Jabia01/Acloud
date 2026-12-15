# App Store Connect "App Privacy" answers

Source of truth: `apps/ios/PrivacyInfo.xcprivacy` (the app's privacy manifest).
Apple's questionnaire must match it. Re-check both against the final signed
build and the production provider list before submitting
(https://developer.apple.com/app-store/app-privacy-details/).

## Tracking

**Does this app track users?** No. No ads, analytics or tracking SDKs, no data
shared with data brokers, no tracking domains.

## Data collected

**Do you or your partners collect data from this app?** Yes.

For every type below: **Linked to the user's identity: Yes. Used for tracking:
No. Purpose: App Functionality only** (not Analytics, Advertising, Product
Personalization or Developer's Advertising).

| Apple category | Data type | Why it is collected |
| --- | --- | --- |
| Contact Info | Email Address | Account sign-in, verification and account emails |
| User Content | Photos or Videos | The photos and videos the customer chooses to back up |
| User Content | Audio Data | Sound inside backed-up videos |
| Location | Precise Location | GPS coordinates embedded in photo and video metadata, when present. The app does not ask for or read live location |
| Identifiers | User ID | Account ID |
| Identifiers | Device ID | App-generated device and library identifiers that bind sessions and backups to a device. Not the advertising identifier |
| Diagnostics | Performance Data | Transfer and restore timings |
| Diagnostics | Other Diagnostic Data | Error codes and verification status for transfers and restores |
| Other Data | Other Data Types | Backup records: verification results, storage usage, library item references |

Not collected by the app: name, phone, physical address, payment info,
purchase history (billing happens only on the website), contacts, browsing or
search history, health, fitness, financial info, sensitive info as a separate
category, crash data from a third-party SDK, advertising data.

Photos and video sound are classed conservatively: the app uploads original
files with their embedded metadata, so location and audio inside them are
declared.

## Required-reason APIs (privacy manifest, not the questionnaire)

| API category | Reason | Use |
| --- | --- | --- |
| UserDefaults | CA92.1 | App-only settings |
| Disk space | E174.1 | Check free space before a restore or backup preparation |
| File timestamp | C617.1 | Evict the oldest files from the app's own preview cache |

## Links

- Privacy policy URL: https://useacloud.com/privacy (must be published, with no
  bracketed placeholders, before submission).
- User privacy choices URL (optional): https://useacloud.com/privacy/request
