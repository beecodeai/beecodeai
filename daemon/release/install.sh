#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'BeeCodeAI install failed: %s\n' "$*" >&2
  exit 1
}

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
SOURCE_BINARY="$SCRIPT_DIR/beecodeai"
<<<<<<< HEAD
=======
ORIGINAL_ARGS=("$@")
>>>>>>> e4e0023f (fix: resolve daemon port correctly in deploy env and fix macOS install.sh bash 3.x compatibility)
[[ -f $SOURCE_BINARY ]] || fail 'beecodeai must be next to install.sh'

case "$(uname -s)" in
  Linux)
    if [[ ${EUID} -ne 0 ]]; then
      command -v sudo >/dev/null || fail 'sudo is required'
      exec sudo -- "$0" "${ORIGINAL_ARGS[@]+"${ORIGINAL_ARGS[@]}"}"
    fi
    DESTINATION=/usr/local/bin/beecodeai
    install -o root -g root -m 0755 "$SOURCE_BINARY" "$DESTINATION"
    env BEECODEAI_ENV=v6 "$DESTINATION" daemon install "${ORIGINAL_ARGS[@]+"${ORIGINAL_ARGS[@]}"}"
    ;;
  Darwin)
    [[ ${EUID} -ne 0 ]] || fail 'run macOS installation as the desktop user, without sudo'
    DESTINATION="$HOME/.local/bin/beecodeai"
    mkdir -p "$(dirname -- "$DESTINATION")"
    install -m 0755 "$SOURCE_BINARY" "$DESTINATION"
    env BEECODEAI_ENV=v6 "$DESTINATION" daemon install "${ORIGINAL_ARGS[@]+"${ORIGINAL_ARGS[@]}"}"
    ;;
  *) fail "unsupported operating system: $(uname -s)" ;;
esac
