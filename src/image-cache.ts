import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { CacheFolders, RunnerCacheSettings } from './action-cache.ts';
import { errorMessage, log } from './log.ts';
import type { ImageSource, Manifest } from './registry.ts';

export type CachedImage = {
  name: string;
  repository: string;
  digest: string;
};

export type ImageCacheSettings = {
  repositories: string[];
  maxImages: number;
  maxAgeDays: number;
  architecture: string;
};

export type Descriptor = {
  mediaType: string;
  digest: string;
  size: number;
};

type PlatformDescriptor = {
  descriptor: Descriptor;
  variant: string | undefined;
};

type ImageManifest = {
  config: Descriptor;
  layers: Descriptor[];
};

type StoredImage = {
  path: string;
  usedAt: number;
  usedInPass: boolean;
};

export const managerImageArchivesFolder = '/image-cache/archives';
export const managerImageRequestsFolder = '/image-cache/requests';
export const runnerImageArchivesFolder = '/home/runner/image-archives';
export const runnerImageRequestsFolder = '/home/runner/image-requests';

export const registryHost = 'ghcr.io';
export const maxImageBytes = 1024 * 1024 * 1024;
export const maxImageDownloadsPerPass = 5;
export const imageFailureMemoryMs = 60 * 60_000;

export const indexMediaTypes = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]);
export const imageManifestMediaTypes = new Set([
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
]);

const component = '[a-z0-9]+(?:[._-]+[a-z0-9]+)*';
const requestPattern = new RegExp(
  `^ghcr\\.io((?:\\+${component}){1,10})@([0-9a-f]{64})$`,
);
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const maxRequestLength = 200;
const partialSuffix = '.partial';
const dayMs = 24 * 60 * 60_000;

export function parseImageRequest(name: string): CachedImage | undefined {
  if (name.length > maxRequestLength) return undefined;

  const match = requestPattern.exec(name);
  if (!match) return undefined;

  const repository = match[1].slice(1).replaceAll('+', '/');
  return {
    name: `${registryHost}/${repository}`,
    repository,
    digest: `sha256:${match[2]}`,
  };
}

export function imageFolderName(image: CachedImage): string {
  const hex = image.digest.slice('sha256:'.length);
  return `${image.name.replaceAll('/', '+')}@${hex}`;
}

export function isAllowedImage(
  image: CachedImage,
  repositories: string[],
): boolean {
  return repositories.some(
    (repository) =>
      image.name === repository || image.name.startsWith(`${repository}/`),
  );
}

export function dockerArchitecture(arch: string = process.arch): string {
  return arch === 'x64' ? 'amd64' : arch;
}

export function platformManifest(
  index: unknown,
  architecture: string,
): Descriptor | undefined {
  const manifests = isObject(index) ? index.manifests : undefined;
  if (!Array.isArray(manifests)) return undefined;

  const matches: PlatformDescriptor[] = [];
  for (const entry of manifests) {
    if (!isObject(entry) || !isObject(entry.platform)) continue;
    if (entry.platform.os !== 'linux') continue;
    if (entry.platform.architecture !== architecture) continue;

    const descriptor = parseDescriptor(entry);
    if (descriptor && imageManifestMediaTypes.has(descriptor.mediaType)) {
      const { variant } = entry.platform;
      matches.push({
        descriptor,
        variant: typeof variant === 'string' ? variant : undefined,
      });
    }
  }

  if (matches.length === 1) return matches[0].descriptor;
  if (architecture !== 'arm64') return undefined;

  const v8 = matches.filter(
    ({ variant }) => variant === undefined || variant === 'v8',
  );
  return v8.length === 1 ? v8[0].descriptor : undefined;
}

export function parseImageManifest(bytes: Buffer): ImageManifest {
  const manifest = parseJson(bytes);
  const config = isObject(manifest)
    ? parseDescriptor(manifest.config)
    : undefined;
  const rawLayers = isObject(manifest) ? manifest.layers : undefined;
  if (!config || !Array.isArray(rawLayers)) {
    throw new Error('The image manifest has no config or layers');
  }

  const layers = rawLayers.map(parseDescriptor);
  if (layers.some((layer) => layer === undefined)) {
    throw new Error('The image manifest has an invalid layer');
  }

  return { config, layers: layers as Descriptor[] };
}

export function layoutIndex(image: CachedImage, top: Manifest) {
  return {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      {
        mediaType: top.mediaType,
        digest: image.digest,
        size: top.bytes.length,
        annotations: {
          'io.containerd.image.name': `${image.name}@${image.digest}`,
        },
      },
    ],
  };
}

export class ImageCache {
  readonly #folders: CacheFolders;
  readonly #mounts: CacheFolders;
  readonly #source: ImageSource;
  readonly #settings: ImageCacheSettings;
  readonly #failedAt = new Map<string, number>();
  readonly #stopping = new AbortController();
  #filling: Promise<void> | undefined;
  #fillAgain = false;

