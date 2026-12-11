#!/bin/sh

images=/home/runner/image-archives

[ -d "$images" ] || exit 0

loaded=0
started=$(date +%s)
for image in "$images"/*; do
  [ -f "$image/index.json" ] || continue

  if tar -C "$image" -cf - oci-layout index.json blobs 2> /dev/null | docker load -q > /dev/null 2>&1; then
    loaded=$((loaded + 1))
  else
    echo "Could not load the cached image ${image##*/}" >&2
  fi
done

echo "Loaded cached images: $loaded in $(($(date +%s) - started)) s"
exit 0
