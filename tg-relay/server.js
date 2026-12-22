#!/usr/bin/env node
'use strict';
// Telegram 频道视频中转(给成人站用;单独部署在流量不限的服务器上)
//   GET  /v/<频道>/<消息id>?e=&s=   视频,支持 Range(拖动进度条);签名地址只有成人站能生成
//   GET  /t/<频道>/<消息id>?e=&s=   封面(视频自带的缩略图)
//   GET  /p/<频道>/<消息id>?e=&s=   卡片预览片(几段 2.5 秒拼成的 360p 静音 MP4,第一次要时用 ffmpeg 做、存磁盘;没装 ffmpeg → 501)
//   GET  /api/list?ch=&after=&limit=&info=1   频道里的视频消息(成人站抓取用,要 Authorization: Bearer <RELAY_SECRET>)
//   GET  /api/msg?ch=&id=           单条视频消息(同上要密钥)
//   GET  /api/warm?ch=&ids=1,2,3    这些消息(成人站新收录的)在中转闲着时提前做预览片(同上要密钥)
//   GET  /api/health                账号 / 缓存状态(同上要密钥)
//   GET  /healthz                   存活检查
// 账号:node login.js 登录(可以登录多个,读频道和下载会分摊到各个账号上)
const http = require('http');
const path = require('path');
const { loadEnv, verify, sameSecret, log, parseRange, moovPrefetchPlan, moovEndOf, detectMultiMdatPatch, applyBytePatch, boundaryProbeIds, resolveListCaptions, CH_RE, sign } = require('./lib/common');

loadEnv(__dirname);
const { Pool, videoOf, errName } = require('./lib/pool');
const { ChunkCache, Media, CHUNK } = require('./lib/media');
const { Previews } = require('./lib/preview');
const { ThumbExtractor } = require('./lib/thumb');

const ENV = process.env;
const SECRET = String(ENV.RELAY_SECRET || '');
const DATA = path.resolve(__dirname, ENV.RELAY_DATA || 'data');
const PORT = Number(ENV.RELAY_PORT || 8790);
const HOST = ENV.RELAY_HOST || '0.0.0.0';
const CACHE_BYTES = Math.round(Number(ENV.RELAY_CACHE_GB || 20) * 1073741824);
const ALLOW_ORIGIN = ENV.RELAY_ALLOW_ORIGIN || '*';
const MAX_STREAMS = Math.max(1, Number(ENV.RELAY_MAX_STREAMS || 60));

if (SECRET.length < 16) { console.error('RELAY_SECRET 没设或太短(至少 16 位):成人站要用同一个值(ADULT_TG_SECRET)'); process.exit(1); }
if (!ENV.TG_API_ID || !ENV.TG_API_HASH) { console.error('缺 TG_API_ID / TG_API_HASH(在 https://my.telegram.org 的 API development tools 里申请)'); process.exit(1); }

const pool = new Pool({ apiId: ENV.TG_API_ID, apiHash: ENV.TG_API_HASH, dataDir: DATA });
const cache = new ChunkCache(path.join(DATA, 'cache'), CACHE_BYTES);
let streams = 0;

