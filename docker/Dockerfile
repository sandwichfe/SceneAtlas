# 场景绘卷 · 运行镜像
# 用 3.14 是因为 docs/python-version.md 的结论：低版本 TLS 栈握手云端 ComfyUI 会被 RST。

# 基础镜像：国内拉 docker hub 很慢，用 --build-arg 换成镜像站。
# 更好的做法是在 /etc/docker/daemon.json 配 registry-mirrors，对全部镜像生效（见部署说明），
# 那样这里保持默认就行。
ARG BASE_IMAGE=python:3.14-slim
FROM ${BASE_IMAGE}

# pip 源：构建期装依赖走国内镜像，避免卡在 pypi.org 上几十分钟
ARG PIP_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple
ENV PIP_INDEX_URL=${PIP_INDEX} \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1

# PYTHONUNBUFFERED：让 print 的 [comfy]/[worker] 日志立刻进 docker logs
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    TZ=Asia/Shanghai \
    PORT=8787

WORKDIR /app

# 先装依赖，改代码不用重装
COPY ../requirements.txt ./
RUN pip install -r requirements.txt

# 只拷运行需要的东西：前端整包在 web/，后端在 server/
# run.py / setup.bat / start.bat 是 Windows 本地启动用的，进镜像没用
COPY ../web ./web
COPY ../server ./server

# 兜底权限：COPY 复制进来的文件保留源文件权限，服务器上 umask 偏严（如 077）
# 或代码是 scp/tar 上传时会是 600/700，而下面切到了 uid 1000，
# 导入 server.main 就会 PermissionError: /app/server/__init__.py。
# a+rX = 所有文件可读，目录可进入，已有执行位的文件保留执行位；属主仍是 root，运行期不会改代码。
RUN chmod -R a+rX /app

# data 是唯一的状态目录（app.db、images、thumbs、refs、settings.json）
# 基础镜像里没有 Pillow 需要的系统库，Pillow 走 manylinux wheel，无需 apt
# 万一某个架构上没有 cp314 wheel 退化成源码编译，才需要解开下面这段：
# RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
#     && apt-get update && apt-get install -y --no-install-recommends \
#        gcc libjpeg62-turbo-dev zlib1g-dev \
#     && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /app/data \
    && useradd -m -u 1000 app \
    && chown -R app:app /app/data

USER app

VOLUME ["/app/data"]
EXPOSE 8787

# 不走 run.py：它会 reexec .venv、自动挑端口、开浏览器，容器里都不需要
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8787/api/settings',timeout=3)"

CMD ["python", "-m", "uvicorn", "server.main:app", \
     "--host", "0.0.0.0", "--port", "8787", \
     "--proxy-headers", "--forwarded-allow-ips", "*", \
     "--log-level", "info"]
