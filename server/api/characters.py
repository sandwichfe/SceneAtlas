"""角色：卡片增删改、参考图、出场索引（本地检索）、外观补写、全书人物扫描。

出场检索与扫描的算法在 textindex / namescan 里，这里只负责路由与进度日志。
"""
import asyncio
import os

from fastapi import APIRouter, HTTPException, UploadFile, File, Request
from fastapi.responses import FileResponse

from .. import db, llm
from ..config import load_settings
from ..namescan import (SCAN_BATCH_SEGMENTS, SCAN_CONFIRM_BATCH, SCAN_SAMPLE_CHARS,
                        count_names_in_book, guess_names, scan_samples)
from ..progress import start_extract_log
from ..textindex import OCC_PAGE_SIZE, char_names, occurrences
from ..worker import save_ref

router = APIRouter()


# ---------------- 角色卡 ----------------

@router.get('/api/characters')
def characters():
    return db.list_characters()


@router.post('/api/characters/bulk')
async def characters_bulk(req: Request):
    items = await req.json()
    return db.replace_characters(items)


@router.put('/api/characters/{cid}')
async def character_put(cid: str, req: Request):
    body = await req.json()
    body['id'] = cid
    return db.put_character(body)


@router.delete('/api/characters/{cid}')
def character_del(cid: str):
    db.delete_character(cid)
    return {'ok': True}


# ---------------- 出场索引 ----------------
# 「补齐外观」的选段来源：纯本地检索全书正文，不调模型。

@router.get('/api/characters/occurrences')
def character_occurrences():
    """一次扫完全书，返回每个角色的出场次数、涉及章节和若干原文片段。"""
    chs = db.list_chapters()
    stats = {}
    for c in db.list_characters():
        count, chapters, hits, _total = occurrences(chs, char_names(c))
        stats[c['id']] = {'id': c['id'], 'name': c['name'], 'aliases': c.get('aliases') or [],
                          'count': count, 'chapters': chapters, 'hits': hits}
    # 出场多的排前面，前端直接按这个顺序显示
    return {'items': sorted(stats.values(), key=lambda x: -x['count']), 'chapters': len(chs)}


@router.get('/api/characters/occurrences/preview')
def character_occurrences_preview(name: str = '', offset: int = 0, limit: int = OCC_PAGE_SIZE):
    """建卡前的出场预览：只按名字在全书里检索，不落库、不建卡。
    前端点候选名时先看这个，确认之后才真正建卡。片段按页给。"""
    name = (name or '').strip()
    if len(name) < 2:
        raise HTTPException(400, '名字太短，先在正文里确认一下')
    offset = max(0, offset)
    limit = max(1, min(limit, 50))
    count, chapters, hits, total = occurrences(db.list_chapters(), [name], offset, limit)
    return {'id': '', 'name': name, 'aliases': [], 'count': count, 'chapters': chapters,
            'hits': hits, 'total': total, 'offset': offset, 'limit': limit}


@router.get('/api/characters/{cid}/occurrences')
def character_occurrence_page(cid: str, offset: int = 0, limit: int = OCC_PAGE_SIZE):
    """单个角色的全部出场片段，按页取：弹窗里可以一页页翻完，不再只给前 12 处。"""
    c = db.get_character_row(cid)
    if not c:
        raise HTTPException(404, 'character not found')
    ch = db.char_out(c)
    offset = max(0, offset)
    limit = max(1, min(limit, 50))
    count, chapters, hits, total = occurrences(db.list_chapters(), char_names(ch), offset, limit)
    return {'id': cid, 'name': ch['name'], 'aliases': ch['aliases'], 'count': count,
            'chapters': chapters, 'hits': hits, 'total': total, 'offset': offset, 'limit': limit}


@router.post('/api/characters/{cid}/describe')
async def character_describe(cid: str, req: Request):
    """按选中的原文片段归纳外观。只返回结果不落库：
    写哪些字段由前端决定，默认只补空字段，不覆盖已经定稿的外观串。"""
    row = db.get_character_row(cid)
    if not row:
        raise HTTPException(404, 'character not found')
    body = await req.json()
    texts = [t.strip() for t in (body.get('texts') or []) if (t or '').strip()]
    if not texts:
        raise HTTPException(400, '先选一段原文')
    try:
        return await llm.describe_character(load_settings()['llm'], row['name'], texts)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, str(e))


# ---------------- 全书人物扫描 ----------------