const nowSec = () => Math.floor(Date.now() / 1000);
// 预览片 / 补抓封面:ffmpeg 从本机自己的 /v/ 读源视频(走同一套分块缓存)
const LOOP_HOST = /^(0\.0\.0\.0|::|)$/.test(HOST) ? '127.0.0.1' : (HOST.indexOf(':') >= 0 ? '[' + HOST + ']' : HOST);
const localVideoUrl = (ch, id) => { const e = nowSec() + 3600; return 'http://' + LOOP_HOST + ':' + PORT + '/v/' + ch + '/' + id + '?e=' + e + '&s=' + sign(SECRET, 'v', ch, id, e); };
const previews = new Previews({
    dir: path.join(DATA, 'previews'),
    capBytes: Math.round(Number(ENV.RELAY_PREVIEW_GB || 10) * 1073741824),
    par: Math.max(1, Number(ENV.RELAY_PREVIEW_PAR || 2)),
    ffmpeg: ENV.RELAY_FFMPEG || 'ffmpeg',
    meta: (ch, id) => pool.videoMeta(ch, id),
    srcUrl: localVideoUrl,
    prefetch: (ch, id, meta, clips) => warmClips(ch, id, meta, clips),
    // 后台预做:RELAY_PREVIEW_WARM=0 关;在转的视频流超过 RELAY_PREVIEW_WARM_STREAMS(默认 6)就先不做,让给看片的人
    bg: ENV.RELAY_PREVIEW_WARM !== '0',
    canBg: () => streams <= Math.max(0, Number(ENV.RELAY_PREVIEW_WARM_STREAMS || 6)),
});
const thumbs = new ThumbExtractor({
    ffmpeg: ENV.RELAY_FFMPEG || 'ffmpeg',
    par: Math.max(1, Number(ENV.RELAY_THUMB_PAR || 2)),
    queueMax: Math.max(0, Number(ENV.RELAY_THUMB_QUEUE || 24)),
    meta: (ch, id) => pool.videoMeta(ch, id),
    srcUrl: localVideoUrl,
    previewFile: (ch, id) => previews.fileOf(ch, id),
    prefetch: (ch, id, meta, ss) => warmThumb(ch, id, meta, ss),
});
const media = new Media(pool, cache, path.join(DATA, 'thumbs'), { thumbs });
function cors(res) {
    res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGIN);
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}
function json(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
}
function fail(res, code, msg) {
    if (res.headersSent) { res.destroy(); return; }
    json(res, code, { error: msg });
}
const httpCodeOf = (e) => {
    const n = errName(e);
    if (/not-found|not-video|USERNAME_NOT_OCCUPIED|USERNAME_INVALID|MSG_ID_INVALID|CHANNEL_INVALID/.test(n)) return 404;
    if (/CHANNEL_PRIVATE|CHAT_FORBIDDEN/.test(n)) return 403;
    return 502;
};

// 背压:等 drain 或连接关掉;两个监听一起摘(旧写法 Promise.race 两个 once(),赢的那个摘了、输的那个留在 res 上,
//   长视频几千块写下来监听越积越多 → MaxListenersExceededWarning)
function waitWritable(res) {
    return new Promise((resolve) => {
        const done = () => { res.off('drain', done); res.off('close', done); res.off('error', done); resolve(); };
        res.on('drain', done); res.on('close', done); res.on('error', done);
    });
}
// 几小时的 TG 长片 MP4 的 moov 动辄 10~20MB,既可能在开头(faststart:ftyp → moov → mdat),也可能在文件尾(ftyp → mdat → moov)。
//   旧版只预取尾巴(≤32MB)且漏掉了开头大 moov,导致开头 15MB moov 只能 1~2 块顺着等 30 秒以上、触发播放器起播超时。
//   ① 第 0 块一到手就看顶层 box(moovPrefetchPlan):无论 moov 在开头还是结尾(≤64MB),立刻按可用账号数并发拉进缓存;
//   ② HEAD 测速时就在后台预热第 0 块 + moov(用户点开详情页到真正起播的那 1~2 秒已经开始并发拉元数据);
//   ③ 浏览器读文件尾短区间(哪怕 Safari 带明确结束字节)整段并发取;顺着播时往后预取 3 块。
const MOOV_MAX = 64;
const moovPar = () => Math.min(8, Math.max(3, pool.usable().length * 2));
const moovDone = new Map();   // ch/id -> 时间(10 分钟内不重复排)
const headWarmDone = new Map();
const mdatPatches = new Map();   // docId -> { off, bytes } | false(多 mdat 流式合并修补缓存)
const mdatProbing = new Map();

