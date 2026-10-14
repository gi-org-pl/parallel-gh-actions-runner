import { createServer } from 'node:http';

const runners = new Map<number, { id: number; name: string }>();
let nextId = 1;

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    console.log(`${req.method} ${url.pathname}`);
    const reply = (status: number, payload?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(payload === undefined ? undefined : JSON.stringify(payload));
    };

    if (req.headers.authorization !== 'Bearer e2e-token') return reply(401);

    if (
      req.method === 'GET' &&
      url.pathname.endsWith('/actions/runner-groups')
    ) {
      return reply(200, { runner_groups: [{ id: 1, name: 'Default' }] });
    }

    if (
      req.method === 'POST' &&
      url.pathname.endsWith('/actions/runners/generate-jitconfig')
    ) {
      const { name } = JSON.parse(body) as { name: string };
      const id = nextId++;
      runners.set(id, { id, name });
      return reply(201, {
        runner: { id, name },
        encoded_jit_config: Buffer.from(`jit-${name}`).toString('base64'),
      });
    }

    if (req.method === 'GET' && url.pathname.endsWith('/actions/runners')) {
      return reply(200, { runners: [] });
    }

    const match = url.pathname.match(/\/actions\/runners\/(\d+)$/);
    if (match) {
      const id = Number(match[1]);
      if (req.method === 'GET') {
        const runner = runners.get(id);
        return runner
          ? reply(200, { ...runner, status: 'online', busy: false })
          : reply(404);
      }
      if (req.method === 'DELETE') {
        return runners.delete(id) ? reply(204) : reply(404);
      }
    }

    reply(404, { message: 'Not Found' });
  });
});

server.listen(8080, () => console.log('GitHub stub listening on 8080'));
process.once('SIGTERM', () => server.close(() => process.exit(0)));
