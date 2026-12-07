'use strict';
// 🇨🇳 腾讯4K 海外中转(经一台国内机器的 SOCKS5 出口)
//   腾讯 4K 分片按请求 IP 认地区:大陆以外(香港也算)一律 418 → 海外会员的浏览器拉不到。这里让服务器经国内机器的 SOCKS5
//   拉清单和分片,再转给浏览器。实测(2026-12-07,阿里云河源 → 美国 / 香港):国内机器自己从腾讯拉 100~230 Mbps,
//   出境只剩 20~45 Mbps;一集 4K 平均 6~7 Mbps、峰值 20+ → 同时只放得下一两个人 → 有人数上限,满了新来的换别的线路。
//
//   · 只转福盈刚解析出来的那份腾讯清单里的分片(浏览器只给序号,地址留在服务器)→ 不是开放代理;
//     会话号随机 128 位,闲 5 分钟作废。出口那头(danted)也只放行 .qq.com。
//   · 跨境单连接慢、多连接能叠速度 → 一个分片切成 2 MB 一段、4 段并发拉,按顺序边到边发;拉完当前的再顺手预取后两段。
//   · 代理设置(开关 / 地址 / 端口 / 账号 / 密码 / 同时几人)在站长后台「4K 中转」页改,存 cache.db(没 sqlite 只在内存);
//     后台没存过就用环境变量 FY_CN_SOCKS(socks5h://账号:密码@主机:端口)/ FY_CN_MAX。
//     **密码只进不出**:后台只显示「已设置」,不进日志、不进任何响应。
const net = require('net');
const tls = require('tls');
const https = require('https');
const crypto = require('crypto');

const PROBE = 'https://apd-vlive.apdcdn.tc.qq.com/defaultts.tc.qq.com/x.ts';   // 不存在的分片:国内 IP 回 403,国外 418
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHUNK = 2 * 1024 * 1024;
const PAR = 4;
const AHEAD = 2;
const ACTIVE_MS = 150e3;           // 150 秒内拉过东西 = 还在看(hls.js 最多攒 120 秒缓冲,期间不来要分片)
const IDLE_MS = 5 * 60e3;          // 闲 5 分钟会话作废
const CACHE_MAX = 400 * 1024 * 1024;
const SEG_MAX = 80 * 1024 * 1024;
const MAX_USERS_CAP = 20;
const HOST_OK = /(^|\.)qq\.com$/i;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

const err = (msg, code, extra) => Object.assign(new Error(msg), { code }, extra || {});
const bjDay = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

// socks5://账号:密码@主机:端口 → { host, port, user, pass };不对 → null
function parseSocks(s) {
    const m = /^socks5h?:\/\/(?:([^:@/]*)(?::([^@/]*))?@)?(\[[0-9a-f:]+\]|[a-z0-9.-]+):(\d{1,5})\/?$/i.exec(String(s || '').trim());
    if (!m) return null;
    const port = +m[4];
    if (!(port > 0 && port < 65536)) return null;
    let user = '', pass = '';
    try { user = decodeURIComponent(m[1] || ''); pass = decodeURIComponent(m[2] || ''); } catch (e) { return null; }
    return { host: m[3].replace(/^\[|\]$/g, ''), port, user, pass };
}
function hostOk(h) { return HOST_RE.test(h) || net.isIP(h) > 0; }

