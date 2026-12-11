import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { CacheFolders } from '../src/action-cache.ts';
import {
  ImageCache,
  dockerArchitecture,
  imageFolderName,
  isAllowedImage,
  parseImageRequest,
  platformManifest,
  type CachedImage,
  type ImageCacheSettings,
} from '../src/image-cache.ts';
import type { ImageSource, Manifest } from '../src/registry.ts';

type Blob = {
  bytes: Buffer;
  digest: string;
  size: number;
};

type FakeImage = {
  image: CachedImage;
  request: string;
  index: Blob;
  manifests: Map<string, Manifest>;
  blobs: Map<string, Buffer>;
  arm64: Blob[];
  amd64Manifest: Blob;
};

type FakeSource = ImageSource & { calls: string[] };

const ociIndex = 'application/vnd.oci.image.index.v1+json';
const ociManifest = 'application/vnd.oci.image.manifest.v1+json';
const ociConfig = 'application/vnd.oci.image.config.v1+json';
const ociLayer = 'application/vnd.oci.image.layer.v1.tar';
const dayMs = 24 * 60 * 60_000;
const mounts = { archives: 'archives-volume', requests: 'requests-volume' };

function blob(content: string | Buffer): Blob {
  const bytes = Buffer.from(content);
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  return { bytes, digest, size: bytes.length };
}

function descriptor(mediaType: string, item: Blob) {
  return { mediaType, digest: item.digest, size: item.size };
}

function fakeImage(name = 'node'): FakeImage {
  const layer = blob(`${name} layer`);
  const platform = (architecture: string) => {
    const config = blob(JSON.stringify({ architecture, os: 'linux', name }));
    const manifest = blob(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: ociManifest,
        config: descriptor(ociConfig, config),
        layers: [descriptor(ociLayer, layer)],
      }),
    );
    return { config, manifest };
  };
  const arm64 = platform('arm64');
  const amd64 = platform('amd64');
  const index = blob(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: ociIndex,
      manifests: [
        {
          ...descriptor(ociManifest, amd64.manifest),
          platform: { os: 'linux', architecture: 'amd64' },
        },
        {
          ...descriptor(ociManifest, arm64.manifest),
          platform: { os: 'linux', architecture: 'arm64' },
        },
      ],
    }),
  );

  const repository = `gi-org-pl/${name}`;
  const image = {
    name: `ghcr.io/${repository}`,
    repository,
    digest: index.digest,
  };

  return {
    image,
    request: imageFolderName(image),
    index,
    manifests: new Map([
      [index.digest, { mediaType: ociIndex, bytes: index.bytes }],
      [
        arm64.manifest.digest,
        { mediaType: ociManifest, bytes: arm64.manifest.bytes },
      ],
      [
        amd64.manifest.digest,
        { mediaType: ociManifest, bytes: amd64.manifest.bytes },
      ],
    ]),
    blobs: new Map([
      [layer.digest, layer.bytes],
      [arm64.config.digest, arm64.config.bytes],
      [amd64.config.digest, amd64.config.bytes],
    ]),
    arm64: [index, arm64.manifest, arm64.config, layer],
    amd64Manifest: amd64.manifest,
  };
}

function fakeSource(...images: FakeImage[]): FakeSource {
  const calls: string[] = [];
  const manifests = new Map(images.flatMap((image) => [...image.manifests]));
  const blobs = new Map(images.flatMap((image) => [...image.blobs]));

  return {
    calls,
    async manifest(repository, digest) {
      calls.push(`manifest ${repository}@${digest}`);
      const manifest = manifests.get(digest);
      if (!manifest) throw new Error(`no manifest ${digest}`);
      return manifest;
    },
    async blob(repository, digest) {
      calls.push(`blob ${repository}@${digest}`);
      const bytes = blobs.get(digest);
      if (!bytes) throw new Error(`no blob ${digest}`);
      return Readable.from([bytes]);
    },
  };
}

