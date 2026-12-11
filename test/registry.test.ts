import { strict as assert } from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Registry, RegistryError, parseChallenge } from '../src/registry.ts';

type Received = {
  path: string;
  authorization: string | undefined;
};

const digest = `sha256:${'a'.repeat(64)}`;

describe('parseChallenge', () => {
  it('reads the realm and the service of a bearer challenge', () => {
    assert.deepEqual(
      parseChallenge(
        'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:gi-org-pl/node:pull"',
      ),
      { realm: 'https://ghcr.io/token', service: 'ghcr.io' },
    );
  });

  for (const header of [
    null,
    'Basic realm="https://ghcr.io/token"',
    'Bearer service="ghcr.io"',
    'Bearer realm="file:///etc/passwd"',
  ]) {
    it(`rejects ${header}`, () => {
      assert.equal(parseChallenge(header), undefined);
    });
  }
});

describe('Registry', () => {
  let server: Server;
  let url: string;
  let received: Received[];
  let tokens: string[];

  beforeEach(async () => {
    received = [];
    tokens = [];
    server = createServer((req, res) => {
      const path = req.url ?? '/';
      received.push({ path, authorization: req.headers.authorization });

      if (path.startsWith('/token?')) {
        tokens.push(path);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ token: 'pull-token' }));
      }

      if (req.headers.authorization !== 'Bearer pull-token') {
        res.writeHead(401, {
          'WWW-Authenticate': `Bearer realm="${url}/token",service="test",scope="repository:gi-org-pl/node:pull"`,
        });
        return res.end();
      }

      if (path === `/v2/gi-org-pl/node/manifests/${digest}`) {
        res.writeHead(200, {
          'Content-Type':
            'application/vnd.oci.image.index.v1+json; charset=utf-8',
        });
        return res.end('{"schemaVersion":2}');
      }
      if (path === `/v2/gi-org-pl/node/blobs/${digest}`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end('layer');
      }
      if (path === `/v2/gi-org-pl/stalled/blobs/${digest}`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write('first part');
        return;
      }

      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('asks for a pull token when challenged, then reads the manifest', async () => {
    const registry = new Registry(url);

    const manifest = await registry.manifest(
      'gi-org-pl/node',
      digest,
      AbortSignal.timeout(5_000),
    );

    assert.equal(manifest.mediaType, 'application/vnd.oci.image.index.v1+json');
    assert.equal(manifest.bytes.toString(), '{"schemaVersion":2}');
    assert.deepEqual(tokens, [
      '/token?service=test&scope=repository%3Agi-org-pl%2Fnode%3Apull',
    ]);
  });

  it('reuses the token for the same repository', async () => {
    const registry = new Registry(url);
    const signal = AbortSignal.timeout(5_000);

    await registry.manifest('gi-org-pl/node', digest, signal);
    const blob = await registry.blob('gi-org-pl/node', digest, signal);

    assert.equal(await text(blob), 'layer');
    assert.equal(tokens.length, 1);
    assert.equal(received.at(-1)?.authorization, 'Bearer pull-token');
  });

  it('stops reading a blob that stops sending data', async () => {
    const registry = new Registry(url, 200);

    const blob = await registry.blob(
      'gi-org-pl/stalled',
      digest,
      AbortSignal.timeout(5_000),
    );

    await assert.rejects(text(blob), /received nothing for 200 ms/);
  });

  it('fails with the status of a missing manifest', async () => {
    const registry = new Registry(url);

    await assert.rejects(
      registry.manifest(
        'gi-org-pl/node',
        `sha256:${'b'.repeat(64)}`,
        AbortSignal.timeout(5_000),
      ),
      (error: unknown) =>
        error instanceof RegistryError && error.status === 404,
    );
  });
});