// ---------- SOCKS5(RFC 1928 / 1929):CONNECT 用域名(远程解析),账号密码可选 ----------
function socksConnect(px, dHost, dPort, timeoutMs) {
    return new Promise((resolve, reject) => {
        const s = net.connect(px.port, px.host);
        let stage = 0, buf = Buffer.alloc(0), done = false;
        const fail = (msg, code) => { if (done) return; done = true; s.destroy(); reject(err(msg, code || 'ESOCKS')); };
        const sendConnect = () => {
            const h = Buffer.from(dHost, 'utf8');
            s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([dPort >> 8, dPort & 255])]));
            stage = 2;
        };
        const onData = (d) => {
            buf = Buffer.concat([buf, d]);
            if (stage === 0) {
                if (buf.length < 2) return;
                const method = buf[1];
                buf = buf.subarray(2);
                if (method === 2 && px.user) {
                    const u = Buffer.from(px.user, 'utf8'), p = Buffer.from(px.pass || '', 'utf8');
                    s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
                    stage = 1;
                } else if (method === 0) sendConnect();
                else return fail('代理不接受这种登录方式', 'ESOCKSAUTH');
            }
            if (stage === 1) {
                if (buf.length < 2) return;
                const ok = buf[1] === 0;
                buf = buf.subarray(2);
                if (!ok) return fail('代理账号或密码不对', 'ESOCKSAUTH');
                sendConnect();
            }
            if (stage === 2) {
                if (buf.length < 5) return;
                if (buf[1] !== 0) return fail('代理拒绝连接目标(代码 ' + buf[1] + ')', 'ESOCKSREP');
                const at = buf[3];
                const need = at === 1 ? 10 : at === 4 ? 22 : at === 3 ? 7 + buf[4] : -1;
                if (need < 0) return fail('代理回了看不懂的地址', 'ESOCKS');
                if (buf.length < need) return;
                done = true;
                s.removeListener('data', onData);
                s.removeListener('error', onErr);
                s.removeListener('close', onClose);
                s.setTimeout(0);
                if (buf.length > need) s.unshift(buf.subarray(need));
                resolve(s);
            }
        };
        const onErr = (e) => fail('连不上代理(' + ((e && e.code) || 'error') + ')', 'ESOCKSNET');
        const onClose = () => fail('代理断开了连接', 'ESOCKSNET');
        s.setTimeout(timeoutMs || 12000, () => fail('连代理超时', 'ESOCKSNET'));
        s.on('error', onErr);
        s.on('close', onClose);
        s.on('data', onData);
        s.once('connect', () => s.write(Buffer.from(px.user ? [5, 2, 0, 2] : [5, 1, 0])));
    });
}

// keep-alive 的 https 代理:同一条 TLS 连接接着拉下一段,省掉每次 SOCKS + TLS 握手(跨境一次就 1 秒多)
class SocksAgent extends https.Agent {
    constructor(px) { super({ keepAlive: true, maxSockets: 12, maxFreeSockets: 8, timeout: 60e3, scheduling: 'lifo' }); this._px = px; }
    createConnection(options, cb) {
        const host = options.host || options.hostname;
        socksConnect(this._px, host, +options.port || 443, 12000).then((raw) => {
            cb(null, tls.connect({ socket: raw, servername: options.servername || host, ALPNProtocols: ['http/1.1'] }));
        }, (e) => cb(e));
        return undefined;   // 异步给 socket(Agent 支持回调形式)
    }
}

function httpGet(agent, url, headers, timeoutMs, maxBytes) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(url); } catch (e) { reject(err('bad url', 'EURL')); return; }
        if (u.protocol !== 'https:' || !HOST_OK.test(u.hostname)) { reject(err('host not allowed', 'EURL')); return; }
        const req = https.request({
            hostname: u.hostname, port: 443, path: u.pathname + u.search, method: 'GET', agent, servername: u.hostname,
            headers: Object.assign({ 'User-Agent': UA, Accept: '*/*', 'Accept-Encoding': 'identity' }, headers || {}),
        }, (res) => {
            const bufs = [];
            let n = 0;
            res.on('data', (d) => { n += d.length; if (n > maxBytes) { req.destroy(err('too big', 'EBIG')); return; } bufs.push(d); });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(bufs) }));
            res.on('error', reject);
        });
        req.setTimeout(timeoutMs || 30000, () => req.destroy(err('上游超时', 'ETIMEOUT')));
        req.on('error', reject);
        req.end();
    });
}
const httpErr = (status) => err('腾讯回 ' + status, 'EHTTP', { status });
async function getRetry(agent, url, headers, maxBytes) {
    let last;
    for (let i = 0; i < 2; i++) {
        try {
            const r = await httpGet(agent, url, headers, 30000, maxBytes || SEG_MAX);
            if (r.status >= 500) { last = httpErr(r.status); continue; }
            return r;
        } catch (e) { last = e; if (e.code === 'ESOCKSAUTH' || e.code === 'EURL') break; }
    }
    throw last;
}

