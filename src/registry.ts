import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';

export type Manifest = {
  mediaType: string;
  bytes: Buffer;
};

export type ImageSource = {
  manifest(
    repository: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<Manifest>;
  blob(
    repository: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<Readable>;
};

export type Challenge = {
  realm: string;
  service: string | undefined;
};

type TokenResponse = {
  token?: string;
  access_token?: string;
};

export class RegistryError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const defaultRegistryUrl = 'https://ghcr.io';
export const maxManifestBytes = 4 * 1024 * 1024;
export const manifestMediaTypes = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

const requestTimeoutMs = 30_000;
export const blobStallTimeoutMs = 60_000;

export class Registry implements ImageSource {
  readonly #url: string;
  readonly #stallTimeoutMs: number;
  readonly #tokens = new Map<string, string>();

  constructor(url: string, stallTimeoutMs: number = blobStallTimeoutMs) {
    this.#url = url.replace(/\/+$/, '');
    this.#stallTimeoutMs = stallTimeoutMs;
  }

  async manifest(
    repository: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<Manifest> {
    const response = await this.#get(
      `/v2/${repository}/manifests/${digest}`,
      repository,
      AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
      { Accept: manifestMediaTypes.join(', ') },
    );
    const mediaType =
      response.headers.get('content-type')?.split(';')[0].trim() ?? '';

    return { mediaType, bytes: await readLimited(response, maxManifestBytes) };
  }

  async blob(
    repository: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<Readable> {
    const path = `/v2/${repository}/blobs/${digest}`;
    const stallTimeoutMs = this.#stallTimeoutMs;
    const stalled = new AbortController();
    const timer = setTimeout(
      () =>
        stalled.abort(
          new RegistryError(
            504,
            `GET ${path} received nothing for ${stallTimeoutMs} ms`,
          ),
        ),
      stallTimeoutMs,
    );

    let response: Response;
    try {
      response = await this.#get(
        path,
        repository,
        AbortSignal.any([signal, stalled.signal]),
      );
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }

    const body = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
    return Readable.from(
      (async function* () {
        try {
          for await (const chunk of body) {
            timer.refresh();
            yield chunk as Buffer;
          }
        } finally {
          clearTimeout(timer);
          body.destroy();
        }
      })(),
      { objectMode: false },
    );
  }

  async #get(
    path: string,
    repository: string,
    signal: AbortSignal,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const send = (token: string | undefined) =>
      fetch(`${this.#url}${path}`, {
        headers: token
          ? { ...headers, Authorization: `Bearer ${token}` }
          : headers,
        signal,
      });

    let response = await send(this.#tokens.get(repository));
    if (response.status === 401) {
      const challenge = parseChallenge(
        response.headers.get('www-authenticate'),
      );
      await response.body?.cancel();
      if (!challenge) {
        throw new RegistryError(
          401,
          `GET ${path} needs credentials, and the registry offers no token`,
        );
      }

      const token = await this.#token(challenge, repository, signal);
      this.#tokens.set(repository, token);
      response = await send(token);
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new RegistryError(
        response.status,
        `GET ${path} returned ${response.status}`,
      );
    }

    return response;
  }

  async #token(
    challenge: Challenge,
    repository: string,
    signal: AbortSignal,
  ): Promise<string> {
    const url = new URL(challenge.realm);
    if (challenge.service) url.searchParams.set('service', challenge.service);
    url.searchParams.set('scope', `repository:${repository}:pull`);

    const response = await fetch(url, { signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw new RegistryError(
        response.status,
        `The registry refused a token for ${repository}: ${response.status}`,
      );
    }

    const body = (await response.json()) as TokenResponse;
    const token = body.token ?? body.access_token;
    if (!token) {
      throw new RegistryError(
        500,
        `The registry sent no token for ${repository}`,
      );
    }

    return token;
  }
}

export function parseChallenge(header: string | null): Challenge | undefined {
  const match = header ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null;
  if (!match) return undefined;

  const params = new Map<string, string>();
  for (const [, key, value] of match[1].matchAll(/([A-Za-z]+)="([^"]*)"/g)) {
    params.set(key.toLowerCase(), value);
  }

  const realm = params.get('realm');
  if (!realm || !/^https?:\/\//.test(realm)) return undefined;

  return { realm, service: params.get('service') };
}

async function readLimited(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;

  for await (const chunk of response.body as ReadableStream<Uint8Array>) {
    total += chunk.length;
    if (total > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`The manifest is larger than ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}
