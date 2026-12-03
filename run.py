"""场景绘卷 · 启动入口

用法：
    python run.py            用默认端口 8787 启动
    python run.py 9000       指定端口
    python run.py --no-browser

会自动切换到项目自带的 .venv（若存在），避免装到全局 Python 里。
"""
import os
import socket
import subprocess
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))

DEPS = (
    ('fastapi', 'fastapi'),
    ('uvicorn', 'uvicorn'),
    ('httpx', 'httpx'),
    ('multipart', 'python-multipart'),
    ('PIL', 'Pillow'),
)


def venv_python():
    if os.name == 'nt':
        return os.path.join(ROOT, '.venv', 'Scripts', 'python.exe')
    return os.path.join(ROOT, '.venv', 'bin', 'python')


def reexec_in_venv():
    """项目里有 .venv 但当前解释器不是它时，切过去。"""
    vpy = venv_python()
    if not os.path.exists(vpy):
        return
    if os.path.normcase(os.path.abspath(sys.executable)) == os.path.normcase(os.path.abspath(vpy)):
        return
    sys.stdout.flush()
    sys.stderr.flush()
    try:
        code = subprocess.call(
            [vpy, os.path.abspath(__file__)] + sys.argv[1:],
            stdout=sys.stdout, stderr=sys.stderr,
        )
    except KeyboardInterrupt:
        code = 0
    raise SystemExit(code)


def check_deps():
    missing = []
    for mod, pkg in DEPS:
        try:
            __import__(mod)
        except ImportError:
            missing.append(pkg)
    if not missing:
        return
    print('缺少依赖：%s' % ', '.join(missing))
    print('当前解释器：%s' % sys.executable)
    print('')
    print('请先运行 setup.bat，或手动执行：')
    print('  "%s" -m pip install -r requirements.txt' % sys.executable)
    raise SystemExit(1)


def lan_ip():
    """取本机对外的局域网 IP，取不到返回 None。"""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            # 只用于让系统选出口网卡，不会真的发包
            s.connect(('8.8.8.8', 80))
            ip = s.getsockname()[0]
        return None if ip.startswith('127.') else ip
    except OSError:
        return None


def port_free(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.4)
        return s.connect_ex(('127.0.0.1', port)) != 0


def pick_port(preferred):
    if port_free(preferred):
        return preferred
    for p in range(preferred + 1, preferred + 21):
        if port_free(p):
            print('端口 %d 已被占用，改用 %d' % (preferred, p))
            return p
    print('端口 %d 附近都被占用，请手动指定：python run.py <端口>' % preferred)
    raise SystemExit(1)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    open_browser = '--no-browser' not in sys.argv

    try:
        port = int(args[0]) if args else 8787
    except ValueError:
        print('端口必须是数字，收到：%s' % args[0])
        raise SystemExit(1)

    reexec_in_venv()
    check_deps()

    import uvicorn

    os.chdir(ROOT)
    sys.path.insert(0, ROOT)
    port = pick_port(port)
    url = 'http://127.0.0.1:%d/' % port
    lan = lan_ip()

    in_venv = sys.prefix != sys.base_prefix
    print('场景绘卷')
    print('  地址    %s' % url)
    if lan:
        print('  局域网  http://%s:%d/' % (lan, port))
    print('  环境    %s' % ('venv · ' + sys.prefix if in_venv else '系统 Python（未使用 venv）'))
    print('  数据    %s' % os.path.join(ROOT, 'data'))
    print('保持此窗口开启，按 Ctrl+C 停止。')
    if lan:
        print('其他设备连不上时，请检查 Windows 防火墙是否放行（允许“专用网络”）。')
    print('')

    if open_browser:
        try:
            import webbrowser
            webbrowser.open(url)
        except Exception:
            pass

    # 0.0.0.0 允许局域网内其他设备访问
    uvicorn.run('server.main:app', host='0.0.0.0', port=port, log_level='warning')


if __name__ == '__main__':
    main()
