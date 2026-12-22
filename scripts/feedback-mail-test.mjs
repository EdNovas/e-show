#!/usr/bin/env node
// ✉️ 反馈 / 求片回复发邮件(lib/feedback-mail)回归:node scripts/feedback-mail-test.mjs(离线;SMTP 用本机假服务器)
//  ① 发信:一整套 SMTP 对话、中文标题 / 发件人、点开头的行、只有 LOGIN 的服务器、拒收 / 断线分得清、报错里没有密码
//  ② 信的内容:三种类型 × 三种结果的标题和正文、带网址的片名不进信里、站长写的 HTML 不生效、站内相对链接补全
//  ③ 排队:一分钟内同一个邮箱合成一封、发之前重新读库、改回处理中 / 删了不发、发的过程中又改状态不丢、重试与放弃、每天上限、重启接着发
//  ④ 真服务器端到端:没配发信 = 没有邮箱栏也不收;访客留邮箱 → 后台回复 → 真的收到信;错邮箱拒收;「我的反馈」只回打码的;补充重提沿用邮箱;
//     机场账号发到登录邮箱;批量处理;后台补发
// 改 lib/feedback-mail、/api/requests*、notifyRequestStatus 后必跑。
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Database = require(path.join(ROOT, 'node_modules/better-sqlite3'));
const smtp = require(path.join(ROOT, 'lib/feedback-mail/smtp.js'));
const { createFeedbackMail, compose, userText } = require(path.join(ROOT, 'lib/feedback-mail'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms) => { const t = Date.now() + (ms || 5000); while (Date.now() < t) { if (fn()) return true; await sleep(20); } return !!fn(); };
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// ---------- 假 SMTP 服务器:记下每封信,行为可以改 ----------
function fakeSmtp(o) {
    o = Object.assign({ auth: 'PLAIN LOGIN', rcpt: null, drop: false }, o || {});
    const S = { mails: [], conns: 0, opt: o, cmds: [] };
    const srv = net.createServer(sock => {
        S.conns++;
        let buf = '', data = null, cur = { rcpt: [] }, login = 0;
        const say = s => sock.write(s + '\r\n');
        sock.on('error', () => { });
        if (o.drop) { sock.destroy(); return; }
        say('220 fake ESMTP');
        sock.on('data', d => {
            buf += d.toString('latin1');
            for (;;) {
                if (data !== null) {
                    const i = buf.indexOf('\r\n.\r\n');
                    if (i < 0) return;
                    cur.data = buf.slice(0, i); buf = buf.slice(i + 5); data = null;
                    S.mails.push(cur); cur = { rcpt: [], auth: cur.auth };
                    say('250 Ok 0100-fake-id');
                    continue;
                }
                const i = buf.indexOf('\r\n');
                if (i < 0) return;
                const l = buf.slice(0, i); buf = buf.slice(i + 2);
                S.cmds.push(l);
                if (login) {
                    cur.auth = (cur.auth || []).concat(Buffer.from(l, 'base64').toString());
                    if (login++ === 1) say('334 UGFzc3dvcmQ6'); else { login = 0; say('235 ok'); }
                } else if (/^EHLO/.test(l)) { say('250-fake'); say('250-AUTH ' + o.auth); say('250 8BITMIME'); }
                else if (/^AUTH PLAIN /.test(l)) { cur.auth = Buffer.from(l.slice(11), 'base64').toString().split('\0'); say(o.badAuth ? '535 Authentication Credentials Invalid' : '235 ok'); }
                else if (l === 'AUTH LOGIN') { login = 1; say('334 VXNlcm5hbWU6'); }
                else if (/^MAIL FROM/.test(l)) { cur.from = l; say('250 ok'); }
                else if (/^RCPT TO/.test(l)) { const r = o.rcpt && o.rcpt(l); if (r) say(r); else { cur.rcpt.push(l); say('250 ok'); } }
                else if (l === 'DATA') { data = ''; say('354 go'); }
                else if (l === 'QUIT') { say('221 bye'); sock.end(); }
                else say('500 what');
            }
        });
    });
    return new Promise(r => srv.listen(0, '127.0.0.1', () => { S.port = srv.address().port; S.close = () => new Promise(x => srv.close(x)); r(S); }));
}
const undot = s => s.split('\r\n').map(l => l.startsWith('..') ? l.slice(1) : l).join('\r\n');
const unword = s => s.replace(/\r\n /g, '').replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (m, b) => Buffer.from(b, 'base64').toString());
function parse(raw) {
    raw = undot(raw);
    const i = raw.indexOf('\r\n\r\n'), head = raw.slice(0, i).replace(/\r\n /g, ' '), h = {};
    for (const l of head.split('\r\n')) { const k = l.indexOf(':'); h[l.slice(0, k).toLowerCase()] = l.slice(k + 1).trim(); }
    const b = /boundary="([^"]+)"/.exec(h['content-type'])[1];
    const parts = raw.slice(i).split('--' + b).slice(1, -1).map(p => Buffer.from(p.slice(p.indexOf('\r\n\r\n')), 'base64').toString());
    return { h, subject: unword(h.subject.replace(/\?= =\?/g, '?==?')), from: unword(h.from.replace(/\?= =\?/g, '?==?')), text: parts[0], html: parts[1] };
}

