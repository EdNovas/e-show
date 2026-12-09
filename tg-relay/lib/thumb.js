'use strict';
// TG 封面质量检测与真实画面补抓:
//   很多 Telegram 频道传的视频首帧是纯黑 / 纯白淡入(或根本没带缩略图),自带缩略图就是一张纯黑 / 纯白图。
//   1. analyzeLuma / isBlankLuma / inspectJpeg:把缩略图缩成 32x32 灰度算亮度均值 / 标准差 / 黑白像素占比,识别纯黑 / 纯白 / 纯单色图;
//   2. fromPreview:本地已有卡片预览片(data/previews/*.mp4)时直接挑一帧(0 TG 流量、~40ms);
//   3. fromVideo:用 ffmpeg 从本机 /v/ 跳到片中(避开片头淡入)抓一帧 480px 封面,并发受限 + 预热 moov,抓到还是黑的再换更往后的时间点重试一次。
//   没装 ffmpeg → ok=false(退回旧逻辑,不拦正常封面)。
const { spawn, spawnSync } = require('child_process');
const { log } = require('./common');

const FAIL_MS = 10 * 60e3;
const MAX_JPEG_BYTES = 2 * 1024 * 1024;
const TRANSIENT_RE = /no-account|FLOOD|SLOWMODE|timeout|timed out|ETIMEDOUT|5XX|503|502|ECONNRESET|ECONNREFUSED|busy|SIGKILL/i;

function thumbErr(code, msg, transient) {
    const e = new Error(msg || code);
    e.thumbCode = code;
    if (transient || code === 'busy') e.transient = true;
    return e;
}

function isTransientErr(e) {
    if (!e) return false;
    if (e.transient || e.thumbCode === 'busy' || e.code === 'no-account' || e.code === 'ETIMEDOUT') return true;
    const msg = String(e.errorMessage || e.message || e);
    return TRANSIENT_RE.test(msg);
}

// 32x32 灰度缓冲 → 均值 / 标准差 / 极暗(<=16)与极亮(>=240)像素占比
function analyzeLuma(raw) {
    if (!raw || !raw.length) return null;
    const n = raw.length;
    let sum = 0, dark = 0, bright = 0;
    for (let i = 0; i < n; i++) {
        const v = raw[i];
        sum += v;
        if (v <= 16) dark++;
        if (v >= 240) bright++;
    }
    const mean = sum / n;
    let vsum = 0;
    for (let i = 0; i < n; i++) {
        const d = raw[i] - mean;
        vsum += d * d;
    }
    return { mean, std: Math.sqrt(vsum / n), darkPct: dark / n, brightPct: bright / n };
}

// 纯黑 / 纯白 / 单色空封面判据(对正常偏暗的夜景实测 std > 20 且 darkPct < 0.75,不会误杀)
function isBlankLuma(st) {
    if (!st) return false;
    if (st.std < 12) return true;
    if ((st.mean < 20 && st.std < 22) || st.darkPct >= 0.93) return true;
    if ((st.mean > 235 && st.std < 22) || st.brightPct >= 0.93) return true;
    return false;
}

// 挑 1~2 个抓帧时间点(秒):跳过片头黑屏 / Logo,长片也不必跳太远
function thumbTimestamps(dur) {
    const d = Number(dur) || 0;
    if (d <= 0) return [5];
    if (d < 20) return [+(Math.max(1, d * 0.4)).toFixed(1)];
    if (d < 90) return [+(d * 0.25).toFixed(1), +(d * 0.55).toFixed(1)];
    const t1 = Math.max(15, Math.min(Math.round(d * 0.18), 420));
    const t2 = Math.max(t1 + 15, Math.min(Math.round(d * 0.42), 1200));
    return t2 < d - 5 ? [t1, t2] : [t1];
}

const isValidJpeg = (buf) => !!(buf && buf.length >= 256 && buf[0] === 0xff && buf[1] === 0xd8);

