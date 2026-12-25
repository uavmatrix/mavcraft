# Code signing

Release builds (`.github/workflows/release.yml`) sign the Windows installer and
the macOS app so users see **UAVmatrix** as the publisher instead of an
"unknown publisher" or "can't be opened" warning. Each platform signs only when
all of its secrets are set. Without them the release still builds, unsigned,
with a warning in the job log. Linux packages aren't signed (Linux installers
don't check signatures).

This is separate from the updater signature (`TAURI_SIGNING_PRIVATE_KEY`), which
the app uses to check downloaded updates.

## Windows: Azure Artifact Signing

About USD 10 a month (Basic tier). Public Trust certificates are available to
organizations in Norway, the EU and some other countries, but to individual
developers only in the US and Canada, so it is set up for the company.

1. In the Azure portal, register the resource provider `Microsoft.CodeSigning`
   on the subscription (Subscriptions → Resource providers).
2. Create an **Artifact Signing account** (Basic tier). Pick a region and note
   its endpoint, for example `https://neu.codesigning.azure.net` for North
   Europe.
3. Give yourself the role **Artifact Signing Identity Verifier** on the account,
   then under **Identity validation** create a **Public** request for the
   organization. It needs the organization number and a personal email address
   on the company's domain (not a shared mailbox). Validation takes from a few
   days up to a few weeks.
4. When it is approved, create a **Certificate profile** of type **Public
   Trust** that uses the validation.
5. In Microsoft Entra ID → App registrations, create an app (for example
   `mavcraft-release-signing`) and a client secret for it. Note the tenant id,
   client id and secret value.
6. On the Artifact Signing account (Access control), give that app the role
   **Artifact Signing Certificate Profile Signer**.
7. Add these repository secrets:

   | Secret | Value |
   | --- | --- |
   | `AZURE_TENANT_ID` | Directory (tenant) id |
   | `AZURE_CLIENT_ID` | Application (client) id |
   | `AZURE_CLIENT_SECRET` | The client secret value |
   | `AZURE_SIGNING_ENDPOINT` | Account endpoint, e.g. `https://neu.codesigning.azure.net` |
   | `AZURE_SIGNING_ACCOUNT` | Artifact Signing account name |
   | `AZURE_CERT_PROFILE` | Certificate profile name |

The release job installs `artifact-signing-cli` and Tauri calls it for the app,
the uninstaller and the installer. The "Show the Windows signature" step prints
the result.

SmartScreen can still show "Windows protected your PC" for the first downloads
of a new publisher. It goes away as signed releases build reputation; no kind of
certificate skips that any more.

## macOS: Developer ID and notarization

Needs an Apple Developer Program membership (USD 99 a year).

1. **Certificate.** In Xcode (Settings → Accounts → Manage Certificates → +) or
   at developer.apple.com → Certificates, create a **Developer ID
   Application** certificate. In Keychain Access, export it together with its
   private key as a `.p12` with a password, then:
   `base64 -i DeveloperID.p12 | pbcopy`
2. **Notarization key.** In App Store Connect → Users and Access →
   Integrations → App Store Connect API, create a **Team key** with the
   **Developer** role. Download the `AuthKey_XXXXXXXXXX.p8` file (only possible
   once) and note the key id and the issuer id shown above the list.
3. Add these repository secrets:

   | Secret | Value |
   | --- | --- |
   | `APPLE_CERTIFICATE` | The base64 text of the `.p12` |
   | `APPLE_CERTIFICATE_PASSWORD` | The `.p12` export password |
   | `APPLE_API_KEY_P8` | The whole contents of `AuthKey_XXXXXXXXXX.p8` |
   | `APPLE_API_KEY` | The key id (`XXXXXXXXXX`) |
   | `APPLE_API_ISSUER` | The issuer id (a UUID) |

The release job imports the certificate into a temporary keychain, Tauri signs
the app with the hardened runtime and sends it to Apple for notarization, and
the "Show the macOS signature" step checks it with Gatekeeper (`spctl`).

## iPhone and iPad: App Store Connect

iOS apps only come from Apple, so `.github/workflows/ios.yml` sends the build to
App Store Connect, where TestFlight gives it to testers. Every release does this
(on its own, so a problem at Apple never holds back the other platforms); for a
test build run **Actions → iOS → Run workflow**.
Apple signs in the cloud, so there is no certificate or profile to make or renew.

1. At developer.apple.com → Identifiers, register the App ID
   `com.uavmatrix.mavcraft` (explicit, no capabilities).
2. In App Store Connect → Apps, add a new iOS app with that bundle ID.
3. In App Store Connect → Users and Access → Integrations → App Store Connect
   API, create a **Team key** with the **Admin** role: cloud signing makes the
   distribution certificate, which a Developer key may not. Download the
   `AuthKey_XXXXXXXXXX.p8` file (only possible once).
4. Add these repository secrets:

   | Secret | Value |
   | --- | --- |
   | `IOS_API_KEY` | The key id (`XXXXXXXXXX`) |
   | `IOS_API_KEY_P8` | The whole contents of `AuthKey_XXXXXXXXXX.p8` |
   | `APPLE_API_ISSUER` | The issuer id, the same as for macOS |

The build number is the time of the build in UTC, so every upload is new to
Apple. A pre-release goes up under its three-number version, because Apple takes
no `-beta.1`.

## Android: Google Play

`.github/workflows/google-play.yml` builds the app bundle (`.aab`) for Google
Play, for every release and by hand (**Actions → Google Play → Run workflow**).
A stable release then goes to Google's review for all users, with its first
changes as the release notes. When Google has approved it, click **Publish
changes** in Play Console → Publishing overview. That click is only needed while
managed publishing is on there; without it, approved versions go public by
themselves. Sending also hands in other changes that wait in Publishing overview,
and a version still in review is replaced by the new one.

Pre-releases and builds by hand are not sent. Every bundle is kept as a workflow
artifact for 7 days, to upload by hand if the sending fails.

The sending needs a login once:

1. In Google Cloud, make a project, enable the **Google Play Android Developer
   API** and create a service account without any roles. Make a JSON key for it.
2. In Play Console → Users and permissions, invite the service account's email
   address. Under App permissions add the app with **View app information**,
   **Release to production, exclude devices, and use Play App Signing** and
   **Release apps to testing tracks**. Give it no account permissions.
3. Add the whole `.json` file as the repository secret
   `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`, then delete the file.
4. Run the workflow by hand with **Only check the login**. It tries a change and
   throws it away, so it releases nothing. New access can take a day to work.

Its package is `com.uavmatrix.mavcraft`, and Google Play is the only place users
get it from. Until v0.2.36 the Store and GitHub had an APK, `com.uavmatrix.oxide`.
Android sees that as another app, so it can't update to this one: its update notice
opens [a page that shows how to move](https://uavmatrix.com/mavcraft/android).
The Google Play app never asks the Store for updates, because Google allows no
updates but its own.

Google signs what users install, with a key it keeps (Play App Signing). The
`ANDROID_KEYSTORE` secrets only sign the upload; `google-play.yml` lists them.

## Testing the signing without a release

Run **Actions → Release → Run workflow** on `main`. It builds and signs exactly
like a release, from the version in `Cargo.toml`, but attaches nothing to a
release and uploads nothing to the Store. The Windows and macOS installers are
kept as workflow artifacts for one day, and the "Show the … signature" steps
print the result.
