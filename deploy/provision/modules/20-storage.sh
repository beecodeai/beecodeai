#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=lib/common.sh
. "$PROVISION_SCRIPT_DIR/lib/common.sh"

# 随后会把 @home bind 到 /home；先把 cwd 移出 /home，避免 getcwd() 失败
cd /

is_true "$(cfg STORAGE_BTRFS_HOME)" || { log "storage.btrfs_home=false，跳过"; exit 0; }

HOME_FSTYPE="$(findmnt -no FSTYPE /home 2>/dev/null || true)"
HOME_SRC="$(findmnt -no SOURCE /home 2>/dev/null || true)"
HOME_FSROOT="$(findmnt -T /home -no FSROOT 2>/dev/null | tail -1 || true)"

if [[ "$HOME_FSTYPE" != "btrfs" ]]; then
  warn "/home 不是 btrfs（当前 ${HOME_FSTYPE:-未知}），跳过 BTRFS 配置"
  exit 0
fi

DEV="${HOME_SRC%%[*}"
BTR_UUID="$(sudo blkid -s UUID -o value "$DEV")"
[[ -n "$BTR_UUID" ]] || die "无法获取 $DEV 的 UUID"

subvol_exists() {
  sudo btrfs subvolume list "$1" 2>/dev/null | awk -v p="$2" '$NF==p {found=1} END{exit found?0:1}'
}

# 取挂在最上层的那个 /home（先顶层、后 @home bind），tail -1 拿 topmost
current_fsroot() {
  findmnt -T /home -no FSROOT 2>/dev/null | tail -1 || true
}

CONVERTED=0
case "$HOME_FSROOT" in /@home|@home) CONVERTED=1 ;; esac

TOP_MNT="$(mktemp -d)"
cleanup_top() {
  sudo umount "$TOP_MNT" 2>/dev/null || true
  rmdir "$TOP_MNT" 2>/dev/null || true
}
trap cleanup_top EXIT

sudo mount -o subvolid=5 "$DEV" "$TOP_MNT"

if subvol_exists "$TOP_MNT" "@home"; then
  log "@home 已存在"
else
  log "创建 @home 快照（源: BTRFS 顶层）"
  sudo_run btrfs subvolume snapshot "$TOP_MNT" "$TOP_MNT/@home"
fi

if subvol_exists "$TOP_MNT" "@snapshots"; then
  log "@snapshots 已存在"
else
  log "创建 @snapshots 子卷"
  sudo_run btrfs subvolume create "$TOP_MNT/@snapshots"
fi

ensure_subvol() {
  local target="$1" nocow="$2"
  if sudo btrfs subvolume show "$target" >/dev/null 2>&1; then
    log "子卷已存在: $target"
    return 0
  fi
  log "创建子卷: $target（nocow=$nocow）"
  if is_dry; then
    printf 'DRY-RUN(sudo): btrfs subvolume create %s\n' "$target" >&2
    return 0
  fi
  sudo mkdir -p "$(dirname "$target")"
  if [[ -e "$target" ]]; then sudo rm -rf "$target"; fi
  sudo btrfs subvolume create "$target"
  if [[ "$nocow" == "1" ]]; then sudo chattr +C "$target"; fi
  return 0
}

for rel in "ubuntu/.cache" "ubuntu/.local/share/pnpm" "ubuntu/.local/share/uv" "ubuntu/.android/avd"; do
  ensure_subvol "$TOP_MNT/@home/$rel" 0
done
for rel in "ubuntu/docker-data" "ubuntu/containerd-data" "ubuntu/libvirt-images" "ubuntu/multipass-images"; do
  ensure_subvol "$TOP_MNT/@home/$rel" 1
done

if ! grep -q "subvol=@home" /etc/fstab; then
  log "更新 /etc/fstab"
  if is_dry; then
    printf 'DRY-RUN: 更新 /etc/fstab（/home + /.snapshots）\n' >&2
  else
    sudo cp /etc/fstab "/etc/fstab.bak-$(date +%Y%m%d%H%M%S)"
    sudo sed -i '\#^[^#].*[[:space:]]/home[[:space:]]#d' /etc/fstab
    printf 'UUID=%s /home btrfs defaults,noatime,compress=zstd:1,discard=async,user_subvol_rm_allowed,subvol=@home 0 1\nUUID=%s /.snapshots btrfs defaults,nosuid,nodev,noexec,noatime,compress=zstd:1,discard=async,subvol=@snapshots 0 0\n' "$BTR_UUID" "$BTR_UUID" | sudo tee -a /etc/fstab >/dev/null
  fi
fi

SWITCHED=0
if [[ "$CONVERTED" == "1" ]]; then
  SWITCHED=1
  log "/home 已挂载在 @home"
else
  if is_dry; then
    printf 'DRY-RUN(sudo): mount --bind %s/@home /home\n' "$TOP_MNT" >&2
    SWITCHED=1
  else
    log "将 /home 切换为 @home（bind 挂载）"
    sudo mount --bind "$TOP_MNT/@home" /home
    fsroot_val="$(current_fsroot)"
    if [[ "$fsroot_val" == "/@home" || "$fsroot_val" == "@home" ]]; then
      SWITCHED=1
    else
      warn "bind 切换后 /home 子卷判定为 ${fsroot_val:-未知}"
    fi
  fi
fi

sudo_run mkdir -p /.snapshots
if ! findmnt -no TARGET /.snapshots >/dev/null 2>&1; then
  sudo_run mount /.snapshots
fi

if [[ "$SWITCHED" == "1" ]]; then
  if sudo test -d "$TOP_MNT/ubuntu"; then
    log "清理 BTRFS 顶层旧目录 ubuntu/"
    sudo_run rm -rf "$TOP_MNT/ubuntu"
  fi
else
  warn "未切换成功，保留顶层 ubuntu/ 不清理；请重启后重跑"
  exit 3
fi

if is_true "$(cfg STORAGE_BTRBK_DAILY)"; then
  apt_install btrbk
  write_root_file /etc/btrbk/btrbk.conf 0644 <<'BTRBK'
timestamp_format long
snapshot_dir /.snapshots
snapshot_create always
snapshot_preserve_min 2d

subvolume /home
  snapshot_name home
BTRBK
  sudo_run systemctl enable --now btrbk.timer
  if is_dry; then
    printf 'DRY-RUN(sudo): btrbk run\n' >&2
  else
    sudo btrbk run 2>&1 | tail -3 || warn "btrbk 首次运行失败（可稍后重试）"
  fi
fi

log "storage 完成"
