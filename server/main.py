"""场景绘卷 · 本地后端（FastAPI）

职责：
  - SQLite 存章节 / 场景 / 角色 / 图片元数据
  - 图片落盘到 data/images，缩略图落 data/thumbs
  - 云端 LLM 抽角色、抽场景（密钥只在服务端）
  - ComfyUI 代理 + 串行任务队列，前端只轮询 job 状态

这里只做装配：建 app、挂启动钩子、挂各域路由、挂静态目录。
具体接口按域拆在 api/ 下；公共逻辑在 config（设置）/ progress（调用日志）/
textindex（出场检索）/ namescan（人物扫描）/ worker（出图流水线）。
"""
import asyncio
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from . import db
from .api import ROUTERS
from .worker import worker_loop

APP_ROOT = db.ROOT
# 前端静态站点单独放 web/，只挂这一个目录：data/（库、图、settings.json 里的密钥）
# 不再被当作静态资源对外，部署时也不用再在反代上特判拦 /data/
WEB_DIR = os.path.join(APP_ROOT, 'web')


@asynccontextmanager
async def lifespan(_app):
    """启动：建库并补齐老库的列，然后拉起串行出图 worker。

    换成 lifespan 是因为 on_event 在新版 FastAPI 里已被标为废弃。
    """
    db.init()
    # 上回进程非正常退出时留在 running 的任务，worker 已经没了：标成失败，
    # 否则前端的「出图中」永远挂着一条不会完成的任务
    stale = db.fail_stale_jobs()
    if stale:
        print('[worker] 清理上次未完成的任务 %d 个' % stale, flush=True)
    asyncio.create_task(worker_loop())
    yield


app = FastAPI(title='场景绘卷', lifespan=lifespan)

for _router in ROUTERS:
    app.include_router(_router)


# ---------------- 静态站点 ----------------

# 必须留在所有路由之后：这是 catch-all，先挂会把 /api/* 全吞掉
if os.path.isdir(os.path.join(WEB_DIR, 'assets')):
    app.mount('/', StaticFiles(directory=WEB_DIR, html=True), name='static')
