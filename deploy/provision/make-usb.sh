#!/usr/bin/env bash
# 制作 BeeCodeAI 新机装机 U 盘：官方 Ubuntu ISO 原样写入 + 一个 CIDATA 配置分区。
# 不修改官方 ISO；配置分区里放 autoinstall 的 user-data / meta-data。
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_CONFIG="$SCRIPT_DIR/autoinstall/user-data"
DEFAULT_META="$SCRIPT_DIR/autoinstall/meta-data"
DEFAULT_LABEL="CIDATA"
DEFAULT_PASSWORD="ubuntu"

die() { printf '错误: %s\n' "$*" >&2; exit 1; }
info() { printf '[make-usb] %s\n' "$*" >&2; }

usage() {
  cat <<'USAGE'
用法: make-usb.sh --iso <ISO> --device <设备> [选项]

必填:
  --iso <file>            官方 Ubuntu ISO 路径
  --device <path>         U 盘块设备（/dev/sdX、/dev/nvmeXnY 或 /dev/disk/by-id/...）

安全校验（建议都写，防止误写内置盘）:
  --expect-model <串>     设备型号必须包含该串
  --expect-serial <串>    设备序列号必须完全等于该串
  --expect-size <GB>      设备容量约等于该值（十进制 GB，±10%）

其他:
  --config <file>         user-data 模板（默认 autoinstall/user-data）
  --meta <file>           meta-data（默认 autoinstall/meta-data）
  --label <name>          CIDATA 分区卷标（默认 CIDATA）
  --password <明文>       登录密码，默认 ubuntu；替换模板里的哈希占位
  --password-hash <hash>  直接给 SHA-512 crypt 哈希（$6$...），优先于 --password
  --list                  列出候选可移动 U 盘后退出
  --yes, -y               不交互确认
  --dry-run               只识别与校验，不写盘
  --force                 允许目标不像可移动 USB 盘（含 loop 测试）
  -h, --help              显示本帮助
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
LABEL="$DEFAULT_LABEL"
PASSWORD="$DEFAULT_PASSWORD"
PASSWORD_GIVEN=0
PASSWORD_HASH=""
EXPECT_MODEL=""
EXPECT_SERIAL=""
EXPECT_SIZE=""
ASSUME_YES=0
DRY_RUN=0
FORCE=0
LIST=0

while (($#)); do
  case "$1" in
    --iso) ISO="${2:-}"; shift 2 ;;
    --iso=*) ISO="${1#*=}"; shift ;;
    --device) DEVICE="${2:-}"; shift 2 ;;
    --device=*) DEVICE="${1#*=}"; shift ;;
    --config) CONFIG="${2:-}"; shift 2 ;;
    --config=*) CONFIG="${1#*=}"; shift ;;
    --meta) META="${2:-}"; shift 2 ;;
    --meta=*) META="${1#*=}"; shift ;;
    --label) LABEL="${2:-}"; shift 2 ;;
    --label=*) LABEL="${1#*=}"; shift ;;
    --password) PASSWORD="${2:-}"; PASSWORD_GIVEN=1; shift 2 ;;
    --password=*) PASSWORD="${1#*=}"; PASSWORD_GIVEN=1; shift ;;
    --password-hash) PASSWORD_HASH="${2:-}"; shift 2 ;;
    --password-hash=*) PASSWORD_HASH="${1#*=}"; shift ;;
    --expect-model) EXPECT_MODEL="${2:-}"; shift 2 ;;
    --expect-model=*) EXPECT_MODEL="${1#*=}"; shift ;;
    --expect-serial) EXPECT_SERIAL="${2:-}"; shift 2 ;;
    --expect-serial=*) EXPECT_SERIAL="${1#*=}"; shift ;;
    --expect-size) EXPECT_SIZE="${2:-}"; shift 2 ;;
    --expect-size=*) EXPECT_SIZE="${1#*=}"; shift ;;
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
[[ "$(id -u)" -eq 0 ]] || die "需要 root（dd/sgdisk/mkfs/mount），请用 sudo 运行"
for cmd in lsblk sgdisk mkfs.vfat dd partprobe blockdev udevadm openssl python3; do
  command -v "$cmd" >/dev/null 2>&1 || die "缺少命令: $cmd"
