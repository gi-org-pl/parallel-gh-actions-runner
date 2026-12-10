#!/bin/sh
set -eu

sudo chown runner:runner /home/runner/_work

if [ -d /home/runner/action-requests ]; then
  sudo chown runner:runner /home/runner/action-requests
  export ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/usr/local/bin/request-action-archives.sh
fi

attempt=0
until docker info > /dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo 'Docker did not become ready within 60 seconds' >&2
    exit 1
  fi
  sleep 1
done

exec ./run.sh
