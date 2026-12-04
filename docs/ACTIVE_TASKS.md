# Active task queue

| ID | Request | Status | Evidence and next action |
|---|---|---|---|
| FETCH-01 | Build and validate iOS packages | Verified | After the extraction fix in 3674074, the [replacement run](https://github.com/Xarber/Fetch/actions/runs/43732484166) passed the device, simulator and artifact validation jobs. Simulator launch and physical-device testing remain separate gates. |
| FETCH-02 | Complete the X-Center download flow | Verified | On 2026-12-02, isolated appliance staging downloaded and converted a licensed trailer and returned 794,172 bytes with the expected SHA-256. Production was migrated to shared ext4 with a checked pre-cutover SQLite snapshot. The live HTTPS origin returned 87f3a7b, a current worker heartbeat and 35.9 GB free. |
| FETCH-03 | Apply updated UADS | In Progress | The [quality run](https://github.com/Xarber/Fetch/actions/runs/43732592416) passed for the manifest, registry and validator integration. Expand functional evidence and follow the assignment-wide build gate before any application build or build-triggering push. |
| FETCH-04 | Close new feature and release gaps | Queued | Add onboarding and platform screenshots, isolated sample rendering, managed server switching, live landing release discovery and PWA installation. Validate platform behavior and document release recovery and operations. Native public distribution depends on validated artifacts and publication authorization. |
| FETCH-05 | X-Center ID settings and history sync, account Files, **Stay signed in**, and deployment | In Progress | Code deployed at 87f3a7b with account linking disabled. The live issuer accepted Fetch's registered callback and requested consent scopes, including `offline_access`. The supplied and previously saved copies differed from the active issuer record. The existing credential was recovered directly into protected Fetch storage and accepted by the issuer without rotation. [iOS artifacts run](https://github.com/Xarber/Fetch/actions/runs/46828240381) passed. |

| FETCH-06 | “Also remove the old login, remember no duplicates” | Implemented | Managed production API 0ac0fd9 offers X-Center ID only and returns 410 for the legacy password endpoint. The existing library is bound to the active registration owner's issuer subject. Verified one-time proof and owner mismatch in tests, and the real issuer redirect on staging and production. Still needs an end-to-end passkey sign-in by the owner and native runtime validation. |

| FETCH-07 | Fix owner sign-in, complete the account overview, and sync Fetch data | In Progress | Confirmed live UserInfo returns the owner account identifier while Fetch pinned an incompatible derived identifier. Corrected the protected owner mapping in production. Production API c9c9b94 includes profile fields, authenticated photo, direct Sync settings, and automatic web preference/history sync after opt-in. The deployed browser asset checksum matches. Focused browser tests passed. A fresh owner passkey sign-in, complete account data coverage, Files verification and native runtime remain open. Next: verify the owner passkey callback, then extend backup/sync coverage and test on Web and iOS. [Native artifact run](https://github.com/Xarber/Fetch/actions/runs/47334315965) passed. |

Work resumed on 2026-11-30 and was checkpointed under UADS §0 when the five-hour window reached 0% remaining, with a reported reset at 22:30 CET that day. The weekly window had 27% remaining, with its reported reset at 12:07 CET on 2026-12-03. Resume with the first step below and preserve the earlier queue entries. No application build was started for this integration.

On 2026-12-01 the five-hour window reached 3% remaining with a reported reset at 03:14 CET on 2026-12-02. Work paused under UADS §0. The weekly window was ignored at the user's request. The live Fetch service still uses `0440f1b`.

On 2026-12-04 the five-hour window reached 7% remaining, with a reported reset at 18:13 CET. Checkpoint under UADS §0 after verifying the c9c9b94 deployment. The owner correction and web account UI are live.

On the later 2026-12-04 continuation, the five-hour window reached 8% remaining, with reported reset at 18:28 CET. The user was asked to complete an owner passkey sign-in; a read-only production check found no unexpired account links at the start. Production remains c9c9b94 with both services healthy. No new deployment was started.

FETCH-07 deployed `42e1073` on 2026-12-04. The pinned SDK overview opens the sync controls. Preferences, presets and revisioned download records sync after opt-in. The Chrome production smoke verified styling, single sign-in and the hosted passkey entry. Local checks passed 56 backend tests and six browser tests, including fresh sign-in mode, the overview, profile photo, sync dialog, sign-out, and offline shell. [Native artifact run](https://github.com/Xarber/Fetch/actions/runs/47405640569) covers the new native sources. Remaining: confirm the owner passkey callback and real account writes, run the app on iOS, and finish account coverage for device-local Ideas and library files.

## FETCH-05 next actions

1. The existing credential was verified, corrected in Keychain, and activated in production without rotation. The managed single-sign-in cutover is live.
2. Verify the browser's passkey callback and the owner's session, consent with and without **Stay signed in**, token renewal, private settings and history, and a checksum-verified Files upload using disposable account data. Verify native sign-in separately from package validation.
