import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

type Blob = {
  mediaType: string;
  bytes: Buffer;
  digest: string;
};

function blob(mediaType: string, content: string | Buffer): Blob {
  const bytes = Buffer.from(content);
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { mediaType, bytes, digest };
}

function descriptor({ mediaType, digest, bytes }: Blob) {
  return { mediaType, digest, size: bytes.length };
}

function tarFile(name: string, content: string): Buffer {
  const body = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);

  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, padding, Buffer.alloc(1024)]);
}

const layer = blob(
  'application/vnd.oci.image.layer.v1.tar',
  tarFile('e2e.txt', 'cached image\n'),
);
const platformManifests = ['amd64', 'arm64'].map((architecture) => {
  const config = blob(
    'application/vnd.oci.image.config.v1+json',
    JSON.stringify({
      architecture,
      os: 'linux',
      config: {},
      rootfs: { type: 'layers', diff_ids: [layer.digest] },
    }),
  );
  const manifest = blob(
    'application/vnd.oci.image.manifest.v1+json',
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: descriptor(config),
      layers: [descriptor(layer)],
    }),
  );
  return { architecture, config, manifest };
});
const imageIndex = blob(
  'application/vnd.oci.image.index.v1+json',
  JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: platformManifests.map(({ architecture, manifest }) => ({
      ...descriptor(manifest),
      platform: { os: 'linux', architecture },
    })),
  }),
);
const registryBlobs = new Map(
  [
    imageIndex,
    layer,
    ...platformManifests.flatMap(({ config, manifest }) => [config, manifest]),
  ].map((item) => [item.digest, item]),
);

const runners = new Map<number, { id: number; name: string }>();
let nextId = 1;

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    console.log(`${req.method} ${url.pathname}`);
    const reply = (status: number, payload?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(payload === undefined ? undefined : JSON.stringify(payload));
    };

    if (req.method === 'GET' && url.pathname === '/token') {
      const scope = url.searchParams.get('scope') ?? '';
      return reply(200, { token: `registry-token ${scope}` });
    }

    const registry = url.pathname.match(
      /^\/v2\/(.+)\/(manifests|blobs)\/(sha256:[0-9a-f]{64})$/,
    );
    if (req.method === 'GET' && registry) {
      const [, repository, kind, digest] = registry;
      const scope = `repository:${repository}:pull`;
      if (req.headers.authorization !== `Bearer registry-token ${scope}`) {
        res.writeHead(401, {
          'WWW-Authenticate': `Bearer realm="http://github:8080/token",service="e2e",scope="${scope}"`,
        });
        return res.end();
      }

      const item = registryBlobs.get(digest);
      if (repository !== 'e2e-org/tiny' || !item) return reply(404);
      res.writeHead(200, {
        'Content-Type':
          kind === 'manifests' ? item.mediaType : 'application/octet-stream',
      });
      return res.end(item.bytes);
    }

    if (
      req.method === 'GET' &&
      /^\/repos\/[^/]+\/[^/]+\/tarball\/[0-9a-f]{40}$/.test(url.pathname)
    ) {
      if (req.headers.authorization) return reply(400);
      res.writeHead(200, { 'Content-Type': 'application/x-gzip' });
      return res.end(gzipSync('e2e action'));
    }

    if (req.headers.authorization !== 'Bearer e2e-token') return reply(401);

    if (
      req.method === 'GET' &&
      url.pathname.endsWith('/actions/runner-groups')
    ) {
      return reply(200, { runner_groups: [{ id: 1, name: 'Default' }] });
    }

    if (
      req.method === 'POST' &&
      url.pathname.endsWith('/actions/runners/generate-jitconfig')
    ) {
      const { name } = JSON.parse(body) as { name: string };
      const id = nextId++;
      runners.set(id, { id, name });
      return reply(201, {
        runner: { id, name },
        encoded_jit_config: Buffer.from(`jit-${name}`).toString('base64'),
      });
    }

    if (req.method === 'GET' && url.pathname.endsWith('/actions/runners')) {
      return reply(200, { runners: [] });
    }

    const match = url.pathname.match(/\/actions\/runners\/(\d+)$/);
    if (match) {
      const id = Number(match[1]);
      if (req.method === 'GET') {
        const runner = runners.get(id);
        return runner
          ? reply(200, { ...runner, status: 'online', busy: false })
          : reply(404);
      }
      if (req.method === 'DELETE') {
        return runners.delete(id) ? reply(204) : reply(404);
      }
    }

    reply(404, { message: 'Not Found' });
  });
});

server.listen(8080, () =>
  console.log(
    `GitHub stub listening on 8080, serving ghcr.io/e2e-org/tiny@${imageIndex.digest}`,
  ),
);
process.once('SIGTERM', () => server.close(() => process.exit(0)));