async function readRangeBytes(ch, id, meta, off, len) {
    if (off < 0 || len <= 0 || off + len > meta.size) return null;
    const c0 = Math.floor(off / CHUNK), c1 = Math.floor((off + len - 1) / CHUNK);
    if (c0 === c1) {
        const b = await media.chunk(ch, id, meta, c0);
        const rel = off - c0 * CHUNK;
        return b.subarray(rel, rel + len);
    }
    const parts = [];
    for (let c = c0; c <= c1; c++) parts.push(await media.chunk(ch, id, meta, c));
    const joined = Buffer.concat(parts);
    const rel = off - c0 * CHUNK;
    return joined.subarray(rel, rel + len);
}

// 探测是否为"片头 moov + 上万个小 mdat"的异常 MP4,返回首个 mdat 头的 4 字节合并补丁(非此类文件记 false,以后 O(1))
function resolveMdatPatch(ch, id, meta, buf0Opt) {
    const docId = meta && meta.docId;
    if (!docId || !(meta.size > 32)) return Promise.resolve(false);
    if (mdatPatches.has(docId)) return Promise.resolve(mdatPatches.get(docId));
    let p = mdatProbing.get(docId);
    if (!p) {
        p = (async () => {
            try {
                const buf0 = buf0Opt || await media.chunk(ch, id, meta, 0);
                const moovEnd = moovEndOf(buf0, meta.size);
                if (moovEnd < 0) {
                    mdatPatches.set(docId, false);
                    if (mdatPatches.size > 5000) mdatPatches.delete(mdatPatches.keys().next().value);
                    return false;
                }
                const patch = await detectMultiMdatPatch((o, l) => readRangeBytes(ch, id, meta, o, l), moovEnd, meta.size);
                const val = patch || false;
                mdatPatches.set(docId, val);
                if (mdatPatches.size > 5000) mdatPatches.delete(mdatPatches.keys().next().value);
                if (patch) log('[mp4]', ch + '/' + id, '合并多 mdat @' + patch.off);
                return val;
            } catch (_) {
                return false;   // 临时拉块失败不记死,下次照常重探
            }
        })().finally(() => mdatProbing.delete(docId));
        mdatProbing.set(docId, p);
    }
    return p;
}
function prefetchChunkList(ch, id, meta, list) {
    if (!list || !list.length) return;
    let i = 0;
    const worker = async () => { while (i < list.length) { const k = list[i++]; try { await media.chunk(ch, id, meta, k); } catch (_) { return; } } };
    for (let w = 0; w < Math.min(moovPar(), list.length); w++) worker();
}
function prefetchChunks(ch, id, meta, a, b) {
    if (a > b) return;
    const list = [];
    for (let k = a; k <= b; k++) list.push(k);
    prefetchChunkList(ch, id, meta, list);
}
function prefetchMoov(ch, id, meta, buf0, opts) {
    const key = String(ch).toLowerCase() + '/' + id, now = Date.now();
    if ((moovDone.get(key) || 0) > now - 600e3) return;
    const plan = moovPrefetchPlan(buf0, meta.size, CHUNK, MOOV_MAX);
    if (!plan) return;
    moovDone.set(key, now);
    if (moovDone.size > 2000) moovDone.delete(moovDone.keys().next().value);
    const list = [];
    for (let k = plan.from; k <= plan.to; k++) list.push(k);
    // 尾部 moov 播完后浏览器会跳回开头播 mdat:正常播放顺手把第 1 块排在 moov 后面
    if (plan.pos === 'tail' && !(opts && opts.pv) && plan.from > 1 && Math.floor((meta.size - 1) / CHUNK) >= 1) list.push(1);
    prefetchChunkList(ch, id, meta, list);
}
// 成人站打开作品页会先发 HEAD /v/ 测速:中转秒回响应头后,顺手在后台把第 0 块和整段 moov 并发预热进缓存
function warmHead(ch, id, meta) {
    if (streams >= Math.max(2, Math.floor(MAX_STREAMS / 2))) return;
    const key = String(ch).toLowerCase() + '/' + id, now = Date.now();
    if ((headWarmDone.get(key) || 0) > now - 600e3) return;
    headWarmDone.set(key, now);
    if (headWarmDone.size > 2000) headWarmDone.delete(headWarmDone.keys().next().value);
    media.chunk(ch, id, meta, 0).then((buf0) => {
        prefetchMoov(ch, id, meta, buf0);
        resolveMdatPatch(ch, id, meta, buf0).catch(() => {});
    }).catch(() => {});
}
// 做预览片之前:文件头(自动触发头/尾 moov 并发预取) + 每段按"时间比例 ≈ 字节比例"估的位置前后各一块,一起并发拉进缓存
function warmClips(ch, id, meta, clips) {
    const size = Number(meta.size) || 0, dur = Number(meta.dur) || 0;
    if (!(size > 0 && dur > 0)) return;
    const last = Math.floor((size - 1) / CHUNK), want = new Set([0]);
    for (const c of clips) {
        const n = Math.floor(size * Math.min(1, c.ss / dur) / CHUNK);
        for (let k = n - 1; k <= n + 1 + Math.ceil(c.t / 4); k++) if (k >= 0 && k <= last) want.add(k);
    }
    const list = [...want].sort((x, y) => x - y);
    let i = 0;
    const worker = async () => {
        while (i < list.length) {
            const k = list[i++];
            try { const buf = await media.chunk(ch, id, meta, k); if (k === 0) prefetchMoov(ch, id, meta, buf, { pv: true }); } catch (_) { return; }
        }
    };
    for (let w = 0; w < Math.min(moovPar(), list.length); w++) worker();
}
// 补抓单帧封面之前:预热第 0 块(触发头/尾 moov 并发拉取)+ 估算的目标时间点所在块
function warmThumb(ch, id, meta, ss) {
    const size = Number(meta && meta.size) || 0, dur = Number(meta && meta.dur) || 0;
    if (!(size > 0)) return;
    const last = Math.floor((size - 1) / CHUNK), want = new Set([0]);
    if (dur > 0 && ss > 0) {
        const n = Math.floor(size * Math.min(0.98, ss / dur) / CHUNK);
        for (let k = n; k <= Math.min(last, n + 1); k++) if (k >= 0) want.add(k);
    }
    const list = [...want].sort((x, y) => x - y);
    let i = 0;
    const worker = async () => {
        while (i < list.length) {
            const k = list[i++];
            try { const buf = await media.chunk(ch, id, meta, k); if (k === 0) prefetchMoov(ch, id, meta, buf, { pv: true }); } catch (_) { return; }
        }
    };
    for (let w = 0; w < Math.min(moovPar(), list.length); w++) worker();
}

