'use strict';
// 视频按 1MB 一块从 Telegram 拉(块对齐 1MB 正好满足 upload.getFile 的偏移规则),
// 拉到的块存磁盘(LRU,总量有上限),同一块同时被要只拉一次;Range 请求按块拼出来。
const fs = require('fs');
const path = require('path');
const bigInt = require('big-integer');
const { Api } = require('telegram');
const { videoOf, errName } = require('./pool');
const { log, withTimeout } = require('./common');
const { isTransientErr } = require('./thumb');

const CHUNK = 1024 * 1024;
const PART = 512 * 1024;            // 一次 getFile 拿多少(两次凑一块,并行)
const PART_TIMEOUT_MS = 12e3;       // 单片 512KB 超时(12s):一条 DC TCP 卡住立刻切另一个账号,不再干等 30~60 秒

class ChunkCache {
    constructor(dir, capBytes) {
        this.dir = dir;
        this.cap = Math.max(8 * CHUNK, Number(capBytes) || 20 * 1024 * CHUNK);   // 别用 |0:20GB 超过 32 位会截坏
        this.idx = new Map();         // 'docId/n' -> size;Map 的顺序 = 最近使用顺序(用到就挪到最后)
        this.total = 0;
    }
    init() {
        fs.mkdirSync(this.dir, { recursive: true });
        const rows = [];
        for (const d of fs.readdirSync(this.dir)) {
            const sub = path.join(this.dir, d);
            let names = [];
            try { names = fs.readdirSync(sub); } catch (_) { continue; }
            for (const n of names) {
                if (!/^\d+$/.test(n)) { try { fs.unlinkSync(path.join(sub, n)); } catch (_) { /* 残留的临时文件 */ } continue; }
                try { const st = fs.statSync(path.join(sub, n)); rows.push([d + '/' + n, st.size, st.mtimeMs]); } catch (_) { /* 刚被删 */ }
            }
        }
        rows.sort((a, b) => a[2] - b[2]);
        for (const [k, size] of rows) { this.idx.set(k, size); this.total += size; }
        this._evict();
        log('[cache] 已有', this.idx.size, '块,', (this.total / 1073741824).toFixed(2), 'GB / 上限', (this.cap / 1073741824).toFixed(1), 'GB');
    }
    _file(k) { return path.join(this.dir, k); }
    async get(docId, n) {
        const k = docId + '/' + n;
        if (!this.idx.has(k)) return null;
        try {
            const buf = await fs.promises.readFile(this._file(k));
            const size = this.idx.get(k);
            this.idx.delete(k); this.idx.set(k, size);
            return buf;
        } catch (_) {
            this.total -= this.idx.get(k) || 0;
            this.idx.delete(k);
            return null;
        }
    }
    async put(docId, n, buf) {
        const k = docId + '/' + n;
        if (this.idx.has(k)) return;
        const f = this._file(k);
        await fs.promises.mkdir(path.dirname(f), { recursive: true });
        const tmp = f + '.' + process.pid + '.tmp';
        await fs.promises.writeFile(tmp, buf);
        await fs.promises.rename(tmp, f);
        this.idx.set(k, buf.length);
        this.total += buf.length;
        this._evict();
    }
    _evict() {
        if (this.total <= this.cap) return;
        const goal = this.cap * 0.9;
        for (const [k, size] of this.idx) {
            if (this.total <= goal) break;
            this.idx.delete(k);
            this.total -= size;
            fs.promises.unlink(this._file(k)).catch(() => {});
            const dir = path.dirname(this._file(k));
            fs.promises.rmdir(dir).catch(() => {});   // 空了才删得掉
        }
    }
    stat() { return { chunks: this.idx.size, bytes: this.total, cap: this.cap }; }
}

class Media {
    constructor(pool, cache, thumbDir, opts) {
        opts = opts || {};
        this.pool = pool;
        this.cache = cache;
        this.thumbDir = thumbDir;
        this.partTimeoutMs = opts.partTimeoutMs || PART_TIMEOUT_MS;
        this.thumbs = opts.thumbs || null;
        this.inflight = new Map();
        this.thumbInflight = new Map();
        this.bytesFromTg = 0;
        this.bytesFromCache = 0;
    }

