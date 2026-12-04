# Data model

`fetch.sqlite3` uses WAL, foreign keys, transaction rollback on failure and schema version 1.

| Table | Purpose |
|---|---|
| users | administrator ID and Argon2 password hash |
| devices | owner, name, hashed session token, administrator flag, expiry |
| pairing | hashed one-use challenge, owner, expiry |
| inspections | owner, source URL, sanitized format metadata, creation time |
| jobs | owner, inspection, typed selection, state, priority, timestamps, revision, actual progress, running flag, relative artifact path, size, checksum, idempotency key |
| transfers | artifact/device foreign keys, hashed capability, expiry and verified receipt flag |
| presets | owner-scoped named selection |
| settings | concurrency, retention and worker heartbeat |

`(owner, request_key)` is unique. Clients retain a request key while retrying creation, preventing duplicate queue entries after network uncertainty. Queue claims use `BEGIN IMMEDIATE`. Job removal cascades transfer removal. Device revocation cascades transfer revocation. Relative paths are generated internally; transfer paths are revalidated under the media directory.

Inspections retain submitted URLs and therefore may be private. They are not sent to diagnostics; extractor errors are replaced with sanitized failure descriptions. Automatic inspection/history expiry is not yet implemented: ready artifacts expire according to policy; explicit job deletion removes its file and history but may leave the inspection row for future deduplicated history. See privacy limitations.

Native Application Support contains server profiles, per-server cached jobs, Ideas, local file metadata and transfer records as atomic JSON. Credentials are exclusively in Keychain. Documents/Media contains only verified media. Transfer records do not persist the bearer token. App Group UserDefaults stores pending shared URLs until consumed by the main app. Native storage migrations and corrupted-store recovery need additional device validation; JSON loading currently preserves unreadable files and falls back to empty UI state.

## X-Center ID data sync

The official account overview opens the sync controls on the web and iOS. The settings opt-in covers download preferences and named presets. A new client loads account preferences. iOS remembers the last synchronized preferences and merges independent field changes before writing. If two devices change the same field, the account value wins over an older local edit. Preset IDs remain stable when restored.

The download records opt-in syncs job metadata and subsequent revisions, including state, format selection, priority, size and checksum when available. It excludes source URLs, temporary file paths, transfer capabilities and server credentials. Records in account storage are history and do not restart download jobs. Media bytes use the separate **Save to X-Center Files** action and its own permission.

Fetch records the last successfully uploaded job revision and preset ID per account and server owner. Unsent revisions remain eligible for another bounded batch. Account settings and preset uploads use private records. Files and credentials retain their own storage and permissions.

File backup is a separate sync choice. When enabled, a signed-in client periodically copies one ready server artifact to the account's Fetch folder. The receipt is bound to the server owner, account, job and checksum. Partial uploads resume where the account service permits. A verified receipt suppresses duplicate uploads. Copies already uploaded remain available in X-Center Files after the server artifact expires. The manual Save to X-Center Files action still works for its separate destination. Files already removed from the server and device-only items cannot be recovered by this backup.
