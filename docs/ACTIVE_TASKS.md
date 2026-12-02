# Active task queue

| ID | Request | Status | Evidence and next action |
|---|---|---|---|
| FETCH-01 | Build and validate iOS packages | Verified | After the extraction fix in 3674074, the [replacement run](https://github.com/Xarber/Fetch/actions/runs/43732484166) passed the device, simulator and artifact validation jobs. Simulator launch and physical-device testing remain separate gates. |
| FETCH-02 | Complete the X-Center download flow | Verified | On 2026-12-02, isolated appliance staging downloaded and converted a licensed trailer and returned 794,172 bytes with the expected SHA-256. Production was migrated to shared ext4 with a checked pre-cutover SQLite snapshot. The live HTTPS origin returned 87f3a7b, a current worker heartbeat and 35.9 GB free. |
| FETCH-03 | Apply updated UADS | In Progress | The [quality run](https://github.com/Xarber/Fetch/actions/runs/43732592416) passed for the manifest, registry and validator integration. Expand functional evidence and follow the assignment-wide build gate before any application build or build-triggering push. |
| FETCH-04 | Close new feature and release gaps | Queued | Add onboarding and platform screenshots, isolated sample rendering, managed server switching, live landing release discovery and PWA installation. Validate platform behavior and document release recovery and operations. Native public distribution depends on validated artifacts and publication authorization. |
| FETCH-05 | X-Center ID settings and history sync, account Files, **Stay signed in**, and deployment | In Progress | Code deployed at 87f3a7b with account linking disabled. The live issuer accepted Fetch's registered callback and requested consent scopes, including `offline_access`. The supplied and previously saved copies differed from the active issuer record. The existing credential was recovered directly into protected Fetch storage and accepted by the issuer without rotation. [iOS artifacts run](https://github.com/Xarber/Fetch/actions/runs/46828240381) passed. |

| FETCH-06 | “Also remove the old login, remember no duplicates” | In Progress | Managed Fetch needs a single X-Center ID entry point. Preserve the existing library by assigning its owner only after verified issuer identity binding. Keep account linking disabled until the single-login cutover is safe; no duplicate public sign-in route is authorized. |

Work resumed on 2026-11-30 and was checkpointed under UADS §0 when the five-hour window reached 0% remaining, with a reported reset at 22:30 CET that day. The weekly window had 27% remaining, with its reported reset at 12:07 CET on 2026-12-03. Resume with the first step below and preserve the earlier queue entries. No application build was started for this integration.

On 2026-12-01 the five-hour window reached 3% remaining with a reported reset at 03:14 CET on 2026-12-02. Work paused under UADS §0. The weekly window was ignored at the user's request. The live Fetch service still uses `0440f1b`.

## FETCH-05 next actions

1. The existing server credential has been verified and staged without rotation. Implement the managed single-sign-in cutover under FETCH-06 before activating the account-enabled Compose override.
2. Verify HTTPS callback, identity ownership, consent with and without **Stay signed in**, token renewal, private settings and history, and a checksum-verified Files upload using disposable account data. Verify native sign-in separately from the already passed iOS package build.