  constructor(
    folders: CacheFolders,
    mounts: CacheFolders,
    source: ImageSource,
    settings: ImageCacheSettings,
  ) {
    this.#folders = folders;
    this.#mounts = mounts;
    this.#source = source;
    this.#settings = settings;
  }

  runnerSettings(): RunnerCacheSettings {
    return {
      binds: [
        `${this.#mounts.archives}:${runnerImageArchivesFolder}:ro`,
        `${this.#mounts.requests}:${runnerImageRequestsFolder}`,
      ],
      env: [
        `IMAGE_CACHE_REPOSITORIES=${this.#settings.repositories.join(' ')}`,
      ],
    };
  }

  stop(): void {
    this.#stopping.abort();
  }

  fill(now?: number): Promise<void> {
    if (this.#stopping.signal.aborted) return Promise.resolve();
    if (this.#filling) {
      this.#fillAgain = true;
      return this.#filling;
    }

    this.#filling = this.#fillUntilDone(now).finally(() => {
      this.#filling = undefined;
    });
    return this.#filling;
  }

  async #fillUntilDone(now: number | undefined): Promise<void> {
    do {
      this.#fillAgain = false;
      try {
        await this.#fillOnce(now ?? Date.now());
      } catch (error) {
        log('warn', 'image-cache', 'Could not fill the image cache', {
          error: errorMessage(error),
        });
      }
    } while (this.#fillAgain && !this.#stopping.signal.aborted);
  }

  async #fillOnce(now: number): Promise<void> {
    for (const [key, failedAt] of this.#failedAt) {
      if (now - failedAt >= imageFailureMemoryMs) this.#failedAt.delete(key);
    }

    let downloads = 0;
    const usedInPass = new Set<string>();
    const entries = await readdir(this.#folders.requests, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      if (this.#stopping.signal.aborted) return;
      const path = join(this.#folders.requests, entry.name);

      if (entry.isDirectory()) {
        await rm(path, { recursive: true, force: true }).catch(() => {});
        continue;
      }

      const image = entry.isFile() ? parseImageRequest(entry.name) : undefined;
      if (image && isAllowedImage(image, this.#settings.repositories)) {
        const folderName = imageFolderName(image);
        const folder = join(this.#folders.archives, folderName);
        const cached = await stat(folder).then(
          () => true,
          () => false,
        );

        if (cached) {
          await utimes(folder, now / 1000, now / 1000).catch(() => {});
          usedInPass.add(folderName);
        } else if (!this.#failedRecently(image, now)) {
          if (downloads >= maxImageDownloadsPerPass) continue;
          downloads++;
          if (await this.#cache(image, now)) usedInPass.add(folderName);
          if (this.#stopping.signal.aborted) return;
        }
      }

      await unlink(path).catch(() => {});
    }

    try {
      await this.#prune(now, usedInPass);
    } catch (error) {
      log('warn', 'image-cache', 'Could not prune the image cache', {
        error: errorMessage(error),
      });
    }
  }

  #failedRecently(image: CachedImage, now: number): boolean {
    const failedAt = this.#failedAt.get(imageKey(image));
    return failedAt !== undefined && now - failedAt < imageFailureMemoryMs;
  }

  async #cache(image: CachedImage, now: number): Promise<boolean> {
    const key = imageKey(image);
    try {
      await this.#download(image);
      log('info', 'image-cache', 'Cached an image', { image: key });
      return true;
    } catch (error) {
      if (this.#stopping.signal.aborted) return false;
      this.#failedAt.set(key, now);
      log('warn', 'image-cache', 'Could not cache an image', {
        image: key,
        error: errorMessage(error),
      });
      return false;
    }
  }

  async #download(image: CachedImage): Promise<void> {
    const folderName = imageFolderName(image);
    const target = join(this.#folders.archives, folderName);
    const partial = join(
      this.#folders.archives,
      `.${folderName}${partialSuffix}`,
    );
    const blobs = join(partial, 'blobs', 'sha256');
    const { signal } = this.#stopping;

    await rm(partial, { recursive: true, force: true });
    await mkdir(blobs, { recursive: true });

    try {
      const top = await this.#manifest(image, image.digest, undefined, blobs);
      let manifest = top;
      let total = top.bytes.length;

      if (indexMediaTypes.has(top.mediaType)) {
        const { architecture } = this.#settings;
        const descriptor = platformManifest(parseJson(top.bytes), architecture);
        if (!descriptor) {
          throw new Error(`The image has no linux/${architecture} variant`);
        }

        manifest = await this.#manifest(
          image,
          descriptor.digest,
          descriptor.size,
          blobs,
        );
        total += manifest.bytes.length;
      }

      if (!imageManifestMediaTypes.has(manifest.mediaType)) {
        throw new Error(`Unsupported manifest type ${manifest.mediaType}`);
      }

      const { config, layers } = parseImageManifest(manifest.bytes);
      const contents = [config, ...layers];
      for (const descriptor of contents) total += descriptor.size;
      if (total > maxImageBytes) {
        throw new Error(`The image is larger than ${maxImageBytes} bytes`);
      }

      for (const descriptor of contents) {
        await this.#blob(image, descriptor, blobs, signal);
      }

      await writeFile(
        join(partial, 'oci-layout'),
        JSON.stringify({ imageLayoutVersion: '1.0.0' }),
      );
      await writeFile(
        join(partial, 'index.json'),
        JSON.stringify(layoutIndex(image, top)),
      );
      await rename(partial, target);
    } finally {
      await rm(partial, { recursive: true, force: true });
    }
  }

  async #manifest(
    image: CachedImage,
    digest: string,
    size: number | undefined,
    blobs: string,
  ): Promise<Manifest> {
    const manifest = await this.#source.manifest(
      image.repository,
      digest,
      this.#stopping.signal,
    );

    if (size !== undefined && manifest.bytes.length !== size) {
      throw new Error(`The manifest ${digest} has the wrong size`);
    }
    if (sha256(manifest.bytes) !== digest) {
      throw new Error(`The manifest ${digest} does not match its digest`);
    }

    const body = parseJson(manifest.bytes);
    const mediaType =
      isObject(body) && typeof body.mediaType === 'string'
        ? body.mediaType
        : manifest.mediaType;

    await writeFile(join(blobs, hex(digest)), manifest.bytes);
    return { mediaType, bytes: manifest.bytes };
  }

  async #blob(
    image: CachedImage,
    descriptor: Descriptor,
    blobs: string,
    signal: AbortSignal,
  ): Promise<void> {
    const path = join(blobs, hex(descriptor.digest));
    const exists = await stat(path).then(
      () => true,
      () => false,
    );
    if (exists) return;

    const hash = createHash('sha256');
    let size = 0;
    const body = await this.#source.blob(
      image.repository,
      descriptor.digest,
      signal,
    );

    await pipeline(
      body,
      async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > descriptor.size) {
            throw new Error(`The blob ${descriptor.digest} is too large`);
          }
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(path),
      { signal },
    );

    if (size !== descriptor.size) {
      throw new Error(`The blob ${descriptor.digest} is incomplete`);
    }
    if (`sha256:${hash.digest('hex')}` !== descriptor.digest) {
      throw new Error(
        `The blob ${descriptor.digest} does not match its digest`,
      );
    }
  }

  async #prune(now: number, usedInPass: Set<string>): Promise<void> {
    const maxAgeMs = this.#settings.maxAgeDays * dayMs;
    const kept: StoredImage[] = [];
    const entries = await readdir(this.#folders.archives, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      const path = join(this.#folders.archives, entry.name);
      if (entry.name.startsWith('.')) {
        await rm(path, { recursive: true, force: true });
        continue;
      }
      if (!entry.isDirectory()) continue;

      const image = parseImageRequest(entry.name);
      const { mtimeMs } = await stat(path);
      if (
        !image ||
        !isAllowedImage(image, this.#settings.repositories) ||
        now - mtimeMs > maxAgeMs
      ) {
        await rm(path, { recursive: true, force: true });
        continue;
      }

      kept.push({
        path,
        usedAt: mtimeMs,
        usedInPass: usedInPass.has(entry.name),
      });
    }

    kept.sort(
      (a, b) =>
        Number(b.usedInPass) - Number(a.usedInPass) || b.usedAt - a.usedAt,
    );
    const { maxImages } = this.#settings;
    for (const image of kept.slice(maxImages)) {
      if (!image.usedInPass) {
        await rm(image.path, { recursive: true, force: true });
      }
    }

    if (usedInPass.size > maxImages) {
      log('warn', 'image-cache', 'Jobs use more images than the cache keeps', {
        images: usedInPass.size,
        maxImages,
      });
    }
  }
}

function imageKey(image: CachedImage): string {
  return `${image.name}@${image.digest}`;
}

function parseDescriptor(raw: unknown): Descriptor | undefined {
  if (!isObject(raw)) return undefined;

  const { mediaType, digest, size } = raw;
  if (typeof mediaType !== 'string') return undefined;
  if (typeof digest !== 'string' || !digestPattern.test(digest)) {
    return undefined;
  }
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < 0 ||
    size > maxImageBytes
  ) {
    return undefined;
  }

  return { mediaType, digest, size };
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('The manifest is not valid JSON');
  }
}

function sha256(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function hex(digest: string): string {
  return digest.slice('sha256:'.length);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