class ThumbExtractor {
    // o: { ffmpeg, par, queueMax, timeoutMs, probeTimeoutMs, meta(ch,id), srcUrl(ch,id), previewFile(ch,id), prefetch(ch,id,meta,ss) }
    constructor(o) {
        o = o || {};
        this.bin = o.ffmpeg || 'ffmpeg';
        this.par = Math.max(1, o.par || 2);
        this.queueMax = Math.max(0, o.queueMax == null ? 24 : o.queueMax);
        this.timeoutMs = o.timeoutMs || 35e3;
        this.probeTimeoutMs = o.probeTimeoutMs || 5e3;
        this.meta = o.meta || null;
        this.srcUrl = o.srcUrl || null;
        this.previewFile = o.previewFile || null;
        this.prefetch = o.prefetch || null;
        this.ok = false;
        this.running = 0;
        this.waiting = [];
        this.failed = new Map();
        this.fromPv = 0;
        this.fromSib = 0;
        this.fromVid = 0;
        this.blankKept = 0;
        this.fails = 0;
    }

    init() {
        let r = null;
        try { r = spawnSync(this.bin, ['-hide_banner', '-version'], { timeout: 10e3, encoding: 'utf8' }); } catch (_) { r = null; }
        this.ok = !!(r && r.status === 0);
        if (!this.ok) log('[thumb] 没找到 ffmpeg:跳过黑白封面自动补抓');
    }

    stat() {
        return {
            ok: this.ok, running: this.running, waiting: this.waiting.length,
            fromPv: this.fromPv, fromSib: this.fromSib, fromVid: this.fromVid, blankKept: this.blankKept, fails: this.fails,
        };
    }

