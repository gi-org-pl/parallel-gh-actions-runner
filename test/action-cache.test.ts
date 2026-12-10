import { strict as assert } from 'node:assert';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  ActionCache,
  archivePath,
  cacheMounts,
  parseRequest,
  type ActionArchive,
  type ArchiveSource,
  type CacheFolders,
} from '../src/action-cache.ts';

type FakeSource = ArchiveSource & { calls: string[] };

const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const gzip = gzipSync(Buffer.from('action'.repeat(1000)));
const dayMs = 24 * 60 * 60_000;
const mounts = { archives: 'archives-volume', requests: 'requests-volume' };
const checkout: ActionArchive = { owner: 'actions', repo: 'checkout', sha };

function fakeSource(body: Uint8Array = gzip): FakeSource {
  const calls: string[] = [];
  return {
    calls,
    async tarball({ owner, repo, sha: ref }) {
      calls.push(`${owner}/${repo}@${ref}`);
      return Readable.from([body]);
    },
  };
}

describe('parseRequest', () => {
  it('reads the owner, the repository and the commit', () => {
    assert.deepEqual(parseRequest(`actions_upload-artifact@${sha}`), {
      owner: 'actions',
      repo: 'upload-artifact',
      sha,
    });
  });

  it('keeps underscores in the repository name', () => {
    assert.deepEqual(parseRequest(`gi-org-pl_my_action@${sha}`), {
      owner: 'gi-org-pl',
      repo: 'my_action',
      sha,
    });
  });

  it('rejects anything that is not an owner, a repository and a full commit', () => {
    for (const name of [
      `actions@${sha}`,
      `_checkout@${sha}`,
      `actions_..@${sha}`,
      'actions_checkout@v4',
      `actions_checkout@${sha.toUpperCase()}`,
      `actions_checkout@${sha}.tar.gz`,
      `actions_checkout/${sha}`,
    ]) {
      assert.equal(parseRequest(name), undefined, name);
    }
  });
});

describe('cacheMounts', () => {
  it('finds the volumes mounted at the cache folders', () => {
    assert.deepEqual(
      cacheMounts([
        {
          type: 'volume',
          name: 'pgar-action-archives',
          source: '/var/lib/docker/volumes/pgar-action-archives/_data',
          destination: '/action-cache/archives',
        },
        {
          type: 'bind',
          name: undefined,
          source: '/srv/action-requests',
          destination: '/action-cache/requests',
        },
      ]),
      { archives: 'pgar-action-archives', requests: '/srv/action-requests' },
    );
  });

  it('is undefined when a folder is not mounted', () => {
    assert.equal(
      cacheMounts([
        {
          type: 'volume',
          name: 'pgar-action-archives',
          source: '/var/lib/docker/volumes/pgar-action-archives/_data',
          destination: '/action-cache/archives',
        },
      ]),
      undefined,
    );
  });
});