describe('parseImageRequest', () => {
  const hex = 'a'.repeat(64);

  it('reads the repository and the digest', () => {
    assert.deepEqual(parseImageRequest(`ghcr.io+gi-org-pl+node@${hex}`), {
      name: 'ghcr.io/gi-org-pl/node',
      repository: 'gi-org-pl/node',
      digest: `sha256:${hex}`,
    });
  });

  it('reads nested repositories', () => {
    assert.equal(
      parseImageRequest(`ghcr.io+gi-org-pl+tools+node.js_x-1@${hex}`)?.name,
      'ghcr.io/gi-org-pl/tools/node.js_x-1',
    );
  });

  for (const name of [
    `docker.io+library+postgres@${hex}`,
    `ghcr.io@${hex}`,
    `ghcr.io+..+node@${hex}`,
    `ghcr.io+.hidden+node@${hex}`,
    `ghcr.io+Gi-Org-Pl+node@${hex}`,
    `ghcr.io+gi-org-pl+node@${'a'.repeat(63)}`,
    `ghcr.io+gi-org-pl+node:26@${hex}`,
    `ghcr.io+gi-org-pl+node@${hex}.partial`,
    `ghcr.io+${'a'.repeat(150)}+node@${hex}`,
  ]) {
    it(`rejects ${name.slice(0, 60)}`, () => {
      assert.equal(parseImageRequest(name), undefined);
    });
  }
});

describe('isAllowedImage', () => {
  const image = (name: string): CachedImage => ({
    name,
    repository: name.slice('ghcr.io/'.length),
    digest: `sha256:${'a'.repeat(64)}`,
  });

  it('allows a listed repository and every repository below it', () => {
    assert.ok(
      isAllowedImage(image('ghcr.io/gi-org-pl'), ['ghcr.io/gi-org-pl']),
    );
    assert.ok(
      isAllowedImage(image('ghcr.io/gi-org-pl/node'), ['ghcr.io/gi-org-pl']),
    );
  });

  it('does not allow a repository that only starts with the same text', () => {
    assert.equal(
      isAllowedImage(image('ghcr.io/gi-org-pl-other/node'), [
        'ghcr.io/gi-org-pl',
      ]),
      false,
    );
  });
});

describe('dockerArchitecture', () => {
  it('names the architectures as Docker does', () => {
    assert.equal(dockerArchitecture('x64'), 'amd64');
    assert.equal(dockerArchitecture('arm64'), 'arm64');
  });
});

describe('platformManifest', () => {
  it('picks the linux image for the architecture', () => {
    const image = fakeImage();
    const index = JSON.parse(image.index.bytes.toString());

    assert.equal(
      platformManifest(index, 'arm64')?.digest,
      image.arm64[1].digest,
    );
    assert.equal(
      platformManifest(index, 'amd64')?.digest,
      image.amd64Manifest.digest,
    );
    assert.equal(platformManifest(index, 's390x'), undefined);
  });

  it('prefers the v8 image on arm64 and does not guess between other variants', () => {
    const entry = (digit: string, architecture: string, variant?: string) => ({
      mediaType: ociManifest,
      digest: `sha256:${digit.repeat(64)}`,
      size: 1,
      platform: { os: 'linux', architecture, variant },
    });
    const index = {
      manifests: [
        entry('1', 'arm64', 'v9'),
        entry('2', 'arm64', 'v8'),
        entry('3', 'arm', 'v6'),
        entry('4', 'arm', 'v7'),
      ],
    };

    assert.equal(
      platformManifest(index, 'arm64')?.digest,
      `sha256:${'2'.repeat(64)}`,
    );
    assert.equal(platformManifest(index, 'arm'), undefined);
  });
});

