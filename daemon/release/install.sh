#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'BeeCodeAI install failed: %s\n' "$*" >&2
  exit 1
}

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
      if [[ -n ${BEECODEAI_DIR:-} ]]; then
        exec sudo --preserve-env=BEECODEAI_DIR -- "$0" "$@"
      fi
      exec sudo -- "$0" "$@"
    fi

    [[ -n ${SUDO_USER:-} && ${SUDO_USER} != root ]] || \
      fail 'SUDO_USER must identify the non-root install user'

    CANONICAL_DIR=/usr/local/libexec/beecodeai-v6
    DESTINATION="$CANONICAL_DIR/beecodeai"
    OWNER_FILE="$CANONICAL_DIR/install-owner"
    SYSTEM_CLI=/usr/local/bin/beecodeai
    SYSTEM_PLIST=/Library/LaunchDaemons/com.beecodeai.daemon.v6.plist
    INSTALL_HOME=$(/usr/bin/dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | \
      /usr/bin/sed -n 's/^NFSHomeDirectory:[[:space:]]*//p')
    [[ $INSTALL_HOME == /* && -n $INSTALL_HOME ]] || fail 'cannot resolve install user home'
    INSTALL_UID=$(/usr/bin/id -u "$SUDO_USER")
    [[ $INSTALL_UID =~ ^[0-9]+$ && $INSTALL_UID -gt 0 ]] || fail 'cannot resolve install user uid'
    DATA_ROOT=${BEECODEAI_DIR:-"$INSTALL_HOME/.beecodeai-v6"}
    [[ $DATA_ROOT == /* ]] || fail 'BEECODEAI_DIR must be an absolute path'
    if [[ -e $DATA_ROOT || -L $DATA_ROOT ]]; then
      [[ -d $DATA_ROOT && ! -L $DATA_ROOT ]] || fail 'daemon data root is not a directory'
    fi
    CONFIG_PATH="$DATA_ROOT/daemon-config.json"
    if [[ -e $CONFIG_PATH || -L $CONFIG_PATH ]]; then
      [[ -f $CONFIG_PATH && ! -L $CONFIG_PATH ]] || \
        fail 'daemon configuration path is not a regular file'
    fi
    LEGACY_CLI="$INSTALL_HOME/.local/bin/beecodeai"
    LEGACY_PLIST="$INSTALL_HOME/Library/LaunchAgents/com.beecodeai.daemon.v6.plist"

    mkdir -p "$(dirname -- "$CANONICAL_DIR")"
    if [[ -e $CANONICAL_DIR || -L $CANONICAL_DIR ]]; then
      [[ -d $CANONICAL_DIR && ! -L $CANONICAL_DIR ]] || \
        fail 'canonical install path is not a directory'
      [[ $(/usr/bin/stat -f '%u' "$CANONICAL_DIR") == 0 ]] || \
        fail 'canonical install path is not root-owned'
    fi

    SYSTEM_WAS_ACTIVE=0
    LEGACY_WAS_ACTIVE=0
    if launchctl print system/com.beecodeai.daemon.v6 >/dev/null 2>&1; then
      SYSTEM_WAS_ACTIVE=1
    fi
    if launchctl print "gui/$INSTALL_UID/com.beecodeai.daemon.v6" >/dev/null 2>&1; then
      LEGACY_WAS_ACTIVE=1
    fi
    if [[ $SYSTEM_WAS_ACTIVE -eq 1 && $LEGACY_WAS_ACTIVE -eq 1 ]]; then
      fail 'both system LaunchDaemon and legacy LaunchAgent are loaded'
    fi

    EXISTING_OWNER=
    if [[ -f $OWNER_FILE && ! -L $OWNER_FILE ]]; then
      EXISTING_OWNER=$(<"$OWNER_FILE")
    elif [[ -f $SYSTEM_PLIST && ! -L $SYSTEM_PLIST ]]; then
      EXISTING_OWNER=$(/usr/libexec/PlistBuddy -c 'Print :UserName' "$SYSTEM_PLIST")
    fi
    if [[ -n $EXISTING_OWNER && $EXISTING_OWNER != "$SUDO_USER" ]]; then
      fail "existing macOS daemon installation belongs to $EXISTING_OWNER"
    fi
    if [[ -e $OWNER_FILE || -L $OWNER_FILE ]]; then
      [[ -f $OWNER_FILE && ! -L $OWNER_FILE ]] || fail 'install owner path is not a regular file'
      [[ $(/usr/bin/stat -f '%u' "$OWNER_FILE") == 0 ]] || fail 'install owner path is not root-owned'
    fi
    if [[ -e $SYSTEM_PLIST || -L $SYSTEM_PLIST ]]; then
      [[ -f $SYSTEM_PLIST && ! -L $SYSTEM_PLIST ]] || fail 'system plist path is not a regular file'
      [[ $(/usr/bin/stat -f '%u' "$SYSTEM_PLIST") == 0 ]] || fail 'system plist path is not root-owned'
    fi
    if [[ -z $EXISTING_OWNER && ( -e $DESTINATION || -L $DESTINATION || -e $SYSTEM_CLI || -L $SYSTEM_CLI ) ]]; then
      fail 'system install paths exist without BeeCodeAI owner metadata'
    fi
    if [[ -e $DESTINATION || -L $DESTINATION ]]; then
      [[ -f $DESTINATION && ! -L $DESTINATION ]] || fail 'canonical executable path is not a regular file'
      [[ $(/usr/bin/stat -f '%u' "$DESTINATION") == 0 ]] || \
        fail 'canonical executable path is not root-owned'
    fi
    if [[ -e $SYSTEM_CLI || -L $SYSTEM_CLI ]]; then
      [[ -L $SYSTEM_CLI && $(readlink "$SYSTEM_CLI") == "$DESTINATION" ]] || \
        fail 'system CLI path is not the BeeCodeAI canonical symlink'
    fi
    if [[ -e $LEGACY_PLIST || -L $LEGACY_PLIST ]]; then
      [[ -f $LEGACY_PLIST && ! -L $LEGACY_PLIST ]] || \
        fail 'legacy plist path is not a regular file'
      [[ $(/usr/bin/stat -f '%u' "$LEGACY_PLIST") == "$INSTALL_UID" ]] || \
        fail 'legacy plist path is not owned by the install user'
      LEGACY_LABEL=$(/usr/libexec/PlistBuddy -c 'Print :Label' "$LEGACY_PLIST")
      [[ $LEGACY_LABEL == com.beecodeai.daemon.v6 ]] || \
        fail 'legacy plist does not belong to BeeCodeAI'
      LEGACY_PROGRAM=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$LEGACY_PLIST")
      [[ $LEGACY_PROGRAM == "$LEGACY_CLI" ]] || \
        fail 'legacy plist does not launch the managed CLI path'
    fi
    if [[ -e $LEGACY_CLI || -L $LEGACY_CLI ]]; then
      if [[ -L $LEGACY_CLI ]]; then
        LEGACY_TARGET=$(readlink "$LEGACY_CLI")
        [[ $LEGACY_TARGET == "$SYSTEM_CLI" || $LEGACY_TARGET == "$DESTINATION" ]] || \
          fail 'legacy CLI path points to an unknown target'
      else
        [[ -f $LEGACY_CLI && -f $LEGACY_PLIST ]] || fail 'legacy CLI path is not a known LaunchAgent installation'
      fi
    fi

    BACKUP_DIR=$(mktemp -d /usr/local/libexec/.beecodeai-v6-install.XXXXXX)
    COMMITTED=0
    ROLLBACK_ARMED=0
    STAGED_BINARY=
    snapshot_path() {
      local path=$1 name=$2
      if [[ -e $path || -L $path ]]; then
        cp -pP "$path" "$BACKUP_DIR/$name"
        : > "$BACKUP_DIR/$name.exists"
      fi
    }
    restore_path() {
      local path=$1 name=$2
      rm -f "$path"
      if [[ -f $BACKUP_DIR/$name.exists ]]; then
        mkdir -p "$(dirname -- "$path")"
        cp -pP "$BACKUP_DIR/$name" "$path"
      fi
    }
    restore_config() {
      if [[ ! -f $BACKUP_DIR/config.exists ]]; then
        rm -f "$CONFIG_PATH"
        return
      fi
      local config_dir temporary
      config_dir=$(dirname -- "$CONFIG_PATH")
      [[ -d $config_dir && ! -L $config_dir ]] || return 1
      temporary=$(mktemp "$config_dir/.daemon-config.rollback.XXXXXX") || return 1
      if ! cp -pP "$BACKUP_DIR/config" "$temporary"; then
        rm -f "$temporary"
        return 1
      fi
      if ! mv -f "$temporary" "$CONFIG_PATH"; then
        rm -f "$temporary"
        return 1
      fi
    }
    rollback() {
      local status=$?
      if [[ $COMMITTED -eq 0 && $ROLLBACK_ARMED -eq 1 ]]; then
        local rollback_failed=0 rollback_ready=1
        if launchctl print system/com.beecodeai.daemon.v6 >/dev/null 2>&1; then
          launchctl bootout system "$SYSTEM_PLIST" >/dev/null 2>&1 || {
            rollback_failed=1
            rollback_ready=0
          }
        fi
        if launchctl print "gui/$INSTALL_UID/com.beecodeai.daemon.v6" >/dev/null 2>&1; then
          launchctl bootout "gui/$INSTALL_UID" "$LEGACY_PLIST" >/dev/null 2>&1 || {
            rollback_failed=1
            rollback_ready=0
          }
        fi
        restore_path "$DESTINATION" canonical || { rollback_failed=1; rollback_ready=0; }
        restore_path "$OWNER_FILE" owner || { rollback_failed=1; rollback_ready=0; }
        restore_path "$SYSTEM_CLI" system-cli || { rollback_failed=1; rollback_ready=0; }
        restore_path "$LEGACY_CLI" legacy-cli || { rollback_failed=1; rollback_ready=0; }
        restore_path "$SYSTEM_PLIST" system-plist || { rollback_failed=1; rollback_ready=0; }
        restore_path "$LEGACY_PLIST" legacy-plist || { rollback_failed=1; rollback_ready=0; }
        restore_config || {
          rollback_failed=1
          rollback_ready=0
        }
        if [[ $rollback_ready -eq 1 && $SYSTEM_WAS_ACTIVE -eq 1 ]]; then
          launchctl bootstrap system "$SYSTEM_PLIST" >/dev/null 2>&1 || rollback_failed=1
        elif [[ $rollback_ready -eq 1 && $LEGACY_WAS_ACTIVE -eq 1 ]]; then
          launchctl bootstrap "gui/$INSTALL_UID" "$LEGACY_PLIST" >/dev/null 2>&1 || \
            rollback_failed=1
        fi
        if [[ $rollback_failed -ne 0 ]]; then
          printf 'BeeCodeAI install rollback did not fully restore the previous installation\n' >&2
        fi
      fi
      if [[ -n $STAGED_BINARY ]]; then
        rm -f "$STAGED_BINARY"
      fi
      rm -rf "$BACKUP_DIR"
      exit "$status"
    }
    trap rollback EXIT

    snapshot_path "$DESTINATION" canonical
    snapshot_path "$OWNER_FILE" owner
    snapshot_path "$SYSTEM_CLI" system-cli
    snapshot_path "$LEGACY_CLI" legacy-cli
    snapshot_path "$SYSTEM_PLIST" system-plist
    snapshot_path "$LEGACY_PLIST" legacy-plist
    snapshot_path "$CONFIG_PATH" config
    ROLLBACK_ARMED=1

    mkdir -p "$CANONICAL_DIR" "$(dirname -- "$SYSTEM_CLI")" "$(dirname -- "$LEGACY_CLI")"
    chmod 0755 "$CANONICAL_DIR"
    STAGED_BINARY=$(mktemp "$CANONICAL_DIR/.beecodeai.XXXXXX")
    install -o root -g wheel -m 0755 "$SOURCE_BINARY" "$STAGED_BINARY"
    codesign --force --sign - "$STAGED_BINARY"
    codesign --verify --verbose=2 "$STAGED_BINARY"
    mv -f "$STAGED_BINARY" "$DESTINATION"
    rm -f "$SYSTEM_CLI" "$LEGACY_CLI"
    ln -s "$DESTINATION" "$SYSTEM_CLI"
    ln -s "$SYSTEM_CLI" "$LEGACY_CLI"

    env BEECODEAI_ENV=v6 "$DESTINATION" daemon install "$@"
    COMMITTED=1
    ;;
  *) fail "unsupported operating system: $(uname -s)" ;;
esac