async function serveVideo(req, res, ch, id) {
    const meta = await pool.videoMeta(ch, id);
    const size = meta.size;
    // Chrome 能直接放 .mov 里的 H.264;按 mp4 报类型
    const mime = /quicktime/i.test(meta.mime) || !meta.mime ? 'video/mp4' : meta.mime;
    const rg = req.headers.range ? parseRange(req.headers.range, size) : null;
    if (rg === false) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); res.end(); return; }
    const [start, end] = rg || [0, size - 1];
    res.writeHead(rg ? 206 : 200, Object.assign({
        'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
        'Cache-Control': 'private, max-age=3600',
    }, rg ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}));
    if (req.method === 'HEAD') { res.end(); warmHead(ch, id, meta); return; }
    let gone = false;
    res.on('close', () => { gone = true; });
    const first = Math.floor(start / CHUNK), last = Math.floor(end / CHUNK);
    // 本机 ffmpeg 做预览片 / 补抓封面的读(只从环回地址来才认):每段只读几秒或一帧,不顺着往后预取
    const pv = req.headers['x-relay-preview'] === '1' && /^(127\.|::1$|::ffff:127\.)/.test(String(req.socket && req.socket.remoteAddress));
    // 浏览器读文件尾部的 moov 区间(兼容 Safari 带明确闭合 end 的 Range):整段并发预取
    if (!pv && first > 0 && (size - start) <= MOOV_MAX * CHUNK && (last - first + 1) <= MOOV_MAX) prefetchChunks(ch, id, meta, first, last);
    streams++;
    try {
        let patch = mdatPatches.has(meta.docId) ? mdatPatches.get(meta.docId) : undefined;
        let patchWait = null, patchAtChunk = -1;
        // 冷启动直接从中间块(first > 0)开读且还没探测过:先探一次,保证 Range 恰好落到首 mdat 头时字节一致
        if (patch === undefined && first > 0) patch = await resolveMdatPatch(ch, id, meta);
        for (let n = first; n <= last && !gone; n++) {
            // 顺着播时往后预取 3 块(3MB),平滑吸收 Telegram 抖动
            if (!pv) for (let k = n + 1; k <= Math.min(n + 3, last); k++) media.chunk(ch, id, meta, k).catch(() => {});
            const buf = await media.chunk(ch, id, meta, n);
            if (n === 0) {
                prefetchMoov(ch, id, meta, buf, { pv });
                if (patch === undefined) {
                    const me = moovEndOf(buf, size);
                    if (me < 0) {
                        mdatPatches.set(meta.docId, false);
                        if (mdatPatches.size > 5000) mdatPatches.delete(mdatPatches.keys().next().value);
                        patch = false;
                    } else {
                        patchAtChunk = Math.floor(me / CHUNK);
                        patchWait = resolveMdatPatch(ch, id, meta, buf);
                    }
                }
            }
            // 只在真正写到 moovEnd 所在那一块之前才等探测完成(前面几块 moov 边读边发,零额外延迟)
            if (patchWait && n >= patchAtChunk) {
                patch = await patchWait;
                patchWait = null;
            }
            if (gone) break;
            const out = patch ? applyBytePatch(buf, n * CHUNK, patch) : buf;
            const s = n === first ? start - n * CHUNK : 0;
            const e = n === last ? end - n * CHUNK + 1 : out.length;
            if (!res.write(out.subarray(s, e)) && !gone) await waitWritable(res);
        }
        if (!gone) res.end();
    } finally {
        streams--;
    }
}

