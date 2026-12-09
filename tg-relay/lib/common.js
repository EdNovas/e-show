'use strict';
// tg-relay 公用小工具:读 .env、签名地址、原子写 JSON
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// tg-relay/.env(只补没设置的变量;不依赖 dotenv)
function loadEnv(dir) {
    let txt = '';
    try { txt = fs.readFileSync(path.join(dir, '.env'), 'utf8'); } catch (_) { return; }
    for (const raw of txt.replace(/^﻿/, '').split(/\r?\n/)) {
        const m = raw.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (!m || process.env[m[1]] != null) continue;
        let v = m[2];
        if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
        process.env[m[1]] = v;
    }
}

// 签名地址:/v/<频道>/<消息id>?e=<到期,秒>&s=<签名>(v = 视频,t = 封面)。
// 成人站那边 lib/adult/tg.js 有同一份算法,scripts/tg-test.mjs 核对两边算出来一样 —— 改这里必须两边一起改。
const CH_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const SIG_LEN = 24;
function sign(secret, kind, ch, id, exp) {
    return crypto.createHmac('sha256', String(secret))
        .update('tgr1|' + kind + '|' + String(ch).toLowerCase() + '|' + id + '|' + exp)
        .digest('base64url').slice(0, SIG_LEN);
}
function verify(secret, kind, ch, id, exp, s, nowSec) {
    if (!CH_RE.test(String(ch)) || !/^[1-9]\d{0,11}$/.test(String(id)) || !/^\d{9,11}$/.test(String(exp))) return false;
    if (typeof s !== 'string' || s.length !== SIG_LEN) return false;
    if (Number(exp) < nowSec) return false;
    const want = Buffer.from(sign(secret, kind, ch, id, exp));
    const got = Buffer.from(s);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}
function sameSecret(a, b) {
    const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
    return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readJson(file, dflt) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return dflt; }
}
// 先写临时文件再改名;mode 0600(sessions.json 里是能直接登录账号的凭据)
function writeJson(file, data, mode) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: mode || 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, mode || 0o600); } catch (_) { /* Windows 上没有权限位 */ }
}

// Range: bytes=a-b / a- / -n
function parseRange(h, size) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(h || '').trim());
    if (!m || (m[1] === '' && m[2] === '')) return null;
    let a, b;
    if (m[1] === '') { a = Math.max(0, size - Number(m[2])); b = size - 1; }
    else { a = Number(m[1]); b = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
    if (!(a >= 0) || a > b || a >= size) return false;
    return [a, b];
}

// 给容易在单条 TCP 上卡死几十秒的 MTProto RPC 加超时(超了立刻让账号池切到别的账号;吞掉原 Promise 迟到的 reject)
function withTimeout(promise, ms, msg) {
    if (!(ms > 0)) return promise;
    return new Promise((resolve, reject) => {
        let done = false;
        const t = setTimeout(() => {
            if (done) return;
            done = true;
            const e = new Error(msg || 'Timeout');
            e.code = 'ETIMEDOUT';
            reject(e);
        }, ms);
        Promise.resolve(promise).then(
            (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } },
            (e) => { if (!done) { done = true; clearTimeout(t); reject(e); } }
        );
    });
}

// 读 MP4 第 0 块的顶层 box,规划要并发预取的 moov 块区间(front = faststart 开头大 moov;tail = mdat 在前、moov 在文件尾)。
//   几小时的 TG 长片 moov 常有 10~20MB(不管在头还是在尾):第 0 块一到手就整段并发拉进缓存,不再 1~2 块顺着等。
function moovPrefetchPlan(buf, size, chunkSize, maxChunks) {
    if (!buf || buf.length < 8 || !(size > 0)) return null;
    const cs = chunkSize || (1024 * 1024);
    const maxN = maxChunks || 64;
    const lastChunk = Math.floor((size - 1) / cs);
    if (lastChunk < 1) return null;
    let off = 0;
    while (off + 8 <= buf.length) {
        let sz = buf.readUInt32BE(off);
        const type = buf.toString('latin1', off + 4, off + 8);
        if (sz === 1) {
            if (off + 16 > buf.length) return null;
            sz = Number(buf.readBigUInt64BE(off + 8));
        } else if (sz === 0) {
            sz = size - off;
        }
        if (!(sz >= 8) || !Number.isFinite(sz)) return null;
        if (type === 'moov') {
            const end = Math.min(size, off + sz);
            if (end <= cs) return null;   // 整个 moov 已经全在第 0 块里了
            const moovLast = Math.floor((end - 1) / cs);
            if (moovLast > maxN) return null;
            // 多预取 1 块紧跟在 moov 后的 mdat 开头,解完元数据立刻出首帧
            const to = Math.min(lastChunk, moovLast + 1);
            return to >= 1 ? { pos: 'front', from: 1, to } : null;
        }
        if (type === 'mdat') {
            const tailAt = off + sz;
            if (tailAt >= size) return null;
            const from = Math.max(1, Math.floor(tailAt / cs));
            if (from > lastChunk || lastChunk - from + 1 > maxN) return null;
            return { pos: 'tail', from, to: lastChunk };
        }
        off += sz;
    }
    return null;
}