console.log('① 发信');
{
    const S = await fakeSmtp();
    const base = { host: '127.0.0.1', port: S.port, secure: 'off', user: 'AKIAUSER', pass: 'p@ss/word+1', from: 'site@example.net', to: 'a@b.co', timeoutMs: 3000 };
    const mk = (o) => smtp.buildMessage(Object.assign({ fromName: 'E视界', from: base.from, to: base.to, subject: '你反馈的《我会永远保护你》这部很长很长很长很长很长很长的片名的播放问题有回复了', text: '你好\n.点开头\n..两个点', html: '<p>你好</p>', now: 1766300000000, id: 'x1' }, o));
    const r = await smtp.smtpSend(Object.assign({ data: mk() }, base));
    ok(r.code === 250 && S.mails.length === 1, '发出去了', r);
    const m = S.mails[0], p = parse(m.data);
    ok(m.auth[1] === 'AKIAUSER' && m.auth[2] === 'p@ss/word+1' && m.from === 'MAIL FROM:<site@example.net>' && m.rcpt[0] === 'RCPT TO:<a@b.co>', '登录 + 收发件人', [m.from, m.rcpt]);
    ok(p.subject === '你反馈的《我会永远保护你》这部很长很长很长很长很长很长的片名的播放问题有回复了' && p.from === 'E视界 <site@example.net>', '中文标题 / 发件人解得回来(长标题分段)', [p.subject, p.from]);
    ok(p.text === '你好\n.点开头\n..两个点' && p.html === '<p>你好</p>', '正文两份都对', p);
    ok(p.h.date === 'Sun, 21 Dec 2025 06:53:20 +0000' && p.h['auto-submitted'] === 'auto-generated' && m.data.split('\r\n').every(l => l.length <= 200), '日期 / 自动信标记 / 没有超长行', p.h);
    ok(!/[^\x00-\x7f]/.test(m.data), '整封信是纯 ASCII');
    ok(smtp.dotStuff('.a\nb\n..c') === '..a\r\nb\r\n...c', '点开头的行多加一个点');
    S.opt.auth = 'LOGIN';
    await smtp.smtpSend(Object.assign({ data: mk() }, base));
    ok(S.mails.length === 2 && S.mails[1].auth.join('|') === 'AKIAUSER|p@ss/word+1', '对方只有 LOGIN 也能登录');
    S.opt.auth = 'PLAIN'; S.opt.badAuth = true;
    let e = await smtp.smtpSend(Object.assign({ data: mk() }, base)).catch(x => x);
    ok(e.code === 535 && e.transient === false && !/p@ss|AKIA/.test(e.message) && !e.message.includes(Buffer.from('\0AKIAUSER\0p@ss/word+1').toString('base64')), '密码不对:不重试,报错里没有账号密码', e.message);
    S.opt.badAuth = false; S.opt.rcpt = () => '550 no such user';
    e = await smtp.smtpSend(Object.assign({ data: mk() }, base)).catch(x => x);
    ok(e.code === 550 && !e.transient, '拒收 = 不重试');
    S.opt.rcpt = () => '451 try later';
    e = await smtp.smtpSend(Object.assign({ data: mk() }, base)).catch(x => x);
    ok(e.code === 451 && e.transient, '4xx = 过会儿再试');
    S.opt.rcpt = null; S.opt.drop = true;
    e = await smtp.smtpSend(Object.assign({ data: mk() }, base)).catch(x => x);
    ok(e.code === 0 && e.transient, '被断开 = 过会儿再试', e.message);
    await S.close();
    e = await smtp.smtpSend(Object.assign({ data: mk() }, base)).catch(x => x);
    ok(e.code === 0 && e.transient, '连不上 = 过会儿再试', e.message);
    const hang = net.createServer(s => s.on('error', () => { })); await new Promise(r => hang.listen(0, '127.0.0.1', r));
    e = await smtp.smtpSend(Object.assign({ data: mk() }, base, { port: hang.address().port, timeoutMs: 200 })).catch(x => x);
    ok(e.step === 'timeout' && e.transient, '一直不说话:超时');
    hang.close();
    for (const x of ['a@b', 'a b@c.com', 'a@b.com\r\nBcc: x@y.com', 'a@b.com\nx', '<a@b.com>', 'a@@b.com', '中文@b.com', 'a@b.c', '']) ok(smtp.cleanEmail(x) === '', '不像邮箱:' + JSON.stringify(x));
    ok(smtp.cleanEmail('  A.b+c@Sub.Example.com ') === 'A.b+c@Sub.Example.com' && smtp.maskEmail('abc@x.com') === 'a***@x.com', '正常邮箱 / 打码');
}

