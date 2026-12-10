#!/usr/bin/env bash
# 构建镜像
set -e

cd "$(dirname "$0")"

docker build -t sceneatlas:latest .
