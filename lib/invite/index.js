'use strict';
// 🎁 邀请加时长(参考 v2board-integration 分支,隐私精简版——不存 IP 与看片明细):
//   没登录的人把带邀请码(?s=)的分享链接发给朋友,朋友第一次来(1 天前未见过该设备号)、实播看满 5 分钟 →
//   两边当天剩下的时间 + 之后 7 整天(北京时间)每天都多看 INVITE_BONUS_MINUTES 分钟(成人站默认 30;0 / off = 不开),
//   几个朋友可以叠加,最多同时算 3 份(即最多每天 +90 分钟)。
//   · 认设备号(vid,16 位小写字母数字),不认 IP 也不记具体片名;免费时长本来就是按设备记的
//   · 会员的分享码(share_links 表)也能当邀请码:新朋友看满 5 分钟照样给朋友加时长(会员本来不限时)
//   · 朋友看了多久由服务器按真实流逝时间(wall-clock)封顶累计:单次上报最多认 90 秒且不能超过距上次上报经过的秒数 + 5 秒,防瞬发伪造 300 秒
const HOUR = 3600e3, DAY = 24 * HOUR;
const DAYS = 7, NEED = 300, MAX_GIFTS = 3;
const NEW_CODES_PER_DAY = 5000;   // 全站每天最多登记这么多新邀请码(防刷)
const MAX_STEP_SEC = 90;          // 单次心跳最多计入的播放秒数
const STEP_SLACK_SEC = 5;         // 允许网络抖动余量
const VID_RE = /^[a-z0-9]{16}$/, CODE_RE = /^[A-Za-z0-9]{6,16}$/;
const cnDayStart = (ms) => Math.floor((ms + 8 * HOUR) / DAY) * DAY - 8 * HOUR;
const endOf = (doneAt) => cnDayStart(doneAt) + (DAYS + 1) * DAY;
const codeOf = (land) => { const m = /[?&]s=([A-Za-z0-9]{6,16})(?=&|#|$)/.exec(String(land || '')); return m ? m[1] : ''; };

// 不填 = 30(成人站默认);0 / off / 看不懂的 = 不开;最多 6 小时
function parseMinutes(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (s === '') return 30;
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.min(360, Math.max(1, Math.round(n))) : 0;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS invite_seen (vid TEXT PRIMARY KEY, first_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS invite_codes (code TEXT PRIMARY KEY, vid TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, shared_at INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS invite_friends (vid TEXT PRIMARY KEY, code TEXT NOT NULL, inviter TEXT, at INTEGER NOT NULL, watched INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL DEFAULT 0, done_at INTEGER) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_invite_friends_inviter ON invite_friends(inviter, done_at);
`;

// deps: db()=better-sqlite3 或 null;minutes = INVITE_BONUS_MINUTES 原文;memberCode(code) = 是不是会员分享码;now
function createInvite(deps) {
    const per = parseMinutes(deps && deps.minutes);
    const now = (deps && deps.now) || Date.now;
    const memberCode = (deps && deps.memberCode) || (() => false);
    const stmts = new Map();
    let ready = null, today = 0, fresh = 0;

    function db() {
        const d = per && deps && typeof deps.db === 'function' ? deps.db() : null;
        if (d && ready !== d) { d.exec(SCHEMA); stmts.clear(); ready = d; }
        return d;
    }
    const q = (d, sql) => { let s = stmts.get(sql); if (!s) stmts.set(sql, s = d.prepare(sql)); return s; };
    const quiet = (fn) => { try { const d = db(); return d ? fn(d) : null; } catch (e) { console.warn('[Invite]', e.message); return null; } };

    // 记录设备首次出现时间(不记 IP/UA,仅用于判定「是不是 24 小时内的新访客」)
    function touchIn(d, vid, t) {
        q(d, 'INSERT INTO invite_seen (vid, first_at) VALUES (?, ?) ON CONFLICT(vid) DO NOTHING').run(vid, t);
        const r = q(d, 'SELECT first_at FROM invite_seen WHERE vid = ?').get(vid);
        return r ? r.first_at : t;
    }

    function touch(vid) {
        if (typeof vid !== 'string' || !VID_RE.test(vid)) return;
        quiet((d) => touchIn(d, vid, now()));
    }

    // 绑定被邀请关系(新访客首次带着有效 ?s= 进站):不认自己邀自己、不认 24 小时以前就来过的老设备
    function bindIn(d, vid, code, t) {
        if (typeof code !== 'string' || !CODE_RE.test(code)) return null;
        const exist = q(d, 'SELECT vid, watched, last_at, done_at FROM invite_friends WHERE vid = ?').get(vid);
        if (exist) return exist;
        const firstAt = touchIn(d, vid, t);
        if (firstAt < t - DAY) return null;   // 一天以前就来过的老设备不算新朋友
        const own = q(d, 'SELECT vid FROM invite_codes WHERE code = ?').get(code);
        if (own ? own.vid === vid : !memberCode(code)) return null;
        q(d, 'INSERT INTO invite_friends (vid, code, inviter, at, watched, last_at) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT(vid) DO NOTHING')
            .run(vid, code, own ? own.vid : null, t, t);
        return q(d, 'SELECT vid, watched, last_at, done_at FROM invite_friends WHERE vid = ?').get(vid);
    }

    function bind(vid, code) {
        if (typeof vid !== 'string' || !VID_RE.test(vid) || typeof code !== 'string' || !CODE_RE.test(code)) return;
        quiet((d) => bindIn(d, vid, code, now()));
    }

    // 上报被邀请朋友的实播增量秒数(服务端按真实墙钟间隔封顶,防秒刷 300s)
    function recordWatch(vid, addSec, refCode) {
        if (typeof vid !== 'string' || !VID_RE.test(vid)) return;
        const rawSec = Number(addSec);
        quiet((d) => {
            const t = now();
            let f = q(d, 'SELECT vid, watched, last_at, done_at FROM invite_friends WHERE vid = ?').get(vid);
            if (!f && refCode) f = bindIn(d, vid, refCode, t);
            if (!f || f.done_at) return;
            if (!(rawSec > 0) || !Number.isFinite(rawSec)) return;
            const prevAt = f.last_at || f.at || t;
            const elapsed = Math.max(0, Math.floor((t - prevAt) / 1000));
            const cap = Math.min(MAX_STEP_SEC, elapsed + STEP_SLACK_SEC);
            const inc = Math.max(0, Math.min(Math.round(rawSec), cap));
            if (!(inc > 0)) return;
            const total = (f.watched || 0) + inc;
            if (total >= NEED) {
                q(d, 'UPDATE invite_friends SET watched = ?, last_at = ?, done_at = ? WHERE vid = ? AND done_at IS NULL')
                    .run(total, t, t, vid);
            } else {
                q(d, 'UPDATE invite_friends SET watched = ?, last_at = ? WHERE vid = ? AND done_at IS NULL')
                    .run(total, t, vid);
            }
        });
    }

    // 网页打开分享面板时登记邀请码(shared = 真的分享了一次)。一台设备只认第一个码;别人占了或撞了会员分享码的不算
    function claim(vid, code, shared) {
        if (typeof vid !== 'string' || !VID_RE.test(vid) || typeof code !== 'string' || !CODE_RE.test(code)) return;
        quiet((d) => {
            const t = now(), day = cnDayStart(t);
            touchIn(d, vid, t);
            if (day !== today) { today = day; fresh = 0; }
            if (!q(d, 'SELECT 1 FROM invite_codes WHERE vid = ?').get(vid)) {
                if (fresh >= NEW_CODES_PER_DAY || memberCode(code)) return;
                fresh += q(d, 'INSERT INTO invite_codes (code, vid, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(code, vid, t).changes;
            }
            if (shared) q(d, 'UPDATE invite_codes SET shared_at = ? WHERE vid = ?').run(t, vid);
        });
    }

    // 这台设备现在的情况 → { per 每份几分钟, days, need 朋友要看几分钟, max 最多几份, code, bonus, until, shared, done, wait, mine, left };没开 = null
    function info(vid) {
        if (typeof vid !== 'string' || !VID_RE.test(vid)) return null;
        return quiet((d) => {
            const t = now();
            touchIn(d, vid, t);
            const since = cnDayStart(t) - DAYS * DAY;
            const me = q(d, 'SELECT watched, done_at FROM invite_friends WHERE vid = ?').get(vid);
            const c = q(d, 'SELECT code, shared_at FROM invite_codes WHERE vid = ?').get(vid);
            const n = q(d, 'SELECT COUNT(done_at) AS done, COUNT(*) AS n FROM invite_friends WHERE inviter = ?').get(vid);
            const gifts = q(d, 'SELECT done_at FROM invite_friends WHERE inviter = ? AND done_at >= ? ORDER BY done_at DESC LIMIT ' + MAX_GIFTS).all(vid, since).map(r => r.done_at);
            if (me && me.done_at >= since) gifts.push(me.done_at);
            gifts.sort((a, b) => b - a).splice(MAX_GIFTS);
            return {
                per, days: DAYS, need: NEED / 60, max: MAX_GIFTS, code: c ? c.code : '',
                bonus: gifts.length * per, until: gifts.length ? endOf(gifts[gifts.length - 1]) : 0,
                shared: !!c && c.shared_at > t - DAY, done: n.done, wait: n.n - n.done,
                mine: !me ? '' : me.done_at ? 'ok' : 'wait', left: me && !me.done_at ? Math.max(0, NEED - (me.watched || 0)) : 0
            };
        });
    }

    // 站长后台:{ per, d30, all },各 { opened, shared, friends, done, member }
    function stats() {
        const one = (since) => quiet((d) => Object.assign(
            q(d, 'SELECT COUNT(*) AS opened, COUNT(shared_at) AS shared FROM invite_codes WHERE at >= ?').get(since),
            q(d, 'SELECT COUNT(*) AS friends, COUNT(done_at) AS done, COUNT(*) - COUNT(inviter) AS member FROM invite_friends WHERE at >= ?').get(since)
        )) || { opened: 0, shared: 0, friends: 0, done: 0, member: 0 };
        return { per, d30: one(now() - 30 * DAY), all: one(0) };
    }

    return { per, touch, bind, recordWatch, claim, info, stats };
}

module.exports = { createInvite, parseMinutes, codeOf, endOf, NEED, DAYS, MAX_GIFTS };
