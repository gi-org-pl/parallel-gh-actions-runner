import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

export type Scope =
  | { kind: 'organization'; organization: string }
  | { kind: 'repository'; owner: string; repo: string };

export type Pool = {
  name: string;
  scope: Scope;
  runnerGroup: string;
  labels: string[];
  runners: number;
};

export type ActionCacheConfig = {
  enabled: boolean;
  maxAgeDays: number;
};

export type Config = {
  runnerImage: string;
  dindImage: string;
  actionCache: ActionCacheConfig;
  pools: Pool[];
};

export class ConfigError extends Error {}

export const defaultRunnerImage = 'parallel-gh-actions-runner/runner:latest';
export const defaultDindImage = 'docker:29.9-dind';
export const maxRunnersPerPool = 20;
export const defaultActionCacheMaxAgeDays = 30;
export const maxActionCacheMaxAgeDays = 365;

const poolNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const topLevelKeys = new Set([
  'runnerImage',
  'dindImage',
  'actionCache',
  'pools',
]);
const actionCacheKeys = new Set(['enabled', 'maxAgeDays']);
const poolKeys = new Set([
  'name',
  'organization',
  'repository',
  'runnerGroup',
  'labels',
  'runners',
]);

export async function loadConfig(path: string): Promise<Config> {
  const source = await readFile(path, 'utf8');
  return parseConfig(parse(source));
}

export function parseConfig(raw: unknown): Config {
  const errors: string[] = [];

  if (!isObject(raw)) {
    throw new ConfigError('Invalid config: expected a YAML mapping');
  }

  for (const key of Object.keys(raw)) {
    if (!topLevelKeys.has(key)) errors.push(`unknown key "${key}"`);
  }

  const runnerImage = optionalString(
    raw.runnerImage,
    'runnerImage',
    defaultRunnerImage,
    errors,
  );
  const dindImage = optionalString(
    raw.dindImage,
    'dindImage',
    defaultDindImage,
    errors,
  );

  const actionCache = parseActionCache(raw.actionCache, errors);

  const pools: Pool[] = [];
  if (!Array.isArray(raw.pools) || raw.pools.length === 0) {
    errors.push('pools must be a non-empty list');
  } else {
    raw.pools.forEach((value, index) => {
      const pool = parsePool(value, `pools[${index}]`, errors);
      if (pool) pools.push(pool);
    });
  }

  const seen = new Set<string>();
  for (const pool of pools) {
    if (seen.has(pool.name))
      errors.push(`pool name "${pool.name}" is used twice`);
    seen.add(pool.name);
  }

  if (errors.length) {
    throw new ConfigError(`Invalid config: ${errors.join('; ')}`);
  }

  return { runnerImage, dindImage, actionCache, pools };
}

function parseActionCache(raw: unknown, errors: string[]): ActionCacheConfig {
  const config = { enabled: true, maxAgeDays: defaultActionCacheMaxAgeDays };
  if (raw === undefined) return config;

  if (!isObject(raw)) {
    errors.push('actionCache must be a mapping');
    return config;
  }

  for (const key of Object.keys(raw)) {
    if (!actionCacheKeys.has(key))
      errors.push(`actionCache has unknown key "${key}"`);
  }

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled;
    else errors.push('actionCache.enabled must be true or false');
  }

  if (raw.maxAgeDays !== undefined) {
    const days = raw.maxAgeDays;
    if (
      typeof days === 'number' &&
      Number.isInteger(days) &&
      days >= 1 &&
      days <= maxActionCacheMaxAgeDays
    ) {
      config.maxAgeDays = days;
    } else {
      errors.push(
        `actionCache.maxAgeDays must be an integer between 1 and ${maxActionCacheMaxAgeDays}`,
      );
    }
  }

  return config;
}

function parsePool(
  raw: unknown,
  path: string,
  errors: string[],
): Pool | undefined {
  if (!isObject(raw)) {
    errors.push(`${path} must be a mapping`);
    return undefined;
  }

  const before = errors.length;

  for (const key of Object.keys(raw)) {
    if (!poolKeys.has(key)) errors.push(`${path} has unknown key "${key}"`);
  }

  const name = raw.name;
  if (typeof name !== 'string' || !poolNamePattern.test(name)) {
    errors.push(
      `${path}.name must be 1-32 lowercase letters, digits or dashes, starting and ending with a letter or digit`,
    );
  }

  let scope: Scope | undefined;
  if (raw.organization !== undefined && raw.repository !== undefined) {
    errors.push(`${path} must set either organization or repository, not both`);
  } else if (typeof raw.organization === 'string' && raw.organization) {
    scope = { kind: 'organization', organization: raw.organization };
  } else if (
    typeof raw.repository === 'string' &&
    repositoryPattern.test(raw.repository)
  ) {
    const [owner, repo] = raw.repository.split('/');
    scope = { kind: 'repository', owner, repo };
  } else if (raw.repository !== undefined) {
    errors.push(`${path}.repository must look like "owner/name"`);
  } else {
    errors.push(`${path} must set organization or repository`);
  }

  let runnerGroup = 'Default';
  if (raw.runnerGroup !== undefined) {
    if (scope?.kind === 'repository') {
      errors.push(`${path}.runnerGroup applies only to organization pools`);
    } else if (typeof raw.runnerGroup !== 'string' || !raw.runnerGroup) {
      errors.push(`${path}.runnerGroup must be a non-empty string`);
    } else {
      runnerGroup = raw.runnerGroup;
    }
  }

  const labels = raw.labels;
  if (
    !Array.isArray(labels) ||
    labels.length === 0 ||
    !labels.every((label) => typeof label === 'string' && label.trim())
  ) {
    errors.push(`${path}.labels must be a non-empty list of strings`);
  }

  const runners = raw.runners;
  if (
    typeof runners !== 'number' ||
    !Number.isInteger(runners) ||
    runners < 1 ||
    runners > maxRunnersPerPool
  ) {
    errors.push(
      `${path}.runners must be an integer between 1 and ${maxRunnersPerPool}`,
    );
  }

  if (errors.length > before || !scope) return undefined;

  return {
    name: name as string,
    scope,
    runnerGroup,
    labels: (labels as string[]).map((label) => label.trim()),
    runners: runners as number,
  };
}

function optionalString(
  value: unknown,
  path: string,
  fallback: string,
  errors: string[],
): string {
  if (value === undefined) return fallback;
  if (typeof value === 'string' && value) return value;
  errors.push(`${path} must be a non-empty string`);
  return fallback;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
