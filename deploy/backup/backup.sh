#!/usr/bin/env bash
# BeecodeAI 参考备份脚本：一次 restic 快照覆盖 Server 数据库、附件、部署配置、
# Gitea（/data 与 PostgreSQL 库）和守护进程状态，然后按保留策略清理、可选上传。
#
# 这是运维工具，不是产品组件：不随安装器安装、不与 Server 通信。
# 用法：backup.sh [--config <env 文件>] [--init]
#   --config  默认 /etc/beecodeai/backup/backup.env
#   --init    初始化 restic 仓（首次执行一次）
set -Eeuo pipefail

CONFIG_FILE=/etc/beecodeai/backup/backup.env
INIT=0

usage() {
	sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--config) CONFIG_FILE="$2"; shift 2 ;;
		--init) INIT=1; shift ;;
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
: "${DEPLOY_ROOT:?配置缺少 DEPLOY_ROOT}"
: "${DATA_ROOT:?配置缺少 DATA_ROOT}"
: "${SERVER_CONTAINER:?配置缺少 SERVER_CONTAINER}"
: "${PG_CONTAINER:?配置缺少 PG_CONTAINER}"
: "${PG_DATABASE:?配置缺少 PG_DATABASE}"
: "${ATTACHMENTS_DIR:?配置缺少 ATTACHMENTS_DIR}"
: "${RESTIC_REPOSITORY:?配置缺少 RESTIC_REPOSITORY}"
: "${RESTIC_PASSWORD_FILE:?配置缺少 RESTIC_PASSWORD_FILE}"
: "${STATUS_DIR:?配置缺少 STATUS_DIR}"

PG_USER="${PG_USER:-postgres}"
GITEA_CONTAINER="${GITEA_CONTAINER:-}"
GITEA_DATA_DIR="${GITEA_DATA_DIR:-}"
GITEA_DB_NAME="${GITEA_DB_NAME:-}"
GITEA_DB_USER="${GITEA_DB_USER:-}"
GITEA_HEALTH_URL="${GITEA_HEALTH_URL:-}"
KEEP_DAILY="${KEEP_DAILY:-7}"
KEEP_WEEKLY="${KEEP_WEEKLY:-4}"
UPLOAD_REPO_CMD="${UPLOAD_REPO_CMD:-}"
UPLOAD_STATUS_CMD="${UPLOAD_STATUS_CMD:-}"
LOCK_FILE="${LOCK_FILE:-/var/lock/beecodeai-backup-${DEPLOYMENT}.lock}"
# dump 的落点必须每次相同：restic 默认按 host+paths 找父快照、按 host+paths 分组做保留策略。
# 用 mktemp 的话每个快照路径都不同 —— 没有父快照（每次全量读），forget 也会把每个快照单独成组。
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
UPLOAD_RESULT=skipped
UPLOAD_MESSAGE=""
FAIL_MESSAGE=""
STATUS_WRITTEN=0

log() {
	printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

restic_cmd() {
	restic --repo "$RESTIC_REPOSITORY" --password-file "$RESTIC_PASSWORD_FILE" "$@"
}

# 目录字节数；路径不存在按 0 计，是否存在由 preflight 判断。
dir_bytes() {
	[[ -e "$1" ]] || { echo 0; return; }
	du -sb "$1" | cut -f1
}

gitea_db_type() {
	local ini="$GITEA_DATA_DIR/gitea/conf/app.ini"
	[[ -r "$ini" ]] || die "读不到 Gitea 配置 $ini"
	sed -n 's/^[[:space:]]*DB_TYPE[[:space:]]*=[[:space:]]*//p' "$ini" | head -1 | tr -d '[:space:]'
}

# $1=soft：等不到健康只记日志并返回 1（cleanup 用，不能中断失败状态写入）；
# 默认 fatal：等不到直接失败（正常路径用）。
wait_gitea() {
	local mode="${1:-fatal}"
	[[ -n "$GITEA_HEALTH_URL" ]] || return 0
	local i
	for i in $(seq 1 30); do
		if curl -fsS -o /dev/null --max-time 2 "$GITEA_HEALTH_URL"; then
			log "Gitea 健康检查通过（第 ${i} 秒）"
			return 0
		fi
		sleep 1
	done
	[[ "$mode" == soft ]] && { log "Gitea 30 秒内未恢复健康：$GITEA_HEALTH_URL"; return 1; }
	die "Gitea 30 秒内未恢复健康：$GITEA_HEALTH_URL"
}

write_status() {
	local result="$1" phase="$2" message="${3:-}" upload="${4:-$UPLOAD_RESULT}"
	local upload_message="${5:-$UPLOAD_MESSAGE}"
	mkdir -p "$STATUS_DIR"
	local tmp="$STATUS_DIR/.latest.json.$$"
	jq -n \
		--arg deployment "$DEPLOYMENT" \
		--arg runId "$RUN_ID" \
		--arg startedAt "$STARTED_AT" \
		--arg finishedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
		--arg result "$result" \
		--arg phase "$phase" \
		--arg message "$message" \
		--arg snapshotId "$SNAPSHOT_ID" \
		--arg giteaMode "$GITEA_MODE" \
		--arg upload "$upload" \
		--arg uploadMessage "$upload_message" \
		--argjson serverDbBytes "$SERVER_DB_BYTES" \
		--argjson giteaDbBytes "$GITEA_DB_BYTES" \
		--argjson attachmentsBytes "$ATTACHMENTS_BYTES" \
		--argjson repositoryBytes "$REPOSITORY_BYTES" \
		--argjson keepDaily "$KEEP_DAILY" \
		--argjson keepWeekly "$KEEP_WEEKLY" \
		'{
			deployment: $deployment,
			runId: $runId,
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
			upload: $upload,
			uploadMessage: $uploadMessage
		}' >"$tmp"
	mv "$tmp" "$STATUS_DIR/latest.json"
	STATUS_WRITTEN=1
}

