#!/usr/bin/env bash
# BeecodeAI 参考备份脚本：一次 restic 快照覆盖 Server 数据库、附件、部署配置、
# Gitea（/data 与 PostgreSQL 库）和接入器状态，然后按保留策略清理，再同步到移动云盘。
#
# 这是运维工具，不是产品组件：不随安装器安装、不与 Server 通信。
# 用法：backup.sh [--config <env 文件>] [--init] [--restore-drill]
#   --config         默认 /etc/beecodeai/backup/backup.env
#   --init           初始化 restic 仓（首次执行一次）
#   --restore-drill  每周演练：整仓下载 + restic restore latest + 抽查
set -Eeuo pipefail

# systemd 系统服务不设 HOME，restic 找不到缓存目录会每次告警、prune 退化成无缓存；
# 以 root 运行，补回默认 HOME（缓存落在 /root/.cache/restic）。
export HOME="${HOME:-/root}"

CONFIG_FILE=/etc/beecodeai/backup/backup.env
INIT=0
MODE=backup

usage() {
	sed -n "2,9p" "$0" | sed "s/^# \{0,1\}//"
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--config) CONFIG_FILE="$2"; shift 2 ;;
		--init) INIT=1; shift ;;
		--restore-drill) MODE=drill; shift ;;
		-h|--help) usage; exit 0 ;;
		*) echo "未知参数: $1" >&2; exit 2 ;;
	esac
done

die() {
	FAIL_MESSAGE="错误: $*"
	echo "错误: $*" >&2
	exit 1
}

[[ -r "$CONFIG_FILE" ]] || die "读不到配置文件 $CONFIG_FILE"
# shellcheck disable=SC1090
source "$CONFIG_FILE"

: "${DEPLOYMENT:?配置缺少 DEPLOYMENT}"
: "${RESTIC_REPOSITORY:?配置缺少 RESTIC_REPOSITORY}"
: "${RESTIC_PASSWORD_FILE:?配置缺少 RESTIC_PASSWORD_FILE}"
: "${STATUS_DIR:?配置缺少 STATUS_DIR}"
: "${CLOUD139_ROOT:?配置缺少 CLOUD139_ROOT（云端 restic 仓根，例如 /beecodeai-backup/prod/restic）}"

CLOUD139_CMD="${CLOUD139_CMD:-cloud139}"
CLOUD139_CONFIG="${CLOUD139_CONFIG:-/etc/beecodeai/cloud139/cloud139rc.toml}"
PAGE_SIZE="${PAGE_SIZE:-100}"
DRILL_DIR="${DRILL_DIR:-/var/lib/beecodeai-backup/drill/${DEPLOYMENT}}"
LOCK_FILE="${LOCK_FILE:-/var/lock/beecodeai-backup-${DEPLOYMENT}.lock}"

# 备份模式才需要的配置；--restore-drill 只用到 restic 仓与云端根。
if [[ "$MODE" == backup ]]; then
	: "${DEPLOY_ROOT:?配置缺少 DEPLOY_ROOT}"
	: "${DATA_ROOT:?配置缺少 DATA_ROOT}"
	: "${SERVER_CONTAINER:?配置缺少 SERVER_CONTAINER}"
	: "${PG_CONTAINER:?配置缺少 PG_CONTAINER}"
	: "${PG_DATABASE:?配置缺少 PG_DATABASE}"
	: "${ATTACHMENTS_DIR:?配置缺少 ATTACHMENTS_DIR}"
fi

