#!/usr/bin/env bash
# 制作 BeeCodeAI 企业版交付 U 盘：一个盘三个分区
#   ① ISO 槽位：官方 Ubuntu Desktop ISO 原样 dd（不改官方镜像），预留固定大小
#   ② CIDATA · ISO9660 · 64 MiB：autoinstall 的 user-data / meta-data（ISO9660 不会被固件列为可启动项）
#   ③ beecodeai-backup · ext4 · 剩余空间：备份/数据卷，带哨兵、可选企业离线包
# 目标已经是本脚本做出来的标准盘时，只换 ISO + 用本仓库最新模板重写 CIDATA，保留 ③。
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEFAULT_CONFIG="$SCRIPT_DIR/autoinstall/user-data"
DEFAULT_META="$SCRIPT_DIR/autoinstall/meta-data"
DEFAULT_CIDATA_LABEL="CIDATA"
DEFAULT_BACKUP_LABEL="beecodeai-backup"
DEFAULT_PASSWORD="ubuntu"
DEFAULT_ISO_SLOT_GB=12
SENTINEL_NAME=".beecodeai-backup-volume"
# 分区 ② 固定 64 MiB（131072 个 512B 扇区）
CIDATA_SECTORS=$((64 * 1024 * 1024 / 512))
# 分区 ③ 至少留 1 GiB，否则视为空间不足
MIN_BACKUP_SECTORS=$((1024 * 1024 * 1024 / 512))

die() { printf '错误: %s\n' "$*" >&2; exit 1; }
info() { printf '[make-usb] %s\n' "$*" >&2; }
optvalue() { printf '%s' "$1" | cut -d= -f2-; }

usage() {
  cat <<'USAGE'
用法: make-usb.sh --iso <ISO> --device <设备> [选项]

必填:
  --iso <file>            官方 Ubuntu ISO 路径
  --device <path>         U 盘块设备（/dev/sdX、/dev/nvmeXnY 或 /dev/disk/by-id/...）

布局（固定参数可调）:
  --iso-slot <GB>         ① ISO 槽位大小，默认 12
  --label <name>          ② CIDATA 分区卷标，默认 CIDATA
  --backup-label <name>   ③ 备份/数据分区卷标，默认 beecodeai-backup

安全校验（建议都写，防止误写内置盘）:
  --expect-model <串>     设备型号必须包含该串
  --expect-serial <串>    设备序列号必须完全等于该串
  --expect-size <GB>      设备容量约等于该值（十进制 GB，±10%）

配置与数据:
  --config <file>         user-data 模板（默认 autoinstall/user-data）
  --meta <file>           meta-data（默认 autoinstall/meta-data）
  --password <明文>       登录口令，默认 ubuntu；替换模板里的哈希占位
  --password-hash <hash>  直接给 SHA-512 crypt 哈希，优先于 --password
  --package <目录>        企业离线包目录，拷到数据区 packages/<目录名>/
  --offline-packages <目录>  离线 apt 仓库的 .deb 目录，装到数据区 offline/apt/（装机时离线装 openssh）

运行控制:
  --wipe                  非标准盘或需要重做时，显式强制整盘重建（会清空）
  --list                  列出候选可移动 U 盘后退出
  --yes, -y               不交互确认
  --dry-run               只识别与校验，不写盘
  --force                 允许目标不像可移动 USB 盘（含 loop 测试）
  -h, --help              显示本帮助

说明:
  目标已是标准盘（含 CIDATA + beecodeai-backup 分区）时默认走「换 ISO」：
  只重写 ① 的 ISO、用本仓库最新模板重写 ②，保留 ③ 的备份/数据；
  --wipe 则整盘重做。新 ISO 超出 ① 槽位时直接报错，需加大 --iso-slot 并 --wipe。
USAGE
}

list_devices() {
  python3 <<'PY'
import json
import subprocess

out = subprocess.check_output(
    ["lsblk", "--json", "--bytes", "--nodeps", "--output", "PATH,TYPE,RM,TRAN,MODEL,SERIAL,SIZE"],
    text=True,
)
print("PATH            RM  TRAN  SIZE(GB)  MODEL / SERIAL")
for dev in json.loads(out).get("blockdevices", []):
    if dev.get("type") != "disk":
        continue
    if not dev.get("rm") and dev.get("tran") != "usb":
        continue
    size_gb = float(dev.get("size") or 0) / 1e9
    model = (dev.get("model") or "").strip()
    serial = (dev.get("serial") or "").strip()
    print("%-15s %3s  %-5s %7.1f  %s / %s" % (dev.get("path", ""), dev.get("rm", 0), dev.get("tran", "") or "-", size_gb, model, serial))
PY
}