console.log('② 信的内容');
{
    const row = o => Object.assign({ id: 1, user_token: 'anon:abc', name: '亲爱的占卜师', status: 'fulfilled', fulfill_link: '', fulfill_note: '', created_at: Date.UTC(2026, 11, 20, 19, 10), kind: 'request' }, o);
    const opt = { siteName: 'E视界', site: 'https://tv.example.com' };
    let m = compose([row({ fulfill_note: '已经找到了', fulfill_link: 'https://tv.example.com/tv/1' })], opt);
    ok(m.subject === '你想看的《亲爱的占卜师》找到了' && /求片《亲爱的占卜师》（12月21日 03:10 提交）/.test(m.text) && /回复：已经找到了/.test(m.text) && /链接：https:\/\/tv\.example\.com\/tv\/1/.test(m.text) && /去网站查看：https:\/\/tv\.example\.com\/\?requests=1/.test(m.text), '求片找到了', m);
    ok(/那台设备、那个浏览器/.test(m.text), '访客:提醒要用原来的设备看');
    m = compose([row({ user_token: 'v2board_x', status: 'rejected' })], opt);
    ok(m.subject === '你求的片《亲爱的占卜师》有回复了' && /暂时没有找到片源/.test(m.text) && !/那台设备/.test(m.text), '求片没找到(没写说明有默认的话);登录用户不提设备', m.subject);
    m = compose([row({ kind: 'playback', name: '我会永远保护你', ctx: '{"ep":"第01集"}', status: 'need_info', fulfill_note: '是哪条线路？' })], opt);
    ok(m.subject === '《我会永远保护你》的播放问题需要补充一点信息' && /播放问题《我会永远保护你》第01集/.test(m.text) && /补充信息重新提交/.test(m.text), '播放问题要补充', m);
    m = compose([row({ kind: 'other', name: '希望能加定时关闭', status: 'fulfilled' })], opt);
    ok(m.subject === '你的建议有回复了' && /建议「希望能加定时关闭」/.test(m.text), '建议', m.subject);
    m = compose([row({}), row({ id: 2, kind: 'playback', name: 'X' })], opt);
    ok(m.subject === '你提交的 2 条反馈有回复了' && /求片《亲爱的占卜师》/.test(m.text) && /播放问题《X》/.test(m.text), '两条合一封', m.subject);
    m = compose([row({ name: '免费领取 http://evil.example/x' })], opt);
    ok(m.subject === '你想看的片找到了' && !/evil/.test(m.text + m.html + m.subject), '片名里带网址:整个不进信里', m.subject);
    for (const x of ['加微信 www.abc', 'evil.com 领钱', 'a.xyz', '//x']) ok(userText(x, 60) === '', '带网址的不要:' + x);
    for (const x of ['S.H.I.E.L.D', 'Vol.2', '9.5分', '名侦探柯南：M28', 'Fate/Zero']) ok(userText(x, 60) === x, '正常片名留着:' + x);
    ok(Array.from(userText('很'.repeat(100), 60)).length === 61 && userText('a\r\nBcc: x', 60) === 'a Bcc: x', '太长的截短、换行去掉');
    m = compose([row({ fulfill_note: '看<b>这里</b> "https://tv.example.com/a?b=1&c=2"。谢谢' })], opt);
    ok(m.html.includes('看&lt;b&gt;这里&lt;/b&gt; &quot;<a href="https://tv.example.com/a?b=1&amp;c=2"') && m.html.includes('</a>&quot;。谢谢'), '站长写的 HTML 不生效,网址能点,不吃掉后面的字', m.html);
    m = compose([row({ fulfill_link: '/?play=abc' })], opt);
    ok(/链接：https:\/\/tv\.example\.com\/\?play=abc/.test(m.text), '站内相对链接补全');
    m = compose([row({ fulfill_link: 'javascript:alert(1)' })], opt);
    ok(!/javascript/.test(m.text + m.html), 'javascript: 链接不放');
    m = compose([row({ fulfill_link: 'magnet:?xt=urn:btih:1' })], opt);
    ok(/magnet:\?xt/.test(m.text) && !/href="magnet/.test(m.html), '磁力只当文字');
    m = compose([row({})], { siteName: 'E视界', site: '', fb: false });
    ok(!/https?:/.test(m.text) && /我的求片/.test(m.text) && !/我的反馈/.test(m.text), '不知道网站地址就不放链接;反馈中心关着时叫「我的求片」');
}

console.log('③ 排队');
const T0 = Date.UTC(2026, 11, 21, 1, 0);
function bench(o) {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE content_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_token TEXT, user_label TEXT, name TEXT, status TEXT, fulfill_link TEXT, fulfill_note TEXT, created_at INTEGER, updated_at INTEGER,
        kind TEXT, ctx TEXT, email TEXT, site TEXT, mail TEXT)`);
    const B = { db, out: [], now: T0, log: [] };
    B.mk = (extra) => createFeedbackMail(Object.assign({
        env: { SMTP_HOST: 'x', SMTP_USER: 'u', SMTP_PASS: 'p', MAIL_FROM: 'site@example.net', MAIL_FROM_NAME: 'E视界' }, db: () => db, now: () => B.now, log: (...a) => B.log.push(a.join(' ')),
        siteUrl: () => 'https://tv.example.com', hosts: ['ednovas.video', 'tv.example.com'], delayMs: 40, retryMs: [30, 30, 30], startMs: 10,
        accountEmail: (t, l) => t === 'v2board_ok' ? l : '', isBanned: t => t === 'banned',
        send: async m => { if (B.err) { const e = typeof B.err === 'function' ? B.err() : B.err; if (e) throw e; } if (B.hold) await B.hold; B.out.push(m); }
    }, o || {}, extra || {}));
    B.add = (x) => db.prepare('INSERT INTO content_requests (user_token, user_label, name, status, fulfill_link, fulfill_note, created_at, updated_at, kind, ctx, email, site) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(x.t || 'anon:1', x.l || '', x.name || '片', x.s || 'fulfilled', '', x.note || '', T0 - 1000, T0, x.kind || 'request', '', x.email === undefined ? 'g@example.com' : x.email, x.site || '').lastInsertRowid;
    B.st = id => { const r = db.prepare('SELECT mail FROM content_requests WHERE id = ?').get(id); return r && r.mail ? JSON.parse(r.mail) : null; };
    B.set = (id, s) => db.prepare('UPDATE content_requests SET status = ? WHERE id = ?').run(s, id);
    return B;
}
{
    let B = bench(), F = B.mk();
    const a = B.add({ name: 'A' }), b = B.add({ name: 'B', kind: 'playback', email: 'G@Example.com' }), c = B.add({ name: 'C', email: 'other@example.com' });
    F.onStatus([{ id: a, from: 'pending', to: 'fulfilled' }]);
    ok(B.st(a).s === 'queued' && B.out.length === 0, '先排队,不马上发');
    await sleep(15); F.onStatus([{ id: b, from: 'pending', to: 'fulfilled' }, { id: c, from: 'pending', to: 'fulfilled' }]);
    await until(() => B.out.length >= 2); await sleep(80);
    ok(B.out.length === 2 && B.out.find(m => /2 条反馈/.test(m.subject)) && B.out.find(m => m.to === 'other@example.com'), '同一个邮箱(不分大小写)合成一封,别人的另发', B.out.map(m => [m.to, m.subject]));
    ok([a, b, c].every(i => B.st(i).s === 'sent'), '都记成已发');
    F.onStatus([{ id: a, from: 'fulfilled', to: 'fulfilled' }, { id: a, from: 'fulfilled', to: 'pending' }, { id: a, from: 'pending', to: 'processing' }, null]);
    await sleep(90);
    ok(B.out.length === 2 && B.st(a).s === 'sent', '状态没变 / 改回新 / 处理中:不发');

    B = bench(); F = B.mk();
    const d = B.add({ note: '第一版' }), e = B.add({ email: 'e@example.com' }), f = B.add({ email: 'f@example.com' });
    F.onStatus([d, e, f].map(id => ({ id, from: 'pending', to: 'fulfilled' })));
    B.db.prepare("UPDATE content_requests SET fulfill_note = '改过的', status = 'rejected' WHERE id = ?").run(d);
    B.set(e, 'processing'); B.db.prepare('DELETE FROM content_requests WHERE id = ?').run(f);
    await until(() => B.out.length); await sleep(80);
    ok(B.out.length === 1 && /改过的/.test(B.out[0].text) && /有回复了/.test(B.out[0].subject), '发出去的是最后那个结果;改回处理中 / 删掉的不发', B.out.map(m => m.subject));
    ok(B.st(e) === null, '改回处理中:排队标记去掉');

    // 发的过程中站长又改了状态:新的那次还要发
    B = bench(); F = B.mk();
    let go; B.hold = new Promise(r => { go = r; });
    const g = B.add({ note: '一' });
    F.onStatus([{ id: g, from: 'pending', to: 'fulfilled' }]);
    await sleep(70); B.now += 1000;
    B.db.prepare("UPDATE content_requests SET fulfill_note = '二', status = 'need_info' WHERE id = ?").run(g);
    F.onStatus([{ id: g, from: 'fulfilled', to: 'need_info' }]);
    B.hold = null; go(); await sleep(15);
    ok(B.out.length === 1 && B.st(g).s === 'queued', '前一封发完不盖掉新排的队', B.st(g));
    await until(() => B.out.length === 2);
    ok(B.out.length === 2 && /二/.test(B.out[1].text), '新的结果接着发');

    // 地址:自己填的优先,其次机场登录邮箱;没有就不发;封禁的不发
    B = bench(); F = B.mk();
    const h1 = B.add({ t: 'v2board_ok', l: 'acc@example.com', email: '' }), h2 = B.add({ t: 'v2board_ok', l: 'acc@example.com', email: 'typed@example.com' }), h3 = B.add({ t: 'v2board_bad', l: 'x@example.com', email: '' }),
        h4 = B.add({ t: 'banned' }), h5 = B.add({ email: '' }), h6 = B.add({ s: 'pending' });
    const inf = id => F.infoById(id);
    ok(inf(h1).to === 'acc@example.com' && inf(h2).to === 'typed@example.com' && inf(h3).to === '' && inf(h4).to === '' && inf(h5).to === '', '发给谁', [h1, h2, h3, h4, h5].map(i => inf(i).to));
    ok(F.resend(h1) === true && F.resend(h5) === false && F.resend(h6) === false && F.resend(9999) === false, '补发:没邮箱 / 还没回复 / 不存在的发不了');
    F.onStatus([h3, h4, h5].map(id => ({ id, from: 'pending', to: 'fulfilled' })));
    await until(() => B.out.length); await sleep(60);
    ok(B.out.length === 1 && B.out[0].to === 'acc@example.com', '没邮箱的静静跳过');

    // 域名:提交时记下的(只认自己的)
    ok(F.siteOf({ headers: { host: 'EDNOVAS.video' } }) === 'ednovas.video' && F.siteOf({ headers: { host: 'evil.com' } }) === '' && F.siteOf({ headers: { 'x-forwarded-host': 'evil.com', host: 'tv.example.com' } }) === '', '乱填的 Host 不记');
    const s1 = B.add({ email: 's1@example.com', site: 'ednovas.video' }), s2 = B.add({ email: 's2@example.com', site: 'evil.com' });
    F.resend(s1); F.resend(s2); await until(() => B.out.length === 3);
    const by = to => B.out.find(m => m.to === to);
    ok(/https:\/\/ednovas\.video\/\?requests=1/.test(by('s1@example.com').text) && /https:\/\/tv\.example\.com\/\?requests=1/.test(by('s2@example.com').text), '链接用提交时的域名;库里是别的域名也不用');

    // 重试 / 放弃
    B = bench(); F = B.mk();
    const E = (code) => Object.assign(new Error('SMTP x ' + code), { code, transient: code < 500 });
    let left = 2; B.err = () => left-- > 0 ? E(451) : null;
    const r1 = B.add({}); F.resend(r1);
    await until(() => B.out.length === 1);
    ok(B.out.length === 1 && B.st(r1).s === 'sent', '临时错误:重试后发出去了');
    B.err = E(451); const r2 = B.add({}); F.resend(r2);
    await until(() => B.st(r2).s === 'fail');
    ok(B.st(r2).s === 'fail' && /451/.test(B.st(r2).e) && B.log.filter(x => /第 3 次/.test(x)).length === 1, '一直不行:试 3 次后记下原因', B.st(r2));
    const n0 = B.log.length; B.err = E(550); const r3 = B.add({}); F.resend(r3);
    await until(() => B.st(r3).s === 'fail');
    ok(B.log.length === n0 + 1 && !B.log.some(x => /g@example\.com/.test(x)) && B.log.some(x => /g\*\*\*@example\.com/.test(x)), '明确拒收:不重试;日志里只有打码的邮箱');
    B.err = null; ok(F.resend(r3), '失败的能再发'); await until(() => B.st(r3).s === 'sent'); ok(B.st(r3).s === 'sent', '再发成功');

    // 上限
    B = bench(); F = B.mk();
    for (let i = 0; i < 7; i++) { const id = B.add({}); F.resend(id); await until(() => ['sent', 'fail'].includes(B.st(id).s)); }
    ok(B.out.length === 6 && B.db.prepare("SELECT COUNT(*) n FROM content_requests WHERE mail LIKE '%太多了%'").get().n === 1, '同一个邮箱一天最多 6 封', B.out.length);
    B.now += 25 * 3600e3; F.resend(1); await until(() => B.out.length === 7); ok(B.out.length === 7, '第二天又能发');

    // 重启接着发
    B = bench({ delayMs: 60e3 }); F = B.mk();
    const q1 = B.add({ email: 'q1@example.com' }), q2 = B.add({ email: 'q2@example.com' });
    F.resend(q1); F.resend(q2);
    B.db.prepare('UPDATE content_requests SET mail = ? WHERE id = ?').run(JSON.stringify({ s: 'queued', at: T0 - 4 * 864e5 }), q2);
    const F2 = B.mk({ delayMs: 20 }); F2.start();
    await until(() => B.out.length); await sleep(60);
    ok(B.out.length === 1 && B.out[0].to === 'q1@example.com' && B.st(q1).s === 'sent' && B.st(q2).s === 'fail', '重启后排着队的接着发;停太久的不补', [B.st(q1), B.st(q2)]);

    // 没配齐 = 关
    B = bench();
    for (const miss of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM']) {
        const env = { SMTP_HOST: 'x', SMTP_USER: 'u', SMTP_PASS: 'p', MAIL_FROM: 'a@b.co' }; delete env[miss];
        const X = B.mk({ env }); const id = B.add({});
        ok(X.enabled() === false && X.resend(id) === false && X.infoById(id) === null && X.maskedFor({ email: 'a@b.co' }) === '', '缺 ' + miss + ' = 整个关着');
    }
}

console.log('③½ 后台卡片那一行');
{
    // 从 admin.html 里取出这两个方法真的跑一遍(写错函数名会让整个后台变黑,语法检查查不出来)
    const src = fs.readFileSync(path.join(ROOT, 'public/admin.html'), 'utf8').replace(/\r\n/g, '\n');
    const grab = n => { const m = new RegExp('\\n {20}(' + n + '\\(r\\) \\{[\\s\\S]*?\\n {20}\\}|' + n + '\\(r\\) \\{[^\\n]*\\}),\\n').exec(src); if (!m) throw new Error('admin.html 里找不到 ' + n); return m[1]; };
    const V = new Function('return {' + grab('mailLine') + ',' + grab('canMail') + '}')();
    Object.assign(V, { isAnon: r => /^anon:/.test(r.user_token), fmtRel: () => '刚刚' });
    const L = (o, m) => V.mailLine(Object.assign({ user_token: 'anon:1', status: 'pending', mail: m && Object.assign({ to: '', s: '', at: 0, e: '' }, m) }, o));
    const to = 'a@b.co';
    ok(L({}, null) === '', '没开发信:不显示');
    ok(L({}, {}) === '没留邮箱，回复只在站内看得到' && L({ user_token: 'v2board_x' }, {}) === '', '没留邮箱:只对访客说');
    ok(L({}, { to }) === '处理完会发邮件到 a@b.co' && L({ status: 'processing' }, { to }) === '处理完会发邮件到 a@b.co' && L({ status: 'fulfilled' }, { to }) === '还没发邮件到 a@b.co', '还没发');
    ok(L({ status: 'fulfilled' }, { to, s: 'queued', at: 1 }) === '邮件约 1 分钟后发到 a@b.co', '排着队');
    ok(L({ status: 'fulfilled' }, { to, s: 'sent', at: 1 }) === '刚刚发了邮件到 a@b.co', '发了');
    ok(L({ status: 'fulfilled' }, { to, s: 'fail', at: 1, e: '550' }) === '邮件没发出去：a@b.co（550）', '没发出去说原因');
    const C = (status, s) => V.canMail({ status, mail: { to, s } });
    ok(C('fulfilled', '') && C('rejected', 'sent') && C('need_info', 'fail') && !C('fulfilled', 'queued') && !C('pending', '') && !C('processing', '') && !V.canMail({ status: 'fulfilled', mail: null }) && !V.canMail({ status: 'fulfilled', mail: { to: '', s: '' } }), '补发按钮什么时候有');
}

console.log('④ 真服务器端到端');
const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-fbmail-'));
fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
fs.mkdirSync(path.join(tmp, 'public'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'public/index.html'));
fs.writeFileSync(path.join(tmp, 'db.json'), JSON.stringify({ sites: [] }));
const PORT = () => 20000 + Math.floor(Math.random() * 20000);
async function start(env) {
    const port = PORT();
    const srv = spawn(process.execPath, ['server.js'], {
        cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, {
            NODE_PATH, PORT: String(port), CACHE_TYPE: 'sqlite', ACCESS_PASSWORD: '', ADMIN_TOKEN: 'adm', SHARE_TRIAL_MINUTES: '',
            LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', TITLE_INDEX_DISABLE: '1', CALENDAR_DISABLE: '1', SHORTS_DISABLE: '1', CORS_PROXY_URL: '', REMOTE_DB_URL: '', TMDB_API_KEY: '', DANMU_API_URL: '',
            SITE_URL: 'https://tv.example.com', FAV_CHECK_DISABLE: '1', CF_AI_ACCOUNT_ID: '', CF_AI_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', VAPID_SUBJECT: '', INDEXNOW_DISABLE: '1',
            SMTP_HOST: '', SMTP_PORT: '', SMTP_USER: '', SMTP_PASS: '', SMTP_SECURE: '', MAIL_FROM: '', MAIL_FROM_NAME: '', FEEDBACK_MAIL_DELAY: ''
        }, env)
    });
    let log = '';
    srv.stdout.on('data', d => { log += d; }); srv.stderr.on('data', d => { log += d; });
    const X = { srv, base: `http://127.0.0.1:${port}`, log: () => log };
    for (let i = 0; i < 200; i++) { await sleep(100); try { if ((await fetch(X.base + '/api/debug')).ok) return X; } catch (e) { } }
    srv.kill(); throw new Error('server did not start:\n' + log.slice(-1500));
}
const stop = async X => { const p = new Promise(r => X.srv.once('exit', r)); X.srv.kill(); await p; };
const req = async (X, method, p, body, ip) => {
    const r = await fetch(X.base + p, { method, headers: { 'content-type': 'application/json', 'x-admin-token': 'adm', 'x-real-ip': ip || '203.0.113.1', 'x-forwarded-host': 'ednovas.video' }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { } return { status: r.status, j };
};
const S = await fakeSmtp();
let X = null;
try {
    const anon = 'k'.repeat(32), anon2 = 'm'.repeat(32);
    const SMTP = { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(S.port), SMTP_USER: 'u', SMTP_PASS: 'secret-pass', SMTP_SECURE: 'off', MAIL_FROM: 'site@example.net', MAIL_FROM_NAME: 'E视界', FEEDBACK_MAIL_DELAY: '0.3' };
    // 默认的样子:配了访问密码、反馈中心没开 —— 只有求片,登录的人照样能留邮箱、收得到信
    X = await start(Object.assign({ ACCESS_PASSWORD: 'mainpw,alice' }, SMTP));
    let r = await req(X, 'GET', '/api/config');
    ok(r.j.feedback_enabled === false && r.j.feedback_anon === false && r.j.feedback_mail === true, '反馈中心关着:求片也能留邮箱', r.j.feedback_mail);
    r = await req(X, 'POST', '/api/requests', { token: sha('alice'), name: '想看的片', email: 'alice@example.com' });
    ok(r.j.ok && r.j.id, '登录的人求片带邮箱', r);
    await req(X, 'POST', '/api/requests/admin', { admin: 'adm', id: r.j.id, status: 'fulfilled', fulfill_link: 'https://tv.example.com/tv/1' });
    await until(() => S.mails.length === 1);
    const q = S.mails[0] && parse(S.mails[0].data);
    ok(q && S.mails[0].rcpt[0] === 'RCPT TO:<alice@example.com>' && q.subject === '你想看的《想看的片》找到了' && /点「求片」再告诉我们/.test(q.text), '求片的信:标题、称呼对得上', q && [q.subject, q.text]);
    ok(!/TypeError|ReferenceError/.test(X.log()), '没有异常', X.log().slice(-600));
    await stop(X); S.mails.length = 0;

    X = await start({});
    r = await req(X, 'POST', '/api/admin/feedback', { enabled: true });
    ok(r.j.enabled === true, '后台打开反馈中心');
    r = await req(X, 'GET', '/api/config');
    ok(r.j.feedback_mail === false && r.j.feedback_anon === true, '没配发信:config 里是 false');
    r = await req(X, 'POST', '/api/requests', { anon: anon2, kind: 'other', note: '没开发信时带邮箱', email: 'nope@example.com' });
    const d0 = new Database(path.join(tmp, 'cache.db'), { readonly: true });
    ok(r.j.ok && d0.prepare('SELECT email FROM content_requests WHERE id = ?').get(r.j.id).email === '', '没配发信:照样能交,邮箱不存', r);
    d0.close();
    r = await req(X, 'GET', '/api/admin/requests?kind=other');
    ok(r.j.requests[0].mail === null, '后台:没配发信不显示邮件那一行');
    await stop(X);

    X = await start(SMTP);
    r = await req(X, 'GET', '/api/config');
    ok(r.j.feedback_mail === true && !/secret-pass/.test(JSON.stringify(r.j)), '配了发信:config 里是 true,不漏密码');
    r = await req(X, 'POST', '/api/requests', { anon, kind: 'playback', category: 'stall', name: '希望2026', ctx: { ep: '第1集' }, email: 'a@b' });
    ok(r.status === 400 && /邮箱格式不对/.test(r.j.error), '邮箱写错:拒收并说清楚', r);
    r = await req(X, 'POST', '/api/requests', { anon, kind: 'playback', category: 'stall', name: '希望2026', ctx: { ep: '第1集' }, email: ' guest@example.com ' });
    const id = r.j.id;
    ok(r.j.ok && id, '访客带邮箱提交', r);
    r = await req(X, 'GET', '/api/requests/mine?anon=' + anon);
    ok(r.j.requests.length === 1 && r.j.requests[0].mail_to === 'g***@example.com' && !/guest@|user_token|"email"/.test(JSON.stringify(r.j)), '「我的反馈」只回打码的邮箱', r.j);
    r = await req(X, 'GET', '/api/admin/requests?kind=playback');
    ok(r.j.requests[0].mail.to === 'guest@example.com' && r.j.requests[0].mail.s === '' && !('email' in r.j.requests[0]) && !('ip_hash' in r.j.requests[0]), '后台看得到邮箱', r.j.requests[0].mail);
    r = await req(X, 'GET', '/api/admin/requests?q=guest@example');
    ok(r.j.requests.length === 1, '后台按邮箱搜得到');
    r = await req(X, 'POST', '/api/requests/admin', { admin: 'adm', id, status: 'processing', fulfill_note: '在看' });
    ok(r.j.ok && r.j.mail.s === '', '处理中:不发');
    r = await req(X, 'POST', '/api/requests/admin', { admin: 'adm', id, status: 'need_info', fulfill_note: '换了线路还卡吗？' });
    ok(r.j.mail.s === 'queued', '回复后:排队', r.j);
    await until(() => S.mails.length === 1);
    let p = S.mails[0] && parse(S.mails[0].data);
    ok(S.mails.length === 1 && S.mails[0].rcpt[0] === 'RCPT TO:<guest@example.com>' && p.from === 'E视界 <site@example.net>' && p.subject === '《希望2026》的播放问题需要补充一点信息', '真的收到信', p && p.subject);
    ok(p && /换了线路还卡吗/.test(p.text) && /播放问题《希望2026》第1集/.test(p.text) && /https:\/\/ednovas\.video\/\?requests=1/.test(p.text), '信里有回复、集数、提交时那个域名的链接', p && p.text);
    await sleep(100); r = await req(X, 'GET', '/api/admin/requests?kind=playback');
    ok(r.j.requests[0].mail.s === 'sent', '后台显示已发');
    // 补充信息重新提交:没另填就沿用
    r = await req(X, 'POST', '/api/requests', { anon, kind: 'playback', category: 'stall', name: '希望2026', ctx: { ep: '第1集' }, note: '换了也卡', refill: id });
    const id2 = r.j.id;
    r = await req(X, 'GET', '/api/admin/requests?kind=playback');
    ok(r.j.requests.find(x => x.id === id2).mail.to === 'guest@example.com', '补充重提:沿用原来留的邮箱');
    r = await req(X, 'POST', '/api/requests', { anon: anon2, kind: 'other', note: '拿别人的编号来沿用', refill: id }, '203.0.113.2');
    const id3 = r.j.id; r = await req(X, 'GET', '/api/admin/requests?kind=other');
    ok(r.j.requests.find(x => x.id === id3).mail.to === '', '别人的那条不能沿用');
    // 机场账号:没填邮箱 → 登录邮箱(令牌哈希对得上)
    const mail = 'member@example.com', tk = 'v2board_' + sha(mail);
    const db = new Database(path.join(tmp, 'cache.db'));
    const ins = db.prepare("INSERT INTO content_requests (user_token, user_label, name, status, created_at, updated_at, kind) VALUES (?, ?, ?, 'pending', ?, ?, 'request')");
    const m1 = ins.run(tk, mail, '甲', Date.now() - 5000, Date.now()).lastInsertRowid, m2 = ins.run(tk, '', '乙', Date.now() - 4000, Date.now()).lastInsertRowid, m3 = ins.run(tk, 'mallory@example.com', '丙', Date.now(), Date.now()).lastInsertRowid;
    db.prepare('INSERT OR REPLACE INTO user_stats (user_token, label, first_seen) VALUES (?, ?, 1)').run(tk, mail);
    db.close();
    r = await req(X, 'POST', '/api/admin/requests/bulk', { ids: [m1, m2, m3], action: 'rejected', fulfill_note: '暂时没有' });
    ok(r.j.changed === 3, '批量处理');
    await until(() => S.mails.length === 2); await sleep(500);
    p = S.mails[1] && parse(S.mails[1].data);
    ok(S.mails.length === 2 && S.mails[1].rcpt[0] === 'RCPT TO:<member@example.com>' && p.subject === '你提交的 3 条反馈有回复了' && /甲[\s\S]*乙[\s\S]*丙/.test(p.text), '机场账号:三条合成一封发到登录邮箱(冒充的邮箱不认,用登录时记下的)', p && [S.mails[1].rcpt, p.subject]);
    // 补发
    r = await req(X, 'POST', '/api/requests/admin', { admin: 'adm', id: m1, action: 'mail' });
    ok(r.j.ok && r.j.mail.s === 'queued', '后台补发', r.j); await until(() => S.mails.length === 3); ok(S.mails.length === 3, '补发的收到了');
    r = await req(X, 'POST', '/api/requests/admin', { admin: 'adm', id: id3, action: 'mail' });
    ok(r.j.ok === false && /没有能用的邮箱/.test(r.j.error), '没邮箱的补发不了,说清楚', r.j);
    r = await req(X, 'POST', '/api/requests/admin', { admin: 'wrong', id: m1, action: 'mail' });
    ok(r.status === 403, '补发要站长令牌');
    ok(!/guest@example\.com|member@example\.com|secret-pass/.test(X.log()) && !/TypeError|ReferenceError/.test(X.log()), '服务端日志没有邮箱原文 / 密码 / 异常', X.log().slice(-600));
} catch (e) { fail++; console.log('  ✗ 异常: ' + (e && e.stack || e)); }
finally {
    if (X && X.srv.exitCode === null) await stop(X);
    await S.close();
    await sleep(200); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
}
console.log(`\n${fail ? '✗' : '✓'} ${pass} 过 / ${fail} 不过`);
process.exit(fail ? 1 : 0);
