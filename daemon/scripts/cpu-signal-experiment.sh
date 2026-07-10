#!/usr/bin/env bash
# =============================================================================
# CPU 信号实验验证脚本
#
# 用途：验证不同 CPU 负载类型下 cpu.stat 各指标的区分度，
#       重点验证 user_usec/usage_usec 比例能否区分"死循环"和"合法构建"。
#
# 用法：bash scripts/cpu-signal-experiment.sh
#
# 输出：./tmp/cpu-experiment/ 目录下的 raw data 和 summary report
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OUTPUT_DIR="$PROJECT_DIR/tmp/cpu-experiment"
CGROUP_STAT=""

# 采样间隔(秒)
INTERVAL=1
# 每轮运行时间(秒)
DURATION=15

# 颜色输出
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

mkdir -p "$OUTPUT_DIR"

# ─── 探测 cgroup 路径 ─────────────────────────────────────────────

detect_cgroup() {
    local cgroup_path
    cgroup_path=$(awk -F: '/^0::/ {print $2}' /proc/self/cgroup 2>/dev/null || echo "")
    if [ -z "$cgroup_path" ]; then
        # fallback: 第一条目
        cgroup_path=$(awk -F: '{print $3}' /proc/self/cgroup 2>/dev/null | head -1 || echo "")
    fi
    if [ -z "$cgroup_path" ]; then
        echo -e "${RED}ERROR: 无法检测 cgroup 路径${NC}"
        exit 1
    fi
    CGROUP_STAT="/sys/fs/cgroup${cgroup_path}/cpu.stat"
    if [ ! -f "$CGROUP_STAT" ]; then
        echo -e "${RED}ERROR: cpu.stat 不存在: $CGROUP_STAT${NC}"
        exit 1
    fi
    echo "cgroup path: ${cgroup_path}"
    echo "cpu.stat:    ${CGROUP_STAT}"
}

# ─── 读取 cpu.stat 字段 ───────────────────────────────────────────

read_cpu_stat() {
    local content
    content=$(cat "$CGROUP_STAT" 2>/dev/null || echo "")
    
    local usage_usec=0 user_usec=0 system_usec=0 nr_periods=0 nr_throttled=0 throttled_usec=0
    
    while IFS=' ' read -r key val; do
        case "$key" in
            usage_usec)     usage_usec=$val ;;
            user_usec)      user_usec=$val ;;
            system_usec)    system_usec=$val ;;
            nr_periods)     nr_periods=$val ;;
            nr_throttled)   nr_throttled=$val ;;
            throttled_usec) throttled_usec=$val ;;
        esac
    done <<< "$content"
    
    echo "$usage_usec $user_usec $system_usec $nr_periods $nr_throttled $throttled_usec"
}

# ─── 采样循环 ─────────────────────────────────────────────────────

sample_workload() {
    local name="$1"
    shift
    local cmd=("$@")
    local raw_file="$OUTPUT_DIR/${name}.csv"
    
    echo "--- 运行: $name ---"
    echo "timestamp,usage_usec,user_usec,system_usec,user_ratio,system_ratio,nr_periods,nr_throttled" > "$raw_file"
    
    # 启动负载
    "${cmd[@]}" &
    local pid=$!
    
    # 采样
    local prev_vals=""
    local start_ts
    start_ts=$(date +%s)
    local end_ts=$((start_ts + DURATION))
    
    while [ "$(date +%s)" -lt "$end_ts" ]; do
        local ts
        ts=$(date +%s.%N)
        local curr_vals
        curr_vals=$(read_cpu_stat)
        
        if [ -n "$prev_vals" ]; then
            read -r p_usage p_user p_system p_periods p_throttled _ <<< "$prev_vals"
            read -r c_usage c_user c_system c_periods c_throttled _ <<< "$curr_vals"
            
            local d_usage=$((c_usage - p_usage))
            local d_user=$((c_user - p_user))
            local d_system=$((c_system - p_system))
            local d_periods=$((c_periods - p_periods))
            local d_throttled=$((c_throttled - p_throttled))
            
            local user_ratio=0
            local system_ratio=0
            if [ "$d_usage" -gt 0 ]; then
                user_ratio=$(awk "BEGIN {printf \"%.4f\", $d_user / $d_usage}")
                system_ratio=$(awk "BEGIN {printf \"%.4f\", $d_system / $d_usage}")
            fi
            
            echo "$ts,$d_usage,$d_user,$d_system,$user_ratio,$system_ratio,$d_periods,$d_throttled" >> "$raw_file"
        fi
        prev_vals="$curr_vals"
        
        sleep "$INTERVAL"
    done
    
    # 结束负载
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    sleep 1
    
    echo "  采样点数: $(tail -n +2 "$raw_file" | wc -l)"
}

# ─── 计算统计 ─────────────────────────────────────────────────────