ISO=""
DEVICE=""
CONFIG="$DEFAULT_CONFIG"
META="$DEFAULT_META"
CIDATA_LABEL="$DEFAULT_CIDATA_LABEL"
BACKUP_LABEL="$DEFAULT_BACKUP_LABEL"
ISO_SLOT_GB="$DEFAULT_ISO_SLOT_GB"
PACKAGE_DIR=""
OFFLINE_PACKAGES=""
PASSWORD="$DEFAULT_PASSWORD"
PASSWORD_GIVEN=0
PASSWORD_HASH=""
EXISTING_HASH=""
EXPECT_MODEL=""
EXPECT_SERIAL=""
EXPECT_SIZE=""
ASSUME_YES=0
DRY_RUN=0
FORCE=0
WIPE=0
LIST=0

while (($#)); do
  case "$1" in
    --iso) [[ $# -ge 2 ]] || die "--iso 缺少参数值"; ISO="$2"; shift 2 ;;
    --iso=*) ISO="$(optvalue "$1")"; shift ;;
    --device) [[ $# -ge 2 ]] || die "--device 缺少参数值"; DEVICE="$2"; shift 2 ;;
    --device=*) DEVICE="$(optvalue "$1")"; shift ;;
    --iso-slot) [[ $# -ge 2 ]] || die "--iso-slot 缺少参数值"; ISO_SLOT_GB="$2"; shift 2 ;;
    --iso-slot=*) ISO_SLOT_GB="$(optvalue "$1")"; shift ;;
    --label) [[ $# -ge 2 ]] || die "--label 缺少参数值"; CIDATA_LABEL="$2"; shift 2 ;;
    --label=*) CIDATA_LABEL="$(optvalue "$1")"; shift ;;
    --backup-label) [[ $# -ge 2 ]] || die "--backup-label 缺少参数值"; BACKUP_LABEL="$2"; shift 2 ;;
    --backup-label=*) BACKUP_LABEL="$(optvalue "$1")"; shift ;;
    --package) [[ $# -ge 2 ]] || die "--package 缺少参数值"; PACKAGE_DIR="$2"; shift 2 ;;
    --package=*) PACKAGE_DIR="$(optvalue "$1")"; shift ;;
    --offline-packages) [[ $# -ge 2 ]] || die "--offline-packages 缺少参数值"; OFFLINE_PACKAGES="$2"; shift 2 ;;
    --offline-packages=*) OFFLINE_PACKAGES="$(optvalue "$1")"; shift ;;
    --config) [[ $# -ge 2 ]] || die "--config 缺少参数值"; CONFIG="$2"; shift 2 ;;
    --config=*) CONFIG="$(optvalue "$1")"; shift ;;
    --meta) [[ $# -ge 2 ]] || die "--meta 缺少参数值"; META="$2"; shift 2 ;;
    --meta=*) META="$(optvalue "$1")"; shift ;;
    --password) [[ $# -ge 2 ]] || die "--password 缺少参数值"; PASSWORD="$2"; PASSWORD_GIVEN=1; shift 2 ;;
    --password=*) PASSWORD="$(optvalue "$1")"; PASSWORD_GIVEN=1; shift ;;
    --password-hash) [[ $# -ge 2 ]] || die "--password-hash 缺少参数值"; PASSWORD_HASH="$2"; shift 2 ;;
    --password-hash=*) PASSWORD_HASH="$(optvalue "$1")"; shift ;;
    --expect-model) [[ $# -ge 2 ]] || die "--expect-model 缺少参数值"; EXPECT_MODEL="$2"; shift 2 ;;
    --expect-model=*) EXPECT_MODEL="$(optvalue "$1")"; shift ;;
    --expect-serial) [[ $# -ge 2 ]] || die "--expect-serial 缺少参数值"; EXPECT_SERIAL="$2"; shift 2 ;;
    --expect-serial=*) EXPECT_SERIAL="$(optvalue "$1")"; shift ;;
    --expect-size) [[ $# -ge 2 ]] || die "--expect-size 缺少参数值"; EXPECT_SIZE="$2"; shift 2 ;;
    --expect-size=*) EXPECT_SIZE="$(optvalue "$1")"; shift ;;
    --wipe) WIPE=1; shift ;;
    --list) LIST=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数: $1（--help 查看用法）" ;;
  esac
