// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = process.env.FETCH_XID_SDK;
const sdk = await import(pathToFileURL(resolve(root, 'packages/server/index.js')));
const { operation, config, ...input } = JSON.parse(await new Response(process.stdin).text());

async function upload(files, { path, name, size, sha256, uploadId, appPrivate }) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== size) throw new Error('Artifact size changed');
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    if (hash.digest('hex') !== sha256) throw new Error('Artifact checksum changed');
    const saved = await files.uploadChunks({ name, size, ...(appPrivate ? { browseable: true } : {}) }, async (position, length) => {
      const chunk = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await file.read(chunk, filled, length - filled, position + filled);
        if (!bytesRead) throw new Error('Artifact ended early');
        filled += bytesRead;
      }
      return chunk.toString('base64');
    }, { id: uploadId, signal: AbortSignal.timeout(105_000) });
    const entry = await files.get(saved.id, { signal: AbortSignal.timeout(8_000) });
    if (entry.size !== size || entry.sha256 !== sha256) throw new Error('Saved file integrity is unverified');
    return { id: entry.id, name: entry.name, size, sha256 };
  } finally {
    await file.close();
  }
}

async function run() {
  if (['begin', 'complete', 'refresh'].includes(operation)) {
    const oidc = await sdk.createXCenterOIDC({ ...config, file: false });
    switch (operation) {
      case 'begin': return oidc.begin();
      case 'complete': return oidc.complete(input.callback, input.transaction);
      case 'refresh': return oidc.refresh(input.refreshToken);
    }
  }
  const client = sdk.createUserClient({ clientId: config.clientId, getAccessToken: () => input.accessToken });
  const signal = AbortSignal.timeout(8_000);
  switch (operation) {
    case 'avatar': {
      const response = await client.avatar({signal});
      const bytes = Buffer.from(await response.arrayBuffer());
      const type = response.headers.get('content-type')?.split(';')[0];
      if (!['image/jpeg','image/webp','image/png'].includes(type) || bytes.length > 512 * 1024) {
        throw new Error('Unsupported profile picture');
      }
      return {type, content:bytes.toString('base64')};
    }
    case 'list': return client.records.list(input.collection, { cursor: input.cursor, signal });
    case 'get': return client.records.get(input.collection, input.id, { signal });
    case 'put': return client.records.put(input.collection, input.id, { data: input.data, public: false }, { revision: input.revision, signal });
    case 'delete': return client.records.delete(input.collection, input.id, { revision: input.revision, signal });
    case 'presets':
    case 'history': {
      const collection = operation === 'history' ? 'download_history' : 'presets';
      for (const record of input.records) {
        let existing;
        try {
          existing = await client.records.get(collection, record.id, {signal});
        } catch (error) {
          if (!(error instanceof sdk.XCenterError) || error.status !== 404) throw error;
        }
        // Preset IDs are immutable; history follows the most recent source revision.
        if (existing && (operation === 'presets' ||
            (existing.data?.source_revision ?? 0) >= record.data.source_revision)) continue;
        await client.records.put(collection, record.id, {data:record.data,public:false},
          {revision:existing?.revision ?? 0,signal});
      }
      return client.records.list(collection, { cursor: input.cursor, signal });
    }
    case 'upload_start': {
      const files = input.appPrivate ? client.appFiles : client.files;
      const options = {name:input.name,size:input.size,...(input.appPrivate ? {browseable:true} : {})};
      return files.transfers.start(options, {signal});
    }
    case 'upload': return upload(input.appPrivate ? client.appFiles : client.files, input);
    default: throw new Error('Unknown operation');
  }
}

try {
  process.stdout.write(JSON.stringify({ result: await run() }));
} catch (error) {
  const status = error instanceof sdk.XCenterError ? error.status : 0;
  const expired = error?.error === 'invalid_grant';
  process.stdout.write(JSON.stringify({ error: { status, expired } }));
}