PG_USER="${PG_USER:-postgres}"
GITEA_CONTAINER="${GITEA_CONTAINER:-}"
GITEA_DATA_DIR="${GITEA_DATA_DIR:-}"
GITEA_DB_NAME="${GITEA_DB_NAME:-}"
GITEA_DB_USER="${GITEA_DB_USER:-}"
GITEA_HEALTH_URL="${GITEA_HEALTH_URL:-}"
KEEP_DAILY="${KEEP_DAILY:-7}"
KEEP_WEEKLY="${KEEP_WEEKLY:-4}"
# dump 的落点必须每次相同：restic 默认按 host+paths 找父快照、按 host+paths 分组做保留策略。
STAGE_DIR="${STAGE_DIR:-/var/lib/beecodeai-backup/stage/${DEPLOYMENT}}"

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PHASE=preflight
WORKDIR=""
GITEA_STOPPED=0
GITEA_MODE=none
SNAPSHOT_ID=""
SERVER_DB_BYTES=0
GITEA_DB_BYTES=0
ATTACHMENTS_BYTES=0
REPOSITORY_BYTES=0
REMOTE_RESULT=skipped
REMOTE_MESSAGE=""
REMOTE_TRANSFERRED=0
REMOTE_SKIPPED=0
REMOTE_SECONDS=0
REMOTE_OBJECTS=0
REMOTE_DELETED=0
VERIFY_HASH_MISSING=0
FAIL_MESSAGE=""
STATUS_WRITTEN=0

log() {
	printf "[%s] %s\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

restic_cmd() {
	restic --repo "$RESTIC_REPOSITORY" --password-file "$RESTIC_PASSWORD_FILE" "$@"
}

dir_bytes() {
	[[ -e "$1" ]] || { echo 0; return; }
	du -sb "$1" | cut -f1
}

gitea_db_type() {
	local ini="$GITEA_DATA_DIR/gitea/conf/app.ini"
	[[ -r "$ini" ]] || { echo ""; return; }
	sed -n "s/^DB_TYPE *= *//p" "$ini" | head -1 | tr -d "[:space:]"
}

wait_gitea() {
	local mode="${1:-hard}" i
	[[ -n "$GITEA_HEALTH_URL" ]] || return 0
	for i in $(seq 1 30); do
		if curl -fsS -o /dev/null "$GITEA_HEALTH_URL"; then
			log "Gitea 已恢复健康（${i}s）"
			return 0
		fi
		sleep 1
	done
	[[ "$mode" == soft ]] && { log "Gitea 30 秒内未恢复健康：$GITEA_HEALTH_URL"; return 1; }
	die "Gitea 30 秒内未恢复健康：$GITEA_HEALTH_URL"
}

# ---------- 云端（cloud139 / 移动云盘） ----------
# 所有调用都带 -c：root 的 HOME 是 /root，漏掉就会去找 /root/.config 下的配置。
cloud139_run() {
	if [[ -n "$CLOUD139_CONFIG" ]]; then
		"$CLOUD139_CMD" -c "$CLOUD139_CONFIG" "$@"
	else
		"$CLOUD139_CMD" "$@"
	fi
}

# 远端子项是否存在。**打印状态、永远返回 0**：trap ERR 对非零返回一律触发，
# 用 set +e 包住没用（ERR trap 不受 errexit 影响）。所以结果走 stdout：
#   yes / no / error
remote_child_state() {
	local parent="$1" name="$2" kind="$3" json p=1 total=0 seen=0
	while :; do
		json="$(mktemp)"
		if ! cloud139_run ls -p "$p" -s "$PAGE_SIZE" -o "$json" "$parent" >/dev/null 2>&1; then
			rm -f "$json"
			echo error
			return 0
		fi
		total="$(jq -r ".total // 0" "$json" 2>/dev/null || echo 0)"
		seen=$((seen + $(jq -r ".items | length" "$json" 2>/dev/null || echo 0)))
		if jq -e --arg n "$name" --arg k "$kind" ".items[] | select(.name == \$n and .type == \$k)" "$json" >/dev/null 2>&1; then
			rm -f "$json"
			echo yes
			return 0
		fi
		rm -f "$json"
		[[ "$seen" -lt "$total" ]] || { echo no; return 0; }
		p=$((p + 1))
	done
}

# 逐级创建远端目录；已存在就跳过。**禁止 -f**：cloud139 的 -f 会把已存在的目录改名新建。
ensure_remote_dir() {
	local target="${1#/}" cur="" part state
	local IFS=/
	for part in $target; do
		[[ -n "$part" ]] || continue
		cur="$cur/$part"
		state="$(remote_child_state "$(dirname "$cur")" "$part" folder)"
		case "$state" in
		yes) ;;
		no) log "创建远端目录 $cur"; cloud139_run mkdir "$cur" >/dev/null || die "创建远端目录失败：$cur" ;;
		*) die "列举远端目录失败：$(dirname "$cur")" ;;
		esac
	done
}

