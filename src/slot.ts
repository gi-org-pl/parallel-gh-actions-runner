import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ActionCache } from './action-cache.ts';
import type { Config, Pool } from './config.ts';
import type { Docker } from './docker.ts';
import type { GitHub } from './github.ts';
import type { ImageCache } from './image-cache.ts';
import { errorMessage, log } from './log.ts';
import {
  dindHost,
  jobResourceNames,
  resourceLabels,
  workFolder,
} from './resources.ts';

export type SlotContext = {
  config: Config;
  docker: Docker;
  github: GitHub;
  runnerGroupIds: Map<string, number>;
  actionCache: ActionCache | undefined;
  imageCache: ImageCache | undefined;
};

const minBackoffMs = 5_000;
const maxBackoffMs = 5 * 60_000;
const stopTimeoutSeconds = 10;
const logDrainTimeoutMs = 5_000;
const jobStartedPattern = /Running job:/;

export async function runSlot(
  context: SlotContext,
  pool: Pool,
  slot: string,
  signal: AbortSignal,
): Promise<void> {
  let backoffMs = minBackoffMs;

  while (!signal.aborted) {
    try {
      await runJob(context, pool, slot, signal);
      backoffMs = minBackoffMs;
    } catch (error) {
      if (signal.aborted) break;

      log('error', slot, `Runner failed, retrying in ${backoffMs / 1000} s`, {
        error: errorMessage(error),
      });
      await sleep(backoffMs, undefined, { signal }).catch(() => {});
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
    }
  }
}

async function runJob(
  context: SlotContext,
  pool: Pool,
  slot: string,
  signal: AbortSignal,
): Promise<void> {
  const { config, docker, github } = context;
  const runnerName = `${slot}-${randomBytes(3).toString('hex')}`;
  const names = jobResourceNames(runnerName);
  const runnerGroupId = context.runnerGroupIds.get(pool.name) ?? 1;

  const jit = await github.createJitRunner(pool, runnerGroupId, runnerName);
  let dindId: string | undefined;
  let runnerId: string | undefined;

  try {
    await docker.createVolume(
      names.dockerVolume,
      resourceLabels(pool.name, slot, 'docker-data'),
    );
    await docker.createVolume(
      names.workVolume,
      resourceLabels(pool.name, slot, 'work'),
    );

    dindId = await docker.createContainer({
      name: names.dindContainer,
      image: config.dindImage,
      cmd: ['dockerd', `--host=${dindHost}`, '--tls=false'],
      labels: resourceLabels(pool.name, slot, 'dind'),
      privileged: true,
      binds: [
        `${names.dockerVolume}:/var/lib/docker`,
        `${names.workVolume}:${workFolder}`,
      ],
    });
    await docker.startContainer(dindId);

    const caches = [
      context.actionCache?.runnerSettings(),
      context.imageCache?.runnerSettings(),
    ].filter((settings) => settings !== undefined);
    runnerId = await docker.createContainer({
      name: names.runnerContainer,
      image: config.runnerImage,
      env: [
        `ACTIONS_RUNNER_INPUT_JITCONFIG=${jit.encodedJitConfig}`,
        `DOCKER_HOST=${dindHost}`,
        ...caches.flatMap((settings) => settings.env),
      ],
      labels: resourceLabels(pool.name, slot, 'runner'),
      binds: [
        `${names.workVolume}:${workFolder}`,
        ...caches.flatMap((settings) => settings.binds),
      ],
      networkMode: `container:${dindId}`,
    });
    await docker.startContainer(runnerId);
    log('info', slot, 'Runner started', { runner: runnerName });

    let tookJob = false;
    const logsEnded = docker.followLogs(runnerId, (line) => {
      if (jobStartedPattern.test(line)) tookJob = true;
      log('info', slot, line);
    });

    const containerId = runnerId;
    const onAbort = () =>
      void stopWhenIdle(context, pool, jit.id, containerId, slot);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    try {
      const exitCode = await docker.waitContainer(runnerId);
      await Promise.race([logsEnded, sleep(logDrainTimeoutMs)]);

      if (exitCode !== 0 && !signal.aborted) {
        throw new Error(`Runner ${runnerName} exited with code ${exitCode}`);
      }
      if (!tookJob && !signal.aborted) {
        throw new Error(`Runner ${runnerName} exited without running a job`);
      }
      log('info', slot, 'Runner finished', { runner: runnerName, exitCode });
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  } finally {
    void context.actionCache?.fill();
    void context.imageCache?.fill();
    await cleanUp(
      context,
      pool,
      slot,
      jit.id,
      runnerId,
      dindId,
      names.workVolume,
      names.dockerVolume,
    );
  }
}

async function stopWhenIdle(
  context: SlotContext,
  pool: Pool,
  githubRunnerId: number,
  containerId: string,
  slot: string,
): Promise<void> {
  try {
    const registered = await context.github.runner(pool, githubRunnerId);
    if (registered?.busy) {
      log('info', slot, 'Waiting for the running job to finish');
      return;
    }
  } catch (error) {
    log('warn', slot, 'Could not check whether the runner is busy', {
      error: errorMessage(error),
    });
  }

  await context.docker
    .stopContainer(containerId, stopTimeoutSeconds)
    .catch((error) =>
      log('warn', slot, 'Could not stop the runner', {
        error: errorMessage(error),
      }),
    );
}

async function cleanUp(
  context: SlotContext,
  pool: Pool,
  slot: string,
  githubRunnerId: number,
  runnerId: string | undefined,
  dindId: string | undefined,
  workVolume: string,
  dockerVolume: string,
): Promise<void> {
  const { docker, github } = context;
  const steps: [string, () => Promise<void>][] = [
    [
      'remove the runner container',
      async () => {
        if (runnerId) await docker.removeContainer(runnerId);
      },
    ],
    [
      'stop the Docker daemon',
      async () => {
        if (dindId) await docker.stopContainer(dindId, stopTimeoutSeconds);
      },
    ],
    [
      'remove the Docker daemon container',
      async () => {
        if (dindId) await docker.removeContainer(dindId);
      },
    ],
    ['remove the work volume', () => docker.removeVolume(workVolume)],
    ['remove the Docker data volume', () => docker.removeVolume(dockerVolume)],
    [
      'remove the runner from GitHub',
      () => github.deleteRunner(pool, githubRunnerId),
    ],
  ];

  for (const [description, step] of steps) {
    try {
      await step();
    } catch (error) {
      log('warn', slot, `Could not ${description}`, {
        error: errorMessage(error),
      });
    }
  }
}