async function servePreview(req, res, ch, id) {
    let buf;
    try { buf = await previews.get(ch, id); } catch (e) {
        if (e && e.pvCode === 'no-ffmpeg') { fail(res, 501, 'NO_FFMPEG'); return; }
        if (e && e.pvCode === 'busy') { res.setHeader('Retry-After', '10'); fail(res, 503, 'BUSY'); return; }
        if (e && e.pvCode === 'failed') { fail(res, 422, 'NO_PREVIEW'); return; }
        throw e;
    }
    const rg = req.headers.range ? parseRange(req.headers.range, buf.length) : null;
    if (rg === false) { res.writeHead(416, { 'Content-Range': 'bytes */' + buf.length }); res.end(); return; }
    const [a, b] = rg || [0, buf.length - 1];
    res.writeHead(rg ? 206 : 200, Object.assign({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1, 'Cache-Control': 'private, max-age=86400' },
        rg ? { 'Content-Range': 'bytes ' + a + '-' + b + '/' + buf.length } : {}));
    res.end(req.method === 'HEAD' ? undefined : buf.subarray(a, b + 1));
}

async function serveThumb(req, res, ch, id) {
    let r;
    try { r = await media.thumb(ch, id); } catch (e) {
        if (e && e.thumbCode === 'busy') { res.setHeader('Retry-After', '10'); fail(res, 503, 'BUSY'); return; }
        throw e;
    }
    if (!r || !r.buf) { fail(res, 404, 'NO_THUMB'); return; }
    res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': r.buf.length,
        'Cache-Control': r.noStore ? 'no-store' : 'public, max-age=2592000, immutable',
    });
    res.end(req.method === 'HEAD' ? undefined : r.buf);
}