    // 判一张图片是不是纯黑 / 纯白 / 纯单色;异常时从宽返回 blank:false(绝不把好封面误丢)
    inspectJpeg(buf) {
        if (!buf || !buf.length) return Promise.resolve({ blank: true, stats: null });
        if (!this.ok) return Promise.resolve({ blank: false, stats: null });
        return new Promise((resolve) => {
            let done = false;
            const fin = (res) => { if (!done) { done = true; resolve(res); } };
            const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1', '-vf', 'scale=32:32,format=gray', '-f', 'rawvideo', 'pipe:1'];
            let p;
            try { p = spawn(this.bin, args, { stdio: ['pipe', 'pipe', 'ignore'] }); } catch (_) { return fin({ blank: false, stats: null }); }
            const chunks = [];
            let len = 0;
            const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) { /* 已退出 */ } fin({ blank: false, stats: null }); }, this.probeTimeoutMs);
            if (t.unref) t.unref();
            p.stdout.on('data', (d) => { if (len < 4096) { chunks.push(d); len += d.length; } });
            p.stdin.on('error', () => {});
            p.on('error', () => { clearTimeout(t); fin({ blank: false, stats: null }); });
            p.on('close', (code) => {
                clearTimeout(t);
                if (code !== 0 || len < 64) return fin({ blank: false, stats: null });
                const stats = analyzeLuma(Buffer.concat(chunks));
                fin({ blank: isBlankLuma(stats), stats });
            });
            try { p.stdin.end(buf); } catch (_) { /* EPIPE */ }
        });
    }

    _runFfmpegCapture(args, timeoutMs) {
        return new Promise((resolve, reject) => {
            let err = '', timedOut = false;
            let p;
            try { p = spawn(this.bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(thumbErr('failed', 'spawn ' + e.code)); }
            const chunks = [];
            let len = 0;
            const t = setTimeout(() => {
                timedOut = true;
                try { p.kill('SIGKILL'); } catch (_) { /* 已退出 */ }
            }, timeoutMs);
            if (t.unref) t.unref();
            p.stdout.on('data', (d) => {
                len += d.length;
                if (len <= MAX_JPEG_BYTES) chunks.push(d);
            });
            p.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
            p.on('error', (e) => { clearTimeout(t); reject(thumbErr('failed', 'spawn ' + e.code)); });
            p.on('close', (code, sig) => {
                clearTimeout(t);
                if (code === 0 && len > 0 && len <= MAX_JPEG_BYTES) return resolve(Buffer.concat(chunks));
                const tail = err.trim().split('\n').pop() || '';
                const why = timedOut ? 'ffmpeg timeout' : (sig ? 'ffmpeg ' + sig : 'ffmpeg ' + code + (tail ? ' ' + tail.slice(0, 120) : ''));
                reject(thumbErr('failed', why, timedOut || TRANSIENT_RE.test(why)));
            });
        });
    }

    // Tier 1:从本地已缓存的卡片预览片里直接挑代表帧(0 TG 流量、~40ms)
    async fromPreview(previewPath) {
        if (!this.ok || !previewPath) return null;
        for (const [ss, n] of [[2.5, 24], [0, 16]]) {
            try {
                const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-ss', String(ss), '-i', previewPath,
                    '-frames:v', '1', '-vf', `thumbnail=n=${n},scale='min(480,iw)':-2`, '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'];
                const buf = await this._runFfmpegCapture(args, 8e3);
                if (isValidJpeg(buf) && !(await this.inspectJpeg(buf)).blank) {
                    this.fromPv++;
                    return buf;
                }
            } catch (_) { /* 换 ss=0 或退回下一层 */ }
        }
        return null;
    }

    _slot() {
        if (this.running < this.par) { this.running++; return Promise.resolve(); }
        return new Promise((resolve) => this.waiting.push(resolve));
    }
    _release() {
        const next = this.waiting.shift();
        if (next) next(); else this.running--;
    }

    // Tier 3:从本机 /v/ 跳到片中抓一帧 480px 封面(先预热 moov + 目标块;第一帧仍黑再换第二个时间点)
    async fromVideo(ch, id) {
        if (!this.ok) throw thumbErr('no-ffmpeg');
        const key = String(ch).toLowerCase() + '_' + id;
        const f = this.failed.get(key);
        if (f && Date.now() - f.at < FAIL_MS) throw thumbErr('failed', f.why);
        if (this.running >= this.par && this.waiting.length >= this.queueMax) throw thumbErr('busy', 'busy', true);
        await this._slot();
        try {
            const t0 = Date.now();
            const meta = await this.meta(ch, id);
            const times = thumbTimestamps(meta && meta.dur);
            const url = this.srcUrl(ch, id);
            let best = null, lastErr = null;
            for (const ss of times) {
                if (this.prefetch) { try { this.prefetch(ch, id, meta, ss); } catch (_) { /* 只是预热 */ } }
                try {
                    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-rw_timeout', '25000000',
                        '-headers', 'X-Relay-Preview: 1\r\n', '-ss', String(ss), '-i', url,
                        '-frames:v', '1', '-vf', "scale='min(480,iw)':-2", '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'];
                    const buf = await this._runFfmpegCapture(args, this.timeoutMs);
                    if (!isValidJpeg(buf)) { lastErr = thumbErr('failed', 'invalid-jpeg'); continue; }
                    const ins = await this.inspectJpeg(buf);
                    if (!ins.blank) {
                        this.fromVid++;
                        log('[thumb]', ch + '/' + id, '抽帧 @' + ss + 's', (buf.length / 1024).toFixed(0) + 'KB', ((Date.now() - t0) / 1000).toFixed(1) + 's');
                        return { buf, blank: false };
                    }
                    if (!best || (ins.stats && (!best.stats || ins.stats.std > best.stats.std))) best = { buf, stats: ins.stats };
                } catch (e) {
                    lastErr = e;
                    if (isTransientErr(e)) throw e;
                }
            }
            if (best) return { buf: best.buf, blank: true };
            throw lastErr || thumbErr('failed', 'empty');
        } catch (e) {
            if (!isTransientErr(e) && !/not-found|not-video|MSG_ID_INVALID|CHANNEL_INVALID/.test(String((e && (e.errorMessage || e.message)) || ''))) {
                this.failed.set(key, { at: Date.now(), why: String((e && e.message) || 'error').slice(0, 60) });
                if (this.failed.size > 5000) this.failed.delete(this.failed.keys().next().value);
                this.fails++;
            }
            throw e;
        } finally {
            this._release();
        }
    }
}

module.exports = { ThumbExtractor, analyzeLuma, isBlankLuma, thumbTimestamps, isTransientErr };