done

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

if [[ "$DRY_RUN" == "1" ]]; then
  info "DRY-RUN: 将把 $ISO 写入 $DEV，并创建卷标为 $LABEL 的 FAT32 分区"
  exit 0
fi

if [[ "$PASSWORD_GIVEN" == "0" && -z "$PASSWORD_HASH" ]]; then
  info "未指定 --password，使用默认口令 '$DEFAULT_PASSWORD'；交付客户前请首登改密，或用 --password 指定每台不同口令"
fi
if [[ -z "$PASSWORD_HASH" ]]; then
  PASSWORD_HASH="$(openssl passwd -6 "$PASSWORD")"
fi
[[ "$PASSWORD_HASH" == \$6\$* ]] || die "--password-hash 必须是 SHA-512 crypt（\$6\$...）"

if [[ "$ASSUME_YES" != "1" ]]; then
  printf '将清空 %s（%s %s %s）。继续？[y/N] ' "$DEV" "$DEV_MODEL" "$DEV_SERIAL" "$SIZE_HUMAN" >&2
  read -r reply || reply=""
  case "$reply" in [Yy]*) : ;; *) die "已取消" ;; esac
fi

WORK="$(mktemp -d)"
MNT="$WORK/mnt"
mkdir -p "$MNT"
cleanup() {
  if mountpoint -q "$MNT"; then umount "$MNT" || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

# 先在临时目录生成要写入的配置（替换口令哈希占位、校验模板）
python3 - "$CONFIG" "$WORK/user-data" "$PASSWORD_HASH" <<'PY'
import sys

template = open(sys.argv[1], encoding="utf-8").read()
if "__PASSWORD_HASH__" not in template:
    raise SystemExit("user-data 模板缺少 __PASSWORD_HASH__ 占位")
with open(sys.argv[2], "w", encoding="utf-8") as handle:
    handle.write(template.replace("__PASSWORD_HASH__", sys.argv[3]))
PY
cp "$META" "$WORK/meta-data"

info "写入官方 ISO: $ISO -> $DEV"
dd if="$ISO" of="$DEV" bs=4M conv=fsync status=progress
sync

info "重定位 GPT 备份表到磁盘末尾"
sgdisk -e "$DEV" >/dev/null

info "创建 $LABEL 分区"
sgdisk -n 0:0:0 "$DEV" >/dev/null
NEWNUM="$(sgdisk -p "$DEV" | awk '/^ +[0-9]+ /{n=$1} END{print n}')"
[[ -n "$NEWNUM" ]] || die "无法确定新建分区号"
sgdisk -t "$NEWNUM":0700 -c "$NEWNUM":"$LABEL" "$DEV" >/dev/null

partprobe "$DEV" 2>/dev/null || blockdev --rereadpt "$DEV" 2>/dev/null || true
udevadm settle

PART="$(lsblk -n -o PATH,PARTN "$DEV" | awk -v n="$NEWNUM" '$NF==n {print $1}')"
[[ -b "$PART" ]] || die "找不到新建分区（number=$NEWNUM）"
info "配置分区: $PART"
mkfs.vfat -F 32 -n "$LABEL" "$PART" >/dev/null

mount "$PART" "$MNT"
cp "$WORK/user-data" "$MNT/user-data"
cp "$WORK/meta-data" "$MNT/meta-data"
sync
umount "$MNT"

mount "$PART" "$MNT"
cmp -s "$WORK/user-data" "$MNT/user-data" || die "user-data 回读不一致"
cmp -s "$WORK/meta-data" "$MNT/meta-data" || die "meta-data 回读不一致"
umount "$MNT"
blkid -s LABEL -o value "$PART" | grep -qx "$LABEL" || die "分区卷标不是 $LABEL"

info "完成: $DEV 已写入 ISO + $LABEL 分区（配置回读校验通过）"
info "下一步: 目标机 BIOS 选该 U 盘启动 -> 确认页点「安装」-> 装完重启 -> 有线 SSH 跑 provision.sh"
