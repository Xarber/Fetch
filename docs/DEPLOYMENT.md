# Deployment and rollback

X-Center is the default host. Use a dedicated Compose project, a separate volume, and a loopback-only port for private staging. Access it through an authenticated SSH tunnel.

## Hosts

Linux x86-64/ARM64, NAS and VPS systems with Docker Compose can use the two-service configuration. macOS requires a separately installed Docker-compatible runtime. Architecture builds are prepared from upstream multi-architecture Python/Deno bases but have not been tested. No Docker socket, privileged container, host networking or proprietary cloud is required.

Run README configuration, then `docker compose build` and `docker compose up -d`. API and worker run as UID/GID 10001, with read-only root filesystems, shared named data volume, bounded writable tmpfs, capability drop, no-new-privileges, CPU/memory/process/log limits and health checks. The volume persists database and media. Do not change volume ownership on an existing deployment without checking files and backups.

## Network

The default bind is `127.0.0.1:8000`. Set `FETCH_PORT` to use a different loopback port. Terminate HTTPS with your own Caddy/nginx reverse proxy and a trusted certificate. Proxy to that local port, preserve Range/ETag and streaming responses, disable response buffering for SSE, and set request body limits (128 KiB). Never expose plain HTTP login over an untrusted network. iOS rejects remote HTTP endpoints.

Application egress pinning is meaningful SSRF protection, but Internet-facing hostile workloads additionally need **host-managed egress firewall policy** blocking private/link-local/reserved ranges for API and worker. No host firewall changes were made automatically. Permit required DNS and public HTTPS carefully. Do not set FETCH_TEST_ORIGIN in deployment; it bypasses one exact destination only for isolated tests. This configuration is not a hardened multi-tenant hosting platform.

## Stage and validate

1. Record current commit, image digest, configuration and volume.
2. Stop the worker and take a protected backup.
3. Build from a tracked snapshot with `FETCH_COMMIT` and `FETCH_IMAGE_TAG` set to its full hash. Point `FETCH_ENV_FILE` at an external, mode-0600 dotenv file. Keep the previous tagged image for rollback.
4. Stage against a separate volume/port; run authorized fixture, authentication, SSRF, processing and Range checks.
5. Recreate only Fetch API/worker with the validated image; preserve data.
6. Verify `/health`, authenticated `/versions`, worker heartbeat and actual job/transfer workflow through the HTTPS endpoint.
7. Roll back to the recorded image/configuration if essential flows fail. Never delete the persistent volume as a rollback step.

No automated reverse proxy or public endpoint is provisioned. Paid infrastructure and new distribution channels need explicit authorization.

## Backup/restore

Stop the worker before an application-level backup. With a local data directory:

```sh
.venv/bin/python scripts/backup.py ./data ./backups/fetch-before-upgrade
```

This uses SQLite's online backup API and copies ready artifacts; partial files are omitted. Treat the backup as private (password hashes, tokens hashes, URLs, media). Encrypt external copies yourself. Restore only with API/worker stopped: preserve the existing directory, then copy the backed-up database and jobs directory into the configured data location with the original owner permissions. Restart and verify versions/status and a retained file checksum. No automated destructive restore command is provided.

For the named Docker volume, stop both services and use the host's supported encrypted volume-backup process, or copy it into a protected local staging directory before running the script. Never back up an actively changing raw SQLite file without its WAL or the SQLite backup API. Container backup/restore has not been executed locally.

## Corresponding source

The container build packages the application source without runtime data, credentials, signing files or dependencies. Authenticated users can download it from About Fetch or `/api/v1/source`, preserving private access without relying on public repository visibility. Local deployments must run `python scripts/package_source.py` again for each deployed revision. Never include private local files in a build context; use a clean checkout. This source offer supports AGPL obligations but does not replace reviewing bundled third-party source/notices requirements.

## X-Center staging — 2026-11-13

Private x86-64 Compose staging serves Fetch 0.1.0 at commit `82d40b2eda2ed2aaec9062b163a26c547a7d006a`. The API listens on host loopback port 18440. The landing, setup guide, authentication, version endpoint, engine availability and SQLite worker heartbeat were verified. The local browser fixture exercised media processing separately. X-Center had approximately 1.4 GiB available after the build, below this deployment’s 2 GiB floor. The worker will hold queued downloads until more storage is available.

Open an SSH local forward from port 18440 to X-Center loopback port 18440 using the existing authenticated route. Release directories are grouped under `/srv/xcenter/apps/openrecode-fetch/releases`. The previous image and snapshot at `cf3a0fe532e47de0b38b1bbf3533eb617b3f4914` are retained for rollback with the same protected environment file and volume.

## Managed X-Center installation

The managed origin is `https://fetch.xcenter.it`. Its dedicated Nginx virtual host is in [deploy/xcenter/nginx.conf](../deploy/xcenter/nginx.conf). It uses the appliance wildcard certificate and proxies only to the dedicated loopback API. The API and worker share one private persistent volume. Fetch sessions and transfers require authentication.

Set `FETCH_MANAGED=1` in the server dotenv to serve the same-origin sign-in and hide diagnostic and developer fields. The iOS GitHub Actions workflow embeds the managed endpoint by default. Set repository Actions variable `FETCH_SERVER_URL` to override it. Choose the manual `self-hosted` variant to build with server entry enabled. Neither configuration contains login credentials.

Validate the exact image tag, TLS, API authentication, worker heartbeat and a controlled media transfer before promotion. Keep the immediately previous image and volume for rollback.

### Account storage and Fetch data on X-Center

Fetch uses the registered callback `https://fetch.xcenter.it/api/account/callback`. Keep the existing confidential credential in `/srv/xcenter/shared/secrets/openrecode-fetch/xid.json` with root ownership, group 10001, and mode 0440. The parent stays private. The JSON fields are `clientId`, `clientSecret` and `redirectUri`. The production Compose override mounts it read-only in the API container and leaves the worker without access to it.