compute_stats() {
    local file="$1"
    local data
    data=$(tail -n +2 "$file")
    local count
    count=$(echo "$data" | wc -l)
    
    if [ "$count" -eq 0 ]; then
        echo "0,0,0,0,0"
        return
    fi
    
    # 计算 user_ratio 的均值 (第5列)
    local avg_user
    avg_user=$(echo "$data" | awk -F, '{sum+=$5; n++} END {printf "%.4f", sum/n}')
    # 计算 system_ratio 的均值 (第6列)
    local avg_system
    avg_system=$(echo "$data" | awk -F, '{sum+=$6; n++} END {printf "%.4f", sum/n}')
    # 计算 usage 的均值 (第2列, usec)
    local avg_usage
    avg_usage=$(echo "$data" | awk -F, '{sum+=$2; n++} END {printf "%.0f", sum/n}')
    # 计算 usage 的 stddev
    local stddev_usage
    stddev_usage=$(echo "$data" | awk -F, -v mean="$avg_usage" '{sum+=($2-mean)^2; n++} END {printf "%.0f", sqrt(sum/n)}')
    # 计算 user_ratio 的 stddev
    local stddev_user
    stddev_user=$(echo "$data" | awk -F, -v mean="$avg_user" '{sum+=($5-mean)^2; n++} END {printf "%.4f", sqrt(sum/n)}')
    
    echo "$count,$avg_user,$avg_system,$avg_usage,$stddev_user"
}

# ─── 生成报告 ─────────────────────────────────────────────────────

