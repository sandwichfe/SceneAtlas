#!/usr/bin/env bash
# 场景绘卷 · Linux 构建/部署脚本
#
#   bash deploy.sh              构建并启动（最常用）
#   bash deploy.sh build        只构建镜像
#   bash deploy.sh up           只启动（用已有镜像）
#   bash deploy.sh restart      重启容器
#   bash deploy.sh logs         跟踪日志
#   bash deploy.sh status       查看状态 + 健康检查结果
#   bash deploy.sh shell        进容器
#   bash deploy.sh backup       备份数据卷到 ./backups/
#   bash deploy.sh down         停止并移除容器（数据卷保留）
#
# 可用环境变量覆盖：
#   BASE_IMAGE   基础镜像，国内慢就换镜像站
#   PIP_INDEX    构建期 pip 源
#   PORT         宿主机映射端口（默认 8787，需与 compose 一致或自行改 compose）
#   HEALTH_WAIT  等待 healthy 的秒数（默认 90）

set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

BASE_IMAGE="${BASE_IMAGE:-python:3.14-slim}"
PIP_INDEX="${PIP_INDEX:-https://pypi.tuna.tsinghua.edu.cn/simple}"
HEALTH_WAIT="${HEALTH_WAIT:-90}"
SERVICE=sceneatlas
CONTAINER=sceneatlas
VOLUME=sceneatlas-data

# -------- 基础检查 --------
need_docker() {
    command -v docker >/dev/null 2>&1 || { echo "✗ 没装 docker，先装：https://docs.docker.com/engine/install/"; exit 1; }
    if ! docker info >/dev/null 2>&1; then
        echo "✗ 连不上 docker 引擎，检查服务：sudo systemctl start docker"
        echo "  当前用户没有权限就执行：sudo usermod -aG docker \$USER && newgrp docker"
        exit 1
    fi
}

compose() {
    if docker compose version >/dev/null 2>&1; then
        docker compose "$@"
    elif command -v docker-compose >/dev/null 2>&1; then
        docker-compose "$@"
    else
        echo "✗ 缺 compose 插件：sudo apt install docker-compose-plugin"
        exit 1
    fi
}

arch_note() {
    case "$(uname -m)" in
        aarch64|arm64)
            echo "i 检测到 ARM64，Pillow/httpx 都有 aarch64 wheel，正常构建即可"
            echo "  若报缺 wheel 的编译错误，解开 Dockerfile 里注释的 apt 那段"
            ;;
    esac
}

# -------- 数据卷属主 --------
# 容器内跑 uid 1000；命名卷首启由镜像目录初始化，属主正确。
# 只有在 compose 里改成 ./data:/app/data 绑定挂载时才需要手工 chown。
check_bind_mount() {
    grep -qE '^\s*-\s*\./data:/app/data' docker-compose.yml 2>/dev/null || return 0
    [ -d data ] || return 0
    owner=$(stat -c '%u' data 2>/dev/null || echo 0)
    if [ "$owner" != "1000" ]; then
        echo "! ./data 属主是 uid $owner，容器内是 1000，保存设置/写图可能报 PermissionError"
        echo "  修：sudo chown -R 1000:1000 ./data"
    fi
}

# -------- 动作 --------
do_build() {
    need_docker
    arch_note
    echo "基础镜像  $BASE_IMAGE"
    echo "pip 源    $PIP_INDEX"
    echo "开始构建 ..."
    start=$(date +%s)
    BASE_IMAGE="$BASE_IMAGE" PIP_INDEX="$PIP_INDEX" compose build
    echo "构建完成，用时 $(( $(date +%s) - start ))s"
    docker image ls sceneatlas:latest --format '镜像大小  {{.Size}}' 2>/dev/null || true
}

wait_healthy() {
    echo "等待健康检查通过（最多 ${HEALTH_WAIT}s）..."
    for _ in $(seq "$HEALTH_WAIT"); do
        st=$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo missing)
        case "$st" in
            healthy)   echo "✓ 容器健康"; return 0;;
            unhealthy) echo "✗ 健康检查失败，看日志：bash deploy.sh logs"; return 1;;
            missing)   ;;   # 还没起来
        esac
        sleep 1
    done
    echo "! 超时仍未 healthy（可能只是慢），当前状态："
    docker ps -a --filter "name=$CONTAINER" --format 'table {{.Status}}\t{{.Ports}}'
    return 0
}

do_up() {
    need_docker
    check_bind_mount
    BASE_IMAGE="$BASE_IMAGE" PIP_INDEX="$PIP_INDEX" compose up -d
    wait_healthy
    ports=$(docker port "$CONTAINER" 2>/dev/null | head -1 || true)
    lan=$(hostname -I 2>/dev/null | awk '{print $1}')
    echo
    echo "──────────────────────────────────────────"
    echo " 场景绘卷已启动  ${ports:+($ports)}"
    echo " 本机    http://127.0.0.1:8787"
    [ -n "${lan:-}" ] && echo " 局域网  http://$lan:8787"
    echo " 首次使用请进设置页填 LLM apiKey 与 ComfyUI 地址"
    echo " 日志    bash deploy.sh logs"
    echo "──────────────────────────────────────────"
}

do_backup() {
    mkdir -p backups
    f="backups/sceneatlas-$(date +%Y%m%d-%H%M%S).tgz"
    need_docker
    # 先停再打，避免 SQLite 写到一半
    compose stop "$SERVICE" >/dev/null
    docker run --rm -v "$VOLUME":/data -v "$PWD/backups":/b alpine \
        tar czf "/b/$(basename "$f")" -C /data .
    compose start "$SERVICE" >/dev/null
    echo "✓ 已备份到 $f"
}

case "${1:-deploy}" in
    deploy)  do_build; do_up;;
    build)   do_build;;
    up)      do_up;;
    restart) need_docker; compose restart; wait_healthy;;
    logs)    need_docker; compose logs -f --tail 100 "$SERVICE";;
    status)  need_docker; compose ps
             docker inspect -f '健康状态  {{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || true;;
    shell)   need_docker; docker exec -it "$CONTAINER" bash;;
    backup)  do_backup;;
    down)    need_docker; compose down; echo "✓ 容器已移除，数据卷 $VOLUME 保留";;
    *)
        sed -n '3,20p' "$0" | sed 's/^# \{0,1\}//'
        exit 1;;
esac
