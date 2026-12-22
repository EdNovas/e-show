'use strict';
// ✉️ 反馈 / 求片有回复时发邮件提醒(server.js 的反馈中心用)。SMTP_HOST / SMTP_USER / SMTP_PASS / MAIL_FROM 配齐才开;
//   没配 = 整个关着:前端不出邮箱栏、不收邮箱,回复照旧只在站内看。
//   · 发给谁:提交时自己填的邮箱(选填;访客、独立密码用户);机场账号没填就用登录邮箱(要和令牌里的哈希对得上,见 deps.accountEmail)
//   · 什么时候发:站长把状态改成 已解决(已提供)/ 需补充 / 不处理(无法提供),等 1 分钟再发 —— 同一个邮箱这段时间里的几条合成一封;
//     点错马上改过来的,发出去的也是最后那个结果(发之前重新读库;又改回「处理中」/ 删掉的就不发了)
//   · 没发出去:连不上、对方说稍后再试 → 过 1、5、30 分钟各再试一次;对方明确拒收 → 记下原因,后台那张卡上看得到,能再发一次
//   · 状态存在 content_requests.mail(JSON:{ s: queued | sent | fail, at, e }),排着队时重启也会接着发
//   · 信里不放用户自己写的描述,片名里带网址的也不放:邮箱是随手填的,不能让人借这里往别人邮箱里塞广告
//   · 日志里只写打码的邮箱
const smtp = require('./smtp');
const { cleanEmail, maskEmail } = smtp;

const SEND_ST = ['fulfilled', 'need_info', 'rejected'];
const DAY = 864e5;
const MAX_ADDR_DAY = 6, MAX_DAY = 300;          // 一天最多给同一个邮箱几封 / 全站几封(正常一天就几封,防出错时狂发)
const RETRY = [60e3, 5 * 60e3, 30 * 60e3];
const STALE = 3 * DAY;                          // 停机太久、排队超过 3 天的不再补发
const COLS = 'id, user_token, user_label, name, status, fulfill_link, fulfill_note, created_at, kind, ctx, email, site, mail';

