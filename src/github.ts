import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { ActionArchive } from './action-cache.ts';
import type { Pool } from './config.ts';

export type JitRunner = {
  id: number;
  encodedJitConfig: string;
};

export type RegisteredRunner = {
  id: number;
  name: string;
  status: string;
  busy: boolean;
};

export class GitHubError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const requestTimeoutMs = 30_000;
const tarballTimeoutMs = 10 * 60_000;

export class GitHub {
  readonly #apiUrl: string;
  readonly #token: string;

  constructor(apiUrl: string, token: string) {
    this.#apiUrl = apiUrl.replace(/\/+$/, '');
    this.#token = token;
  }

  async runnerGroupId(pool: Pool): Promise<number> {
    if (pool.scope.kind === 'repository') return 1;

    const { runner_groups: groups } = await this.#request<{
      runner_groups: { id: number; name: string }[];
    }>(
      'GET',
      `/orgs/${pool.scope.organization}/actions/runner-groups?per_page=100`,
    );
    const group = groups.find(({ name }) => name === pool.runnerGroup);
    if (!group) {
      throw new GitHubError(
        404,
        `Runner group "${pool.runnerGroup}" does not exist in ${pool.scope.organization}`,
      );
    }

    return group.id;
  }

  async createJitRunner(
    pool: Pool,
    runnerGroupId: number,
    name: string,
  ): Promise<JitRunner> {
    const response = await this.#request<{
      runner: { id: number };
      encoded_jit_config: string;
    }>('POST', `${basePath(pool)}/actions/runners/generate-jitconfig`, {
      name,
      runner_group_id: runnerGroupId,
      labels: pool.labels,
      work_folder: '_work',
    });

    return {
      id: response.runner.id,
      encodedJitConfig: response.encoded_jit_config,
    };
  }

  async runner(pool: Pool, id: number): Promise<RegisteredRunner | undefined> {
    try {
      return await this.#request<RegisteredRunner>(
        'GET',
        `${basePath(pool)}/actions/runners/${id}`,
      );
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404)
        return undefined;
      throw error;
    }
  }

  async runners(pool: Pool): Promise<RegisteredRunner[]> {
    const all: RegisteredRunner[] = [];

    for (let page = 1; ; page++) {
      const { runners } = await this.#request<{ runners: RegisteredRunner[] }>(
        'GET',
        `${basePath(pool)}/actions/runners?per_page=100&page=${page}`,
      );
      all.push(...runners);
      if (runners.length < 100) return all;
    }
  }

  async deleteRunner(pool: Pool, id: number): Promise<void> {
    try {
      await this.#request('DELETE', `${basePath(pool)}/actions/runners/${id}`);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return;
      throw error;
    }
  }

  async tarball(
    { owner, repo, sha }: ActionArchive,
    signal: AbortSignal,
  ): Promise<Readable> {
    const path = `/repos/${owner}/${repo}/tarball/${sha}`;
    const response = await fetch(`${this.#apiUrl}${path}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'parallel-gh-actions-runner',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(tarballTimeoutMs)]),
    });

    if (!response.ok || !response.body) {
      const text = (await response.text()).slice(0, 500);
      throw new GitHubError(
        response.status,
        `GitHub GET ${path} returned ${response.status}: ${text}`,
      );
    }

    return Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
  }

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.#apiUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.#token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'parallel-gh-actions-runner',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    if (!response.ok) {
      const text = (await response.text()).slice(0, 500);
      throw new GitHubError(
        response.status,
        `GitHub ${method} ${path} returned ${response.status}: ${text}`,
      );
    }

    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
}

function basePath(pool: Pool): string {
  return pool.scope.kind === 'organization'
    ? `/orgs/${pool.scope.organization}`
    : `/repos/${pool.scope.owner}/${pool.scope.repo}`;
}