    // 用某个账号拉 [off, off+len) —— 偏移必须是 PART 的整数倍
    async _download(a, ch, id, off, len) {
        let msg = await this.pool.message(a, ch, id);
        for (let attempt = 0; ; attempt++) {
            const v = videoOf(msg);
            if (!v) { const err = new Error('not-video'); err.errorMessage = 'not-video'; throw err; }
            const loc = new Api.InputDocumentFileLocation({ id: v.id, accessHash: v.accessHash, fileReference: v.fileReference, thumbSize: '' });
            try {
                const parts = [];
                for (let p = off; p < off + len && p < v.size; p += PART) parts.push(this._getFile(a, loc, v.dcId, p));
                const bufs = await Promise.all(parts);
                return Buffer.concat(bufs);
            } catch (e) {
                if (attempt === 0 && /FILE_REFERENCE_(EXPIRED|INVALID)|FILEREF_UPGRADE_NEEDED/.test(errName(e))) {
                    msg = await this.pool.message(a, ch, id, true);   // file_reference 过期:重新取一次消息
                    continue;
                }
                throw e;
            }
        }
    }
    async _getFile(a, loc, dcId, offset) {
        let dc = dcId;
        for (let i = 0; i < 3; i++) {
            const sender = await withTimeout(a.client.getSender(dc), this.partTimeoutMs, 'sender-timeout');
            try {
                const r = await withTimeout(
                    a.client.invokeWithSender(new Api.upload.GetFile({ location: loc, offset: bigInt(offset), limit: PART, precise: false, cdnSupported: false }), sender),
                    this.partTimeoutMs, 'part-timeout'
                );
                if (!(r instanceof Api.upload.File)) throw new Error('cdn-redirect');
                return Buffer.from(r.bytes);
            } catch (e) {
                if (e && e.newDc && i < 2) { dc = e.newDc; continue; }   // FILE_MIGRATE_X
                throw e;
            }
        }
        throw new Error('dc-loop');
    }

    // 第 n 块(1MB);磁盘有就直接用,同一块同时只拉一次
    chunk(ch, id, meta, n) {
        const k = meta.docId + '/' + n;
        let p = this.inflight.get(k);
        if (p) return p;
        p = (async () => {
            const hit = await this.cache.get(meta.docId, n);
            if (hit) { this.bytesFromCache += hit.length; return hit; }
            const len = Math.min(CHUNK, meta.size - n * CHUNK);
            const buf = await this.pool.run((a) => this._download(a, ch, id, n * CHUNK, len));
            if (buf.length !== len) throw new Error('short-chunk ' + buf.length + '/' + len);
            this.bytesFromTg += buf.length;
            this.cache.put(meta.docId, n, buf).catch((e) => log('[cache] 写入失败', errName(e)));
            return buf;
        })().finally(() => this.inflight.delete(k));
        this.inflight.set(k, p);
        return p;
    }

    async _writeThumb(file, buf, removeFile) {
        await fs.promises.mkdir(this.thumbDir, { recursive: true });
        const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
        await fs.promises.writeFile(tmp, buf);
        await fs.promises.rename(tmp, file);
        if (removeFile && removeFile !== file) fs.promises.unlink(removeFile).catch(() => {});
    }

    // 单视频图文组([配图, 视频] 共用同一个 groupedId):取同组配图作真实海报(~50KB、几乎零开销);
    //   多视频相册(同组还有别的视频)一律不借配图,改由 ffmpeg 从各自视频抽帧。
    async _siblingPhoto(ch, id, baseMsg) {
        if (!baseMsg || !baseMsg.groupedId) return null;
        const wantGid = baseMsg.groupedId.toString();
        const idNum = Number(id);
        const ids = [-9, -8, -7, -6, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 6, 7, 8, 9]
            .map((d) => idNum + d).filter((x) => x > 0);
        return await this.pool.run(async (a) => {
            const peer = await this.pool.peer(a, ch);
            const near = await withTimeout(a.client.getMessages(peer, { ids }), this.pool.rpcTimeoutMs || 15e3, 'group-timeout');
            const group = (near || []).filter((x) => x && x.id && x.groupedId && x.groupedId.toString() === wantGid);
            if (group.some((x) => !!videoOf(x))) return null;
            for (const m of group) {
                const ph = m.media && m.media.photo;
                if (!(ph instanceof Api.Photo)) continue;
                const sizes = (ph.sizes || []).filter((s) => (s instanceof Api.PhotoSize || s instanceof Api.PhotoSizeProgressive) && (s.w | 0) >= 160 && (s.h | 0) >= 120);
                // 过滤掉极长竖条广告图 / 细横条分隔图,只收正常海报比例
                const sane = sizes.filter((s) => { const r = s.w / s.h; return r >= 0.42 && r <= 3.2; });
                if (!sane.length) continue;
                sane.sort((x, y) => Math.abs(x.w - 800) - Math.abs(y.w - 800));
                // 传 type 字符串(不直接传对象):GramJS getThumb() 的 instanceof 漏了 PhotoSizeProgressive,传对象会静默返回空缓冲
                const buf = await withTimeout(a.client.downloadMedia(m, { thumb: sane[0].type || sane[0] }), this.partTimeoutMs, 'sib-timeout');
                if (buf && buf.length >= 256) return Buffer.from(buf);
            }
            return null;
        }, { tries: 2 });
    }

    // 封面:校验后的真实封面存 <ch>_<id>.v2.jpg;旧版 .jpg 会在首次访问时自动检测——好图直接改名升级,纯黑/纯白/缺图走三级补抓:
    //   ① 本地已有预览片抽帧(0 TG 流量) → ② 单视频同组配图(~50KB) → ③ ffmpeg 跳片中抽帧。
    //   返回 { buf, noStore }(临时忙/限流退回黑白旧图时 noStore:true,绝不写死进磁盘或浏览器 30 天强缓存)。
    async thumb(ch, id) {
        const base = path.join(this.thumbDir, String(ch).toLowerCase() + '_' + id);
        const f1 = base + '.jpg';
        const f2 = base + '.v2.jpg';
        try {
            const b = await fs.promises.readFile(f2);
            if (b && b.length) return { buf: b, noStore: false };
        } catch (_) { /* 还没升级成 v2 */ }
        let p = this.thumbInflight.get(f2);
        if (!p) {
            p = this._resolveThumb(ch, id, f1, f2).finally(() => this.thumbInflight.delete(f2));
            this.thumbInflight.set(f2, p);
        }
        return p;
    }

