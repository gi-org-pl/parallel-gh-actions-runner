#!/bin/sh
set -eu

sudo chown runner:runner /home/runner/_work

for requests in /home/runner/action-requests /home/runner/image-requests; do
  if [ -d "$requests" ]; then
    sudo chown runner:runner "$requests"
    export ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/usr/local/bin/job-completed.sh
  fi
done

attempt=0
until docker info > /dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo 'Docker did not become ready within 60 seconds' >&2
    exit 1
  fi
  sleep 1
done

/usr/local/bin/load-cached-images.sh || true

exec ./run.sh
