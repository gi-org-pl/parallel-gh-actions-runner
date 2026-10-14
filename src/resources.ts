export const managedLabel = 'parallel-gh-actions-runner.managed';
export const poolLabel = 'parallel-gh-actions-runner.pool';
export const slotLabel = 'parallel-gh-actions-runner.slot';
export const roleLabel = 'parallel-gh-actions-runner.role';

export type Role = 'dind' | 'runner' | 'work' | 'docker-data';

export const workFolder = '/home/runner/_work';
export const dindHost = 'tcp://127.0.0.1:2375';

export function slotName(poolName: string, index: number): string {
  return `${poolName}-${index}`;
}

export function runnerNamePattern(poolName: string): RegExp {
  return new RegExp(`^${poolName}-\\d+-[0-9a-f]{6}$`);
}

export function resourceLabels(
  poolName: string,
  slot: string,
  role: Role,
): Record<string, string> {
  return {
    [managedLabel]: 'true',
    [poolLabel]: poolName,
    [slotLabel]: slot,
    [roleLabel]: role,
  };
}

export function dataVolumeName(slot: string): string {
  return `pgar-${slot}-docker`;
}

export function jobResourceNames(runnerName: string) {
  return {
    workVolume: `pgar-${runnerName}-work`,
    dindContainer: `pgar-${runnerName}-dind`,
    runnerContainer: `pgar-${runnerName}-runner`,
  };
}
