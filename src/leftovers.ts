import type { Config } from './config.ts';
import type { Docker } from './docker.ts';
import type { GitHub } from './github.ts';
import { errorMessage, log } from './log.ts';
import {
  managedLabel,
  poolLabel,
  roleLabel,
  runnerNamePattern,
  slotLabel,
  slotName,
} from './resources.ts';

export async function removeLeftovers(
  config: Config,
  docker: Docker,
  github: GitHub,
): Promise<void> {
  const pools = new Set(config.pools.map(({ name }) => name));
  const belongsToConfig = ({ labels }: { labels: Record<string, string> }) =>
    pools.has(labels[poolLabel]);

  const containers = await docker.listContainers(`${managedLabel}=true`);
  for (const container of containers.filter(belongsToConfig)) {
    await docker.removeContainer(container.id);
    log('info', 'manager', 'Removed a leftover container', {
      container: container.name,
    });
  }

  const activeSlots = new Set(
    config.pools.flatMap((pool) =>
      Array.from({ length: pool.runners }, (_, index) =>
        slotName(pool.name, index + 1),
      ),
    ),
  );
  const volumes = await docker.listVolumes(`${managedLabel}=true`);
  for (const volume of volumes.filter(belongsToConfig)) {
    const isCache = volume.labels[roleLabel] === 'docker-data';
    if (isCache && activeSlots.has(volume.labels[slotLabel])) continue;

    await docker.removeVolume(volume.name);
    log('info', 'manager', 'Removed a leftover volume', {
      volume: volume.name,
    });
  }

  for (const pool of config.pools) {
    const pattern = runnerNamePattern(pool.name);
    try {
      const runners = await github.runners(pool);
      for (const runner of runners) {
        if (runner.status !== 'offline' || !pattern.test(runner.name)) continue;
        await github.deleteRunner(pool, runner.id);
        log('info', pool.name, 'Removed an offline runner from GitHub', {
          runner: runner.name,
        });
      }
    } catch (error) {
      log('warn', pool.name, 'Could not remove offline runners from GitHub', {
        error: errorMessage(error),
      });
    }
  }
}