write_status() {
	local result="$1" phase="$2" message="${3:-}"
	mkdir -p "$STATUS_DIR"
	# 备份与演练分开记：写同一个文件时，周日的演练会盖掉当天备份的状态，
	# 演练失败还会被每日检查读成「备份失败」。
	local name=latest.json
	if [[ "$MODE" == drill ]]; then
		name=latest-drill.json
	fi
	local tmp="$STATUS_DIR/.${name}.$$"
	jq -n \
		--arg deployment "$DEPLOYMENT" \
		--arg runId "$RUN_ID" \
		--arg mode "$MODE" \
		--arg startedAt "$STARTED_AT" \
		--arg finishedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
		--arg result "$result" \
		--arg phase "$phase" \
		--arg message "$message" \
		--arg snapshotId "$SNAPSHOT_ID" \
		--arg giteaMode "$GITEA_MODE" \
		--arg remoteResult "$REMOTE_RESULT" \
		--arg remoteMessage "$REMOTE_MESSAGE" \
		--argjson remoteTransferred "$REMOTE_TRANSFERRED" \
		--argjson remoteSkipped "$REMOTE_SKIPPED" \
		--argjson remoteSeconds "$REMOTE_SECONDS" \
		--argjson remoteObjects "$REMOTE_OBJECTS" \
		--argjson remoteDeleted "$REMOTE_DELETED" \
		--argjson remoteHashMissing "$VERIFY_HASH_MISSING" \
		--argjson serverDbBytes "$SERVER_DB_BYTES" \
		--argjson giteaDbBytes "$GITEA_DB_BYTES" \
		--argjson attachmentsBytes "$ATTACHMENTS_BYTES" \
		--argjson repositoryBytes "$REPOSITORY_BYTES" \
		--argjson keepDaily "$KEEP_DAILY" \
		--argjson keepWeekly "$KEEP_WEEKLY" \
		'{
			deployment: $deployment,
			runId: $runId,
			mode: $mode,
			startedAt: $startedAt,
			finishedAt: $finishedAt,
			result: $result,
			phase: $phase,
			message: $message,
			snapshotId: $snapshotId,
			giteaMode: $giteaMode,
			serverDbBytes: $serverDbBytes,
			giteaDbBytes: $giteaDbBytes,
			attachmentsBytes: $attachmentsBytes,
			repositoryBytes: $repositoryBytes,
			keepDaily: $keepDaily,
			keepWeekly: $keepWeekly,
			remote: { target: "139", result: $remoteResult, message: $remoteMessage, objects: $remoteObjects, uploaded: $remoteTransferred, skipped: $remoteSkipped, deleted: $remoteDeleted, hashMissing: $remoteHashMissing, seconds: $remoteSeconds }
		}' >"$tmp"
	mv "$tmp" "$STATUS_DIR/$name"
	STATUS_WRITTEN=1
}