upload_status_file() {
	[[ -n "$UPLOAD_STATUS_CMD" ]] || return 0
	BACKUP_DEPLOYMENT="$DEPLOYMENT" \
		BACKUP_STATUS_FILE="$STATUS_DIR/latest.json" \
		bash -c "$UPLOAD_STATUS_CMD"
}

cleanup() {
	local code=$?
	# cleanup 自己也可能失败（例如 Gitea 起不来）；先摘掉 ERR trap，
	# 否则 on_error 会直接退出，失败状态和状态上传都写不出去。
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
	# 失败状态在这里统一写：ERR trap 与 die 都只负责设置 FAIL_MESSAGE 后退出。
	if [[ "$code" -ne 0 && "$STATUS_WRITTEN" == 0 ]]; then
		log "记录失败状态（阶段 $PHASE）"
		write_status failure "$PHASE" "${FAIL_MESSAGE:-退出码 $code，运行未完成}"
		upload_status_file
	fi
	[[ -n "$WORKDIR" ]] && find "$WORKDIR" -mindepth 1 -delete 2>/dev/null
	exit "$code"
}

on_error() {
	local code=$1 line=$2 command=$3
	FAIL_MESSAGE="第 $line 行命令失败（退出码 $code）：$command"
	log "$FAIL_MESSAGE"
	exit "$code"
}

trap cleanup EXIT
trap 'on_error "$?" "$LINENO" "$BASH_COMMAND"' ERR

preflight() {
	log "预检（部署 $DEPLOYMENT）"
	command -v restic >/dev/null || die "未安装 restic"
	command -v docker >/dev/null || die "未安装 docker"
	command -v jq >/dev/null || die "未安装 jq"
	[[ -r "$RESTIC_PASSWORD_FILE" ]] || die "读不到 restic 口令文件 $RESTIC_PASSWORD_FILE"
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
		# 上一次运行被强杀时 Gitea 可能还停着：先拉起来。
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

# 同一部署只允许一个运行：并发的第二次会把第一次停掉的 Gitea 拉起来，
# 让第一次在 Gitea 写入时快照 /data。抢不到锁就跳过（不改 latest.json，保留上一次真实结果）。
acquire_lock() {
	mkdir -p "$(dirname "$LOCK_FILE")"
	exec 9>"$LOCK_FILE"
	if ! flock -n 9; then
		log "另一个备份正在运行（$LOCK_FILE），本次跳过"
		exit 0
	fi
}

main() {
	acquire_lock
	preflight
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
		PHASE=gitea-dump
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
		--exclude "$DATA_ROOT/logs" \
		--exclude "$GITEA_DATA_DIR/gitea/log" \
		--exclude "$GITEA_DATA_DIR/gitea/tmp" \
		--exclude "$GITEA_DATA_DIR/gitea/indexers" \
		--exclude "$GITEA_DATA_DIR/gitea/queues" \
		--exclude "$GITEA_DATA_DIR/gitea/actions_log" \
		--exclude "$GITEA_DATA_DIR/gitea/repo-archive" \
		"${restic_paths[@]}"
	SNAPSHOT_ID="$(restic_cmd snapshots --json | jq -r 'max_by(.time).short_id // empty')"
	[[ -n "$SNAPSHOT_ID" ]] || die "restic 没有返回快照 ID"

	if [[ "$GITEA_STOPPED" == 1 ]]; then
		PHASE=gitea-start
		log "启动 Gitea 并等待健康检查"
		docker start "$GITEA_CONTAINER" >/dev/null
		GITEA_STOPPED=0
		wait_gitea
	fi

	PHASE=forget
	log "保留策略：日备 $KEEP_DAILY 份、周备 $KEEP_WEEKLY 份"
	# 按 host+tags 分组：旧快照（历史上用随机 staging 路径拍的）和新快照才会落在同一组，
	# 否则每个快照路径不同就各自成组，--keep-daily/--keep-weekly 形同虚设。
	restic_cmd forget --tag "$DEPLOYMENT" --group-by host,tags \
		--keep-daily "$KEEP_DAILY" --keep-weekly "$KEEP_WEEKLY" --prune
	REPOSITORY_BYTES="$(dir_bytes "$RESTIC_REPOSITORY")"

	PHASE=upload
	if [[ -n "$UPLOAD_REPO_CMD" ]]; then
		log "上传 restic 仓"
		if BACKUP_DEPLOYMENT="$DEPLOYMENT" BACKUP_REPOSITORY="$RESTIC_REPOSITORY" \
			bash -c "$UPLOAD_REPO_CMD"; then
			UPLOAD_RESULT=success
		else
			UPLOAD_RESULT=failed
			UPLOAD_MESSAGE="上传 restic 仓失败"
		fi
	fi

	PHASE=finished
	write_status success finished ""
	upload_status_file || true
	log "完成：快照 $SNAPSHOT_ID，仓 $REPOSITORY_BYTES 字节，上传 $UPLOAD_RESULT"
	[[ "$UPLOAD_RESULT" != failed ]]
}

main "$@"
