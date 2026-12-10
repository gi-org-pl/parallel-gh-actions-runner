#!/bin/sh

archives=/home/runner/action-archives
requests=/home/runner/action-requests

[ -d "$requests" ] || exit 0

request() {
  [ -f "$archives/$1_$2/$3.tar.gz" ] && return 0
  touch "$requests/$1_$2@$3" 2> /dev/null || true
}

for log in /home/runner/_diag/Worker_*.log; do
  [ -f "$log" ] || continue
  sed -n "s/.*Check if action archive '\([A-Za-z0-9-]*\)\/\([A-Za-z0-9_.-]*\)@\([0-9a-f]\{40\}\)'.*/\1 \2 \3/p" "$log" || true
done | sort -u | while read -r owner repo sha; do
  request "$owner" "$repo" "$sha"
done || true

for folder in /home/runner/_work/_actions/*/*/*; do
  [ -d "$folder" ] || continue

  sha=${folder##*/}
  case "$sha" in
    *[!0-9a-f]*) continue ;;
  esac
  [ "${#sha}" -eq 40 ] || continue

  repository=${folder%/*}
  owner=${repository%/*}
  request "${owner##*/}" "${repository##*/}" "$sha"
done

exit 0