describe('ActionCache', () => {
  let root: string;
  let folders: CacheFolders;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'action-cache-'));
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

  function cache(source: ArchiveSource, maxAgeDays = 30): ActionCache {
    return new ActionCache(folders, mounts, source, maxAgeDays);
  }

  async function request(name: string): Promise<void> {
    await writeFile(join(folders.requests, name), '');
  }

  it('mounts the archives read-only and points the runner at them', () => {
    assert.deepEqual(cache(fakeSource()).runnerSettings(), {
      binds: [
        'archives-volume:/home/runner/action-archives:ro',
        'requests-volume:/home/runner/action-requests',
      ],
      env: ['ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=/home/runner/action-archives'],
    });
  });

  it('downloads a requested archive and removes the request', async () => {
    const source = fakeSource();
    await request(`actions_checkout@${sha}`);

    await cache(source).fill();

    assert.deepEqual(
      await readFile(archivePath(folders.archives, checkout)),
      gzip,
    );
    assert.deepEqual(source.calls, [`actions/checkout@${sha}`]);
    assert.deepEqual(await readdir(folders.requests), []);
  });

  it('does not download an archive it already has', async () => {
    const source = fakeSource();
    await mkdir(join(folders.archives, 'actions_checkout'));
    await writeFile(archivePath(folders.archives, checkout), gzip);
    await request(`actions_checkout@${sha}`);

    await cache(source).fill();

    assert.deepEqual(source.calls, []);
    assert.deepEqual(await readdir(folders.requests), []);
  });

  it('drops requests that do not name an action commit', async () => {
    const source = fakeSource();
    await request('actions_checkout@v4');
    await request(`checkout@${sha}`);

    await cache(source).fill();

    assert.deepEqual(source.calls, []);
    assert.deepEqual(await readdir(folders.requests), []);
  });

  it('never follows a link or deletes inside a folder that a job made', async () => {
    const source = fakeSource();
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, `actions_checkout@${sha}`), 'keep');
    await symlink(outside, join(folders.requests, 'folder-link'));
    await symlink(
      join(outside, `actions_checkout@${sha}`),
      join(folders.requests, `actions_checkout@${otherSha}`),
    );
    await mkdir(join(folders.requests, 'folder'));
    await writeFile(join(folders.requests, 'folder', 'file'), 'keep');

    await cache(source).fill();

    assert.deepEqual(source.calls, []);
    assert.deepEqual(await readdir(outside), [`actions_checkout@${sha}`]);
    assert.deepEqual(await readdir(folders.requests), ['folder']);
    assert.deepEqual(await readdir(join(folders.requests, 'folder')), ['file']);
  });

  for (const [problem, body] of [
    ['is not a gzip archive', Buffer.from('<html>not found</html>')],
    ['is cut short', gzip.subarray(0, gzip.length - 8)],
  ] as const) {
    it(`keeps no download that ${problem}, and does not retry it within an hour`, async () => {
      const source = fakeSource(body);
      const actionCache = cache(source);
      const now = Date.now();
      await request(`actions_checkout@${sha}`);

      await actionCache.fill(now);
      await request(`actions_checkout@${sha}`);
      await actionCache.fill(now + 30 * 60_000);

      assert.deepEqual(source.calls, [`actions/checkout@${sha}`]);
      assert.deepEqual(await readdir(folders.archives), []);
      assert.deepEqual(await readdir(folders.requests), []);
    });
  }

  it('stops a download when it is stopped, and keeps the request', async () => {
    let started: () => void = () => {};
    const downloadStarted = new Promise<void>((resolve) => (started = resolve));
    const actionCache = cache({
      tarball(_archive, signal) {
        started();
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        );
      },
    });
    await request(`actions_checkout@${sha}`);

    const filling = actionCache.fill();
    await downloadStarted;
    actionCache.stop();
    await filling;
    await actionCache.fill();

    assert.deepEqual(
      await readdir(join(folders.archives, 'actions_checkout')),
      [],
    );
    assert.deepEqual(await readdir(folders.requests), [
      `actions_checkout@${sha}`,
    ]);
  });

  it('tries a failed download again after an hour', async () => {
    const source = fakeSource(Buffer.from('not found'));
    const actionCache = cache(source);
    const now = Date.now();
    await request(`actions_checkout@${sha}`);

    await actionCache.fill(now);
    await request(`actions_checkout@${sha}`);
    await actionCache.fill(now + 61 * 60_000);

    assert.equal(source.calls.length, 2);
  });

  it('removes archives older than the maximum age', async () => {
    const old = archivePath(folders.archives, checkout);
    const recent = archivePath(folders.archives, {
      ...checkout,
      sha: otherSha,
    });
    await mkdir(join(folders.archives, 'actions_checkout'));
    await writeFile(old, gzip);
    await writeFile(recent, gzip);
    const now = Date.now();
    const longAgo = new Date(now - 31 * dayMs);
    await utimes(old, longAgo, longAgo);

    await cache(fakeSource()).fill(now);

    assert.deepEqual(
      await readdir(join(folders.archives, 'actions_checkout')),
      [`${otherSha}.tar.gz`],
    );
  });
});
