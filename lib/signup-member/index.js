'use strict';
// 🎁 注册送会员(参考 v2board-integration 分支):新注册的 VPN 账号,注册后 N 天内没买套餐也是全站会员(SIGNUP_MEMBER_DAYS,默认 7 天;0 / off = 不送)。
//   · 注册时间只认面板 /api/v1/user/info 的 created_at。本站不记「送没送过」:同一个邮箱的注册时间不会变,自然只有一次。
//   · 到期时间跟着令牌走(server.js v2bTokenInfo 的 exp),到点服务器就不认了,不用另外扫。
//   · 表 signup_members 只给站长看效果:用过这几天的账号有多少、后来多少买了套餐。没开 sqlite 就不记,会员照样送。
const DAY = 86400e3;
const ENDED_DAYS = 30;   // 注册 30 天内来登录都告诉他「送的几天到期了」;更久的按普通没套餐说

// 不填 = 7;0 / off / 看不懂的 = 不送;最多 30
function parseDays(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (s === '') return 7;
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.min(30, Math.max(1, Math.round(n))) : 0;
}

// 面板的注册时间(秒)→ { until } 还在送的期限里 / { ended: true } 刚过期 / null 不沾边(没开、时间读不出来、早就注册了)
//   时间比现在晚一天以上的当读不出来:不然面板给个毫秒数,就成了几万年的会员
function giftOf(createdAt, days, now) {
    const at = Number(createdAt) * 1000, t = now == null ? Date.now() : now;
    if (!(days > 0) || !(at > 0) || at > t + DAY) return null;
    const until = at + days * DAY;
    if (t < until) return { at, until };
    return t < at + ENDED_DAYS * DAY ? { at, ended: true } : null;
}

const SCHEMA = 'CREATE TABLE IF NOT EXISTS signup_members (user_token TEXT PRIMARY KEY, reg_at INTEGER, first_at INTEGER, paid_at INTEGER) WITHOUT ROWID';

// deps: db()=better-sqlite3 或 null;days = SIGNUP_MEMBER_DAYS 原文
function createSignupMember(deps) {
    const days = parseDays(deps && deps.days);
    let ready = null;
    function db() {
        const d = deps && typeof deps.db === 'function' ? deps.db() : null;
        if (d && ready !== d) { d.exec(SCHEMA); ready = d; }
        return d;
    }
    // 统计写不进去绝不影响登录
    const quiet = (fn) => { try { const d = db(); return d ? fn(d) : null; } catch (e) { console.warn('[SignupMember]', e.message); return null; } };
    return {
        days,
        giftOf: (createdAt, now) => giftOf(createdAt, days, now),
        // 送的会员登进来了(只记第一次)
        used: (token, regAt) => quiet((d) => d.prepare('INSERT INTO signup_members (user_token, reg_at, first_at) VALUES (?, ?, ?) ON CONFLICT(user_token) DO NOTHING').run(token, regAt, Date.now())),
        // 套餐有效地登进来了:以前用过送的 → 算「后来买了」(只记第一次)
        paid: (token) => quiet((d) => d.prepare('UPDATE signup_members SET paid_at = ? WHERE user_token = ? AND paid_at IS NULL').run(Date.now(), token)),
        // → { days, d30: { used, paid }, all: { used, paid } }
        stats: () => {
            const r = quiet((d) => d.prepare('SELECT COUNT(*) AS n, COUNT(paid_at) AS p, COALESCE(SUM(first_at >= @t), 0) AS n30, COALESCE(SUM(first_at >= @t AND paid_at IS NOT NULL), 0) AS p30 FROM signup_members').get({ t: Date.now() - 30 * DAY })) || {};
            return { days, d30: { used: r.n30 || 0, paid: r.p30 || 0 }, all: { used: r.n || 0, paid: r.p || 0 } };
        }
    };
}

module.exports = { createSignupMember, giftOf, parseDays };
