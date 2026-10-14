import { loadConfig, type Config } from './config.ts';
import { Docker } from './docker.ts';
import { GitHub } from './github.ts';
import { removeLeftovers } from './leftovers.ts';
import { errorMessage, log } from './log.ts';
import { slotName } from './resources.ts';
import { runSlot } from './slot.ts';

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

  const controller = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      log('info', 'manager', `Received ${signal}, stopping idle runners`);
      controller.abort();
    });
  }

  const context = { config, docker, github, runnerGroupIds };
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
  });

  await Promise.all(slots);
  log('info', 'manager', 'Stopped');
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
