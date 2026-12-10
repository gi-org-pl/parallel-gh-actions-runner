import { request, type IncomingMessage } from 'node:http';

export type ContainerSpec = {
  name: string;
  image: string;
  cmd?: string[];
  env?: string[];
  labels: Record<string, string>;
  privileged?: boolean;
  binds?: string[];
  networkMode?: string;
};

export type ContainerSummary = {
  id: string;
  name: string;
  labels: Record<string, string>;
};

export type VolumeSummary = {
  name: string;
  labels: Record<string, string>;
};

export type ContainerMount = {
  type: string;
  name: string | undefined;
  source: string;
  destination: string;
};

export class DockerError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class Docker {
  readonly #socketPath: string;

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  async imageExists(image: string): Promise<boolean> {
    const { status } = await this.#send(
      'GET',
      `/images/${encodeURIComponent(image)}/json`,
      undefined,
      [404],
    );
    return status === 200;
  }

  async pullImage(image: string): Promise<void> {
    const { text } = await this.#send(
      'POST',
      `/images/create?fromImage=${encodeURIComponent(image)}`,
    );

    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as { error?: string };
      if (event.error)
        throw new DockerError(500, `Pulling ${image} failed: ${event.error}`);
    }
  }

  async createVolume(
    name: string,
    labels: Record<string, string>,
  ): Promise<void> {
    await this.#send('POST', '/volumes/create', { Name: name, Labels: labels });
  }

  async removeVolume(name: string): Promise<void> {
    await this.#send(
      'DELETE',
      `/volumes/${encodeURIComponent(name)}?force=true`,
      undefined,
      [404],
    );
  }

  async listVolumes(label: string): Promise<VolumeSummary[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
    const { text } = await this.#send('GET', `/volumes?filters=${filters}`);
    const { Volumes: volumes } = JSON.parse(text) as {
      Volumes: { Name: string; Labels: Record<string, string> | null }[] | null;
    };

    return (volumes ?? []).map((volume) => ({
      name: volume.Name,
      labels: volume.Labels ?? {},
    }));
  }

  async createContainer(spec: ContainerSpec): Promise<string> {
    const { text } = await this.#send(
      'POST',
      `/containers/create?name=${encodeURIComponent(spec.name)}`,
      {
        Image: spec.image,
        Cmd: spec.cmd,
        Env: spec.env,
        Labels: spec.labels,
        HostConfig: {
          Privileged: spec.privileged ?? false,
          Binds: spec.binds,
          NetworkMode: spec.networkMode,
        },
      },
    );

    return (JSON.parse(text) as { Id: string }).Id;
  }

  async startContainer(id: string): Promise<void> {
    await this.#send('POST', `/containers/${id}/start`, undefined, [304]);
  }

  async waitContainer(id: string): Promise<number> {
    const { text } = await this.#send(
      'POST',
      `/containers/${id}/wait?condition=not-running`,
    );
    return (JSON.parse(text) as { StatusCode: number }).StatusCode;
  }

  async stopContainer(id: string, timeoutSeconds: number): Promise<void> {
    await this.#send(
      'POST',
      `/containers/${id}/stop?t=${timeoutSeconds}`,
      undefined,
      [304, 404],
    );
  }

  async removeContainer(id: string): Promise<void> {
    await this.#send(
      'DELETE',
      `/containers/${id}?force=true&v=true`,
      undefined,
      [404],
    );
  }

  async listContainers(label: string): Promise<ContainerSummary[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
    const { text } = await this.#send(
      'GET',
      `/containers/json?all=true&filters=${filters}`,
    );
    const containers = JSON.parse(text) as {
      Id: string;
      Names: string[];
      Labels: Record<string, string> | null;
    }[];

    return containers.map((container) => ({
      id: container.Id,
      name: container.Names[0]?.replace(/^\//, '') ?? container.Id,
      labels: container.Labels ?? {},
    }));
  }

  async containerMounts(id: string): Promise<ContainerMount[]> {
    const { text } = await this.#send(
      'GET',
      `/containers/${encodeURIComponent(id)}/json`,
    );
    const { Mounts: mounts } = JSON.parse(text) as {
      Mounts:
        | { Type: string; Name?: string; Source: string; Destination: string }[]
        | null;
    };

    return (mounts ?? []).map((mount) => ({
      type: mount.Type,
      name: mount.Name,
      source: mount.Source,
      destination: mount.Destination,
    }));
  }

  followLogs(id: string, onLine: (line: string) => void): Promise<void> {
    return new Promise((resolve) => {
      this.#followLogs(id, onLine, resolve);
    });
  }

  #followLogs(
    id: string,
    onLine: (line: string) => void,
    done: () => void,
  ): void {
    const req = request(
      {
        socketPath: this.#socketPath,
        method: 'GET',
        path: `/containers/${id}/logs?follow=true&stdout=true&stderr=true`,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          done();
          return;
        }

        const lines = new LineSplitter(onLine);
        let buffer = Buffer.alloc(0);

        res.on('data', (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk]);
          while (buffer.length >= 8) {
            const size = buffer.readUInt32BE(4);
            if (buffer.length < 8 + size) break;
            lines.push(buffer.subarray(8, 8 + size).toString('utf8'));
            buffer = buffer.subarray(8 + size);
          }
        });
        res.on('end', () => {
          lines.flush();
          done();
        });
        res.on('error', done);
      },
    );

    req.on('error', done);
    req.end();
  }

  #send(
    method: string,
    path: string,
    body?: unknown,
    allowedStatuses: number[] = [],
  ): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath: this.#socketPath,
          method,
          path,
          headers: payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : undefined,
        },
        (res: IncomingMessage) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString('utf8');

            if (status < 400 || allowedStatuses.includes(status)) {
              resolve({ status, text });
              return;
            }

            let message = text;
            try {
              message =
                (JSON.parse(text) as { message?: string }).message ?? text;
            } catch {}
            reject(
              new DockerError(
                status,
                `Docker ${method} ${path.split('?')[0]} returned ${status}: ${message.trim()}`,
              ),
            );
          });
        },
      );

      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
}

class LineSplitter {
  readonly #onLine: (line: string) => void;
  #pending = '';

  constructor(onLine: (line: string) => void) {
    this.#onLine = onLine;
  }

  push(text: string): void {
    const parts = (this.#pending + text).split('\n');
    this.#pending = parts.pop() ?? '';
    for (const part of parts) this.#emit(part);
  }

  flush(): void {
    if (this.#pending) this.#emit(this.#pending);
    this.#pending = '';
  }

  #emit(line: string): void {
    const trimmed = line.replace(/\r$/, '');
    if (trimmed.trim()) this.#onLine(trimmed);
  }
}