# 状态文件传到云端：同名 upload 会报 ForceRequired，--force 会改名留孤儿，所以先删再传。
# 首晚文件不存在时 rm 会报 FileNotFound，用 || true 吞掉；不能用 &&，否则首晚永远不传。
# 单文件 upload/rm 没有请求级重试（sync 的列目录、下载和上传路径才有），一次连接超时就会失败；
# 2026-11-30 就是这样静默丢了一天。这里自己重试，并把云端返回的真实错误写进 journal。
# 状态文件只是备份的对外副本：失败不改 result、不中断整轮，每日检查比对云端哈希时能发现落后。
upload_status_file() {
	[[ -n "$CLOUD139_ROOT" ]] || return 0
	local remote_dir remote_file attempt=0 rc err
	local -a backoff=(10 30)
	remote_dir="$(dirname "$CLOUD139_ROOT")"
	remote_file="$remote_dir/latest.json"
	# 目录列不出来时 ensure_remote_dir 自己 die（错误直接进 journal），不走下面的重试。
	ensure_remote_dir "$remote_dir" >/dev/null
	err="$(mktemp)"
	while (( attempt < 3 )); do
		attempt=$((attempt + 1))
		rc=0
		: >"$err"
		cloud139_run rm --yes "$remote_file" >/dev/null 2>>"$err" || true
		cloud139_run upload "$STATUS_DIR/latest.json" "$remote_dir" >/dev/null 2>>"$err" || rc=$?
		if (( rc == 0 )); then
			rm -f "$err"
			if (( attempt > 1 )); then
				log "状态文件上传成功（第 $attempt 次尝试）"
			fi
			return 0
		fi
		log "状态文件上传失败（第 $attempt/3 次，退出码 $rc）：$(head -c 400 "$err" | tr '\n' ' ')"
		if (( attempt <= ${#backoff[@]} )); then
			sleep "${backoff[attempt - 1]}"
		fi
	done
	log "状态文件上传放弃：云端 latest.json 没有更新，每日检查比对哈希时会报不一致"
	rm -f "$err"
	return 1
}

cleanup() {
	local code=$?
	trap - ERR
	set +e
	if [[ "$GITEA_STOPPED" == 1 && -n "$GITEA_CONTAINER" ]]; then
		log "恢复 Gitea 容器 $GITEA_CONTAINER"
		if docker start "$GITEA_CONTAINER" >/dev/null; then
			wait_gitea soft || true
		else
			log "Gitea 启动失败，需要人工检查"
		fi
		GITEA_STOPPED=0
	fi
	if [[ "$code" -ne 0 && "$STATUS_WRITTEN" == 0 ]]; then
		log "记录失败状态（阶段 $PHASE）"
		write_status failure "$PHASE" "${FAIL_MESSAGE:-退出码 $code，运行未完成}"
		# 演练状态只落本地：它的用途是给次日检查读，云端那份是备份状态。
		if [[ "$MODE" == backup ]]; then
			upload_status_file || true
		fi
	fi
	# 本轮 sync 日志保留到下一次运行前（run_backup 开始时整目录清理）；其余临时文件照旧删除。
	[[ -n "$WORKDIR" ]] && find "$WORKDIR" -mindepth 1 ! -name 'sync.json' ! -name 'sync.err' -delete 2>/dev/null
	exit "$code"
}

on_error() {
	local code=$1 line=$2 command=$3
	FAIL_MESSAGE="第 $line 行命令失败（退出码 $code）：$command"
	log "$FAIL_MESSAGE"
	exit "$code"
}

trap cleanup EXIT
# systemd 超时/停止先发 TERM：bash 默认按 0 退出，cleanup 会把“被杀”当成正常结束；
# 转成 143，让它写失败状态，否则演练卡死被杀时检查仍读到上一轮的 success。
trap 'exit 143' TERM
trap 'on_error "$?" "$LINENO" "$BASH_COMMAND"' ERR

preflight() {
	log "预检（部署 $DEPLOYMENT，模式 $MODE）"
	command -v restic >/dev/null || die "未安装 restic"
	command -v jq >/dev/null || die "未安装 jq"
	command -v "$CLOUD139_CMD" >/dev/null || die "未安装 $CLOUD139_CMD"
	[[ -r "$CLOUD139_CONFIG" ]] || die "读不到 cloud139 配置 $CLOUD139_CONFIG（普通用户读不了 0600 root 文件，需 root 运行）"
	[[ -r "$RESTIC_PASSWORD_FILE" ]] || die "读不到 restic 口令文件 $RESTIC_PASSWORD_FILE"
	if [[ "$MODE" != backup ]]; then return 0; fi
	command -v docker >/dev/null || die "未安装 docker"
	[[ -n "$(docker ps -q -f "name=^${PG_CONTAINER}$")" ]] || die "PostgreSQL 容器未运行：$PG_CONTAINER"
	[[ -n "$(docker ps -q -f "name=^${SERVER_CONTAINER}$")" ]] || die "Server 容器未运行：$SERVER_CONTAINER"
	[[ -d "$ATTACHMENTS_DIR" ]] || die "附件目录不存在：$ATTACHMENTS_DIR"
	[[ -f "$DEPLOY_ROOT/compose.yaml" ]] || die "找不到 $DEPLOY_ROOT/compose.yaml"

	if [[ -n "$GITEA_CONTAINER" ]]; then
		[[ -d "$GITEA_DATA_DIR" ]] || die "Gitea 数据目录不存在：$GITEA_DATA_DIR"
		local db_type
		db_type="$(gitea_db_type)"
		case "$db_type" in
		postgres)
			[[ -n "$GITEA_DB_NAME" && -n "$GITEA_DB_USER" ]] ||
				die "Gitea 已是 PostgreSQL（DB_TYPE=postgres），但 GITEA_DB_NAME/GITEA_DB_USER 为空；补上库名与角色，否则会漏掉 Gitea 库"
			GITEA_MODE=postgres
			;;
		sqlite3)
			[[ -z "$GITEA_DB_NAME" && -z "$GITEA_DB_USER" ]] ||
				die "Gitea 是 SQLite（DB_TYPE=sqlite3），但 GITEA_DB_NAME/GITEA_DB_USER 非空；清空它们，否则会 dump 一个不再使用的库"
			GITEA_MODE=sqlite
			;;
		"") die "Gitea 的 app.ini 里没有 DB_TYPE：$GITEA_DATA_DIR/gitea/conf/app.ini" ;;
		*) die "不认识的 Gitea DB_TYPE=$db_type" ;;
		esac
		if [[ -z "$(docker ps -q -f "name=^${GITEA_CONTAINER}$")" ]]; then
			log "Gitea 未运行，先启动"
			docker start "$GITEA_CONTAINER" >/dev/null
			wait_gitea
		fi
	fi

	if [[ "$INIT" == 1 ]]; then
		mkdir -p "$RESTIC_REPOSITORY"
		restic_cmd init
	elif ! restic_cmd cat config >/dev/null 2>&1; then
		die "restic 仓不可用：$RESTIC_REPOSITORY（首次使用加 --init）"
	fi
}

