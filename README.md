# parallel-gh-actions-runner

Runs several self-hosted GitHub Actions runners in parallel on one machine, such as the GI Mac mini. A YAML file says
how many runners each pool has, which organization or repository they serve and which labels they carry.

Every runner is ephemeral: it takes one job, then the manager throws it away and registers a fresh one. Each runner
slot has its own Docker daemon, so jobs can use `docker build` and `docker compose` without seeing each other.

## How it works

```text
host Docker (Docker Desktop or OrbStack on the Mac mini)
├── manager                      this app, talks to the host Docker through /var/run/docker.sock
├── pgar-gi-mini-1-…-dind        docker:dind, privileged, API only on 127.0.0.1:2375 of its own network
│   └── pgar-gi-mini-1-…-runner  GitHub runner, shares the dind network, DOCKER_HOST=tcp://127.0.0.1:2375
├── pgar-gi-mini-2-…-dind
│   └── pgar-gi-mini-2-…-runner
└── …
```

For every slot the manager repeats:

1. Ask GitHub for a just-in-time runner configuration (`generate-jitconfig`), named `<pool>-<slot>-<random>`.
2. Start a `docker:dind` container. Its `/var/lib/docker` is the slot's cache volume (`pgar-<slot>-docker`), so images
   and build cache survive between jobs. A fresh work volume is mounted at `/home/runner/_work` in both containers, so
   bind mounts in `docker compose` files resolve to the checked-out code.
3. Start the runner container on the same network as the dind container, so ports published by job containers are
   reachable on `localhost` in workflow steps. Before the runner starts, it removes containers, volumes and networks
   left in the slot's daemon by the previous job, and prunes cache older than 7 days.
4. Wait for the runner to take a job and exit, remove both containers and the work volume, and start again.

A runner that exits without running a job, or with an error, is retried after 5 s, then 10 s, up to 5 minutes.

On `SIGTERM` (`docker compose stop`) the manager stops idle runners right away and waits for busy runners to finish
their job, for up to the `stop_grace_period` in `compose.yaml` (1 hour). On start it removes containers and work volumes
that a previous run of its pools left behind, cache volumes of slots that are no longer configured, and offline runners
of its pools in GitHub.

## Requirements

- Docker with privileged containers: Docker Desktop or OrbStack on macOS, or Docker Engine on Linux. Runners use the
  host's CPU architecture, so the Mac mini runs `linux/arm64` jobs.
- A GitHub token that can manage self-hosted runners:
  - organization pools: a fine-grained token owned by the organization with **Self-hosted runners: Read and write**,
    or a classic token with `admin:org`,
  - repository pools: a fine-grained token with **Administration: Read and write** on the repository, or a classic
    token with `repo`.
- Use it only for private repositories. Anyone who can run a workflow on these runners gets root in a privileged
  container on the host.

## Set up

```bash
cp .env.dist .env                    # set GITHUB_TOKEN
cp config.example.yaml config.yaml   # set your pools
docker compose up -d --build
docker compose logs -f manager
```

`docker compose up --build` builds the manager and the runner image (`parallel-gh-actions-runner/runner`). The
`runner-image` service only builds that image and exits right away.

## Configuration

```yaml
runnerImage: parallel-gh-actions-runner/runner:latest # optional
dindImage: docker:29.9-dind # optional

pools:
  - name: gi-mini # 1-32 lowercase letters, digits or dashes
    organization: gi-org-pl # or repository: gi-org-pl/mypolitics-survey-producer-api
    runnerGroup: Default # optional, organization pools only
    labels: [gi-mini-arm64]
    runners: 5 # 1-20 parallel jobs
```

Workflows pick the runners by label, for example `runs-on: gi-mini-arm64`. Restart the manager after you change the
configuration (`docker compose restart manager`).

| Variable         | Purpose                                                           |
| ---------------- | ----------------------------------------------------------------- |
| `GITHUB_TOKEN`   | Token that registers and removes runners (required)               |
| `CONFIG_PATH`    | Path to the configuration file (`/config/config.yaml` in Compose) |
| `GITHUB_API_URL` | GitHub API URL, `https://api.github.com` by default               |
| `DOCKER_SOCKET`  | Docker socket of the host, `/var/run/docker.sock` by default      |

## Runner image

`runner/Dockerfile` installs the GitHub runner (`RUNNER_VERSION`), the Docker CLI with the Compose and Buildx plugins,
`git`, `jq`, `curl`, `zip` and `unzip` on Ubuntu 24.04. The `runner` user has passwordless `sudo`, like on GitHub-hosted
runners. The runner updates itself when GitHub releases a new version. Bump `RUNNER_VERSION` from time to time so new
runners do not start with an update.

## Operations

- Logs of every runner are prefixed with their slot: `docker compose logs -f manager`.
- Disk: each slot keeps its own Docker cache. Check it with `docker system df -v` and remove a slot's cache with
  `docker volume rm pgar-<slot>-docker` while the manager is stopped.
- Removing a pool from the configuration leaves its cache volumes. Remove them with
  `docker volume ls -q --filter label=parallel-gh-actions-runner.pool=<name> | xargs docker volume rm`.

## Development

Node.js 26 runs the TypeScript sources directly, so there is no build step. Run the tools in a container:

```bash
docker compose run --rm dev install
docker compose run --rm dev run typecheck
docker compose run --rm dev test          # unit tests
docker compose run --rm dev run format
sh test/e2e/run.sh                        # end-to-end test against a stub GitHub API and a stub runner
```

The end-to-end test starts the manager with two runner slots against `test/e2e/github-stub.ts`. Each job in the stub
runner image serves a file from its work folder through a published port and checks that the slot's Docker cache was
kept. The test stops the manager and checks that it left only the cache volumes behind.
