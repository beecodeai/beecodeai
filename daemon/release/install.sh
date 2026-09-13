#!/usr/bin/env bash
set -euo pipefail

fail() { printf 'BeeCodeAI install failed: %s\n' "$*" >&2; exit 1; }
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
SOURCE_BINARY="$SCRIPT_DIR/beecodeai"
[[ -f $SOURCE_BINARY ]] || fail 'beecodeai must be next to install.sh'

case "$(uname -s)" in
  Linux)
    if [[ ${EUID} -ne 0 ]]; then
      command -v sudo >/dev/null || fail 'sudo is required'
      exec sudo -- "$0" "$@"
    fi
    DESTINATION=/usr/local/bin/beecodeai
    install -o root -g root -m 0755 "$SOURCE_BINARY" "$DESTINATION"
    env BEECODEAI_ENV=v6 "$DESTINATION" daemon install "$@"
    ;;
  Darwin)
    if [[ ${EUID} -ne 0 ]]; then
      command -v sudo >/dev/null || fail 'sudo is required'
      exec sudo -- "$0" "$@"
    fi
    [[ -n ${SUDO_USER:-} && ${SUDO_USER} != root ]] || fail 'SUDO_USER must identify the non-root install user'

    CANONICAL_DIR=/usr/local/libexec/beecodeai-v6
    DESTINATION="$CANONICAL_DIR/beecodeai"
    OWNER_FILE="$CANONICAL_DIR/install-owner"
    SYSTEM_CLI=/usr/local/bin/beecodeai
    SYSTEM_PLIST=/Library/LaunchDaemons/com.beecodeai.daemon.v6.plist
    INSTALL_HOME=$(/usr/bin/dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | /usr/bin/sed -n 's/^NFSHomeDirectory:[[:space:]]*//p')
    [[ $INSTALL_HOME == /* && -n $INSTALL_HOME ]] || fail 'cannot resolve install user home'
    INSTALL_UID=$(/usr/bin/id -u "$SUDO_USER")
    [[ $INSTALL_UID =~ ^[0-9]+$ && $INSTALL_UID -gt 0 ]] || fail 'cannot resolve install user uid'

    # Fresh deployment only: old user service or entry point must be removed by operations first.
    LEGACY_PLIST="$INSTALL_HOME/Library/LaunchAgents/com.beecodeai.daemon.v6.plist"
    LEGACY_CLI="$INSTALL_HOME/.local/bin/beecodeai"
    if launchctl print "gui/$INSTALL_UID/com.beecodeai.daemon.v6" >/dev/null 2>&1 || [[ -e $LEGACY_PLIST || -e $LEGACY_CLI || -L $LEGACY_CLI ]]; then
      fail 'existing macOS installation detected; uninstall it before a fresh deployment'
    fi
    if [[ -e $CANONICAL_DIR || -e $SYSTEM_CLI || -e $SYSTEM_PLIST ]]; then
      [[ -f $OWNER_FILE ]] || fail 'existing macOS installation detected; uninstall it before a fresh deployment'
      [[ $(cat "$OWNER_FILE") == "$SUDO_USER" ]] || fail 'existing macOS daemon installation belongs to another user'
    fi

    mkdir -p "$CANONICAL_DIR"
    chmod 0755 "$CANONICAL_DIR"
    install -o root -g wheel -m 0755 "$SOURCE_BINARY" "$DESTINATION"
    codesign --force --sign - "$DESTINATION"
    codesign --verify --verbose=2 "$DESTINATION"
    install -o root -g wheel -m 0644 /dev/null "$OWNER_FILE"
    printf '%s\n' "$SUDO_USER" > "$OWNER_FILE"
    chown root:wheel "$OWNER_FILE"
    chmod 0644 "$OWNER_FILE"
    ln -sfn "$DESTINATION" "$SYSTEM_CLI"

    env BEECODEAI_ENV=v6 "$DESTINATION" daemon install "$@"
    ;;
  *) fail "unsupported operating system: $(uname -s)" ;;
esac
