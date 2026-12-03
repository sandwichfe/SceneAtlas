# 运行环境：推荐 Python 3.14.10

## 结论

**本项目后端请使用 Python 3.14.10**（Windows 官方安装包，64 位）。

低于该版本的运行时附带的 TLS 栈偏旧，与本项目要连的 HTTPS 服务（云端 ComfyUI 反代等）握手时会直接被对端重置，表现为"网络不通"，实际是 SSL 层协商失败。升级解释器即可，**不需要改动 `server/` 里的任何代码，也不需要改 `requirements.txt`**。

## 典型症状

- 提交出图后任务立刻失败，报 `ConnectError` / `BrokenResourceError` / `ConnectionResetError`
- 同一地址在别人的机器、或别的客户端上正常，只有本机连不上
- TCP 端口是通的，一到 TLS 握手就被断开（`curl` 同样报 `(35) Recv failure`）
- 时好时坏，偶尔能通一次

## 先确认当前环境

```powershell
# 项目自带的虚拟环境（run.py 会自动切到它）
.\.venv\Scripts\python.exe -c "import sys, ssl; print(sys.version); print(ssl.OPENSSL_VERSION)"
```

判断标准：

- `sys.version` 应为 `3.14.10`
- `ssl.OPENSSL_VERSION` 应随 3.14.10 的官方构建一起升级

只要 `sys.version` 不是 3.14.10，就按下节升级。

## 升级步骤

> 下列操作会替换本机的 Python 运行时与 `.venv`；`data/` 里的作品、章节、图片都是独立目录，不受影响。

1. 从 python.org 下载 **Python 3.14.10** 的 Windows 64 位安装包，安装时勾选 `Add python.exe to PATH`。
2. 删除项目里旧的虚拟环境目录 `.venv`（它绑定旧解释器，不能复用）。
3. 重新创建虚拟环境并装依赖：

   ```powershell
   cd d:\SceneAtlas
   py -3.14 -m venv .venv
   .\.venv\Scripts\python.exe -m pip install -U pip
   .\.venv\Scripts\python.exe -m pip install -r requirements.txt
   ```

4. 用 `python run.py` 正常启动（它检测到 `.venv` 会自动切进去）。

## 升级后验证

```powershell
# 1) 版本
.\.venv\Scripts\python.exe -c "import sys, ssl; print(sys.version); print(ssl.OPENSSL_VERSION)"

# 2) TLS 握手（期望：打印协议版本与证书信息，而不是 ConnectionReset）
.\.venv\Scripts\python.exe -c "import ssl,socket; h='comfy.yun.yiruserene.top'; s=socket.create_connection((h,443),8); c=ssl.create_default_context(); ss=c.wrap_socket(s,server_hostname=h); print('TLS OK', ss.version()); ss.close()"
```

3) 回到应用里点「设置 → ComfyUI 出图 → 测试连接」，能返回模型列表即完成。

## 注意事项

- **PATH 顺序**：如果机器上同时装了多个 Python，`python --version` 要指向 3.14.10；`run.py` 优先使用项目内的 `.venv`，所以以 `.venv` 里的版本为准。
- **不要复用旧 `.venv`**：换解释器后必须重建，否则仍然跑在旧运行时上。
- **依赖无需改动**：`requirements.txt` 里的 fastapi / uvicorn / httpx / python-multipart / Pillow 均支持 3.14，`setup.bat` 按原样执行即可。
- 若 `pip install Pillow` 提示找不到匹配的 wheel，先确认用的是 3.14 的 64 位解释器（`python -c "import sys; print(sys.version, sys.maxsize > 2**32)"`）。