// 一条视频消息给成人站的样子(配文为空时用同一相册或紧邻前置介绍贴的配文)
function itemOf(m, v, resolved) {
    const r = resolved && typeof resolved === 'object' ? resolved : null;
    const text = r ? r.text : (typeof resolved === 'string' ? resolved : '');
    const gid = r && r.gid != null ? r.gid : (m.groupedId ? m.groupedId.toString() : '');
    return {
        id: m.id, date: m.date | 0, text: String(m.message || text || '').slice(0, 4000), gid: String(gid || ''),
        dur: v.dur, w: v.w, h: v.h, size: v.size, mime: v.mime, stream: v.stream, thumb: v.thumbs.length > 0, name: v.name,
        views: m.views | 0, fwd: !!m.fwdFrom,
    };
}

// 单条消息(成人站详情页 / 继续观看用)
async function apiMsg(u, res) {
    const ch = String(u.searchParams.get('ch') || '');
    const id = String(u.searchParams.get('id') || '');
    if (!CH_RE.test(ch) || !/^[1-9]\d{0,11}$/.test(id)) { fail(res, 400, 'BAD_INPUT'); return; }
    const item = await pool.run(async (a) => {
        const m = await pool.message(a, ch, id);
        const v = videoOf(m);
        if (!v) return null;
        let resolved = null;
        if (!String(m.message || '').trim()) {
            // 相册兄弟或紧邻在前的前置文字/预览图贴(含 replyTo 引用的介绍贴)
            const peer = await pool.peer(a, ch);
            const want = new Set([-9, -8, -7, -6, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => Number(id) + d).filter((x) => x > 0));
            const rid = Number(m.replyTo && (m.replyTo.replyToMsgId || m.replyTo.reply_to_msg_id)) || 0;
            if (rid > 0) want.add(rid);
            const near = await a.client.getMessages(peer, { ids: [...want] });
            resolved = resolveListCaptions([m], near || [], (x) => !!videoOf(x)).get(m.id) || null;
        }
        return itemOf(m, v, resolved);
    });
    if (!item) { fail(res, 404, 'NOT_VIDEO'); return; }
    json(res, 200, { ok: true, ch, item });
}

async function apiList(u, res) {
    const ch = String(u.searchParams.get('ch') || '');
    if (!CH_RE.test(ch)) { fail(res, 400, 'BAD_CHANNEL'); return; }
    const after = Math.max(0, Number(u.searchParams.get('after')) | 0);
    const limit = Math.min(100, Math.max(1, Number(u.searchParams.get('limit')) || 100));
    const wantInfo = u.searchParams.get('info') === '1';
    const out = await pool.run(async (a) => {
        await pool.readGate(a);
        const peer = await pool.peer(a, ch);
        const msgs = await a.client.getMessages(peer, { limit, minId: after, reverse: true });
        let info = null;
        if (wantInfo) {
            await pool.readGate(a);
            const { Api } = require('telegram');
            const full = await a.client.invoke(new Api.channels.GetFullChannel({ channel: await pool.inputChannel(a, ch) }));
            const e = await pool.entity(a, ch);
            const chat = (full.chats || []).find((c) => c.id && c.id.toString() === e.id) || {};
            const top = await a.client.getMessages(peer, { limit: 1 });
            info = {
                title: String(chat.title || e.title || ''), about: String((full.fullChat && full.fullChat.about) || ''),
                members: (full.fullChat && full.fullChat.participantsCount) || 0, top: (top && top[0] && top[0].id) || 0,
                noforwards: !!chat.noforwards,
            };
        }
        const done = msgs.length < limit;
        const isVid = (x) => !!videoOf(x);
        const probeIds = boundaryProbeIds(msgs, done, isVid);
        let extra = [];
        if (probeIds.length) {
            try { extra = (await a.client.getMessages(peer, { ids: probeIds })) || []; } catch (_) { extra = []; }
        }
        const resolvedMap = resolveListCaptions(msgs, extra, isVid);
        const items = [];
        let next = after;
        for (const m of msgs) {
            if (!m || !m.id) continue;
            next = Math.max(next, m.id);
            const v = videoOf(m);
            if (!v) continue;
            items.push(itemOf(m, v, resolvedMap.get(m.id)));
        }
        return { ok: true, ch, info, next, done, items };
    });
    json(res, 200, out);
}

