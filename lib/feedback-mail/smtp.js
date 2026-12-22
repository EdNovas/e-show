'use strict';
// 发信(SMTP,不装依赖)+ 拼邮件。移植自 EdNovas 客服机器人的 mail.mjs(同一个 AWS SES 账号):
//   · 465 端口,一连上就是 TLS(证书照常核对);登录用 AUTH PLAIN,对方只有 LOGIN 就用 LOGIN。secure:'off' = 不加密,只给本机测试用
//   · 信是纯文本 + HTML 两份,正文 base64;标题 / 发件人里的中文按 RFC 2047 编码
//   · 只收普通的邮箱地址(顺带挡住换行这类邮件头注入);报错里只写到哪一步,不带命令原文(AUTH 那条里有密码)
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

class SmtpError extends Error {
    // code = 0:连接断了 / 超时,没拿到服务器的回复。4xx 和 0 都算临时错误,过会儿再试
    constructor(code, text, step) {
        super(`SMTP ${step}${code ? ' ' + code : ''}: ${String(text).slice(0, 240)}`);
        this.code = code;
        this.step = step;
        this.transient = !code || (code >= 400 && code < 500);
    }
}

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

// 邮件头里的非 ASCII 文字(RFC 2047):每段不超过 45 字节,按字切,不切坏汉字
function encodeWord(s) {
    const str = String(s);
    if (/^[\x20-\x7e]*$/.test(str)) return str;
    const words = [];
    let chunk = '', bytes = 0;
    for (const ch of str) {
        const n = Buffer.byteLength(ch);
        if (bytes + n > 45 && chunk) { words.push(chunk); chunk = ''; bytes = 0; }
        chunk += ch;
        bytes += n;
    }
    if (chunk) words.push(chunk);
    return words.map(w => `=?UTF-8?B?${b64(w)}?=`).join('\r\n ');
}

// 像邮箱就原样返回(去掉两头空白),不像就返回 ''
function cleanEmail(e) {
    const s = String(e == null ? '' : e).trim();
    return s.length <= 254 && /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(s) ? s : '';
}
// a***@gmail.com
const maskEmail = (e) => String(e == null ? '' : e).replace(/^(.)[^@]*(@.*)$/, '$1***$2');

function buildMessage({ fromName, from, to, subject, text, html, now, id }) {
    const boundary = 'b_' + id;
    const wrap = s => b64(s).replace(/.{1,76}/g, '$&\r\n').trimEnd();
    const part = (type, body) => [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', wrap(body)].join('\r\n');
    return [
        `From: ${fromName ? `${encodeWord(fromName)} <${from}>` : `<${from}>`}`,
        `To: <${to}>`,
        `Subject: ${encodeWord(subject)}`,
        `Date: ${new Date(now).toUTCString().replace(/GMT$/, '+0000')}`,
        `Message-ID: <${id}@${from.split('@')[1]}>`,
        'MIME-Version: 1.0',
        'Auto-Submitted: auto-generated',          // 自动发的:让对方的休假回复之类别回过来
        'X-Auto-Response-Suppress: All',
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        '',
        part('text/plain', text),
        part('text/html', html),
        `--${boundary}--`,
        ''
    ].join('\r\n');
}
const messageId = (now) => now.toString(36) + '.' + crypto.randomUUID();

// DATA 里以 . 开头的行要多加一个 .(RFC 5321 4.5.2),换行统一成 CRLF
const dotStuff = (data) => String(data).replace(/\r?\n/g, '\r\n').split('\r\n').map(l => l.startsWith('.') ? '.' + l : l).join('\r\n');

// 发一封信;成功返回服务器对 DATA 的回复 { code, text }
async function smtpSend({ host, port, secure, user, pass, from, to, data, timeoutMs }) {
    const opt = { host, port: Number(port) || 465 };
    const sock = secure === 'off' ? net.connect(opt) : tls.connect(Object.assign({ servername: host }, opt));
    let buf = '', dead = null, wake = null;
    const kick = () => { const w = wake; wake = null; if (w) w(); };
    sock.on('data', d => { buf += d.toString('latin1'); kick(); });
    sock.on('error', e => { dead = dead || new SmtpError(0, e.message, 'connect'); kick(); });
    sock.on('close', () => { dead = dead || new SmtpError(0, '连接被对方关闭', 'read'); kick(); });
    const ms = timeoutMs || 30000;
    const timer = setTimeout(() => { dead = new SmtpError(0, ms / 1000 + ' 秒没完成', 'timeout'); kick(); }, ms);

    const line = async () => {
        for (;;) {
            const i = buf.indexOf('\n');
            if (i >= 0) { const l = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); return l; }
            if (dead) throw dead;
            await new Promise(r => { wake = r; });
        }
    };
    const expect = async (step, okCodes) => {
        const lines = [];
        for (;;) { const l = await line(); lines.push(l); if (!/^\d{3}-/.test(l)) break; }   // "250-xxx" 是多行回复的中间行
        const code = Number(lines[lines.length - 1].slice(0, 3)) || 0;
        if (!okCodes.includes(code)) throw new SmtpError(code, lines.join(' | '), step);
        return { code, text: lines.join(' | ') };
    };
    const cmd = (c, step, okCodes) => { sock.write(c + '\r\n'); return expect(step, okCodes); };
    try {
        await expect('greeting', [220]);
        const hi = await cmd('EHLO ' + from.split('@')[1], 'EHLO', [250]);
        const auth = (/AUTH[ =]([^|]*)/i.exec(hi.text) || ['', ''])[1].toUpperCase().split(/\s+/);
        if (!auth.includes('PLAIN') && auth.includes('LOGIN')) {
            await cmd('AUTH LOGIN', 'AUTH', [334]);
            await cmd(b64(user), 'AUTH', [334]);
            await cmd(b64(pass), 'AUTH', [235]);
        } else await cmd('AUTH PLAIN ' + b64('\0' + user + '\0' + pass), 'AUTH', [235]);
        await cmd(`MAIL FROM:<${from}>`, 'MAIL FROM', [250]);
        await cmd(`RCPT TO:<${to}>`, 'RCPT TO', [250, 251]);
        await cmd('DATA', 'DATA', [354]);
        const r = await cmd(dotStuff(data) + '\r\n.', 'DATA end', [250]);
        sock.write('QUIT\r\n');
        return r;
    } finally {
        clearTimeout(timer);
        sock.end();
        setTimeout(() => sock.destroy(), 1000).unref();
    }
}

module.exports = { SmtpError, encodeWord, cleanEmail, maskEmail, buildMessage, messageId, dotStuff, smtpSend };
