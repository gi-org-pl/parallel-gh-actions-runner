#!/bin/sh
set -eu

cd "$(dirname "$0")"

compose='docker compose'
pool_filter='label=parallel-gh-actions-runner.pool=e2e'

clean_up() {
  $compose down -v -t 60 > /dev/null 2>&1 || true
  docker volume ls -q --filter "$pool_filter" | xargs -r docker volume rm > /dev/null 2>&1 || true
}

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

trap clean_up EXIT
clean_up

docker volume create \
  --label parallel-gh-actions-runner.managed=true \
  --label parallel-gh-actions-runner.pool=e2e \
  --label parallel-gh-actions-runner.slot=e2e-1 \
  --label parallel-gh-actions-runner.role=docker-data \
  pgar-e2e-1-docker > /dev/null

$compose up -d --build manager
sleep "${E2E_SECONDS:-45}"
$compose stop -t 60 manager

logs=$($compose logs --no-color manager)
echo "$logs"

for slot in e2e-1 e2e-2; do
  finished=$(echo "$logs" | grep -c "\[$slot\] Runner finished" || true)
  [ "$finished" -ge 2 ] || fail "$slot finished $finished jobs, expected at least 2"
done

echo "$logs" | grep -q 'Job output: served from the work folder' || fail 'the job could not serve a file from its work folder'
echo "$logs" | grep -q 'busybox image: cached' && fail 'Docker data was kept between jobs'
echo "$logs" | grep -q '\[manager\] Stopped' || fail 'the manager did not stop cleanly'
echo "$logs" | grep -q 'Action archive cache: /home/runner/action-archives' || fail 'the runner was not given the action archive cache'
echo "$logs" | grep -q 'Action archive e2e-org_logged-action: cached' || fail 'an action named in the runner log was not cached'
echo "$logs" | grep -q 'Action archive e2e-org_pinned-action: cached' || fail 'an action pinned by SHA in the work folder was not cached'
echo "$logs" | grep -q 'Action archives: writable' && fail 'a job could write to the action archives'
echo "$logs" | grep -q 'Cached image: loaded' || fail 'an image pinned in the work folder was not loaded in a later job'
echo "$logs" | grep -q 'Image archives: writable' && fail 'a job could write to the image archives'

stub_logs=$($compose logs --no-color github)
echo "$stub_logs" | grep -q 'other-org' && fail 'an image outside the listed repositories was downloaded'

containers=$(docker ps -aq --filter "$pool_filter" | wc -l | tr -d ' ')
[ "$containers" -eq 0 ] || fail "$containers containers were left behind"

volumes=$(docker volume ls -q --filter "$pool_filter" | wc -l | tr -d ' ')
[ "$volumes" -eq 0 ] || fail "$volumes volumes were left behind"

echo 'PASS'
