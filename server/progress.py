"""抽取 / 出图的实时进度日志。

前端在等接口返回的同时轮询 /api/extract/log/{key}，把这里攒下的行贴到「调用过程」面板。
抽取用章节 id 作 key，出图用 job id 作 key，互不影响。
"""
import time

EXTRACT_LOG = {}


def start_extract_log(cid, tag='AI'):
    """建一份日志：返回 (状态字典, note 函数)，note 记一行并同时打到控制台。"""
    st = {'running': True, 'lines': [], 't0': time.time()}
    EXTRACT_LOG[cid] = st
    # 出图按 job 建日志，数量会一直涨：超过 40 份就把已结束的老日志清掉
    if len(EXTRACT_LOG) > 40:
        for k in [k for k, v in EXTRACT_LOG.items() if not v['running']][:20]:
            EXTRACT_LOG.pop(k, None)

    def note(msg):
        st['lines'].append('%s · %s' % (time.strftime('%H:%M:%S'), msg))
        if len(st['lines']) > 600:
            del st['lines'][:300]
        print('[%s] %s' % (tag, msg), flush=True)  # 同时打到 run.py 那个控制台窗口

    return st, note