dump_database() {
	local database=$1 output=$2
	log "pg_dump $database → $output"
	docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc -d "$database" >"$output"
}

acquire_lock() {
	mkdir -p "$(dirname "$LOCK_FILE")"
	exec 9>"$LOCK_FILE"
	if ! flock -n 9; then
		log "另一个备份正在运行（$LOCK_FILE），本次跳过"
		exit 0
	fi
}

# ---------- 云端镜像：一条 cloud139 sync --verify 调用 ----------
# 列目录、差集、上传、size+contentHash 校验、内容寻址对象自愈都在命令内部；重试只覆盖可安全重放的步骤，
# 且按步骤分档：读请求/取分片地址/完成上传最多 4 次（2/4/8/16 秒），分片上传 1 次（间隔 2 秒、90 秒停滞不重试），
# 创建上传与改名回收不重试；
# 脚本只调用一次并解析 JSON。远端保持标准 restic 仓布局（可直接 restic -r）。
# 中断上传留下的 .cloud139-upload-* 临时副本由下一轮 --delete 回收；.cloud139-backup-* 旧内容备份保留。

# 云端镜像：让远端与本地一致（sync --delete --verify）。校验在命令内部完成：
# 扫描时已存在的对象用返回的 size+contentHash 比对；本轮上传的对象上传后当场复核；
# 任一校验失败则整轮失败，不进入删除阶段。
#
# 依赖：sync 必须放在 forget --prune 之后——prune 要读旧 pack 重新打包，
# 仓库不完整（例如 data 没挂上）时它会先失败，等于删除前的一道闸。
# 如果以后去掉 prune，必须另加「本地对象数相对上轮骤降就中止」的保护。
remote_sync() {
	local json="$WORKDIR/sync.json" err="$WORKDIR/sync.err" rc=0 started_at failures
	[[ -r "$RESTIC_REPOSITORY/config" ]] || die "本地仓 config 不可读，拒绝执行带删除的镜像：$RESTIC_REPOSITORY/config"
	started_at="$(date +%s)"
	PHASE=sync
	log "镜像到云端 $CLOUD139_ROOT（远端将与本地一致）"
	cloud139_run sync -r --verify --json --delete "$RESTIC_REPOSITORY" "cloud:$CLOUD139_ROOT" >"$json" 2>"$err" || rc=$?
	REMOTE_SECONDS=$(( $(date +%s) - started_at ))
	REMOTE_RESULT=success
	# 契约：--json 时 stdout 只有一份 JSON；旧版 CLI 会混入告警，退一步取最后一个顶格 { 起。
	if ! jq -e . >/dev/null 2>&1 <"$json"; then
		local ln="" payload=""
		ln="$(grep -n '^{' "$json" 2>/dev/null | tail -1 | cut -d: -f1)"
		[[ -n "$ln" ]] && payload="$(tail -n +"$ln" "$json")"
		if [[ -z "$payload" ]] || ! jq -e . >/dev/null 2>&1 <<<"$payload"; then
			REMOTE_RESULT=failure
			REMOTE_MESSAGE="sync 未输出可解析的 JSON（退出码 $rc）：$(head -c 200 "$json" 2>/dev/null | tr '\n' ' ') $(tail -c 200 "$err" 2>/dev/null | tr '\n' ' ')"
			die "$REMOTE_MESSAGE"
		fi
		printf '%s\n' "$payload" >"$json"
	fi
	REMOTE_OBJECTS="$(jq -r '.objects // 0' "$json")"
	REMOTE_TRANSFERRED="$(jq -r '.uploaded // 0' "$json")"
	REMOTE_SKIPPED="$(jq -r '.skipped // 0' "$json")"
	REMOTE_DELETED="$(jq -r '.deleted // 0' "$json")"
	VERIFY_HASH_MISSING="$(jq -r '.hashMissing // 0' "$json")"
	failures="$(jq -r '.failures | length' "$json")"
	if [[ "$failures" -gt 0 || "$rc" -ne 0 ]]; then
		REMOTE_RESULT=failure
		REMOTE_MESSAGE="$(jq -r '.failures[0].path + ": " + .failures[0].error' "$json" 2>/dev/null | head -1)"
		[[ -n "$REMOTE_MESSAGE" && "$REMOTE_MESSAGE" != null ]] || REMOTE_MESSAGE="sync 退出码 $rc"
	fi
	if [[ "$REMOTE_RESULT" == failure ]]; then
		if [[ "$rc" -eq 2 ]]; then
			die "云端镜像前置条件不满足（exit 2），需人工检查：$REMOTE_MESSAGE"
		fi
		die "云端镜像失败：$REMOTE_MESSAGE"
	fi
	log "云端镜像完成：$REMOTE_OBJECTS 个对象，新传 $REMOTE_TRANSFERRED 个，跳过 $REMOTE_SKIPPED 个，删除 $REMOTE_DELETED 个，缺哈希 $VERIFY_HASH_MISSING 个，耗时 ${REMOTE_SECONDS}s"
}

