#!/bin/sh
set -eu

KEEP_IMAGES=${KEEP_IMAGES:-3}
case "$KEEP_IMAGES" in
  ''|*[!0-9]*) echo "KEEP_IMAGES must be a non-negative integer" >&2; exit 2 ;;
esac

images=$(docker image ls 'beecodeai-server:*' --format '{{.CreatedAt}}\t{{.Repository}}:{{.Tag}}' \
  | sort -r \
  | awk -F '\t' -v keep="$KEEP_IMAGES" 'NR > keep { print $2 }')

if [ -z "$images" ]; then
  echo "No old beecodeai-server images to remove"
  exit 0
fi

echo "$images" | while IFS= read -r image; do
  [ -n "$image" ] || continue
  echo "Removing $image"
  docker image rm "$image"
done