    async _resolveThumb(ch, id, f1, f2) {
        const th = this.thumbs && this.thumbs.ok ? this.thumbs : null;
        let fallback = null;
        let hadLegacy = false;
        try {
            const old = await fs.promises.readFile(f1);
            if (old && old.length) {
                hadLegacy = true;
                if (!th) return { buf: old, noStore: false };
                const ins = await th.inspectJpeg(old);
                if (!ins.blank) {
                    try { await fs.promises.rename(f1, f2); } catch (_) { await this._writeThumb(f2, old, f1).catch(() => {}); }
                    return { buf: old, noStore: false };
                }
                fallback = old;
            }
        } catch (_) { /* 没旧缓存 */ }

        let msg = null;
        if (!hadLegacy) {
            const got = await this.pool.run(async (a) => {
                const m = await this.pool.message(a, ch, id);
                const v = videoOf(m);
                if (!v) return { notVideo: true };
                if (!v.thumbs.length) return { msg: m, buf: null };
                const area = (t) => (t.w | 0) * (t.h | 0);
                const best = v.thumbs.slice().sort((x, y) => area(y) - area(x))[0];
                const b = await withTimeout(a.client.downloadMedia(m, { thumb: best.type || best }), this.partTimeoutMs, 'thumb-timeout');
                return { msg: m, buf: b && b.length ? Buffer.from(b) : null };
            });
            if (got.notVideo) return null;
            msg = got.msg;
            if (got.buf) {
                if (!th) {
                    await this._writeThumb(f1, got.buf).catch(() => {});
                    return { buf: got.buf, noStore: false };
                }
                const ins = await th.inspectJpeg(got.buf);
                if (!ins.blank) {
                    await this._writeThumb(f2, got.buf, f1).catch(() => {});
                    return { buf: got.buf, noStore: false };
                }
                fallback = got.buf;
            }
        }
        if (!th) return fallback ? { buf: fallback, noStore: false } : null;

        // Tier 1:本地预览片抽帧(0 TG 流量)
        const pvPath = th.previewFile ? th.previewFile(ch, id) : '';
        if (pvPath) {
            try {
                const pvBuf = await th.fromPreview(pvPath);
                if (pvBuf) {
                    await this._writeThumb(f2, pvBuf, f1).catch(() => {});
                    return { buf: pvBuf, noStore: false };
                }
            } catch (_) { /* 退回下一层 */ }
        }

        // Tier 2:单视频图文组同组配图
        let transient = false;
        if (!msg) {
            try {
                msg = await this.pool.run((a) => this.pool.message(a, ch, id), { tries: 2 });
            } catch (e) {
                if (isTransientErr(e)) transient = true;
                else if (/not-found|not-video|MSG_ID_INVALID/.test(errName(e))) return null;
            }
        }
        if (msg && msg.groupedId && !transient) {
            try {
                const sibBuf = await this._siblingPhoto(ch, id, msg);
                if (sibBuf && !(await th.inspectJpeg(sibBuf)).blank) {
                    th.fromSib++;
                    await this._writeThumb(f2, sibBuf, f1).catch(() => {});
                    return { buf: sibBuf, noStore: false };
                }
            } catch (e) {
                if (isTransientErr(e)) transient = true;
            }
        }

        // Tier 3:ffmpeg 从视频片中抓真实帧
        if (!transient) {
            try {
                const res = await th.fromVideo(ch, id);
                if (res && res.buf && !res.blank) {
                    await this._writeThumb(f2, res.buf, f1).catch(() => {});
                    return { buf: res.buf, noStore: false };
                }
                if (res && res.buf && res.blank) {
                    th.blankKept++;
                    const chosen = fallback || res.buf;
                    await this._writeThumb(f2, chosen, f1).catch(() => {});
                    return { buf: chosen, noStore: false };
                }
            } catch (e) {
                if (isTransientErr(e)) transient = true;
            }
        }

        // 兜底:临时忙/限流绝不落盘 .v2.jpg 也不给强缓存,下次访问会自动重试抓真封面
        if (fallback) {
            if (transient) return { buf: fallback, noStore: true };
            th.blankKept++;
            await this._writeThumb(f2, fallback, f1).catch(() => {});
            return { buf: fallback, noStore: false };
        }
        if (transient) {
            const err = new Error('busy');
            err.code = 'no-account';
            err.thumbCode = 'busy';
            throw err;
        }
        return null;
    }
}

module.exports = { ChunkCache, Media, CHUNK, PART, PART_TIMEOUT_MS };
