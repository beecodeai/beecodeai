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

references=$(docker ps -a --format '{{.Image}}\t{{.Names}}')

removed=0
skipped=0
failed=0
while IFS= read -r image; do
  [ -n "$image" ] || continue
  owners=$(printf '%s\n' "$references" | awk -F '\t' -v image="$image" '$1 == image { print $2 }')
  if [ -n "$owners" ]; then
    echo "Skipping $image (referenced by: $(printf '%s\n' "$owners" | paste -sd ', ' -))"
    skipped=$((skipped + 1))
    continue
  fi
  echo "Removing $image"
  if docker image rm "$image"; then
    removed=$((removed + 1))
  else
    echo "Failed to remove $image" >&2
    failed=$((failed + 1))
  fi
done <<EOF
$images
EOF

echo "Cleanup summary: removed=$removed skipped_referenced=$skipped failed=$failed"
[ "$failed" -eq 0 ]
