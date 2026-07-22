#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT

mkdir -p "$tmp_dir/project/scripts" "$tmp_dir/project/android" "$tmp_dir/bin" "$tmp_dir/upload"
cp "$repo_root/scripts/build-and-upload-apk.sh" "$tmp_dir/project/scripts/build-and-upload-apk.sh"
cp "$repo_root/scripts/build-apk.sh" "$tmp_dir/project/scripts/build-apk.sh"
chmod +x "$tmp_dir/project/scripts/build-and-upload-apk.sh"

cat > "$tmp_dir/bin/npm" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$tmp_dir/bin/npx" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$tmp_dir/project/android/gradlew" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
mkdir -p app/build/outputs/apk/prod/debug app/build/outputs/apk/dev/debug
printf 'prod' > app/build/outputs/apk/prod/debug/app-prod-debug.apk
printf 'dev' > app/build/outputs/apk/dev/debug/app-dev-debug.apk
EOF
cat > "$tmp_dir/bin/date" <<'EOF'
#!/usr/bin/env bash
printf '0723-001500\n'
EOF
chmod +x "$tmp_dir/bin/npm" "$tmp_dir/bin/npx" "$tmp_dir/bin/date" "$tmp_dir/project/android/gradlew"

PATH="$tmp_dir/bin:$PATH" APK_UPLOAD_DIR="$tmp_dir/upload" "$tmp_dir/project/scripts/build-and-upload-apk.sh"

test -f "$tmp_dir/upload/beecodeai-0723-001500-prod.apk"
test -f "$tmp_dir/upload/beecodeai-0723-001500-dev.apk"
test "$(cat "$tmp_dir/upload/beecodeai-0723-001500-prod.apk")" = 'prod'
test "$(cat "$tmp_dir/upload/beecodeai-0723-001500-dev.apk")" = 'dev'