// 清单:只认普通媒体清单(腾讯 4K 就是一层 TS、不加密);每个分片换成 s/<序号>.ts(相对地址,落在会话目录下)
function parseM3u8(text, baseUrl) {
    const lines = String(text || '').split(/\r?\n/);
    if (!/^#EXTM3U/.test((lines[0] || '').trim())) throw err('不是 m3u8', 'EPL');
    const out = [], segs = [];
    for (const raw of lines) {
        const l = raw.trim();
        if (!l) continue;
        if (l[0] === '#') {
            if (/^#EXT-X-(STREAM-INF|MEDIA:|I-FRAME|MAP)/i.test(l) || (/^#EXT-X-KEY/i.test(l) && !/METHOD=NONE/i.test(l))) throw err('清单格式不支持', 'EPL');
            out.push(l);
            continue;
        }
        let abs;
        try { abs = new URL(l, baseUrl).toString(); } catch (e) { throw err('分片地址不对', 'EPL'); }
        out.push('s/' + segs.length + '.ts');
        segs.push(abs);
    }
    if (!segs.length) throw err('空清单', 'EPL');
    return { text: out.join('\n') + '\n', segs };
}

// 一个分片的下载:parts 按顺序到,读的人边到边发
class SegJob {
    constructor() { this.parts = []; this.bytes = 0; this.total = null; this.done = false; this.err = null; this._w = []; this.at = Date.now(); this.doneAt = 0; }
    _wake() { const w = this._w; this._w = []; w.forEach((f) => f()); }
    push(b) { this.parts.push(b); this.bytes += b.length; this._wake(); }
    finish(e) { if (this.done) return; this.done = true; this.doneAt = Date.now(); if (e) { this.err = e; this.parts = []; this.bytes = 0; } this._wake(); }
    wait() { return new Promise((r) => this._w.push(r)); }
}

async function loadSeg(agent, url, job) {
    const first = await getRetry(agent, url, { Range: `bytes=0-${CHUNK - 1}` });
    if (first.status === 200) { job.total = first.body.length; job.push(first.body); return; }
    if (first.status !== 206) throw httpErr(first.status);
    const m = /\/(\d+)\s*$/.exec(String(first.headers['content-range'] || ''));
    const total = m ? +m[1] : NaN;
    if (!(total > 0) || total > SEG_MAX || first.body.length > total) throw err('分片大小不对', 'ESEG');
    job.total = total;
    job.push(first.body);
    const ranges = [];
    for (let a = first.body.length; a < total; a += CHUNK) ranges.push([a, Math.min(total, a + CHUNK) - 1]);
    const slots = ranges.map(() => { const d = {}; d.p = new Promise((res, rej) => { d.res = res; d.rej = rej; }); d.p.catch(() => { }); return d; });
    let next = 0, failed = null;
    const worker = async () => {
        while (next < ranges.length && !failed) {
            const i = next++;
            const [a, b] = ranges[i];
            try {
                const r = await getRetry(agent, url, { Range: `bytes=${a}-${b}` });
                if (r.status !== 206 || r.body.length !== b - a + 1) throw r.status !== 206 ? httpErr(r.status) : err('分片缺字节', 'ESEG');
                slots[i].res(r.body);
            } catch (e) {
                failed = e;
                for (let j = i; j < slots.length; j++) slots[j].rej(e);
            }
        }
    };
    for (let k = 0; k < Math.min(PAR, ranges.length); k++) worker();
    for (let i = 0; i < slots.length; i++) job.push(await slots[i].p);
}

// ---------- 主体 ----------
function createCnRelay(opts) {
    const o = opts || {};
    const getDb = typeof o.db === 'function' ? o.db : () => null;
    const env = o.env || process.env;
    const log = typeof o.log === 'function' ? o.log : (...a) => console.log('[腾讯4K中转]', ...a);

    let settings = null, source = 'none', loadedFromDb = false, memSaved = null;
    let agent = null, agentKey = '';
    const sessions = new Map();
    const pend = new Map();   // 正在开会话的人(解析 + 拉清单期间也算一个名额,防同时点进来的一起挤爆)
    let stats = { day: bjDay(), bytes: 0, segs: 0, opened: 0, busy: 0, errs: 0 };
    let lastErr = null, lastTest = null;
    const speeds = [];   // 最近几个分片从国内拉过来的速度(Mbps)

    function tableOk(d) {
        try { d.exec('CREATE TABLE IF NOT EXISTS fy_cn_relay (k TEXT PRIMARY KEY, v TEXT)'); return true; } catch (e) { return false; }
    }
    function envSettings() {
        const px = parseSocks(env.FY_CN_SOCKS);
        if (!px) return null;
        const mx = parseInt(env.FY_CN_MAX, 10);
        return { enabled: true, host: px.host, port: px.port, user: px.user, pass: px.pass, maxUsers: mx >= 1 && mx <= MAX_USERS_CAP ? mx : 2 };
    }
    function load() {
        if (settings && loadedFromDb) return settings;
        const d = getDb();
        if (d && tableOk(d)) {
            loadedFromDb = true;
            try {
                const row = d.prepare('SELECT v FROM fy_cn_relay WHERE k = ?').get('settings');
                if (row && row.v) { settings = norm(JSON.parse(row.v)); source = 'db'; return settings; }
            } catch (e) { /* 坏数据当没存过 */ }
        }
        if (memSaved) { settings = memSaved; source = 'db'; return settings; }
        const e = envSettings();
        settings = e || { enabled: false, host: '', port: 0, user: '', pass: '', maxUsers: 2 };
        source = e ? 'env' : 'none';
        return settings;
    }
    function norm(s) {
        s = s || {};
        const mx = parseInt(s.maxUsers, 10);
        return {
            enabled: !!s.enabled, host: String(s.host || '').trim(), port: parseInt(s.port, 10) || 0,
            user: String(s.user || ''), pass: String(s.pass || ''),
            maxUsers: mx >= 1 && mx <= MAX_USERS_CAP ? mx : 2,
        };
    }
    function pxOf(s) { return s && hostOk(s.host) && s.port > 0 && s.port < 65536 ? { host: s.host, port: s.port, user: s.user, pass: s.pass } : null; }
    function getAgent(s) {
        const px = pxOf(s);
        if (!px) return null;
        const k = [px.host, px.port, px.user, crypto.createHash('sha256').update(px.pass).digest('hex')].join('|');
        if (!agent || k !== agentKey) {
            if (agent) try { agent.destroy(); } catch (e) { }
            agent = new SocksAgent(px);
            agentKey = k;
        }
        return agent;
    }
    function on() { const s = load(); return !!(s.enabled && pxOf(s)); }
    function roll() { const d = bjDay(); if (stats.day !== d) stats = { day: d, bytes: 0, segs: 0, opened: 0, busy: 0, errs: 0 }; }
    function noteErr(e) { roll(); stats.errs++; lastErr = { at: Date.now(), msg: String((e && e.message) || e).slice(0, 80) }; }

    function activeUsers(now) {
        const set = new Set();
        for (const S of sessions.values()) if (now - S.last < ACTIVE_MS) set.add(S.uk);
        for (const [uk, at] of pend) if (now - at < 60e3) set.add(uk);
        return set;
    }
    function canOpen(uk) {
        if (!on()) return false;
        const a = activeUsers(Date.now());
        return a.has(uk) || a.size < load().maxUsers;
    }
    function dropSession(S) { sessions.delete(S.id); S.jobs.clear(); }

    async function fetchPlaylist(url) {
        const ag = getAgent(load());
        if (!ag) throw err('中转没配', 'ERELAYOFF');
        const r = await getRetry(ag, url, null, 4 * 1024 * 1024);
        if (r.status === 418) throw err('代理出口不是国内 IP(腾讯回 418)', 'ENOTCN', { status: 418 });
        if (r.status !== 200) throw httpErr(r.status);
        return parseM3u8(r.body.toString('utf8'), url);
    }

    // 开一个会话:url = 福盈解析出的腾讯清单;reparse() 在分片地址过期(403)时重新解析拿新清单
    async function open(a) {
        const uk = String(a.uk || '-');
        if (!on()) throw err('中转没开', 'ERELAYOFF');
        const now = Date.now();
        if (!canOpen(uk)) { roll(); stats.busy++; throw err('busy', 'EBUSY'); }
        pend.set(uk, now);
        try {
            const pl = await fetchPlaylist(a.url);
            // 同一个人最多留两个会话(换集 / 两个标签页),旧的作废
            const mine = [...sessions.values()].filter((S) => S.uk === uk).sort((x, y) => x.last - y.last);
            while (mine.length >= 2) dropSession(mine.shift());
            const id = crypto.randomBytes(16).toString('hex');
            sessions.set(id, { id, uk, url: a.url, text: pl.text, segs: pl.segs, at: now, last: now, want: 0, jobs: new Map(), reparse: a.reparse, reparsing: null, nSegs: 0, bytes: 0 });
            roll(); stats.opened++;
            return id;
        } catch (e) {
            if (e.code !== 'EBUSY') noteErr(e);
            throw e;
        } finally { pend.delete(uk); }
    }

    async function refresh(S) {
        if (!S.reparse) throw err('过期了', 'EEXPIRED');
        if (!S.reparsing) {
            S.reparsing = (async () => {
                const url = await S.reparse();
                const pl = await fetchPlaylist(url);
                S.url = url; S.segs = pl.segs; S.text = pl.text;
            })().finally(() => { setTimeout(() => { S.reparsing = null; }, 60e3); });
        }
        return S.reparsing;
    }

    function startJob(S, n) {
        const job = new SegJob();
        S.jobs.set(n, job);
        (async () => {
            const t0 = Date.now();
            try {
                const ag = getAgent(load());
                if (!ag) throw err('中转没配', 'ERELAYOFF');
                try { await loadSeg(ag, S.segs[n], job); }
                catch (e) {
                    // 腾讯分片地址过期(约 20~50 分钟)→ 重新解析一次拿新清单(扣一次解析额度,有每分钟一次的闸)
                    if (!(e && (e.status === 403 || e.status === 404 || e.status === 410) && !job.parts.length)) throw e;
                    await refresh(S);
                    await loadSeg(getAgent(load()) || ag, S.segs[n], job);
                }
                const secs = (Date.now() - t0) / 1000;
                if (job.total > 1e6 && secs > 0) { speeds.push(Math.round(job.total * 8 / 1e6 / secs * 10) / 10); while (speeds.length > 12) speeds.shift(); }
                job.finish();
            } catch (e) {
                noteErr(e);
                job.finish(e);
            }
            trim();
            pump(S);
        })();
        return job;
    }
    // 预取:一次只拉一个(当前的优先),拉完再拉下一个,最多领先 AHEAD 段
    function pump(S) {
        if (!sessions.has(S.id)) return;
        for (const j of S.jobs.values()) if (!j.done) return;
        const end = Math.min(S.segs.length - 1, S.want + AHEAD);
        for (let k = S.want; k <= end; k++) {
            const j = S.jobs.get(k);
            if (!j) { startJob(S, k); return; }
            if (j.err) return;   // 出过错的不预取,等播放器真来要
        }
    }
    function trim() {
        for (const S of sessions.values()) {
            for (const [k, j] of S.jobs) if (j.done && (k < S.want - 1 || k > S.want + AHEAD + 1 || j.err)) S.jobs.delete(k);
        }
        let total = 0;
        const all = [];
        for (const S of sessions.values()) for (const [k, j] of S.jobs) { total += j.bytes; if (j.done) all.push({ S, k, j }); }
        if (total <= CACHE_MAX) return;
        all.sort((x, y) => x.S.last - y.S.last || x.j.doneAt - y.j.doneAt);
        for (const x of all) { if (total <= CACHE_MAX) break; total -= x.j.bytes; x.S.jobs.delete(x.k); }
    }
    function sweep() {
        const now = Date.now();
        for (const S of [...sessions.values()]) if (now - S.last > IDLE_MS) dropSession(S);
        for (const [uk, at] of pend) if (now - at > 120e3) pend.delete(uk);
    }
    const timer = setInterval(sweep, 30e3);
    if (timer.unref) timer.unref();

    // ---------- 路由处理 ----------
    function sendPlaylist(id, res) {
        res.set('Cache-Control', 'no-store');
        const S = sessions.get(id);
        if (!S) return res.status(404).json({ error: 'gone' });
        S.last = Date.now();
        res.type('application/vnd.apple.mpegurl').send(S.text);
    }
    async function sendSeg(id, n, req, res) {
        res.set('Cache-Control', 'no-store');
        const S = sessions.get(id);
        if (!S) return res.status(404).json({ error: 'gone' });
        if (!(Number.isInteger(n) && n >= 0 && n < S.segs.length)) return res.status(404).json({ error: 'no such segment' });
        S.last = Date.now();
        S.want = n;
        let job = S.jobs.get(n);
        if (!job || job.err) job = startJob(S, n);
        pump(S);
        let closed = false;
        res.on('close', () => { closed = true; });
        while (job.total == null && !job.done && !closed) await job.wait();
        if (closed) return;
        if (job.err) {
            const st = job.err.code === 'ENOTCN' ? 503 : job.err.status === 403 ? 410 : 502;
            return res.status(st).json({ error: String(job.err.message || 'relay failed').slice(0, 60) });
        }
        res.status(200).set({ 'Content-Type': 'video/mp2t', 'Content-Length': String(job.total) });
        let i = 0;
        while (!closed) {
            if (i < job.parts.length) {
                const ok = res.write(job.parts[i++]);
                if (!ok) await new Promise((r) => { const f = () => { res.removeListener('drain', f); res.removeListener('close', f); r(); }; res.on('drain', f); res.on('close', f); });
                continue;
            }
            if (job.done) break;
            await job.wait();
        }
        if (closed) return;
        if (job.err) { res.destroy(); return; }
        res.end();
        roll(); stats.bytes += job.total; stats.segs++; S.nSegs++; S.bytes += job.total;
    }

    // ---------- 站长后台 ----------
    function adminState() {
        const s = load();
        const now = Date.now();
        roll();
        const act = [...sessions.values()].filter((S) => now - S.last < ACTIVE_MS).sort((x, y) => x.at - y.at);
        const users = activeUsers(now);
        return {
            settings: { enabled: s.enabled, host: s.host, port: s.port || '', user: s.user, hasPass: !!s.pass, maxUsers: s.maxUsers },
            source, dbOk: !!getDb(), on: on(), maxUsersCap: MAX_USERS_CAP,
            users: users.size,
            sessions: act.map((S, i) => ({ n: i + 1, since: S.at, last: S.last, segs: S.nSegs, bytes: S.bytes, of: S.segs.length, at: S.want })),
            stats: Object.assign({}, stats), lastErr, lastTest,
            mbps: speeds.length ? Math.round(speeds.reduce((a, b) => a + b, 0) / speeds.length * 10) / 10 : null,
        };
    }
    // patch:{ enabled, host, port, user, pass(空 = 不改), clearPass, maxUsers };host 里贴整条 socks5:// 链接也认
    function saveSettings(patch) {
        const p = patch || {};
        const cur = load();
        const next = Object.assign({}, cur);
        if (p.enabled !== undefined) next.enabled = p.enabled === true || p.enabled === 'true';
        if (p.host !== undefined) {
            const h = String(p.host || '').trim();
            const px = /^socks5h?:\/\//i.test(h) ? parseSocks(h) : null;
            if (/^socks5h?:\/\//i.test(h) && !px) throw err('socks5 链接格式不对(socks5://账号:密码@主机:端口)', 'EBAD', { status: 400 });
            if (px) { next.host = px.host; next.port = px.port; if (px.user) next.user = px.user; if (px.pass) next.pass = px.pass; }
            else {
                if (h && !hostOk(h)) throw err('地址不对:填 IP 或域名', 'EBAD', { status: 400 });
                next.host = h;
            }
        }
        if (p.port !== undefined && !(p.host && /^socks5h?:\/\//i.test(String(p.host).trim()))) {
            const pt = parseInt(p.port, 10);
            if (p.port !== '' && !(pt > 0 && pt < 65536)) throw err('端口不对', 'EBAD', { status: 400 });
            next.port = pt || 0;
        }
        if (p.user !== undefined) {
            const u = String(p.user || '');
            if (Buffer.byteLength(u) > 255) throw err('账号太长', 'EBAD', { status: 400 });
            next.user = u;
        }
        if (p.clearPass) next.pass = '';
        else if (typeof p.pass === 'string' && p.pass !== '') {
            if (Buffer.byteLength(p.pass) > 255) throw err('密码太长', 'EBAD', { status: 400 });
            next.pass = p.pass;
        }
        if (p.maxUsers !== undefined) {
            const mx = parseInt(p.maxUsers, 10);
            if (!(mx >= 1 && mx <= MAX_USERS_CAP)) throw err('同时人数要在 1~' + MAX_USERS_CAP + ' 之间', 'EBAD', { status: 400 });
            next.maxUsers = mx;
        }
        if (next.enabled && !pxOf(next)) throw err('要开中转,先填好地址和端口', 'EBAD', { status: 400 });
        const n = norm(next);
        const d = getDb();
        if (d && tableOk(d)) d.prepare('INSERT INTO fy_cn_relay (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('settings', JSON.stringify(n));
        else memSaved = n;
        settings = n; source = 'db'; loadedFromDb = !!d;
        lastTest = null;
        if (!n.enabled) for (const S of [...sessions.values()]) dropSession(S);
        getAgent(n);   // 设置变了 → 换新连接池
        log('设置已更新:' + (n.enabled ? '开' : '关') + ',同时 ' + n.maxUsers + ' 人');
        return adminState();
    }
    // 测试:经代理向腾讯要一个不存在的分片 —— 403 = 出口在国内(能用),418 = 不在国内
    async function test() {
        const s = load();
        const px = pxOf(s);
        const t0 = Date.now();
        if (!px) { lastTest = { at: t0, ok: false, msg: '还没填地址和端口' }; return adminState(); }
        const ag = new SocksAgent(px);
        try {
            const r = await httpGet(ag, PROBE, null, 15000, 256 * 1024);
            const ms = Date.now() - t0;
            if (r.status === 418) lastTest = { at: t0, ok: false, ms, status: 418, msg: '连得上,但出口不是国内 IP(腾讯回 418),放不了腾讯 4K' };
            else if (r.status >= 500) lastTest = { at: t0, ok: false, ms, status: r.status, msg: '腾讯回 ' + r.status + ',过会儿再试' };
            else lastTest = { at: t0, ok: true, ms, status: r.status, msg: '能用:出口在国内(腾讯回 ' + r.status + '),用时 ' + ms + ' ms' };
        } catch (e) {
            lastTest = { at: t0, ok: false, ms: Date.now() - t0, msg: String((e && e.message) || e).slice(0, 80) };
        } finally { try { ag.destroy(); } catch (e) { } }
        return adminState();
    }

    function stop() { clearInterval(timer); for (const S of [...sessions.values()]) dropSession(S); if (agent) try { agent.destroy(); } catch (e) { } }

    return { on, canOpen, open, sendPlaylist, sendSeg, adminState, saveSettings, test, stop, _sessions: sessions };
}

module.exports = { createCnRelay, _internal: { parseSocks, parseM3u8, socksConnect, SocksAgent, httpGet, loadSeg, SegJob, hostOk } };
