import { createReadStream, createWriteStream } from 'node:fs';
import {
  mkdir,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { ContainerMount } from './docker.ts';
import { errorMessage, log } from './log.ts';

export type ActionArchive = {
  owner: string;
  repo: string;
  sha: string;
};

export type ArchiveSource = {
  tarball(archive: ActionArchive, signal: AbortSignal): Promise<Readable>;
};

export type CacheFolders = {
  archives: string;
  requests: string;
};

export type RunnerCacheSettings = {
  binds: string[];
  env: string[];
};

export const managerArchivesFolder = '/action-cache/archives';
export const managerRequestsFolder = '/action-cache/requests';
export const runnerArchivesFolder = '/home/runner/action-archives';
export const runnerRequestsFolder = '/home/runner/action-requests';

export const maxArchiveBytes = 200 * 1024 * 1024;
export const maxDownloadsPerPass = 20;
export const failureMemoryMs = 60 * 60_000;
const partialMaxAgeMs = 24 * 60 * 60_000;
const dayMs = 24 * 60 * 60_000;

const requestPattern =
  /^([A-Za-z0-9][A-Za-z0-9-]{0,38})_([A-Za-z0-9_.-]{1,100})@([0-9a-f]{40})$/;
const archiveSuffix = '.tar.gz';
const partialSuffix = '.partial';

export function parseRequest(name: string): ActionArchive | undefined {
  const match = requestPattern.exec(name);
  if (!match) return undefined;

  const [, owner, repo, sha] = match;
  if (repo === '.' || repo === '..') return undefined;

  return { owner, repo, sha };
}

export function archivePath(root: string, archive: ActionArchive): string {
  return join(
    root,
    `${archive.owner}_${archive.repo}`,
    `${archive.sha}${archiveSuffix}`,
  );
}

export function cacheMounts(
  mounts: ContainerMount[],
  folders: CacheFolders = {
    archives: managerArchivesFolder,
    requests: managerRequestsFolder,
  },
): CacheFolders | undefined {
  const archives = mountSource(mounts, folders.archives);
  const requests = mountSource(mounts, folders.requests);

  return archives && requests ? { archives, requests } : undefined;
}

function mountSource(
  mounts: ContainerMount[],
  destination: string,
): string | undefined {
  const mount = mounts.find(
    (candidate) => candidate.destination === destination,
  );
  if (mount?.type === 'volume') return mount.name;
  if (mount?.type === 'bind') return mount.source;
  return undefined;
}

export class ActionCache {
  readonly #folders: CacheFolders;
  readonly #mounts: CacheFolders;
  readonly #source: ArchiveSource;
  readonly #maxAgeMs: number;
  readonly #failedAt = new Map<string, number>();
  readonly #stopping = new AbortController();
  #filling: Promise<void> | undefined;
  #fillAgain = false;

  constructor(
    folders: CacheFolders,
    mounts: CacheFolders,
    source: ArchiveSource,
    maxAgeDays: number,
  ) {
    this.#folders = folders;
    this.#mounts = mounts;
    this.#source = source;
    this.#maxAgeMs = maxAgeDays * dayMs;
  }

  runnerSettings(): RunnerCacheSettings {
    return {
      binds: [
        `${this.#mounts.archives}:${runnerArchivesFolder}:ro`,
        `${this.#mounts.requests}:${runnerRequestsFolder}`,
      ],
      env: [`ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=${runnerArchivesFolder}`],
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
        log('warn', 'action-cache', 'Could not fill the action cache', {
          error: errorMessage(error),
        });
      }
    } while (this.#fillAgain && !this.#stopping.signal.aborted);
  }

  async #fillOnce(now: number): Promise<void> {
    for (const [key, failedAt] of this.#failedAt) {
      if (now - failedAt >= failureMemoryMs) this.#failedAt.delete(key);
    }

    try {
      await this.#prune(now);
    } catch (error) {
      log('warn', 'action-cache', 'Could not prune the action cache', {
        error: errorMessage(error),
      });
    }

    let downloads = 0;
    const entries = await readdir(this.#folders.requests, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      if (this.#stopping.signal.aborted) return;
      const path = join(this.#folders.requests, entry.name);

      if (entry.isDirectory()) {
        await rmdir(path).catch(() => {});
        continue;
      }

      const archive = entry.isFile() ? parseRequest(entry.name) : undefined;
      if (archive && (await this.#needs(archive, now))) {
        if (downloads >= maxDownloadsPerPass) continue;
        downloads++;
        await this.#cache(archive, now);
        if (this.#stopping.signal.aborted) return;
      }

      await unlink(path).catch(() => {});
    }
  }

  async #needs(archive: ActionArchive, now: number): Promise<boolean> {
    const failedAt = this.#failedAt.get(archiveKey(archive));
    if (failedAt !== undefined && now - failedAt < failureMemoryMs) {
      return false;
    }

    return stat(archivePath(this.#folders.archives, archive)).then(
      () => false,
      () => true,
    );
  }

  async #cache(archive: ActionArchive, now: number): Promise<void> {
    const key = archiveKey(archive);
    try {
      await this.#download(archive);
      log('info', 'action-cache', 'Cached an action archive', { action: key });
    } catch (error) {
      if (this.#stopping.signal.aborted) return;
      this.#failedAt.set(key, now);
      log('warn', 'action-cache', 'Could not cache an action archive', {
        action: key,
        error: errorMessage(error),
      });
    }
  }

  async #download(archive: ActionArchive): Promise<void> {
    const target = archivePath(this.#folders.archives, archive);
    const folder = dirname(target);
    const partial = join(folder, `.${archive.sha}${partialSuffix}`);
    await mkdir(folder, { recursive: true });

    try {
      const { signal } = this.#stopping;
      const body = await this.#source.tarball(archive, signal);
      await pipeline(
        body,
        limitBytes(maxArchiveBytes),
        createWriteStream(partial),
        { signal },
      );
      await pipeline(createReadStream(partial), createGunzip(), discard(), {
        signal,
      });
      await rename(partial, target);
    } finally {
      await rm(partial, { force: true });
    }
  }

  async #prune(now: number): Promise<void> {
    const folders = await readdir(this.#folders.archives, {
      withFileTypes: true,
    });

    for (const folder of folders) {
      if (!folder.isDirectory()) continue;

      const path = join(this.#folders.archives, folder.name);
      for (const file of await readdir(path, { withFileTypes: true })) {
        if (!file.isFile()) continue;

        const isArchive = file.name.endsWith(archiveSuffix);
        if (!isArchive && !file.name.endsWith(partialSuffix)) continue;

        const filePath = join(path, file.name);
        const { mtimeMs } = await stat(filePath);
        const maxAgeMs = isArchive ? this.#maxAgeMs : partialMaxAgeMs;
        if (now - mtimeMs > maxAgeMs) await unlink(filePath);
      }

      await rmdir(path).catch(() => {});
    }
  }
}

function archiveKey(archive: ActionArchive): string {
  return `${archive.owner}/${archive.repo}@${archive.sha}`;
}

function limitBytes(maxBytes: number) {
  return async function* (source: AsyncIterable<Uint8Array>) {
    let total = 0;
    for await (const chunk of source) {
      total += chunk.length;
      if (total > maxBytes) {
        throw new Error(`The archive is larger than ${maxBytes} bytes`);
      }
      yield chunk;
    }
  };
}

function discard(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
}