done

if [[ "$LIST" == "1" ]]; then
  list_devices
  exit 0
fi

[[ -n "$ISO" ]] || die "--iso 必填"
[[ -f "$ISO" ]] || die "ISO 不存在: $ISO"
[[ -n "$DEVICE" ]] || die "--device 必填"
[[ -f "$CONFIG" ]] || die "user-data 模板不存在: $CONFIG"
[[ -f "$META" ]] || die "meta-data 不存在: $META"
if [[ -n "$PACKAGE_DIR" && ! -d "$PACKAGE_DIR" ]]; then
  die "--package 不是目录: $PACKAGE_DIR"
fi
[[ -n "$OFFLINE_PACKAGES" ]] || die "--offline-packages 必填：标准交付盘必须带离线 openssh 仓库，否则目标机装机会在 late-command 失败"
if [[ ! -d "$OFFLINE_PACKAGES" ]]; then
  die "--offline-packages 不是目录: $OFFLINE_PACKAGES"
fi
# 写盘前就校验至少一个 .deb，避免写完 ISO/② 后才在 copy_offline_repo 失败，把盘毁成半成品
if [[ -z "$(find "$OFFLINE_PACKAGES" -maxdepth 1 -name '*.deb' -print -quit)" ]]; then
  die "--offline-packages 目录里没有 .deb: $OFFLINE_PACKAGES"
fi
[[ "$ISO_SLOT_GB" =~ ^[0-9]+$ && "$ISO_SLOT_GB" -gt 0 ]] || die "--iso-slot 必须是正整数（GB）"
[[ "$(id -u)" -eq 0 ]] || die "需要 root（dd/sgdisk/mkfs/mount），请用 sudo 运行"
for cmd in lsblk sgdisk mkfs.ext4 dd partprobe blockdev udevadm openssl python3 genisoimage \
           mount umount mountpoint blkid numfmt awk stat sync cmp cut; do
  command -v "$cmd" >/dev/null 2>&1 || die "缺少命令: $cmd"
done
if [[ -n "$OFFLINE_PACKAGES" ]]; then
  for cmd in apt-ftparchive gzip; do
    command -v "$cmd" >/dev/null 2>&1 || die "缺少命令: $cmd（--offline-packages 需要）"
  done
fi

DEV="$(readlink -f "$DEVICE")"
[[ -b "$DEV" ]] || die "不是块设备: $DEVICE -> $DEV"

# 只读识别目标设备（不写任何数据）
IFS='|' read -r DEV_TYPE DEV_RM DEV_TRAN DEV_MODEL DEV_SERIAL DEV_BYTES < <(python3 - "$DEV" <<'PY'
import json
import subprocess
import sys

out = subprocess.check_output(
    ["lsblk", "--json", "--nodeps", "--bytes",
     "--output", "PATH,TYPE,RM,TRAN,MODEL,SERIAL,SIZE", sys.argv[1]],
    text=True,
)
node = json.loads(out)["blockdevices"][0]
print("|".join([
    node.get("type") or "",
    "1" if node.get("rm") else "0",
    node.get("tran") or "",
    (node.get("model") or "").strip(),
    (node.get("serial") or "").strip(),
    str(node.get("size") or 0),
]))
PY
)

[[ "$DEV_TYPE" == "disk" || "$FORCE" == "1" ]] || die "目标不是整盘: $DEV (type=$DEV_TYPE)"
[[ "$DEV_BYTES" =~ ^[0-9]+$ && "$DEV_BYTES" -gt 0 ]] || die "无法读取容量: $DEV"
MOUNTED="$(lsblk -n -o MOUNTPOINT "$DEV" | grep -v '^$' || true)"
[[ -z "$MOUNTED" ]] || die "目标或其分区已挂载，先卸载: $(printf '%s' "$MOUNTED" | tr '\n' ' ')"

if [[ "$DEV_RM" != "1" && "$DEV_TRAN" != "usb" && "$FORCE" != "1" ]]; then
  die "目标不像可移动 USB 盘（RM=$DEV_RM TRAN=$DEV_TRAN MODEL=$DEV_MODEL）。确认无误再加 --force"
