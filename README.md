# parallel-gh-actions-runner

Runs several self-hosted GitHub Actions runners in parallel on one machine, such as the GI Mac mini. A YAML file says
how many runners each pool has, which organization or repository they serve and which labels they carry.

Every runner is ephemeral: it takes one job, then the manager throws it and its Docker data away and registers a fresh
one. Each runner slot has its own Docker daemon, so jobs can use `docker build` and `docker compose` without seeing each
other.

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
2. Start a `docker:dind` container. Its `/var/lib/docker` is a fresh Docker data volume, so the job starts with no images
   or build cache. A fresh work volume is mounted at `/home/runner/_work` in both containers, so bind mounts in
   `docker compose` files resolve to the checked-out code.
3. Start the runner container on the same network as the dind container, so ports published by job containers are
   reachable on `localhost` in workflow steps.
4. Wait for the runner to take a job and exit, remove both containers and both volumes, and start again.

A runner that exits without running a job, or with an error, is retried after 5 s, then 10 s, up to 5 minutes.

On `SIGTERM` (`docker compose stop`) the manager stops idle runners right away and waits for busy runners to finish
their job, for up to the `stop_grace_period` in `compose.yaml` (1 hour). On start it removes containers and volumes that
a previous run of its pools left behind, and offline runners of its pools in GitHub.

## Action cache

Runners start empty, so without a cache every job downloads every action it uses from GitHub. The manager keeps one
cache of action archives for all runners instead:

1. The manager has two volumes, `pgar-action-archives` at `/action-cache/archives` and `pgar-action-requests` at
   `/action-cache/requests` (see `compose.yaml`). It finds them by inspecting its own container and mounts the same
   volumes in every runner: the archives read-only at `/home/runner/action-archives`, the requests at
   `/home/runner/action-requests`.
2. Runners get `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`, so the GitHub runner copies `<owner>_<repo>/<sha>.tar.gz` from the
   archives instead of downloading the action.
3. When a job ends, a job completed hook (`runner/request-action-archives.sh`) leaves a request for every action the job
   used that is not cached yet. It reads the resolved commits from the runner's log, and the commits of actions pinned
   by SHA from the work folder.
4. After every job, and every 5 minutes, the manager downloads the requested archives from the GitHub API without a
   token, at most 20 at a time, checks that each one is a complete gzip file and moves it into the archives. A failed
   download is tried again after an hour. An archive older than `actionCache.maxAgeDays` is removed, and the next job
   that uses it requests it again.

Only public actions are cached, because the manager sends no token. The first job that uses an action still downloads
it. The read-only mount protects the cache from ordinary jobs, not from a job that breaks out through its privileged
Docker daemon.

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
actionCache: # optional
  enabled: true # false runs every job without the action cache
  maxAgeDays: 30 # 1-365, days after which an archive is downloaded again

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
`git`, `jq`, `curl`, `zip` and `unzip` on Ubuntu 24.04. `runner/start.sh` turns on the job completed hook of the action
cache when the requests folder is mounted. A custom `runnerImage` without the hook still reads the cache, but adds
nothing to it. The `runner` user has passwordless `sudo`, like on GitHub-hosted
runners. The runner updates itself when GitHub releases a new version. Bump `RUNNER_VERSION` from time to time so new
runners do not start with an update.

## Operations

- Logs of every runner are prefixed with their slot: `docker compose logs -f manager`.
- Disk: each job has its own Docker data volume (`pgar-<runner>-docker`), removed when the job ends. Check it with
  `docker system df -v`.
- Action cache: `docker volume inspect pgar-action-archives` shows where the archives are. Empty the cache with
  `docker compose down && docker volume rm pgar-action-archives pgar-action-requests`.
- Images: jobs start without cached images, so each job pulls its images again and counts against Docker Hub's pull
  limits.
- Removing a pool from the configuration leaves any volumes it still has. Remove them with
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
runner image serves a file from its work folder through a published port and reports whether images from the previous
job are still there. It also runs the job completed hook and reports whether the action archives that earlier jobs
requested are cached and whether it can write to them. The test stops the manager and checks that it left no containers
or volumes behind.
