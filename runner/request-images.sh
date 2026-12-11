#!/bin/sh

requests=/home/runner/image-requests
work=/home/runner/_work

[ -d "$requests" ] || exit 0

find "$work" -maxdepth 8 \
  \( -name .git -o -name node_modules -o -name _actions -o -name _temp -o -name _tool \) -prune -o \
  -type f -size -1024k \
  \( -iname '*dockerfile*' -o -iname '*containerfile*' -o -iname '*compose*.yml' -o -iname '*compose*.yaml' -o -path '*/.github/workflows/*' \) \
  -exec grep -ohE 'ghcr\.io/[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9_][A-Za-z0-9_.-]*)?@sha256:[0-9a-f]{64}' {} + 2> /dev/null |
  sed 's/:[^@]*@sha256:/@sha256:/' |
  sort -u |
  head -n 20 |
  while read -r reference; do
    repository=${reference%@sha256:*}
    touch "$requests/$(echo "$repository" | tr / +)@${reference##*@sha256:}" 2> /dev/null || true
  done

exit 0