// ---------- 信的内容 ----------
const ST_TEXT = {
    request: { fulfilled: '已提供', need_info: '需补充信息', rejected: '暂时无法提供' },
    other: { fulfilled: '已解决', need_info: '需补充信息', rejected: '暂不处理' }
};
const NO_NOTE = {
    request: { fulfilled: '这部片已经找到了。', need_info: '现在的信息还不能确定是哪一部，请补充年份、外文名或者导演主演。', rejected: '暂时没有找到片源。' },
    other: { fulfilled: '已经处理好了。', need_info: '需要你再补充一些信息。', rejected: '这个暂时没法处理。' }
};
const URLISH = /https?:|www\.|\/\/|[a-z0-9-]\.(?:com|net|org|cn|cc|top|xyz|vip|icu|club|shop|site|online|info|me|io|tv|co|link|app|ru|tk|fun|live|pro)(?![a-z])/i;
// 用户填的短文字(片名 / 集数 / 建议的第一句):去掉控制字符、截短;带网址的整个不用
function userText(s, max) {
    const t = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
    if (!t || URLISH.test(t)) return '';
    const a = Array.from(t);
    return a.length > max ? a.slice(0, max).join('') + '…' : t;
}
const pad = n => String(n).padStart(2, '0');
function bjTime(ts) {
    const d = new Date(Number(ts) + 8 * 3600e3);
    return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// 站长写的话:原样显示,里面的网址能点
const LINK_RE = /(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)/;
const richText = s => String(s).split(LINK_RE).map((x, i) => i % 2 ? `<a href="${esc(x)}" style="color:#c40812">${esc(x)}</a>` : esc(x)).join('');

function itemOf(r, site) {
    const kind = r.kind === 'playback' || r.kind === 'other' ? r.kind : 'request';
    const k = kind === 'request' ? 'request' : 'other';
    const name = userText(r.name, 60);
    let ep = '';
    if (kind === 'playback') { try { ep = userText((JSON.parse(r.ctx || '{}') || {}).ep, 30); } catch (e) { } }
    let link = String(r.fulfill_link || '').trim();
    if (/^\/(?!\/)/.test(link)) link = site ? site + link : '';
    if (!/^(https?:|magnet:|ed2k:|thunder:)/i.test(link)) link = '';
    return {
        kind, name, status: r.status, link, ep,
        title: kind === 'request' ? '求片' + (name ? `《${name}》` : '') : kind === 'playback' ? '播放问题' + (name ? `《${name}》${ep}` : '') : '建议' + (name ? `「${name}」` : ''),
        st: ST_TEXT[k][r.status], at: bjTime(r.created_at),
        note: String(r.fulfill_note || '').trim() || NO_NOTE[k][r.status]
    };
}
function subjectOf(items) {
    if (items.length > 1) return `你提交的 ${items.length} 条反馈有回复了`;
    const x = items[0], n = x.name ? `《${x.name}》` : '';
    if (x.kind === 'other') return x.status === 'need_info' ? '你的建议需要补充一点信息' : '你的建议有回复了';
    if (x.status === 'need_info') return x.kind === 'request' ? `你求的片${n}需要补充一点信息` : `${n || '你反馈'}的播放问题需要补充一点信息`;
    if (x.kind === 'request') return x.status === 'fulfilled' ? `你想看的${n || '片'}找到了` : `你求的片${n}有回复了`;
    return `${n || '你反馈'}的播放问题有回复了`;
}
// rows:这封信里的几条(已按提交时间排好);site:https://域名('' = 不知道,信里就不放链接)
//   fb:反馈中心开着没有(关着时站内那块叫「我的求片」,入口叫「求片」)
function compose(rows, { siteName, site, fb }) {
    const mine = fb === false ? '我的求片' : '我的反馈', entry = fb === false ? '求片' : '反馈';
    const items = rows.map(r => itemOf(r, site));
    const anon = rows.some(r => String(r.user_token).startsWith('anon:'));
    const need = items.some(x => x.status === 'need_info');
    const url = site ? site + '/?requests=1' : '';
    const intro = `你在 ${siteName} 提交的${items.every(x => x.kind === 'request') ? '求片' : '反馈'}有回复了。`;
    const tail = [
        need ? `要补充信息的，请打开网站的「${mine}」，点那一条下面的「补充信息重新提交」。` : '',
        anon ? `当时没登录的话，要用提交时那台设备、那个浏览器打开网站，才能在「${mine}」里看到这条。` : '',
        `这封邮件是系统自动发的，请不要直接回复。还有问题，可以在网站上点「${entry}」再告诉我们。`,
        `如果你没有在 ${siteName} 提交过反馈，不用理会这封邮件。`
    ].filter(Boolean);
    const text = ['你好：', '', intro, '',
        ...items.flatMap(x => [`${x.title}（${x.at} 提交）`, `结果：${x.st}`, `回复：${x.note}`, ...(x.link ? [`链接：${x.link}`] : []), '']),
        ...(url ? [`去网站查看：${url}`, ''] : []), ...tail].join('\n');
    const box = x => '<div style="margin:0 0 14px;padding:14px 16px;background:#f6f6f8;border-radius:8px">'
        + `<div style="font-weight:600">${esc(x.title)}</div>`
        + `<div style="color:#777;font-size:13px">${esc(x.at)} 提交 · ${esc(x.st)}</div>`
        + `<div style="white-space:pre-wrap;margin-top:8px">${richText(x.note)}</div>`
        + (x.link ? `<div style="margin-top:8px;word-break:break-all">${/^https?:/i.test(x.link) ? `<a href="${esc(x.link)}" style="color:#c40812">${esc(x.link)}</a>` : esc(x.link)}</div>` : '')
        + '</div>';
    const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
        + '<body style="margin:0;padding:24px 12px;background:#ececef;font-family:-apple-system,BlinkMacSystemFont,\'PingFang SC\',\'Microsoft YaHei\',sans-serif;font-size:15px;line-height:1.65;color:#222">'
        + '<div style="max-width:560px;margin:0 auto;padding:22px 20px;background:#fff;border-radius:12px">'
        + `<div style="font-size:18px;font-weight:700">${esc(siteName)}</div><p style="margin:10px 0 16px">${esc(intro)}</p>${items.map(box).join('')}`
        + (url ? `<p style="margin:18px 0"><a href="${esc(url)}" style="display:inline-block;padding:10px 22px;background:#d40a14;border-radius:8px;color:#fff;font-weight:600;text-decoration:none">去网站查看</a></p>` : '')
        + tail.map(t => `<p style="margin:6px 0 0;color:#777;font-size:13px">${esc(t)}</p>`).join('')
        + '</div></body></html>';
    return { subject: subjectOf(items), text, html };
}

// ---------- 排队 + 发送 ----------
function createFeedbackMail(deps) {
    deps = deps || {};
    const env = deps.env || process.env;
    const nowFn = typeof deps.now === 'function' ? deps.now : Date.now;
    const log = typeof deps.log === 'function' ? deps.log : (...a) => console.warn('[反馈邮件]', ...a);
    const host = String(env.SMTP_HOST || '').trim(), from = cleanEmail(env.MAIL_FROM);
    const on = !!(host && from && env.SMTP_USER && env.SMTP_PASS);
    const siteName = String(env.MAIL_FROM_NAME || '').trim() || 'E视界';
    const delayMs = deps.delayMs != null ? deps.delayMs : (env.FEEDBACK_MAIL_DELAY ? Number(env.FEEDBACK_MAIL_DELAY) * 1000 : 60e3);
    const retryMs = deps.retryMs || RETRY;
    const transport = deps.send || (msg => {
        const now = nowFn(), id = smtp.messageId(now);
        return smtp.smtpSend({
            host, port: env.SMTP_PORT, secure: env.SMTP_SECURE, user: env.SMTP_USER, pass: env.SMTP_PASS, from, to: msg.to,
            data: smtp.buildMessage({ fromName: siteName, from, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html, now, id })
        });
    });
    const dbOf = () => { try { return deps.db ? deps.db() || null : null; } catch (e) { return null; } };

    // 站点地址:提交时记下的域名(只认自己的几个域名,别的一律不进信里的链接)→ 没记就用 SITE_URL → 再没有就不放链接
    const siteUrl = () => { const m = /^https?:\/\/[^/\s]+/i.exec(String((deps.siteUrl && deps.siteUrl()) || '')); return m ? m[0] : ''; };
    const knownHosts = () => new Set([...(deps.hosts || []), siteUrl().replace(/^https?:\/\//i, '')].filter(Boolean).map(h => h.toLowerCase()));
    function siteOf(req) {
        const h = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').split(',')[0].trim().toLowerCase();
        return knownHosts().has(h) ? h : '';
    }
    const siteFor = (r) => r.site && knownHosts().has(r.site) ? (siteUrl().toLowerCase().endsWith('//' + r.site) ? siteUrl() : 'https://' + r.site) : siteUrl();

    const stateOf = (r) => { try { return JSON.parse(r.mail || '{}') || {}; } catch (e) { return {}; } };
    const rowOf = (d, id) => d.prepare(`SELECT ${COLS} FROM content_requests WHERE id = ?`).get(id);
    // 只在这一条的发信状态还是刚才读到的样子时才改(发的过程中站长又改了状态 → 那次改动重新排的队不能被盖掉)
    const setMail = (d, r, m) => {
        const v = m ? JSON.stringify(m) : null;
        if (d.prepare('UPDATE content_requests SET mail = ? WHERE id = ? AND mail IS ?').run(v, r.id, r.mail == null ? null : r.mail).changes) r.mail = v;
    };
    function addressOf(r) {
        if (!r) return '';
        try { if (deps.isBanned && deps.isBanned(r.user_token)) return ''; } catch (e) { }
        let acc = '';
        try { acc = r.email ? '' : (deps.accountEmail ? deps.accountEmail(r.user_token, r.user_label) : ''); } catch (e) { }
        return cleanEmail(r.email) || cleanEmail(acc);
    }

    const pend = new Map();      // 小写邮箱 → { ids, first, tries, timer }
    const sent = new Map();      // 小写邮箱 → 最近一天发过的时间
    let chain = Promise.resolve();
    const arm = (k, q, wait) => {
        clearTimeout(q.timer);
        q.timer = setTimeout(() => { chain = chain.then(() => flush(k)).catch(e => log('出错:', e && e.message)); }, Math.max(0, wait));
        if (q.timer.unref) q.timer.unref();
    };
    function join(k, ids, tries, wait) {
        let q = pend.get(k);
        if (!q) { q = { ids: new Set(), first: nowFn(), tries: 0, timer: null }; pend.set(k, q); }
        for (const id of ids) q.ids.add(id);
        q.tries = Math.max(q.tries, tries);
        arm(k, q, Math.min(wait, Math.max(0, q.first + 5 * delayMs + wait - nowFn())));   // 一直有新的进来也最多等 5 轮
    }
    // 排一条;返回排上了没有
    function enqueue(id) {
        const d = on ? dbOf() : null;
        const r = d && rowOf(d, id);
        if (!r || !SEND_ST.includes(r.status)) return false;
        const to = addressOf(r);
        if (!to) return false;
        setMail(d, r, { s: 'queued', at: nowFn() });
        join(to.toLowerCase(), [r.id], 0, delayMs);
        return true;
    }
    function overLimit(k) {
        const t = nowFn() - DAY;
        let all = 0;
        for (const [a, list] of sent) { const keep = list.filter(x => x > t); if (keep.length) sent.set(a, keep); else sent.delete(a); all += keep.length; }
        if ((sent.get(k) || []).length >= MAX_ADDR_DAY) return '今天给这个邮箱发得太多了，明天再试';
        return all >= MAX_DAY ? '今天全站发得太多了，明天再试' : '';
    }
    async function flush(k) {
        const q = pend.get(k), d = dbOf();
        if (!q) return;
        if (!d) { arm(k, q, 60e3); return; }
        pend.delete(k);
        const rows = [];
        for (const id of q.ids) {
            const r = rowOf(d, id);
            if (!r || stateOf(r).s !== 'queued') continue;
            if (!SEND_ST.includes(r.status) || addressOf(r).toLowerCase() !== k) setMail(d, r, null);   // 又改回处理中 / 被封了:不发
            else rows.push(r);
        }
        if (!rows.length) return;
        rows.sort((a, b) => a.created_at - b.created_at || a.id - b.id);
        const stop = overLimit(k);
        if (stop) { for (const r of rows) setMail(d, r, { s: 'fail', at: nowFn(), e: stop }); log('超过上限,没发:', maskEmail(k)); return; }
        const to = addressOf(rows[rows.length - 1]);
        try {
            await transport(Object.assign({ to }, compose(rows, { siteName, site: siteFor(rows[rows.length - 1]), fb: deps.feedbackOn ? !!deps.feedbackOn() : true })));
            sent.set(k, (sent.get(k) || []).concat(nowFn()));
            for (const r of rows) setMail(d, r, { s: 'sent', at: nowFn() });
        } catch (e) {
            if (e && e.transient !== false && q.tries < retryMs.length) {
                join(k, rows.map(r => r.id), q.tries + 1, retryMs[q.tries]);
                log(`没发出去(第 ${q.tries + 1} 次),稍后再试:`, maskEmail(k), e.message);
            } else {
                for (const r of rows) setMail(d, r, { s: 'fail', at: nowFn(), e: String((e && e.message) || e).slice(0, 200) });
                log('没发出去:', maskEmail(k), e && e.message);
            }
        }
    }

    return {
        enabled: () => on,
        cleanEmail,
        siteOf,
        // 站长改了状态(单条 / 批量):[{ id, from, to }]
        onStatus(list) {
            if (!on) return;
            for (const x of list) {
                if (!x || x.from === x.to || !SEND_ST.includes(x.to)) continue;
                try { enqueue(x.id); } catch (e) { log('排队失败:', e.message); }
            }
        },
        // 后台「补发 / 再发一次」
        resend(id) { return enqueue(id); },
        // 后台卡片上那一行:{ to, s, at, e };没开发信 → null
        info(r) {
            if (!on || !r) return null;
            const m = stateOf(r);
            return { to: addressOf(r), s: m.s || '', at: m.at || 0, e: m.e || '' };
        },
        infoById(id) { const d = dbOf(); return d ? this.info(rowOf(d, id)) : null; },
        // 用户自己的「我的反馈」里只给打码的
        maskedFor(r) { return on ? maskEmail(addressOf(r)) : ''; },
        // 重启前排着队没发的接着发
        start() {
            if (!on) return;
            const t = setTimeout(() => {
                try {
                    const d = dbOf();
                    if (!d) return;
                    for (const r of d.prepare(`SELECT ${COLS} FROM content_requests WHERE mail LIKE '{"s":"queued"%'`).all()) {
                        const to = addressOf(r).toLowerCase();
                        if (to && nowFn() - (stateOf(r).at || 0) < STALE) { if (!(pend.get(to) || { ids: new Set() }).ids.has(r.id)) join(to, [r.id], 0, delayMs); }
                        else setMail(d, r, { s: 'fail', at: nowFn(), e: '网站停了太久，没有补发' });
                    }
                } catch (e) { log('接着发失败:', e.message); }
            }, deps.startMs != null ? deps.startMs : 20e3);
            if (t.unref) t.unref();
        }
    };
}

module.exports = { createFeedbackMail, compose, userText };
