# RushBox biometric login — implementation report

Implemented locally, 2 December 2026. This update has not deployed the production backend, changed payment settings, moved money or reset any database. Final device/build results are recorded at the end of this report.

## Security design

Biometric login is optional and disabled by default. It uses local_auth for device capability discovery and the enrollment prompt, plus the existing flutter_secure_storage package for an operating-system-protected credential. A Dart success flag never grants account access. No fingerprint, face template, password or PIN is stored in the biometric credential, sent to the backend or placed in SharedPreferences.

The protected secret is a separate rotating opaque refresh credential for one account and installation. Android uses an isolated Keystore namespace, enforced strong biometric crypto for every read/write, no device-PIN fallback, and enrollment invalidation. iOS uses a non-synchronizing Keychain item with passcode-required, device-only accessibility and biometryCurrentSet access control. Invalidated encrypted data can be erased and recreated only through conventional reauthentication; there is no unprotected-storage fallback.

Metadata contains only account ID, first name and masked phone suffix, and does not authorize login. A non-secret sandbox marker invalidates Keychain remnants after reinstall. First launch on a phone without enrolled biometrics does not touch the protected vault or prompt the user. Environment/backend scopes have separate credentials. Android namespaces encode the scope into filename-safe characters.

When enabled, ordinary refresh tokens are kept in memory only. The old ordinary persisted refresh token is removed before activation; concurrent background renewal cannot write it back during activation. Briefly backgrounding an authenticated app does not prompt or lock it. Tracking, chat, LiveKit and payments keep their existing behavior.

At next cold start, the app stays signed out. The user taps the biometric button, native crypto unlocks the protected refresh credential, and the backend validates/rotates it and resolves the current account/permissions. The rotated protected credential must be saved before an authenticated dashboard is exposed. The separate ordinary session then renews without biometric prompts during app use. A renewed ordinary session cannot outlive the original biometric credential's absolute expiry.

Access tokens retain the existing ten-minute lifetime. Device credential families retain the existing absolute thirty-day renewal limit; biometric success does not extend that limit. Consumed-credential replay revokes the relevant device access. Account suspension, password recovery/change, deleted accounts and admin revocation retain server authority. Partner role approval is checked through the existing resolver and mode-switch API. Setup preserves Partner Mode when authorized, while restaurant finance access remains resolved by the backend.

A network failure during token rotation has an uncertain consumption outcome. The app clears that biometric setup and requires conventional login rather than replaying a potentially consumed credential. Cancellation before contacting the backend leaves the setup available and never opens a dashboard. Native attempt limits and lockouts are not overridden.

## Enable, disable, sign out and switch account

Account / Profile now includes Login & Security for customers, taxi drivers, delivery riders and restaurant accounts using the customer account settings. Activation checks compatible enrolled hardware and backend support, verifies the existing password through the current login flow, requires native biometric verification, then writes the protected credential. The toggle becomes active only after success.

The title adapts to Fingerprint Login, Face ID, Touch ID or Biometric Login. The page includes device-settings access, password change through the existing SMS recovery flow, activation status and Remove Account from This Device. Disable requires conventional password verification, revokes the biometric family for that installation, removes its protected credential and restores ordinary password-session storage. Other devices are unaffected.

Existing Sign Out security is preserved and strengthened to include the biometric family on that installation. Sign Out removes both local ordinary and biometric credentials; password login and a new opt-in are required afterward. The app does not silently retain a logout bypass. Remove Account revokes device sessions and clears the remembered account. From a signed-out biometric screen, removal requires unlocking the protected credential to authorize server revocation. If enrollment is invalidated, use password login first and then remove the account.

Switch Account opens the conventional login form. It never uses the old account's biometric credential for another account. Successful conventional login for a different account removes the old local biometric setup. This implementation intentionally remembers one biometric account per installation at a time; another account must opt in independently. Old inaccessible device families expire or can be revoked by Super Admin.

The optional after-login promotional setup popup is not shown. Setup is available directly in settings and never repeatedly nags users.