# 每周真实恢复演练：整仓下载（失败只整轮重试 1 次）→ restore latest → 抽查两个 dump。
# 能 restore latest 就说明仓完整可读，不再额外断言文件数；成功后删掉现场，失败保留供排查。

run_drill() {
	local repo="$DRILL_DIR/restic"
	local need avail try delay files dump gitea

	mkdir -p "$DRILL_DIR"
	rm -rf "$repo" "$DRILL_DIR/restore"
	# 日志每轮自包含：以前用 >>，多轮的行混在一起，分不清哪行属于哪次。
	: >"$DRILL_DIR/drill.log"

	PHASE=preflight
	# 现场 = 下载副本 + 恢复产物，各约一份仓大小；只按仓大小判断会在恢复阶段把盘写满。
	need="$(( $(dir_bytes "$RESTIC_REPOSITORY") * 2 ))"
	avail="$(df -B1 --output=avail "$DRILL_DIR" | tail -1 | tr -d ' ')"
	log "演练空间：需要约 $need 字节（下载副本与恢复产物各一份），可用 $avail 字节"
	(( avail > need )) || die "演练目录空间不足：需要 $need，可用 $avail"

	# 只在整轮失败时重试 1 次作兜底：断连重试应在 CLI 请求层做，整轮重跑会重列全部分片目录。
	PHASE=download
	log "整仓下载到 $repo"
	try=0
	while :; do
		if cloud139_run sync -r "cloud:$CLOUD139_ROOT" "$repo" 2>&1 | awk '{ print strftime("%H:%M:%S"), $0; fflush() }' >>"$DRILL_DIR/drill.log"; then
			break
		fi
		try=$((try + 1))
		(( try <= 1 )) || die "整仓下载失败（已重试 1 次），日志：$DRILL_DIR/drill.log"
		delay=30
		log "下载失败（第 $try 次），$delay 秒后重试"
		sleep "$delay"
	done

	# 能 restore latest 就说明仓完整可读，不再额外断言文件数。
	PHASE=restore
	SNAPSHOT_ID="$(restic --repo "$repo" --password-file "$RESTIC_PASSWORD_FILE" snapshots --json | jq -r 'max_by(.time).short_id // empty')"
	[[ -n "$SNAPSHOT_ID" ]] || die "下载的仓里没有快照"
	log "restic restore latest → $DRILL_DIR/restore"
	restic --repo "$repo" --password-file "$RESTIC_PASSWORD_FILE" restore latest --target "$DRILL_DIR/restore" >/dev/null

	dump="$(find "$DRILL_DIR/restore" -name "server-db.dump" -type f | head -1)"
	[[ -n "$dump" && -s "$dump" ]] || die "恢复后找不到 server-db.dump"
	SERVER_DB_BYTES="$(stat -c %s "$dump")"
	if [[ -n "$GITEA_DB_NAME" ]]; then
		gitea="$(find "$DRILL_DIR/restore" -name "gitea-db.dump" -type f | head -1)"
		[[ -n "$gitea" && -s "$gitea" ]] || die "恢复后找不到 gitea-db.dump"
		GITEA_DB_BYTES="$(stat -c %s "$gitea")"
	fi
	files="$(find "$DRILL_DIR/restore" -type f | wc -l)"
	REPOSITORY_BYTES="$(dir_bytes "$repo")"
	log "恢复出 $files 个文件，快照 $SNAPSHOT_ID"
}