const server = http.createServer(async (req, res) => {
    cors(res);
    let u;
    try { u = new URL(req.url, 'http://x'); } catch (_) { fail(res, 400, 'BAD_URL'); return; }
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { fail(res, 405, 'METHOD'); return; }
    try {
        if (u.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
        const m = /^\/([vtp])\/([A-Za-z][A-Za-z0-9_]{3,31})\/([1-9]\d{0,11})(?:\.(?:mp4|jpg))?$/.exec(u.pathname);
        if (m) {
            const [, kind, ch, id] = m;
            if (!verify(SECRET, kind, ch, id, u.searchParams.get('e'), u.searchParams.get('s'), nowSec())) { fail(res, 403, 'BAD_SIGNATURE'); return; }
            if (kind === 'v') {
                if (streams >= MAX_STREAMS) { res.setHeader('Retry-After', '5'); fail(res, 503, 'BUSY'); return; }
                await serveVideo(req, res, ch, id);
            } else if (kind === 'p') await servePreview(req, res, ch, id);
            else await serveThumb(req, res, ch, id);
            return;
        }
        if (u.pathname.startsWith('/api/')) {
            const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
            if (!sameSecret(auth, SECRET)) { fail(res, 401, 'UNAUTHORIZED'); return; }
            if (u.pathname === '/api/list') { await apiList(u, res); return; }
            if (u.pathname === '/api/msg') { await apiMsg(u, res); return; }
            if (u.pathname === '/api/warm') {
                // 成人站:这些新收录的帖子提前做预览片(ids 逗号分隔,≤100)
                const ch = String(u.searchParams.get('ch') || '');
                const ids = String(u.searchParams.get('ids') || '').split(',').filter(Boolean);
                if (!CH_RE.test(ch) || !ids.length || ids.length > 100 || !ids.every((x) => /^[1-9]\d{0,11}$/.test(x))) { fail(res, 400, 'BAD_INPUT'); return; }
                json(res, 200, Object.assign({ ok: true }, previews.warm(ch, ids)));
                return;
            }
            if (u.pathname === '/api/health') {
                json(res, 200, { ok: true, accounts: pool.status(), usable: pool.usable().length, streams, cache: cache.stat(), fromTg: media.bytesFromTg, fromCache: media.bytesFromCache, previews: previews.stat(), thumbs: thumbs.stat() });
                return;
            }
        }
        fail(res, 404, 'NOT_FOUND');
    } catch (e) {
        const code = e && e.code === 'no-account' ? 503 : httpCodeOf(e);
        if (code >= 500) log('[http]', req.method, u.pathname, errName(e));
        fail(res, code, code === 503 ? 'NO_ACCOUNT' : errName(e).slice(0, 80));
    }
});
server.requestTimeout = 0;          // 视频流可能放很久
server.headersTimeout = 30e3;
server.keepAliveTimeout = 65e3;

(async () => {
    cache.init();
    previews.init();
    thumbs.init();
    await pool.start();
    server.listen(PORT, HOST, () => log('[relay] 监听', HOST + ':' + PORT, '账号', pool.usable().length, '个可用'));
})().catch((e) => { console.error(e); process.exit(1); });

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
        if (stopping) process.exit(1);
        stopping = true;
        log('[relay] 退出中…');
        server.close();
        await pool.stop().catch(() => {});
        process.exit(0);
    });
}

