#!/bin/sh
set -eu

cd "$(dirname "$0")"

compose='docker compose'
pool_filter='label=parallel-gh-actions-runner.pool=e2e'

clean_up() {
  $compose down -t 60 > /dev/null 2>&1 || true
  docker volume ls -q --filter "$pool_filter" | xargs -r docker volume rm > /dev/null 2>&1 || true
}

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

trap clean_up EXIT
clean_up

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
echo "$logs" | grep -q 'busybox image: cached' || fail 'the Docker cache was not kept between jobs'
echo "$logs" | grep -q '\[manager\] Stopped' || fail 'the manager did not stop cleanly'

containers=$(docker ps -aq --filter "$pool_filter" | wc -l | tr -d ' ')
[ "$containers" -eq 0 ] || fail "$containers containers were left behind"

caches=$(docker volume ls -q --filter "$pool_filter" --filter label=parallel-gh-actions-runner.role=docker-data | wc -l | tr -d ' ')
[ "$caches" -eq 2 ] || fail "expected 2 cache volumes, found $caches"

work=$(docker volume ls -q --filter "$pool_filter" --filter label=parallel-gh-actions-runner.role=work | wc -l | tr -d ' ')
[ "$work" -eq 0 ] || fail "$work work volumes were left behind"

echo 'PASS'