The override mounts the dedicated shared ext4 Fetch directory as `openrecode-fetch-shared-data`. Before switching from the previous named volume, verify the mount, capture an online SQLite backup, stage volumes separately, then stop only Fetch's API and worker for the final copy. Verify the copied database with `PRAGMA quick_check`, preserve ownership (10001:10001) and restart Fetch. Keep the original volume and image. To roll back the application while preserving new writes, use the previous image with the new shared volume. Roll back to the original volume only before accepting traffic or after copying and validating the current state.

Check the live API health, paired worker heartbeat, served commit, storage floor, and authorized transfer. For accounts, verify the public callback, consented sign-in and renewal, private settings and history, and a checksum-verified file saved to the account's root Files area. Test with disposable account data.

### Production receipt — 2026-12-02

Web and worker revision `87f3a7bcfe4e4db43ce79a56a745f5a3d09f97fe` are live at `https://fetch.xcenter.it`. The appliance root could not export a full build. The deployed image layers the exact source revision and pinned SDK onto the previously running image, with the same Python lockfile and Node v24.23.0. Only cache records from the failed Fetch build were removed, recovering about 1.3 GB. Production Docker image ID identifies the manifest index at `sha256:66dcb0a940a4b5beb4ed8dc4e9d586113dd49df29ba92f19b15857e607a44258`.

The database snapshot is in the Fetch-only shared migration backup directory, as `pre-cutover-2l5pabrv.sqlite3`. Both the backup and copied database passed SQLite quick check. To roll back, run the previous `0440f1b` image and Compose definition with `rollout-87f3a7b/production-storage.yaml` on the same shared data mount. The original named volume remains available for recovery. The production overlay uses the shared runtime directory and gates account linking. The active registration's callback is correct, but the token endpoint returned `invalid_client` for the staged secret. The service will require the exact existing credential before enabling the full account override.

Confirmed live HTTPS, password authentication, deployed browser asset checksum, worker heartbeat, free space and zero restarts. In isolated appliance staging, Fetch processed the W3C-hosted Big Buck Bunny trailer and returned 794,172 bytes with SHA-256 `1e780735ce062fcc34ea44c431699c55f1766356d2394737299b679a1baeb650`. Media credit (c) copyright 2008, Blender Foundation / www.bigbuckbunny.org. [Blender licensing](https://peach.blender.org/about/) and [W3C media demonstration](https://www.w3.org/2010/05/video/mediaevents).

### Managed sign-in activation — 2026-12-02

Production API `0ac0fd93a812f032292459376f1941c9a00eec0d` runs the full account-enabled Compose override. The worker remains at `87f3a7b` and uses the same shared data unchanged. The issuer accepted the active Fetch credential, which was recovered to protected storage and validated without rotation. The API configuration pins the verified app registration owner's client-specific subject to the existing Fetch library. It offers one sign-in with X-Center ID and returns 410 from the old password endpoint. The existing callback uses the hosted consent option for **Stay signed in**.

The verified pre-cutover SQLite snapshot is `pre-xid-q2e8rvfb.sqlite3`. Roll back only the API to `87f3a7b` with the storage-only override to restore the previous sign-in if necessary. Production checks covered HTTPS, the password endpoint rejection, the actual hosted sign-in redirect and the requested `offline_access` scope. The owner's passkey callback, delegated data and file upload still need live confirmation.

### Owner and profile correction — 2026-12-04

The issuer returned the registration owner's account identifier to confidential Fetch UserInfo. Fetch had pinned a locally derived pairwise subject instead, so a valid owner session was rejected. The protected configuration now uses the identifier that was observed through live validated UserInfo. The credential, callback and existing library were preserved. Future owner fixes must compare actual issuer claims for this registration.

The account overview and sync settings are live in API revision `c9c9b94`. The pre-cutover SQLite snapshot is `pre-profile-yx4yu7pz.sqlite3`. If needed, use the previous API image with the same account-enabled Compose override, shared data and corrected owner mapping.

### SDK account overview and sync rollout — 2026-12-04

API revision `42e1073` serves the official X-Center ID web overview and the sync controls added in `ac032b1`. The update also versions the dashboard script so a browser with the previous service worker can fetch the matching script after a rollout. The worker remains on `87f3a7b`. Both versions use the shared volume and the owner mapping verified against UserInfo. The online pre-cutover SQLite snapshot `pre-sdk-overview-dantg4yg.sqlite3` passed integrity checking. Rollback uses either the previous account-enabled API image or the pre-overview image, with the same shared data and protected configuration.

The staged API served the SDK component and required authentication for preset sync. Production Chrome at phone width displayed the styled overview and opened the hosted passkey screen from a single sign-in action. The served dashboard script checksum matched its deployed revision. Local checks passed 56 backend tests and six browser tests. Native artifact run [47405640569](https://github.com/Xarber/Fetch/actions/runs/47405640569) builds the same native source as this deployment. A fresh owner passkey callback and real account storage writes remain pending.

### Completed-file backup rollout — 2026-12-04

API revision `0f84724` adds an opt-in under Sync settings to copy completed downloads to the account's Fetch folder. Staging and production served the control and rejected anonymous backup requests. The pre-cutover SQLite snapshot `pre-media-backup-k_vyowuq.sqlite3` passed integrity checking. Rollback uses `42e1073` with the account-enabled Compose override. Local checks passed 57 backend tests, including private backup consent and deduplication, and six browser tests. Native artifact run [47406799960](https://github.com/Xarber/Fetch/actions/runs/47406799960) covers this revision. A user-authorized real upload and native runtime remain unverified.
