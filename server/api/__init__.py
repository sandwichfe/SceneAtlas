"""按域拆分的路由，main.py 只负责装配。

注意 include 顺序：先 include 的优先匹配。同一层级里如果有「静态路径」和
带 {xxx} 的路径（如 /api/books/lookup 与 /api/books/{bid}），静态路径必须在前，
否则会被当成路径参数吃掉。
"""
from . import ai, characters, images, library, settings

ROUTERS = (
    settings.router,
    library.router,
    characters.router,
    images.router,
    ai.router,
)