main() {
	acquire_lock
	preflight

	case "$MODE" in
	drill)
		run_drill
		PHASE=finished
		write_status success finished ""
		# 成功后不留现场（下载副本与恢复产物各约 4GB）；失败保留供排查，下一轮开始会重建。
		rm -rf "$DRILL_DIR/restic" "$DRILL_DIR/restore" 2>/dev/null ||
			log "清理演练现场失败（下一轮开始会重建）：$DRILL_DIR"
		log "恢复演练完成：快照 $SNAPSHOT_ID"
		return 0
		;;
	esac

	# restic 进程被杀（超时、重启、人工中断）会留下锁，独占阶段（forget/prune）会一直失败；
	# unlock 只清本机已死进程的锁，活着的进程和别的机器持有的锁不动。
	restic_cmd unlock || log "清理 restic 死锁失败（继续；forget 若仍被锁挡住会记失败）"

	WORKDIR="$STAGE_DIR"
	mkdir -p "$WORKDIR"
	find "$WORKDIR" -mindepth 1 -delete
	umask 077

	PHASE=server-db
	dump_database "$PG_DATABASE" "$WORKDIR/server-db.dump"
	SERVER_DB_BYTES="$(stat -c %s "$WORKDIR/server-db.dump")"

	local restic_paths=(
		"$WORKDIR/server-db.dump"
		"$ATTACHMENTS_DIR"
		"$DEPLOY_ROOT/compose.yaml"
		"$DEPLOY_ROOT/config"
		"$DATA_ROOT"
	)

	if [[ -n "$GITEA_CONTAINER" ]]; then
		PHASE="gitea-dump"
		log "停止 Gitea（停机期间取一致快照）"
		docker stop -t 30 "$GITEA_CONTAINER" >/dev/null
		GITEA_STOPPED=1
		if [[ -n "$GITEA_DB_NAME" ]]; then
			dump_database "$GITEA_DB_NAME" "$WORKDIR/gitea-db.dump"
			GITEA_DB_BYTES="$(stat -c %s "$WORKDIR/gitea-db.dump")"
			restic_paths+=("$WORKDIR/gitea-db.dump")
		fi
		restic_paths+=("$GITEA_DATA_DIR")
	fi

	PHASE=snapshot
	ATTACHMENTS_BYTES="$(dir_bytes "$ATTACHMENTS_DIR")"
	log "restic 快照（附件 $ATTACHMENTS_BYTES 字节）"
	restic_cmd backup \
		--tag "$DEPLOYMENT" \
		--exclude "$DATA_ROOT/bin" \
		--exclude "$DATA_ROOT/tasks" \
		--exclude "$DATA_ROOT/session-stores" \
		--exclude "$DATA_ROOT/logs" \
		--exclude "$DATA_ROOT/.cache" \
		--exclude "$GITEA_DATA_DIR/gitea/log" \
		--exclude "$GITEA_DATA_DIR/gitea/tmp" \
		--exclude "$GITEA_DATA_DIR/gitea/indexers" \
		--exclude "$GITEA_DATA_DIR/gitea/queues" \
		--exclude "$GITEA_DATA_DIR/gitea/actions_log" \
		--exclude "$GITEA_DATA_DIR/gitea/repo-archive" \
		"${restic_paths[@]}"
	SNAPSHOT_ID="$(restic_cmd snapshots --json | jq -r "max_by(.time).short_id // empty")"
	[[ -n "$SNAPSHOT_ID" ]] || die "restic 没有返回快照 ID"

	if [[ "$GITEA_STOPPED" == 1 ]]; then
		PHASE="gitea-start"
		log "启动 Gitea 并等待健康检查"
		docker start "$GITEA_CONTAINER" >/dev/null
		GITEA_STOPPED=0
		wait_gitea
	fi

	PHASE=forget
	log "保留策略：日备 $KEEP_DAILY 份、周备 $KEEP_WEEKLY 份"
	restic_cmd forget --tag "$DEPLOYMENT" --group-by host,tags \
		--keep-daily "$KEEP_DAILY" --keep-weekly "$KEEP_WEEKLY" --prune
	REPOSITORY_BYTES="$(dir_bytes "$RESTIC_REPOSITORY")"

	PHASE=upload
	remote_sync

	PHASE=finished
	write_status success finished ""
	upload_status_file || true
	log "完成：快照 $SNAPSHOT_ID，仓 $REPOSITORY_BYTES 字节，远端 $REMOTE_OBJECTS 个对象（新传 $REMOTE_TRANSFERRED，删除 $REMOTE_DELETED）/ ${REMOTE_SECONDS}s"
}

main "$@"