fi
[[ -z "$EXPECT_MODEL" || "$DEV_MODEL" == *"$EXPECT_MODEL"* ]] || die "型号不匹配: 实际 '$DEV_MODEL' 不含 '$EXPECT_MODEL'"
[[ -z "$EXPECT_SERIAL" || "$DEV_SERIAL" == "$EXPECT_SERIAL" ]] || die "序列号不匹配: 实际 '$DEV_SERIAL' != '$EXPECT_SERIAL'"
if [[ -n "$EXPECT_SIZE" ]]; then
  python3 - "$DEV_BYTES" "$EXPECT_SIZE" <<'PY' || die "容量不匹配（--expect-size $EXPECT_SIZE GB）"
import sys

actual = int(sys.argv[1])
expected = float(sys.argv[2]) * 1_000_000_000
if abs(actual - expected) > max(0.10 * expected, 1_000_000_000):
    raise SystemExit("device=%d bytes expected~%.0f bytes" % (actual, expected))
PY
fi

SIZE_HUMAN="$(numfmt --to=iec "$DEV_BYTES" 2>/dev/null || printf '%s' "$DEV_BYTES")B"
info "目标: $DEV  model='$DEV_MODEL' serial='$DEV_SERIAL' size=$SIZE_HUMAN rm=$DEV_RM tran=$DEV_TRAN"

# 识别标准盘：按分区名（PARTNAME）找 CIDATA 与备份分区
find_partnum() { sgdisk -p "$DEV" 2>/dev/null | awk -v w="$1" '/^ +[0-9]+ /{ if ($NF==w) print $1 }'; }
part_field() { sgdisk -p "$DEV" 2>/dev/null | awk -v n="$1" -v f="$2" '/^ +[0-9]+ / && $1==n {print $f}'; }
last_usable() { sgdisk -p "$DEV" 2>/dev/null | awk -F'last usable sector is ' '/last usable sector/{print $2}' | awk '{print $1}'; }
iso_last_end() { sgdisk -p "$DEV" 2>/dev/null | awk '/^ +[0-9]+ /{ if ($3+0>m) m=$3+0 } END{print m}'; }
part_node() { lsblk -n -o PATH,PARTN "$DEV" | awk -v n="$1" '$NF==n {print $1}'; }

CID_NUM="$(find_partnum "$CIDATA_LABEL")"
BKP_NUM="$(find_partnum "$BACKUP_LABEL")"
STANDARD=0
if [[ -n "$CID_NUM" && -n "$BKP_NUM" ]]; then
  STANDARD=1
fi
CID_DISP="-"
if [[ -n "$CID_NUM" ]]; then CID_DISP="$CID_NUM"; fi
BKP_DISP="-"
if [[ -n "$BKP_NUM" ]]; then BKP_DISP="$BKP_NUM"; fi
info "识别结果: standard=$STANDARD cidata=$CID_DISP backup=$BKP_DISP wipe=$WIPE"

WORK="$(mktemp -d)"
MNT="$WORK/mnt"
mkdir -p "$MNT"
cleanup() {
  if mountpoint -q "$MNT"; then umount "$MNT" || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

render_config() {
  python3 - "$CONFIG" "$WORK/user-data" "$1" <<'PY'
import sys

template = open(sys.argv[1], encoding="utf-8").read()
if "__PASSWORD_HASH__" not in template:
    raise SystemExit("user-data 模板缺少 __PASSWORD_HASH__ 占位")
with open(sys.argv[2], "w", encoding="utf-8") as handle:
    handle.write(template.replace("__PASSWORD_HASH__", sys.argv[3]))
PY
  cp "$META" "$WORK/meta-data"
}

extract_hash() {
  local part="$1" hash=""
  mount -o ro "$part" "$MNT"
  hash="$(python3 - "$MNT/user-data" <<'PY'
import re
import sys

try:
    text = open(sys.argv[1], encoding="utf-8").read()
except OSError:
    print("")
    raise SystemExit
match = re.search(r'password:\s*"([^"]+)"', text)
print(match.group(1) if match else "")
PY
)"
  umount "$MNT"
  printf '%s' "$hash"
}