describe('ImageCache', () => {
  let root: string;
  let folders: CacheFolders;

  const settings: ImageCacheSettings = {
    repositories: ['ghcr.io/gi-org-pl'],
    maxImages: 10,
    maxAgeDays: 30,
    architecture: 'arm64',
  };

  function cache(
    source: ImageSource,
    overrides: Partial<ImageCacheSettings> = {},
  ): ImageCache {
    return new ImageCache(folders, mounts, source, {
      ...settings,
      ...overrides,
    });
  }

  async function request(name: string): Promise<void> {
    await writeFile(join(folders.requests, name), '');
  }

  async function storeImage(image: FakeImage, usedAt: number): Promise<string> {
    const folder = join(folders.archives, image.request);
    await mkdir(folder);
    await writeFile(join(folder, 'index.json'), '{}');
    await utimes(folder, new Date(usedAt), new Date(usedAt));
    return folder;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'image-cache-'));
    folders = {
      archives: join(root, 'archives'),
      requests: join(root, 'requests'),
    };
    await mkdir(folders.archives);
    await mkdir(folders.requests);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('mounts the archives read-only and the requests writable in runners', () => {
    assert.deepEqual(cache(fakeSource()).runnerSettings(), {
      binds: [
        'archives-volume:/home/runner/image-archives:ro',
        'requests-volume:/home/runner/image-requests',
      ],
      env: ['IMAGE_CACHE_REPOSITORIES=ghcr.io/gi-org-pl'],
    });
  });

  it('stores a requested image as an OCI layout named by its digest', async () => {
    const image = fakeImage();
    const source = fakeSource(image);
    await request(image.request);

    await cache(source).fill();

    const folder = join(folders.archives, image.request);
    assert.deepEqual(await readdir(folders.archives), [image.request]);
    assert.deepEqual(await readdir(folders.requests), []);
    assert.deepEqual(
      JSON.parse(await readFile(join(folder, 'oci-layout'), 'utf8')),
      {
        imageLayoutVersion: '1.0.0',
      },
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(folder, 'index.json'), 'utf8')),
      {
        schemaVersion: 2,
        mediaType: ociIndex,
        manifests: [
          {
            mediaType: ociIndex,
            digest: image.index.digest,
            size: image.index.size,
            annotations: {
              'io.containerd.image.name': `ghcr.io/gi-org-pl/node@${image.index.digest}`,
            },
          },
        ],
      },
    );
    assert.deepEqual(
      (await readdir(join(folder, 'blobs', 'sha256'))).sort(),
      image.arm64.map((item) => item.digest.slice('sha256:'.length)).sort(),
    );
    for (const item of image.arm64) {
      assert.deepEqual(
        await readFile(join(folder, 'blobs', 'sha256', item.digest.slice(7))),
        item.bytes,
      );
    }
    assert.ok(
      !source.calls.some((call) => call.includes(image.amd64Manifest.digest)),
    );
  });

  it('marks a cached image as used instead of downloading it again', async () => {
    const image = fakeImage();
    const source = fakeSource(image);
    const now = Date.now();
    const folder = await storeImage(image, now - 10 * dayMs);
    await request(image.request);

    await cache(source).fill(now);

    assert.deepEqual(source.calls, []);
    assert.equal(
      Math.round((await stat(folder)).mtimeMs / 1000),
      Math.round(now / 1000),
    );
    assert.deepEqual(await readdir(folders.requests), []);
  });

  it('ignores requests outside the listed repositories and invalid requests', async () => {
    const image = fakeImage();
    const source = fakeSource(image);
    await request(image.request.replace('gi-org-pl', 'gi-org-pl-other'));
    await request('docker.io+library+postgres@' + 'a'.repeat(64));
    await mkdir(join(folders.requests, 'folder'));
    await writeFile(join(folders.requests, 'folder', 'file'), '');

    await cache(source).fill();

    assert.deepEqual(source.calls, []);
    assert.deepEqual(await readdir(folders.archives), []);
    assert.deepEqual(await readdir(folders.requests), []);
  });

  it('keeps no image whose blob does not match its digest, and does not retry it within an hour', async () => {
    const image = fakeImage();
    const layer = image.arm64[3];
    image.blobs.set(layer.digest, Buffer.alloc(layer.size, 'x'));
    const source = fakeSource(image);
    const imageCache = cache(source);
    const now = Date.now();
    await request(image.request);

    await imageCache.fill(now);
    const calls = source.calls.length;
    await request(image.request);
    await imageCache.fill(now + 30 * 60_000);

    assert.equal(source.calls.length, calls);
    assert.deepEqual(await readdir(folders.archives), []);
    assert.deepEqual(await readdir(folders.requests), []);

    await request(image.request);
    await imageCache.fill(now + 61 * 60_000);
    assert.ok(source.calls.length > calls);
  });

  it('keeps no image whose manifest does not match its digest', async () => {
    const image = fakeImage();
    image.manifests.set(image.index.digest, {
      mediaType: ociIndex,
      bytes: Buffer.from(
        image.index.bytes.toString().replace('amd64', 'arm64'),
      ),
    });
    await request(image.request);

    await cache(fakeSource(image)).fill();

    assert.deepEqual(await readdir(folders.archives), []);
  });

  it('refuses an image over the size limit before it downloads a blob', async () => {
    const image = fakeImage();
    const arm64Manifest = image.arm64[1];
    const manifest = JSON.parse(arm64Manifest.bytes.toString());
    manifest.layers.push({
      mediaType: ociLayer,
      digest: `sha256:${'f'.repeat(64)}`,
      size: 1024 * 1024 * 1024,
    });
    const large = blob(JSON.stringify(manifest));
    const index = blob(
      image.index.bytes
        .toString()
        .replace(arm64Manifest.digest, large.digest)
        .replace(`"size":${arm64Manifest.size}`, `"size":${large.size}`),
    );
    const largeImage: CachedImage = { ...image.image, digest: index.digest };
    const source = fakeSource(image);
    const manifests = new Map([
      [index.digest, { mediaType: ociIndex, bytes: index.bytes }],
      [large.digest, { mediaType: ociManifest, bytes: large.bytes }],
    ]);
    const largeSource: FakeSource = {
      ...source,
      async manifest(repository, digest, signal) {
        const found = manifests.get(digest);
        if (found) {
          source.calls.push(`manifest ${repository}@${digest}`);
          return found;
        }
        return source.manifest(repository, digest, signal);
      },
    };
    await request(imageFolderName(largeImage));

    await cache(largeSource).fill();

    assert.deepEqual(await readdir(folders.archives), []);
    assert.ok(source.calls.length > 0);
    assert.ok(!source.calls.some((call) => call.startsWith('blob ')));
  });

  it('keeps no image without a linux image for the architecture', async () => {
    const image = fakeImage();
    await request(image.request);

    await cache(fakeSource(image), { architecture: 's390x' }).fill();

    assert.deepEqual(await readdir(folders.archives), []);
  });

  it('stops a download when it is stopped, and keeps the request', async () => {
    const image = fakeImage();
    let started: () => void = () => {};
    const downloadStarted = new Promise<void>((resolve) => (started = resolve));
    const imageCache = cache({
      manifest(_repository, _digest, signal) {
        started();
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        );
      },
      blob() {
        throw new Error('not used');
      },
    });
    await request(image.request);

    const filling = imageCache.fill();
    await downloadStarted;
    imageCache.stop();
    await filling;

    assert.deepEqual(await readdir(folders.archives), []);
    assert.deepEqual(await readdir(folders.requests), [image.request]);
  });

  it('removes images that were not requested for the maximum age', async () => {
    const now = Date.now();
    const old = fakeImage('old');
    const recent = fakeImage('recent');
    await storeImage(old, now - 31 * dayMs);
    await storeImage(recent, now - 29 * dayMs);

    await cache(fakeSource()).fill(now);

    assert.deepEqual(await readdir(folders.archives), [recent.request]);
  });

  it('removes the least recently requested images beyond the maximum', async () => {
    const now = Date.now();
    const images = ['a', 'b', 'c'].map((name) => fakeImage(name));
    await storeImage(images[0], now - 3 * dayMs);
    await storeImage(images[1], now - dayMs);
    await storeImage(images[2], now - 2 * dayMs);

    await cache(fakeSource(), { maxImages: 2 }).fill(now);

    assert.deepEqual(
      (await readdir(folders.archives)).sort(),
      [images[1].request, images[2].request].sort(),
    );
  });

  it('keeps every image requested in a pass, even beyond the maximum', async () => {
    const now = Date.now();
    const images = ['a', 'b', 'c'].map((name) => fakeImage(name));
    for (const image of images) {
      await storeImage(image, now - dayMs);
      await request(image.request);
    }

    await cache(fakeSource(), { maxImages: 2 }).fill(now);

    assert.equal((await readdir(folders.archives)).length, 3);
  });

  it('removes unfinished downloads and images outside the listed repositories', async () => {
    const now = Date.now();
    const kept = fakeImage();
    await storeImage(kept, now);
    await mkdir(join(folders.archives, `.${kept.request}.partial`));
    await mkdir(
      join(
        folders.archives,
        kept.request.replace('gi-org-pl', 'gi-org-pl-other'),
      ),
    );
    await mkdir(join(folders.archives, 'not-an-image'));

    await cache(fakeSource()).fill(now);

    assert.deepEqual(await readdir(folders.archives), [kept.request]);
  });
});