@router.post('/api/characters/scan')
async def characters_scan(req: Request):
    """抽样若干章节让模型只输出人名，再到全书正文里做字面计数。
    段数按章节数自动定（每 50 章一个采样点，12~80 段），分批发避免上下文超限。
    名字发现是抽样的，出现次数是全书精确的（本地检索）。"""
    body = await req.json()
    # 整本正文读出来、以及后面两轮全书字面扫描都很吃 CPU，
    # 丢到线程里跑，免得把事件循环卡住（出图 worker 的轮询也在这条 loop 上）。
    chs = await asyncio.to_thread(db.list_chapters)
    if not chs:
        raise HTTPException(400, '还没有导入正文')
    samples = scan_samples(chs, body.get('chapters') or None)
    if not samples:
        raise HTTPException(400, '没有取到正文样本')

    cfg = load_settings()['llm']
    st, note = start_extract_log('__scan__')
    # 全程包在 try/finally 里：中途任何一步抛异常，日志也得收尾，
    # 否则前端会一直显示「运行中」。
    try:
        note('全书 %d 章 → 抽 %d 段，每段取开头 %d 字' % (len(chs), len(samples), SCAN_SAMPLE_CHARS))

        # 分批喂模型：一次塞太多段会撑爆上下文，也看不出进度。
        # 单批失败（模型复读把输出额度耗尽）只跳过这一批，前面攒到的名字照样用。
        names, seen = [], set()
        batches = (len(samples) + SCAN_BATCH_SEGMENTS - 1) // SCAN_BATCH_SEGMENTS
        step = -(-len(samples) // batches)   # 段数均摊到各批，避免最后一批只剩孤零零一段

        async def scan_part(part):
            try:
                return await llm.scan_names(cfg, part)
            except Exception as e:
                note('  这批失败：%s' % e)
            if len(part) == 1:
                note('  跳过 %s' % (part[0].get('title') or ''))
                return []
            # 整批跑飞时改成逐段重试：输入越短，思考越短，通常能救回来
            note('  改成逐段重试')
            out = []
            for one in part:
                title = one.get('title') or ''
                try:
                    got = await llm.scan_names(cfg, [one])
                    out += got
                    note('  %s · %d 个名字' % (title, len(got)))
                except Exception as e:
                    note('  跳过 %s：%s' % (title, e))
            return out

        for i in range(batches):
            part = samples[i * step:(i + 1) * step]
            note('第 %d/%d 批 · %s' % (i + 1, batches, '、'.join(s['title'] for s in part)))
            for n in await scan_part(part):
                if n not in seen:
                    seen.add(n)
                    names.append(n)
            note('累计 %d 个候选名字' % len(names))
        if not names:
            note('抽样没拿到名字，继续走台词召回')

        # 启发式召回：把抽样没碰到、但有台词的角色补进来
        note('启发式召回：扫全书「名字 + 说话动词」…')
        guessed = await asyncio.to_thread(guess_names, chs)
        fresh = [n for n, _ in guessed if n not in seen]
        note('抓到 %d 个高频候选，其中 %d 个是新的' % (len(guessed), len(fresh)))
        if fresh:
            # 候选可能几百个，一次全塞进去模型容易在思考阶段就耗尽额度，按小批切
            parts = [fresh[i:i + SCAN_CONFIRM_BATCH]
                     for i in range(0, len(fresh), SCAN_CONFIRM_BATCH)]
            note('让模型确认这 %d 个候选（分 %d 批）…' % (len(fresh), len(parts)))
            for i, part in enumerate(parts):
                try:
                    got = await llm.confirm_names(cfg, part)
                except Exception as e:
                    # 这一批确认不出来就先不塞，免得噪声污染排名
                    note('  第 %d/%d 批确认失败，跳过：%s' % (i + 1, len(parts), e))
                    continue
                for n in got:
                    if n not in seen:
                        seen.add(n)
                        names.append(n)
                note('  第 %d/%d 批完成，累计 %d 个候选名字' % (i + 1, len(parts), len(names)))

        if not names:
            raise HTTPException(400, '没扫到任何人物：AI 接口可能不可用，看「调用过程」里的报错')

        note('开始全书计数：%d 个名字 × %d 章' % (len(names), len(chs)))
        items = await asyncio.to_thread(count_names_in_book, names, chs)
        note('完成：%d 个名字在正文里出现过' % len(items))
        # 落库：扫描要花钱，结果按作品留一份，重扫直接覆盖
        return db.save_char_scan(items, [s['title'] for s in samples], len(samples), len(guessed))
    finally:
        st['running'] = False


@router.get('/api/characters/scan')
def characters_scan_saved():
    """当前作品上一次的扫描结果：刷新/切书回来直接显示，重扫会覆盖它。"""
    return db.get_char_scan()


# ---------------- 参考图 ----------------

@router.post('/api/characters/{cid}/ref')
async def character_ref(cid: str, file: UploadFile = File(...)):
    save_ref(cid, await file.read())
    return {'ok': True}


@router.get('/api/refs/{cid}')
def get_ref(cid: str):
    row = db.get_character_row(cid)
    if not row or not row['ref_path']:
        raise HTTPException(404, 'no ref')
    p = os.path.join(db.REF_DIR, row['ref_path'])
    if not os.path.exists(p):
        raise HTTPException(404, 'no ref')
    return FileResponse(p, headers={'Cache-Control': 'no-store'})


@router.delete('/api/characters/{cid}/ref')
def character_ref_clear(cid: str):
    db.clear_character_ref(cid)
    return {'ok': True}
