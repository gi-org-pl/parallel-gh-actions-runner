import { hostname } from 'node:os';
import {
  ActionCache,
  cacheMounts,
  managerArchivesFolder,
  managerRequestsFolder,
  type CacheFolders,
} from './action-cache.ts';
import { loadConfig, type Config } from './config.ts';
import { Docker } from './docker.ts';
import { GitHub } from './github.ts';
import {
  ImageCache,
  dockerArchitecture,
  managerImageArchivesFolder,
  managerImageRequestsFolder,
} from './image-cache.ts';
import { removeLeftovers } from './leftovers.ts';
import { errorMessage, log } from './log.ts';
import { Registry, defaultRegistryUrl } from './registry.ts';
import { slotName } from './resources.ts';
import { runSlot } from './slot.ts';

const cacheFillIntervalMs = 5 * 60_000;

async function main(): Promise<void> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is not set');

  const config = await loadConfig(process.env.CONFIG_PATH ?? 'config.yaml');
  const docker = new Docker(
    process.env.DOCKER_SOCKET ?? '/var/run/docker.sock',
  );
  const github = new GitHub(
    process.env.GITHUB_API_URL ?? 'https://api.github.com',
    token,
  );

  await ensureImages(config, docker);
  await removeLeftovers(config, docker, github);

  const runnerGroupIds = new Map<string, number>();
  for (const pool of config.pools) {
    runnerGroupIds.set(pool.name, await github.runnerGroupId(pool));
  }

  const actionCache = await openActionCache(config, docker, github);
  const imageCache = await openImageCache(config, docker);
  const fillCaches = () => {
    void actionCache?.fill();
    void imageCache?.fill();
  };
  fillCaches();
  const fillTimer = setInterval(fillCaches, cacheFillIntervalMs);

  const controller = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      log('info', 'manager', `Received ${signal}, stopping idle runners`);
      clearInterval(fillTimer);
      actionCache?.stop();
      imageCache?.stop();
      controller.abort();
    });
  }

  const context = {
    config,
    docker,
    github,
    runnerGroupIds,
    actionCache,
    imageCache,
  };
  const slots = config.pools.flatMap((pool) =>
    Array.from({ length: pool.runners }, (_, index) =>
      runSlot(context, pool, slotName(pool.name, index + 1), controller.signal),
    ),
  );

  log('info', 'manager', 'Started', {
    pools: config.pools.map(({ name, runners, labels }) => ({
      name,
      runners,
      labels,
    })),
    actionCache: actionCache !== undefined,
    imageCache: imageCache !== undefined,
  });

  await Promise.all(slots);
  log('info', 'manager', 'Stopped');
}

async function openActionCache(
  config: Config,
  docker: Docker,
  github: GitHub,
): Promise<ActionCache | undefined> {
  if (!config.actionCache.enabled) return undefined;

  let mounts: CacheFolders | undefined;
  let reason = `the manager has no volumes at ${managerArchivesFolder} and ${managerRequestsFolder}`;
  try {
    mounts = cacheMounts(await docker.containerMounts(hostname()));
  } catch (error) {
    reason = `the manager could not inspect its container: ${errorMessage(error)}`;
  }
  if (!mounts) {
    log('warn', 'action-cache', 'The action cache is off', { reason });
    return undefined;
  }

  log('info', 'action-cache', 'The action cache is on', mounts);
  return new ActionCache(
    { archives: managerArchivesFolder, requests: managerRequestsFolder },
    mounts,
    github,
    config.actionCache.maxAgeDays,
  );
}

async function openImageCache(
  config: Config,
  docker: Docker,
): Promise<ImageCache | undefined> {
  if (!config.imageCache.enabled) return undefined;

  const folders = {
    archives: managerImageArchivesFolder,
    requests: managerImageRequestsFolder,
  };
  let mounts: CacheFolders | undefined;
  let reason = `the manager has no volumes at ${folders.archives} and ${folders.requests}`;
  try {
    mounts = cacheMounts(await docker.containerMounts(hostname()), folders);
  } catch (error) {
    reason = `the manager could not inspect its container: ${errorMessage(error)}`;
  }
  if (!mounts) {
    log('warn', 'image-cache', 'The image cache is off', { reason });
    return undefined;
  }

  const { repositories, maxImages, maxAgeDays } = config.imageCache;
  log('info', 'image-cache', 'The image cache is on', {
    ...mounts,
    repositories,
  });
  return new ImageCache(
    folders,
    mounts,
    new Registry(process.env.GHCR_URL ?? defaultRegistryUrl),
    {
      repositories,
      maxImages,
      maxAgeDays,
      architecture: dockerArchitecture(),
    },
  );
}

async function ensureImages(config: Config, docker: Docker): Promise<void> {
  for (const image of [config.dindImage, config.runnerImage]) {
    if (await docker.imageExists(image)) continue;

    log('info', 'manager', 'Pulling image', { image });
    try {
      await docker.pullImage(image);
    } catch (error) {
      throw new Error(
        `Image ${image} is missing and could not be pulled. Build it with "docker compose build" first. ${errorMessage(error)}`,
      );
    }
  }
}

main().catch((error) => {
  log('error', 'manager', errorMessage(error));
  process.exit(1);
});
