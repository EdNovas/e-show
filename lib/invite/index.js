'use strict';
// 🎁 邀请加时长(只有 v2board 分支、开放访问的站用):没登录的人把带邀请码的分享链接发给朋友,朋友第一次来、看满 5 分钟 →
//   两边接下来 7 天每天都多看 INVITE_BONUS_MINUTES 分钟(默认 60;0 / off = 不开),几个朋友可以叠加,最多同时算 3 份。
//   · 认设备(访客记录的 vid,lib/visitor-log),不认人也不认 IP:免费时长本来就是按设备记的
//   · 邀请码 = 分享链接的 ?s=,一台设备一个,网页自己生成、来登记。会员的分享码也在 ?s= 里:朋友一样加时长,会员本来就不限时、不用加
//   · 朋友看了多久只认服务器上的访客记录(visitor_sessions.watch),每收到一份快照看一眼(onVisit);访客记录关了 / 没开 sqlite = 不送
//   · 当天剩下的时间 + 之后 7 整天(北京时间)。加了几份不另外记,拿朋友的 done_at 现算
const HOUR = 3600e3, DAY = 24 * HOUR;
const DAYS = 7, NEED = 300, MAX_GIFTS = 3;   // NEED = 朋友要看满几秒(网页文案跟着 info 的 need 走;后台面板、README 里的「5 分钟」要手改)
const NEW_CODES_PER_DAY = 5000;   // 全站每天最多登记这么多新邀请码(防刷)
const VID_RE = /^[a-z0-9]{16}$/, CODE_RE = /^[A-Za-z0-9]{6,16}$/;
const cnDayStart = (ms) => Math.floor((ms + 8 * HOUR) / DAY) * DAY - 8 * HOUR;
const endOf = (doneAt) => cnDayStart(doneAt) + (DAYS + 1) * DAY;   // 这一份到什么时候
const codeOf = (land) => { const m = /[?&]s=([A-Za-z0-9]{6,16})(?=&|#|$)/.exec(String(land || '')); return m ? m[1] : ''; };

// 不填 = 60;0 / off / 看不懂的 = 不开;最多 6 小时
function parseMinutes(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (s === '') return 60;
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.min(360, Math.max(1, Math.round(n))) : 0;
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS invite_codes (code TEXT PRIMARY KEY, vid TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, shared_at INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS invite_friends (vid TEXT PRIMARY KEY, code TEXT NOT NULL, inviter TEXT, at INTEGER NOT NULL, done_at INTEGER) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_invite_friends_inviter ON invite_friends(inviter, done_at);`;

// deps: db()=better-sqlite3 或 null;minutes = INVITE_BONUS_MINUTES 原文;memberCode(code) = 是不是会员的分享码;now
function createInvite(deps) {
    const per = parseMinutes(deps.minutes);
    const now = deps.now || Date.now;
    const memberCode = deps.memberCode || (() => false);
    const stmts = new Map();
    let ready = null, today = 0, fresh = 0;
    function db() {
        const d = per ? deps.db() : null;
        if (d && ready !== d) { d.exec(SCHEMA); stmts.clear(); ready = d; }
        return d;
    }
    const q = (d, sql) => { let s = stmts.get(sql); if (!s) stmts.set(sql, s = d.prepare(sql)); return s; };
    const quiet = (fn) => { try { const d = db(); return d ? fn(d) : null; } catch (e) { console.warn('[Invite]', e.message); return null; } };

    // 收到一份访客快照(已经合并存好的那一行)
    function onVisit(row) {
        quiet((d) => {
            const t = now();
            let f = q(d, 'SELECT done_at FROM invite_friends WHERE vid = ?').get(row.vid);
            if (f && f.done_at) return;
            if (!f) {
                const code = codeOf(row.land);
                if (!code) return;
                // 第一次来:一天以前没来过(先点开首页、过一会儿才点朋友的链接,也算)
                if (q(d, 'SELECT 1 FROM visitor_sessions WHERE vid = ? AND started < ? LIMIT 1').get(row.vid, row.started - DAY)) return;
                const own = q(d, 'SELECT vid FROM invite_codes WHERE code = ?').get(code);
                if (own ? own.vid === row.vid : !memberCode(code)) return;
                q(d, 'INSERT INTO invite_friends (vid, code, inviter, at) VALUES (?, ?, ?, ?)').run(row.vid, code, own ? own.vid : null, t);
            }
            if (watched(d, row.vid) >= NEED) q(d, 'UPDATE invite_friends SET done_at = ? WHERE vid = ?').run(t, row.vid);
        });
    }
    const watched = (d, vid) => q(d, 'SELECT SUM(watch) AS s FROM visitor_sessions WHERE vid = ?').get(vid).s || 0;

    // 网页打开分享面板时来登记邀请码(shared = 真的分享了一次)。一台设备只有一个:登记过的以服务器那个为准,别人占了的不算
    function claim(vid, code, shared) {
        if (typeof vid !== 'string' || !VID_RE.test(vid) || !CODE_RE.test(code)) return;
        quiet((d) => {
            const t = now(), day = cnDayStart(t);
            if (day !== today) { today = day; fresh = 0; }
            if (!q(d, 'SELECT 1 FROM invite_codes WHERE vid = ?').get(vid)) {
                if (fresh >= NEW_CODES_PER_DAY || memberCode(code)) return;
                fresh += q(d, 'INSERT INTO invite_codes (code, vid, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(code, vid, t).changes;
            }
            if (shared) q(d, 'UPDATE invite_codes SET shared_at = ? WHERE vid = ?').run(t, vid);
        });
    }

    // 这台设备现在的情况 → { per 每份几分钟, days, need 朋友要看几分钟, max 最多几份, code 登记过的邀请码, bonus 现在每天多几分钟, until 这个数到什么时候,
    //   shared 一天内分享过, done 几位朋友看满了, wait 几位来了还没看满, mine 我自己是不是朋友带来的('' / 'wait' 还没看满 / 'ok'), left 我还差几秒看满 };没开 = null
    function info(vid) {
        if (typeof vid !== 'string' || !VID_RE.test(vid)) return null;
        return quiet((d) => {
            const since = cnDayStart(now()) - DAYS * DAY;   // 这个时间之后看满的,那一份还在
            const me = q(d, 'SELECT done_at FROM invite_friends WHERE vid = ?').get(vid);
            const c = q(d, 'SELECT code, shared_at FROM invite_codes WHERE vid = ?').get(vid);
            const n = q(d, 'SELECT COUNT(done_at) AS done, COUNT(*) AS n FROM invite_friends WHERE inviter = ?').get(vid);
            const gifts = q(d, 'SELECT done_at FROM invite_friends WHERE inviter = ? AND done_at >= ? ORDER BY done_at DESC LIMIT ' + MAX_GIFTS).all(vid, since).map(r => r.done_at);
            if (me && me.done_at >= since) gifts.push(me.done_at);
            gifts.sort((a, b) => b - a).splice(MAX_GIFTS);
            return {
                per, days: DAYS, need: NEED / 60, max: MAX_GIFTS, code: c ? c.code : '',
                bonus: gifts.length * per, until: gifts.length ? endOf(gifts[gifts.length - 1]) : 0,
                shared: !!c && c.shared_at > now() - DAY, done: n.done, wait: n.n - n.done,
                mine: !me ? '' : me.done_at ? 'ok' : 'wait', left: me && !me.done_at ? Math.max(0, NEED - watched(d, vid)) : 0
            };
        });
    }

    // 站长后台:{ per, d30, all },各 { opened 打开过邀请的设备, shared 真分享了的, friends 带来的新朋友, done 看满 5 分钟的, member 其中会员分享带来的 }
    function stats() {
        const one = (since) => quiet((d) => Object.assign(
            q(d, 'SELECT COUNT(*) AS opened, COUNT(shared_at) AS shared FROM invite_codes WHERE at >= ?').get(since),
            q(d, 'SELECT COUNT(*) AS friends, COUNT(done_at) AS done, COUNT(*) - COUNT(inviter) AS member FROM invite_friends WHERE at >= ?').get(since)
        )) || { opened: 0, shared: 0, friends: 0, done: 0, member: 0 };
        return { per, d30: one(now() - 30 * DAY), all: one(0) };
    }
    return { per, onVisit, claim, info, stats };
}

module.exports = { createInvite, parseMinutes, codeOf, endOf };
