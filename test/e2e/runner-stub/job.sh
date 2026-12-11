#!/bin/sh
set -eu

until docker info > /dev/null 2>&1; do sleep 1; done
/usr/local/bin/load-cached-images.sh

echo "Registered with $(echo "$ACTIONS_RUNNER_INPUT_JITCONFIG" | base64 -d)"
echo 'Running job: e2e'

if docker image inspect busybox:1.37 > /dev/null 2>&1; then
  echo 'busybox image: cached'
else
  echo 'busybox image: pulling'
fi

mkdir -p /home/runner/_work/job
cd /home/runner/_work/job
echo 'served from the work folder' > index.html
docker run -d --rm --name web -p 18090:80 -v "$PWD:/www" busybox:1.37 httpd -f -p 80 -h /www > /dev/null
sleep 1
echo "Job output: $(wget -qO- http://localhost:18090/index.html)"
docker rm -f web > /dev/null

archives=/home/runner/action-archives
logged_sha=1111111111111111111111111111111111111111
pinned_sha=2222222222222222222222222222222222222222

echo "Action archive cache: ${ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE:-not set}"
for archive in "e2e-org_logged-action/$logged_sha" "e2e-org_pinned-action/$pinned_sha"; do
  if [ -f "$archives/$archive.tar.gz" ]; then
    echo "Action archive ${archive%%/*}: cached"
  else
    echo "Action archive ${archive%%/*}: missing"
  fi
done
if touch "$archives/written" 2> /dev/null; then
  echo 'Action archives: writable'
fi

mkdir -p /home/runner/_diag "/home/runner/_work/_actions/e2e-org/pinned-action/$pinned_sha"
echo "[INFO ActionManager] Check if action archive 'e2e-org/logged-action@$logged_sha' already exists in cache directory '$archives'" \
  > /home/runner/_diag/Worker_e2e.log

image_digest=sha256:3c2b25f2357b6f9c858e7178932e69a32c1d9af5236c4b0318b82622095655e6
if docker image inspect "ghcr.io/e2e-org/tiny@$image_digest" > /dev/null 2>&1; then
  echo 'Cached image: loaded'
else
  echo 'Cached image: missing'
fi
if touch /home/runner/image-archives/written 2> /dev/null; then
  echo 'Image archives: writable'
fi

mkdir -p /home/runner/_work/job/app
cat > /home/runner/_work/job/app/Dockerfile << DOCKERFILE
FROM ghcr.io/e2e-org/tiny:1.0@$image_digest
FROM ghcr.io/other-org/tiny@$image_digest
DOCKERFILE
/usr/local/bin/job-completed.sh

sleep "${JOB_SECONDS:-2}"