resolve_password_hash() {
  if [[ -n "$PASSWORD_HASH" ]]; then
    [[ "$PASSWORD_HASH" == \$6\$* ]] || die "--password-hash 必须是 SHA-512 crypt"
    return 0
  fi
  if [[ "$PASSWORD_GIVEN" == "1" ]]; then
    PASSWORD_HASH="$(openssl passwd -6 "$PASSWORD")"
    return 0
  fi
  if [[ -n "$EXISTING_HASH" ]]; then
    PASSWORD_HASH="$EXISTING_HASH"
    info "沿用盘上现有口令哈希"
    return 0
  fi
  info "未指定 --password，使用默认口令 '$DEFAULT_PASSWORD'；交付客户前请首登改密，或用 --password 指定每台不同口令"
  PASSWORD_HASH="$(openssl passwd -6 "$DEFAULT_PASSWORD")"
}

copy_package() {
  local target="$1"
  [[ -n "$PACKAGE_DIR" ]] || return 0
  local dest
  dest="$target/packages/$(basename "$PACKAGE_DIR")"
  mkdir -p "$dest"
  cp -a "$PACKAGE_DIR/." "$dest/"
  info "企业离线包 -> $dest"
}

build_cidata_iso() {
  local out="$1"
  local src="$WORK/cidata"
  rm -rf "$src"
  mkdir -p "$src"
  cp "$WORK/user-data" "$src/user-data"
  cp "$WORK/meta-data" "$src/meta-data"
  # 纯 ISO9660（不加 El Torito）；卷标供 cloud-init NoCloud 识别
  genisoimage -quiet -output "$out" -volid "$CIDATA_LABEL" -joliet -rock "$src"
}

