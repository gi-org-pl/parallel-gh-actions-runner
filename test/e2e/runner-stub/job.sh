#!/bin/sh
set -eu

until docker info > /dev/null 2>&1; do sleep 1; done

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

sleep "${JOB_SECONDS:-2}"