generate_report() {
    local report="$OUTPUT_DIR/report.md"

    # 表头
    echo "# CPU 信号实验报告" > "$report"
    echo "" >> "$report"
    echo "生成时间: $(date)" >> "$report"
    echo "" >> "$report"
    echo "## 实验环境" >> "$report"
    echo "" >> "$report"
    echo "- 机器: $(uname -a)" >> "$report"
    echo "- CPU 核数: $(nproc)" >> "$report"
    echo "- cgroup: $(awk -F: '/^0::/ {print \$2}' /proc/self/cgroup)" >> "$report"
    echo "- cpu.max: $(cat "${CGROUP_STAT%/*}/cpu.max" 2>/dev/null || echo 'N/A')" >> "$report"
    echo "" >> "$report"
    echo "## 结果汇总" >> "$report"
    echo "" >> "$report"
    echo "| 负载类型 | 采样点 | user/usec 均值 | system/usec 均值 | user/usec stddev | usage delta均值(us) |" >> "$report"
    echo "|----------|--------|----------------|------------------|------------------|---------------------|" >> "$report"
    
    local workloads=(
        "js-while-true"
        "js-while-stdout"
        "js-busy-loop"
        "node-multi-worker"
        "stress-cpu-1"
        "stress-cpu-4"
        "npm-build"
        "tar-gzip"
        "tar-pigz"
        "idle"
    )
    
    for name in "${workloads[@]}"; do
        local file="$OUTPUT_DIR/${name}.csv"
        if [ ! -f "$file" ]; then
            echo "| $name | (跳过) | — | — | — | — |" >> "$report"
            continue
        fi
        read -r count avg_user avg_system avg_usage stddev_user <<< "$(compute_stats "$file")"
        printf "| %-20s | %6s | %14s | %16s | %16s | %19s |\n" \
            "$name" "$count" "$avg_user" "$avg_system" "$stddev_user" "$avg_usage" >> "$report"
    done
    
    echo "" >> "$report"
    echo "## 结论" >> "$report"
    echo "" >> "$report"
    echo "- \`user/usec\` 比例 > 0.8 表示主要为用户态 CPU。" >> "$report"
    echo "- 如果构建/编译的 \`user/usec\` 与死循环接近（都 > 0.8），则 \`user/usec\`" >> "$report"
    echo "  不能作为区分\"Agent 自身死循环\"和\"合法子进程构建\"的信号。" >> "$report"
    echo "- 原始数据见 \`tmp/cpu-experiment/*.csv\`。" >> "$report"
    echo "" >> "$report"
    echo "报告: $report"
}

# ─── 工作负载定义 ─────────────────────────────────────────────────

# 1. 单线程纯计算死循环（无输出）
run_js_while_true() {
    node -e 'let x=0; const end=Date.now()+15000; while(Date.now()<end) { x=(x+Math.sqrt(x+1))%1000000; }' &
}

# 2. 单线程死循环 + 高频 stdout（模拟有输出死循环）
run_js_while_stdout() {
    node -e '
const end=Date.now()+15000;
let x=0;
while(Date.now()<end) {
    x=(x+Math.sqrt(x+1))%1000000;
    if(x%1000===0) process.stdout.write(".");
}
process.stdout.write("\n");
' &
}

# 3. JS 忙循环（模拟 Agent 密集计算）
run_js_busy_loop() {
    node -e '
const end=Date.now()+15000;
let data={};
let x=0;
while(Date.now()<end) {
    data[x]=Math.random().toString(36);
    x=(x+1)%10000;
    JSON.stringify(data);
}
' &
}

# 4. 多 worker CPU 密集（模拟并行计算）
run_node_multi_worker() {
    node -e '
const {Worker,isMainThread,parentPort,workerData}=require("worker_threads");
const N=4;
if(isMainThread) {
    const workers=[];
    for(let i=0;i<N;i++) workers.push(new Worker(__filename,{workerData:{}}));
    setTimeout(()=>{workers.forEach(w=>w.terminate());},15000);
} else {
    let x=0;
    const end=Date.now()+15000;
    while(Date.now()<end) { x=(x+Math.sqrt(x+1))%1000000; }
}
' &
}

# 5. single CPU stress
run_stress_cpu_1() {
    stress-ng --cpu 1 --timeout 15s --quiet &
}

# 6. multi CPU stress  
run_stress_cpu_4() {
    stress-ng --cpu 4 --timeout 15s --quiet &
}

# 7. npm build (如果有 package.json)
run_npm_build() {
    local build_dir="$PROJECT_DIR"
    if [ -f "$build_dir/package.json" ]; then
        (cd "$build_dir" && timeout 15s npm run build 2>/dev/null || true) &
    else
        echo "  (skip: no package.json)"
        return 1
    fi
}

# 8. tar + gzip 压缩
run_tar_gzip() {
    local src_dir="$PROJECT_DIR/src"
    if [ -d "$src_dir" ]; then
        tar czf /tmp/cpu-exp-test.tar.gz -C "$PROJECT_DIR" src/ 2>/dev/null &
    else
        # fallback: 创建随机数据压缩
        dd if=/dev/urandom of=/tmp/cpu-exp-test.dat bs=1M count=50 2>/dev/null
        gzip -c /tmp/cpu-exp-test.dat > /tmp/cpu-exp-test.dat.gz 2>/dev/null &
    fi
}

# 9. tar + pigz 并行压缩
run_tar_pigz() {
    local src_dir="$PROJECT_DIR/src"
    if [ -d "$src_dir" ] && command -v pigz &>/dev/null; then
        tar cf - -C "$PROJECT_DIR" src/ 2>/dev/null | pigz -c > /tmp/cpu-exp-test-pigz.tar.gz &
    else
        echo "  (skip: no pigz or no src)"
        return 1
    fi
}

# 10. 空闲基线
run_idle() {
    sleep 15 &
}

# ─── 主流程 ───────────────────────────────────────────────────────

main() {
    echo "============================================"
    echo " CPU 信号实验验证"
    echo "============================================"
    echo ""
    
    detect_cgroup
    
    echo ""
    echo "每轮运行 ${DURATION}s, 采样间隔 ${INTERVAL}s"
    echo "输出目录: $OUTPUT_DIR"
    echo ""
    
    # 清理旧数据
    rm -f "$OUTPUT_DIR"/*.csv
    
    echo "=== 第 1 轮: 空闲基线 ==="
    sample_workload "idle" run_idle
    
    echo ""
    echo "=== 第 2 轮: JS 纯计算死循环(无输出) ==="
    sample_workload "js-while-true" run_js_while_true
    
    echo ""
    echo "=== 第 3 轮: JS 死循环 + stdout ==="
    sample_workload "js-while-stdout" run_js_while_stdout
    
    echo ""
    echo "=== 第 4 轮: JS 忙循环(模拟 Agent 计算) ==="
    sample_workload "js-busy-loop" run_js_busy_loop
    
    echo ""
    echo "=== 第 5 轮: Node.js 多 worker ==="
    sample_workload "node-multi-worker" run_node_multi_worker
    
    echo ""
    echo "=== 第 6 轮: stress-ng 单核 ==="
    sample_workload "stress-cpu-1" run_stress_cpu_1
    
    echo ""
    echo "=== 第 7 轮: stress-ng 4 核 ==="
    sample_workload "stress-cpu-4" run_stress_cpu_4
    
    echo ""
    echo "=== 第 8 轮: npm build ==="
    if sample_workload "npm-build" run_npm_build; then
        echo "  完成"
    else
        echo "  跳过(无 package.json 或 build 脚本)"
    fi
    
    echo ""
    echo "=== 第 9 轮: tar + gzip 压缩 ==="
    sample_workload "tar-gzip" run_tar_gzip
    
    echo ""
    echo "=== 第 10 轮: tar + pigz 并行压缩 ==="
    if ! sample_workload "tar-pigz" run_tar_pigz; then
        echo "  跳过"
    fi
    
    echo ""
    echo "============================================"
    echo " 生成报告..."
    echo "============================================"
    generate_report
    
    # 清理临时文件
    rm -f /tmp/cpu-exp-test.tar.gz /tmp/cpu-exp-test.dat /tmp/cpu-exp-test.dat.gz /tmp/cpu-exp-test-pigz.tar.gz
    
    echo ""
    echo "完成! 报告: $OUTPUT_DIR/report.md"
    echo "原始数据: $OUTPUT_DIR/*.csv"
}

main "$@"