## UI

The remembered login screen uses the existing RushBox logo and symbol watermark, orange gradient (#FF9800 to #FF4D00), masked account information, lightweight animation and a native-authentication action. Face ID uses face wording and imagery. Password fallback, account switching and account removal remain visible. Responsive scrolling supports compact screens and keyboard layouts. Existing system/light/dark appearance is retained. No reference screenshot is used as a screen background and no replacement logo was generated.

## Backend API changes

All mobile authentication endpoints require trusted HTTPS outside local test access and retain existing rate limits.

- POST /api/mobile/auth/biometric-capabilities: authenticated compatibility check (version 1); no secrets returned.
- POST /api/mobile/auth/login: existing password authentication reused. A separate installation family ending in _bio stores the protected credential. Suffixes alone never authenticate an account.
- POST /api/mobile/auth/biometric-login: accepts only a valid biometric-family refresh credential; rotates it, validates the current account/mode, issues ordinary credentials with capped expiry, and returns the next protected credential. Plain local preferences or an ordinary refresh token cannot invoke this route successfully.
- POST /api/mobile/auth/biometric-disable: authenticated revocation of the current installation's biometric family; the app additionally requires password reauthentication before invoking it.
- POST /api/mobile/auth/remove-device: authenticated device revocation.
- POST /api/mobile/auth/logout: preserves refresh-based logout and revokes both ordinary and biometric families on that installation.

Existing access/refresh credentials remain stored only as SHA-256 digests in mobile_credentials. The mobile_sessions table continues to hold installation ID, account, mode, absolute expiry and revocation. No database migration or destructive import is needed. Biometric data is never stored. Production data and service-payment contracts are unchanged.

## Admin controls

Existing Super Admin Security & Sessions now includes sanitized mobile sessions: account, credential type, mode, session window, last renewal, expiry and active/revoked status. It exposes neither token digests nor installation secrets. POST /api/admin/rbac/mobile-session/revoke requires Super Admin, CSRF and fresh MFA, revokes both mobile families for the selected account/installation, and creates an audit entry. Ordinary staff cannot use this endpoint. Existing account suspension remains effective.

Successful biometric renewal, device removal and biometric disable create security audit events. Native enrollment remains exclusively on the device; administrators have no remote enable action.

## Dependencies and native configuration

Added local_auth 3.0.2 (resolved Android 2.3.1, Darwin 2.0.5, platform interface 1.1.0 and Windows 2.0.2). Reused flutter_secure_storage 11.2.0 and shared_preferences for the non-secret reinstall marker only. Added Flutter SDK integration_test as a development dependency, with its SDK test dependencies. The production authentication path contains no test biometric provider.

Android MainActivity now extends FlutterFragmentActivity and preserves existing call-alert and driver-location channels. Manifest adds USE_BIOMETRIC and USE_FINGERPRINT; backup remains disabled. AppCompat day/night themes support the native prompt. Android build minimum is explicitly at least API 24, which was already the effective Flutter SDK minimum. Biometric-protected storage is offered only from API 28 with enrolled strong biometrics; older supported phones keep conventional password login. Device settings use Android's biometric enrollment/security screen. AndroidX test dependencies resolve exclusively from Google's publisher repository rather than unrelated plugin repositories.

iOS adds NSFaceIDUsageDescription: “RushBox uses Face ID to securely sign you in to your account.” Existing iOS 15 deployment target, Keychain entitlement and Swift Package integration are retained. No Podfile was added to this Swift Package project. Touch ID requires no extra usage permission. Verify signed entitlements and Keychain behavior on a real Mac/iPhone build before release.

Implementation references: [local_auth package](https://pub.dev/packages/local_auth), [secure-storage options](https://pub.dev/documentation/flutter_secure_storage/latest/), [Gradle repository filtering](https://docs.gradle.org/current/userguide/filtering_repository_content.html). Native package source was also inspected for per-operation crypto, enrollment invalidation and pre-Android-11 prompt restrictions.

## Files created

- mobile/lib/features/auth/biometric_auth_service.dart
- mobile/lib/features/auth/biometric_pages.dart
- mobile/test/biometric_auth_test.dart
- mobile/integration_test/biometric_device_test.dart
- backend/BIOMETRIC_LOGIN.md (this report)

## Files modified

- backend/src/mobile-sessions.js
- backend/src/auth.js
- backend/src/server.js
- backend/src/admin-api.js
- backend/test/mobile-auth.test.js
- backend/test/admin-http.test.js
- admin/components/admin-management.tsx
- mobile/lib/main.dart
- mobile/lib/features/auth/session_controller.dart
- mobile/lib/features/auth/auth_page.dart
- mobile/lib/features/customer/customer_pages.dart
- mobile/lib/features/taxi/partner_dashboard.dart
- mobile/pubspec.yaml and mobile/pubspec.lock
- mobile/android/build.gradle.kts
- mobile/android/app/build.gradle.kts
- mobile/android/app/src/main/AndroidManifest.xml
- mobile/android/app/src/main/kotlin/com/rushbox/rushbox_mobile/MainActivity.kt
- mobile/android/app/src/main/res/values/styles.xml and values-night/styles.xml
- mobile/ios/Runner/Info.plist
- mobile/test/payments_test.dart (deterministic artwork precaching only)
- mobile/test/onboarding_test.dart (bounded wait for native image decoding only)
- Affected account-screen golden screenshots and funding golden screenshots (same functional payment flow, fully decoded existing artwork).

## Testing fingerprint on Android

1. Deploy this backend update before enabling biometric login. The app compatibility check rejects an older server. Keep existing HTTPS, authentication and payment environment configuration.
2. Install APK 40 as an update; do not uninstall or clear existing user data. Ensure a device lock and fingerprint are enrolled under Android Settings.
3. Sign in using the existing RushBox password. Open Account / Profile → Login & Security. Enable the toggle, enter that password and approve native prompts. A native protected-store write may require a second prompt after enrollment verification.
4. Close the app process and reopen. It must show remembered biometric login without automatically opening the dashboard. Tap Sign in, complete native verification and allow backend renewal. Rotating and saving the protected credential can require another native prompt.
5. Cancel a prompt and confirm password fallback remains available. Test temporary lockout without attempting to bypass the phone's limits.
6. Disable from settings with password verification. Confirm conventional login continues. Re-enable, Sign Out and confirm that sign-out removes biometric setup and requires password login.
7. Test Switch Account with a different authorized account; confirm no old-account credential is used. Reconfigure independently on the second phone.
8. Test with no network, revoked session, account recovery and changed fingerprint enrollment. Unknown token rotation outcomes require password login and re-enrollment.

The isolated native smoke test uses a separate random test namespace and no real account/backend/payment. Run on a connected authorized phone:

    cd mobile
    flutter test -d <device-id> integration_test/biometric_device_test.dart

Approve the native prompts. The test verifies capability, native local_auth confirmation, crypto-protected write/read and cleanup. It temporarily runs a test app entry point; reinstall the normal production-origin APK afterward without clearing data. It is not a substitute for end-to-end testing with the deployed backend.

## Testing Face ID and Touch ID on iOS

On macOS, resolve Flutter dependencies, configure the existing Maps/release signing settings and build for an authorized iPhone using Xcode. Verify the app's Keychain entitlement and the exact Face ID usage message. Enroll Face ID or Touch ID in iOS Settings and repeat activation, cold start, cancellation, disable and sign-out tests. Confirm Face ID wording/icons on Face ID phones and Touch ID wording on fingerprint phones. Add/remove enrolled biometrics and verify that the current-set protected credential becomes unusable and password login is required. Test reinstall cleanup and no Keychain synchronization to another device. Run the isolated integration test with the iOS device ID, then reinstall the normal app.

## Release limits

Do not claim store or production readiness solely from mocks, widget tests, Android compilation or a native smoke test. A production backend deployment, full real-account acceptance on Android, iOS signing/build, real Face ID/Touch ID tests and enrollment-change/lockout/reinstall device checks are still required. No backend deployment, live payment or change to taxi/package/errand/food payment rules was made by this task.

## Verification results

Automated checks completed on 2 December 2026:

- Backend JavaScript build/syntax check passed. Full backend suite: 280 passed, 0 failed, 1 optional test skipped (281 total).
- Final authentication/HTTP checks after the absolute-expiry cap: 8 passed, including real HTTP biometric renewal and MFA/CSRF-protected admin mobile-device revocation.
- Real isolated PostgreSQL suite: 118 passed, 0 failed/skipped. Final targeted PostgreSQL authentication checks after the expiry adjustment: 7 passed.
- Flutter full regression suite: 119 passed, 0 failed. Subsequent targeted biometric UI/credential checks validate the final layout and compatibility handling. Existing services, payments, sockets and HTTP/HTTPS authentication remain covered by this suite.
- Flutter static analysis: no issues. Formatting completed.
- Admin production build and TypeScript checking passed; all 17 admin automated tests passed. Authenticated browser review verified the populated mobile-session table, existing RBAC flows, no raw JSON, light/dark modes and narrow layouts. Screenshot: ../docs/admin-rbac/screenshots/security.png.
- Biometric UI review: fingerprint, Face ID and Touch ID screens in light/dark at 360×640, with bundled fonts and artwork loaded. Screenshots: ../docs/biometric-login/.
- A real Samsung SM-A156E passed the native integration smoke test (1 passed): native local_auth confirmation, crypto-protected credential write/read and cleanup. This used an isolated random test namespace, not a real user account or financial data.
- The first native-test build failed because JitPack DNS could not serve AndroidX test metadata. Repository filtering was corrected to use Google's publisher repository exclusively for those test groups; the subsequent build and physical test succeeded.
- An existing document-preview test's fixed 100ms image-decoding assumption was replaced with a bounded readiness wait; payment review images now load deterministically before golden comparison. Neither change alters production document or payment behavior.

Native verification limits: actual iPhone Face ID/Touch ID, iOS signing/release build, enrollment changes, permanent lockout and reinstall behavior still require device acceptance. The Samsung smoke test proves native credential gating, but end-to-end biometric login against the production backend still requires deploying this backend update first. The optional onboarding popup is intentionally not enabled; manual setup is available in Login & Security.

No live payment, secret configuration change or production data mutation was performed. Existing financial rollout flags remain unchanged.

Final APK and installation:

- APK 40, version 0.1.0+40, debug test build; production API origin https://rushbox-production.up.railway.app, no custom development CA. Normal application entry point verified; isolated test entry point and previous LAN origin absent.
- Android compilation and v2 signature verification passed. The existing Flutter WebRTC/LiveKit/PDF Kotlin plugin migration warning remains a future toolchain upgrade task; it did not fail this build.
- Output: ../output/apk/RushBox-APK-40.apk and RushBox-APK-40.json.
- SHA-256: 8F5F70E456A368B055A2C7F395E476C59A5C7B1B3F5F3EEA1D332B6AC354DA3C.
- Final focused credential/session/UI tests: 19 passed. Static analysis still reports no issues.
- Browser test extension: scripts/check-admin-rbac.mjs now checks a populated biometric device session without displaying secrets.
- Goldens under docs/biometric-login show the final compact responsive login, all three labels and both appearances; reviewed with bundled fonts/icons.

The production backend is not deployed by this task. Deploy the backend update, then enable the feature in Account / Profile → Login & Security. APK 40 gives a readable compatibility error instead of enabling biometric login against an older backend.

Installation confirmed: the final normal APK 40 was installed on Samsung SM-A156E using an update install (Success), without uninstalling or clearing app data. The normal MainActivity was launched and Android reports versionCode 40 / versionName 0.1.0. The temporary native test entry point has been replaced.