copy_offline_repo() {
  local target="$1"
  [[ -n "$OFFLINE_PACKAGES" ]] || return 0
  local dest="$target/offline/apt"
  rm -rf "$dest"
  mkdir -p "$dest"
  local count=0 deb
  for deb in "$OFFLINE_PACKAGES"/*.deb; do
    [[ -e "$deb" ]] || continue
    cp -a "$deb" "$dest/"
    count=$((count + 1))
  done
  [[ "$count" -gt 0 ]] || die "--offline-packages 目录里没有 .deb: $OFFLINE_PACKAGES"
  ( cd "$dest" && apt-ftparchive packages . > Packages && gzip -9c Packages > Packages.gz )
  info "离线 apt 仓库 -> $dest（$count 个 deb）"
}

write_iso() {
  info "写入 ISO: $ISO -> $DEV"
  dd if="$ISO" of="$DEV" bs=4M conv=fsync status=progress
  sync
}

verify_result() {
  local cidpart="$1" bkppart="$2"
  blkid -s LABEL -o value "$cidpart" | grep -qx "$CIDATA_LABEL" || die "② 卷标不是 $CIDATA_LABEL"
  blkid -s LABEL -o value "$bkppart" | grep -qx "$BACKUP_LABEL" || die "③ 卷标不是 $BACKUP_LABEL"
  mount -o ro "$cidpart" "$MNT"
  cmp -s "$WORK/user-data" "$MNT/user-data" || { umount "$MNT"; die "user-data 回读不一致"; }
  cmp -s "$WORK/meta-data" "$MNT/meta-data" || { umount "$MNT"; die "meta-data 回读不一致"; }
  umount "$MNT"
  mount "$bkppart" "$MNT"
  [[ -f "$MNT/$SENTINEL_NAME" ]] || { umount "$MNT"; die "③ 缺少哨兵 $SENTINEL_NAME"; }
  if [[ -n "$OFFLINE_PACKAGES" ]]; then
    [[ -f "$MNT/offline/apt/Packages" && -f "$MNT/offline/apt/Packages.gz" ]] \
      || { umount "$MNT"; die "③ 缺少离线 apt 索引 offline/apt/Packages"; }
  fi
  umount "$MNT"
}

fresh_make() {
  local iso_bytes slot_bytes slot_sect cid_start cid_end bkp_start last iso_end
  local cidpart bkppart
  iso_bytes="$(stat -c%s "$ISO")"
  slot_sect=$((ISO_SLOT_GB * 1024 * 1024 * 1024 / 512))
  slot_sect=$(((slot_sect + 2047) / 2048 * 2048))
  slot_bytes=$((slot_sect * 512))
  [[ "$iso_bytes" -lt "$slot_bytes" ]] || die "ISO $iso_bytes 字节 >= 槽位 $slot_bytes 字节（--iso-slot $ISO_SLOT_GB GB），请加大槽位"

  write_iso
  info "重定位 GPT 备份表到磁盘末尾"
  sgdisk -e "$DEV" >/dev/null

  iso_end="$(iso_last_end)"
  [[ -n "$iso_end" ]] || die "无法读取 ISO 分区末尾"
  [[ "$iso_end" -lt "$slot_sect" ]] || die "ISO 分区末尾 $iso_end >= 槽位末尾 $slot_sect，请加大 --iso-slot"

  last="$(last_usable)"
  [[ -n "$last" ]] || die "无法读取磁盘末尾可用扇区"
  cid_start="$slot_sect"
  cid_end=$((cid_start + CIDATA_SECTORS - 1))
  bkp_start=$((cid_end + 1))
  [[ $((last - cid_end)) -ge "$MIN_BACKUP_SECTORS" ]] || die "槽位之后剩余空间不足（备份区 < 1GiB），请减小 --iso-slot 或换更大盘"

  info "创建分区② $CIDATA_LABEL ($cid_start-$cid_end) 与 ③ $BACKUP_LABEL ($bkp_start-$last)"
  sgdisk -n 0:"$cid_start":"$cid_end" -t 0:0700 -c 0:"$CIDATA_LABEL" "$DEV" >/dev/null
  sgdisk -n 0:"$bkp_start":"$last" -t 0:8300 -c 0:"$BACKUP_LABEL" "$DEV" >/dev/null
  partprobe "$DEV" 2>/dev/null || blockdev --rereadpt "$DEV" 2>/dev/null || true
  udevadm settle

  CID_NUM="$(find_partnum "$CIDATA_LABEL")"
  BKP_NUM="$(find_partnum "$BACKUP_LABEL")"
  [[ -n "$CID_NUM" && -n "$BKP_NUM" ]] || die "找不到新建分区"
  cidpart="$(part_node "$CID_NUM")"
  bkppart="$(part_node "$BKP_NUM")"
  [[ -b "$cidpart" && -b "$bkppart" ]] || die "新建分区节点缺失（cid=$cidpart bkp=$bkppart）"

  mkfs.ext4 -F -L "$BACKUP_LABEL" "$bkppart" >/dev/null

  resolve_password_hash
  render_config "$PASSWORD_HASH"

  build_cidata_iso "$WORK/cidata.iso"
  dd if="$WORK/cidata.iso" of="$cidpart" bs=1M conv=fsync status=none
  sync

  mount "$bkppart" "$MNT"
  touch "$MNT/$SENTINEL_NAME"
  copy_package "$MNT"
  copy_offline_repo "$MNT"
  sync
  umount "$MNT"

  verify_result "$cidpart" "$bkppart"
  info "完成: 标准 U 盘已写入 ISO + $CIDATA_LABEL + $BACKUP_LABEL"
  sgdisk -p "$DEV" | tail -8
}

update_iso() {
  local cid_start cid_end bkp_start bkp_end iso_bytes cid_guid bkp_guid new_cid_num new_bkp_num
  local cidpart bkppart
  cid_start="$(part_field "$CID_NUM" 2)"
  cid_end="$(part_field "$CID_NUM" 3)"
  bkp_start="$(part_field "$BKP_NUM" 2)"
  bkp_end="$(part_field "$BKP_NUM" 3)"
  [[ -n "$cid_start" && -n "$cid_end" && -n "$bkp_start" && -n "$bkp_end" ]] || die "无法读取现有分区偏移"
  info "标准盘更新: ② $CIDATA_LABEL ($cid_start-$cid_end) ③ $BACKUP_LABEL ($bkp_start-$bkp_end)"

  iso_bytes="$(stat -c%s "$ISO")"
  [[ "$iso_bytes" -lt $((cid_start * 512)) ]] || die "新 ISO $iso_bytes 字节 >= 槽位末尾 $((cid_start * 512)) 字节，请加大 --iso-slot 并用 --wipe 重做"

  cidpart="$(part_node "$CID_NUM")"
  [[ -b "$cidpart" ]] || die "找不到现有 $CIDATA_LABEL 分区"
  bkppart="$(part_node "$BKP_NUM")"
  [[ -b "$bkppart" ]] || die "找不到现有 $BACKUP_LABEL 分区"
  EXISTING_HASH="$(extract_hash "$cidpart")"
  cid_guid="$(blkid -s PARTUUID -o value "$cidpart" 2>/dev/null || true)"
  bkp_guid="$(blkid -s PARTUUID -o value "$bkppart" 2>/dev/null || true)"

  write_iso
  info "重定位 GPT 备份表到磁盘末尾"
  sgdisk -e "$DEV" >/dev/null
  # 按原偏移补回 ②③，不重建文件系统；PARTUUID 保持不变（供 by-partuuid 引用）
  sgdisk -n 0:"$cid_start":"$cid_end" -t 0:0700 -c 0:"$CIDATA_LABEL" "$DEV" >/dev/null
  new_cid_num="$(find_partnum "$CIDATA_LABEL")"
  if [[ -n "$new_cid_num" && -n "$cid_guid" ]]; then
    sgdisk -u "$new_cid_num:$cid_guid" "$DEV" >/dev/null
  fi
  sgdisk -n 0:"$bkp_start":"$bkp_end" -t 0:8300 -c 0:"$BACKUP_LABEL" "$DEV" >/dev/null
  new_bkp_num="$(find_partnum "$BACKUP_LABEL")"
  if [[ -n "$new_bkp_num" && -n "$bkp_guid" ]]; then
    sgdisk -u "$new_bkp_num:$bkp_guid" "$DEV" >/dev/null
  fi
  partprobe "$DEV" 2>/dev/null || blockdev --rereadpt "$DEV" 2>/dev/null || true
  udevadm settle

  CID_NUM="$new_cid_num"
  BKP_NUM="$new_bkp_num"
  cidpart="$(part_node "$CID_NUM")"
  bkppart="$(part_node "$BKP_NUM")"
  [[ -b "$cidpart" && -b "$bkppart" ]] || die "更新后分区节点缺失（cid=$cidpart bkp=$bkppart）"

  resolve_password_hash
  render_config "$PASSWORD_HASH"

  # ② 重建 ISO9660 镜像并整体覆盖（卷标 CIDATA 不变）
  build_cidata_iso "$WORK/cidata.iso"
  dd if="$WORK/cidata.iso" of="$cidpart" bs=1M conv=fsync status=none
  sync

  # ③ 只校验哨兵 + 可选拷包，不重新格式化
  mount "$bkppart" "$MNT"
  [[ -f "$MNT/$SENTINEL_NAME" ]] || { umount "$MNT"; die "备份分区缺少哨兵 $SENTINEL_NAME，拒绝沿用"; }
  copy_package "$MNT"
  copy_offline_repo "$MNT"
  sync
  umount "$MNT"

  verify_result "$cidpart" "$bkppart"
  info "完成: ISO 已替换、$CIDATA_LABEL 已用最新模板重写、$BACKUP_LABEL 保留"
  sgdisk -p "$DEV" | tail -8
}

if [[ "$DRY_RUN" == "1" ]]; then
  if [[ "$STANDARD" == "1" ]]; then
    info "DRY-RUN: 标准盘 -> 换 ISO（保留 ③），ISO=$ISO"
  else
    info "DRY-RUN: 非标准盘 -> 整盘重建（ISO 槽位 $ISO_SLOT_GB GB + $CIDATA_LABEL 64MiB + $BACKUP_LABEL），ISO=$ISO"
  fi
  info "DRY-RUN: 未写盘"
  exit 0
fi

if [[ "$STANDARD" == "1" && "$WIPE" == "0" ]]; then
  if [[ "$ASSUME_YES" != "1" ]]; then
    printf '检测到标准 BeeCodeAI U 盘：将替换 ISO 并用最新模板重写 %s，保留 %s。继续？[y/N] ' "$CIDATA_LABEL" "$BACKUP_LABEL" >&2
    read -r reply || reply=""
    case "$reply" in [Yy]*) : ;; *) die "已取消" ;; esac
  fi
  update_iso
else
  if [[ "$STANDARD" == "1" ]]; then
    info "标准盘 + --wipe：整盘重建（会清空 $BACKUP_LABEL 上的数据）"
  fi
  if [[ "$ASSUME_YES" != "1" ]]; then
    printf '将清空 %s（%s %s %s）并整盘重建。继续？[y/N] ' "$DEV" "$DEV_MODEL" "$DEV_SERIAL" "$SIZE_HUMAN" >&2
    read -r reply || reply=""
    case "$reply" in [Yy]*) : ;; *) die "已取消" ;; esac
  fi
  fresh_make
fi

info "下一步: 目标机 BIOS 选该 U 盘启动 -> 确认页点「安装」-> 装完重启 -> 有线 SSH 跑 provision.sh"