// 读 MP4 第 0 块的顶层 box:如果 moov 在开头(faststart),返回 moov 结束偏移;否则 -1(moov 在尾或非 MP4)
function moovEndOf(buf, size) {
    if (!buf || buf.length < 8 || !(size > 0)) return -1;
    let off = 0;
    while (off + 8 <= buf.length) {
        let sz = buf.readUInt32BE(off);
        const type = buf.toString('latin1', off + 4, off + 8);
        if (sz === 1) {
            if (off + 16 > buf.length) return -1;
            sz = Number(buf.readBigUInt64BE(off + 8));
        } else if (sz === 0) {
            sz = size - off;
        }
        if (!(sz >= 8) || !Number.isFinite(sz)) return -1;
        if (type === 'mdat') return -1;
        if (type === 'moov') {
            const end = off + sz;
            return end > 0 && end < size - 16 ? end : -1;
        }
        off += sz;
    }
    return -1;
}

// 很多 TG 长片(实测占片头 moov 长片的 ~45%)把每个 GOP/音频块都单独包成了一个几十~几百 KB 的顶层 mdat 盒
//   (ftyp → moov → mdat(298KB) → mdat(80KB) → mdat(312KB) → … 上万个)。Chrome 内置的 FFmpegDemuxer 和 ffmpeg
//   解完 moov 后会沿顶层盒一直扫到 EOF,导致起播前硬拖完整个 1~3.8GB 文件直接超时。
//   只要 moov 后面紧跟两个连续 mdat,就把首个 mdat 头的 4 字节大小改成 (size - mdatOff)(>4GB 改 0 = 到文件尾):
//   文件总长和所有 stco/co64 绝对偏移 1 字节都不变,中间残留的 8 字节 mdat 头落在样本间隙里被解封装器合法忽略,起播从 30s+ 超时变成 <0.5s。
async function detectMultiMdatPatch(readBytes, moovEnd, size) {
    if (!(moovEnd > 0 && size > moovEnd + 16)) return null;
    let pos = moovEnd;
    for (let skip = 0; skip < 4; skip++) {
        if (pos + 8 > size) return null;
        const h1 = await readBytes(pos, 8);
        if (!h1 || h1.length < 8) return null;
        const sz1 = h1.readUInt32BE(0);
        const type1 = h1.toString('latin1', 4, 8);
        if ((type1 === 'free' || type1 === 'skip' || type1 === 'wide') && sz1 >= 8 && sz1 <= 65536) {
            pos += sz1;
            continue;
        }
        // 只认紧跟 moov 的 32 位小 mdat(≤8MB 且后面还有盒);排除 fMP4(moov→moof→mdat)和正常单一大 mdat
        if (type1 !== 'mdat' || sz1 < 8 || sz1 > 8 * 1024 * 1024 || pos + sz1 > size - 8) return null;
        const h2 = await readBytes(pos + sz1, 8);
        if (!h2 || h2.length < 8) return null;
        const sz2 = h2.readUInt32BE(0);
        const type2 = h2.toString('latin1', 4, 8);
        if (type2 !== 'mdat' || (sz2 > 1 && sz2 < 8)) return null;
        const rem = size - pos;
        const bytes = Buffer.alloc(4);
        bytes.writeUInt32BE(rem <= 0xffffffff ? rem : 0, 0);
        return { off: pos, bytes };
    }
    return null;
}

// 将字节补丁叠加到第 n 块(覆盖 [chunkStart, chunkStart + buf.length))上;未命中零拷贝,跨块边界也能精确切片修补
function applyBytePatch(buf, chunkStart, patch) {
    if (!patch || !patch.bytes || !patch.bytes.length || !buf || !buf.length) return buf;
    const pStart = patch.off, pEnd = pStart + patch.bytes.length;
    const ovA = Math.max(chunkStart, pStart), ovB = Math.min(chunkStart + buf.length, pEnd);
    if (ovA >= ovB) return buf;
    const out = Buffer.from(buf);
    patch.bytes.copy(out, ovA - chunkStart, ovA - pStart, ovB - pStart);
    return out;
}

const log = (...a) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), ...a);

module.exports = { loadEnv, sign, verify, sameSecret, readJson, writeJson, log, parseRange, withTimeout, moovPrefetchPlan, moovEndOf, detectMultiMdatPatch, applyBytePatch, CH_RE, SIG_LEN };
