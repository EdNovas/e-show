// 📺 福盈 4K 中转 worker(B站4K 用;芒果4K 也能走,但默认关 —— 20 Mbps 的流经海外中转拉不动,见 lib/fy4k)
//
// 为什么要中转:
//   - 芒果 4K 清单和分片(*.titan.mgtv.com)只放 iPad UA,浏览器改不了 UA;
//   - B站 4K 的 DASH 分片(*.bilivideo.com)原始节点不回 CORS 头,镜像节点回 CORS 但要 B 站 Referer,浏览器也伪造不了。
//   这里补上对方要的 UA / Referer,再加上 CORS 头。
//
// 只转服务器签过名的地址(?u=<base64url 地址>&e=<到期 unix 秒>&s=<签名>),签名 = HMAC-SHA256(FY_RELAY_SECRET, `${地址}|${到期}`)
//   的 base64url 前 32 位,和 lib/fy4k 的 relaySign 同一套;还要命中下面的主机白名单。不是开放代理。
//   清单(m3u8)里的分片地址、mpd 里的 <BaseURL> 由这里改写成同样签过名的中转地址(沿用原到期时间)。
//
// 部署:单独一个 worker 脚本(**别和 cors 代理共用**),设密钥变量 FY_RELAY_SECRET(≥16 位,和服务器 .env 同一个),
//   服务器 .env 填 FY_RELAY_URL=https://<这个 worker 的地址> + FY_RELAY_SECRET。没配这两项,芒果4K / B站4K 线路不出现。

const ALLOW = [/(^|\.)mgtv\.com$/i, /^hc\.fuyingapi\.top$/i, /(^|\.)bilivideo\.(com|cn)$/i];
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_TEXT = 8 * 1024 * 1024;

function allowed(host) { return ALLOW.some((re) => re.test(host)); }
function upHeaders(host, range) {
    const h = new Headers();
    if (/(^|\.)mgtv\.com$/i.test(host)) h.set('User-Agent', IPAD_UA);   // 芒果:iPad UA、不带 Referer(带了反而 403)
    else if (/(^|\.)bilivideo\.(com|cn)$/i.test(host)) { h.set('User-Agent', PC_UA); h.set('Referer', 'https://www.bilibili.com/'); }
    else h.set('User-Agent', PC_UA);
    if (range) h.set('Range', range);
    return h;
}
function cors(h) {
    h.set('Access-Control-Allow-Origin', '*');
    h.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
    h.set('Vary', 'Origin');
    return h;
}
function b64urlEnc(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecStr(s) {
    try {
        const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4));
        const bytes = new Uint8Array(b.length);
        for (let i = 0; i < b.length; i++) bytes[i] = b.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    } catch (e) { return ''; }
}
const keyCache = new Map();
async function hmacKey(secret) {
    let k = keyCache.get(secret);
    if (!k) { k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); keyCache.set(secret, k); }
    return k;
}
async function sign(url, exp, secret) {
    const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(url + '|' + exp));
    return b64urlEnc(new Uint8Array(sig)).slice(0, 32);
}
function sameStr(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
}
async function wrap(self, abs, exp, secret) {
    let u;
    try { u = new URL(abs); } catch (e) { return abs; }
    if (!/^https?:$/.test(u.protocol) || !allowed(u.hostname)) return abs;   // 白名单外的原样留着(不替它签名)
    return `${self}/?u=${b64urlEnc(new TextEncoder().encode(u.href))}&e=${exp}&s=${await sign(u.href, exp, secret)}`;
}
function xmlUnesc(s) { return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'); }
function xmlEsc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

async function rewriteM3u8(text, base, self, exp, secret) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) { out.push(line); continue; }
        if (t[0] === '#') {
            // #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA 里的 URI="..."
            if (/URI="/i.test(t)) {
                const m = /URI="([^"]*)"/i.exec(t);
                if (m) { let abs; try { abs = new URL(m[1], base).href; } catch (e) { abs = m[1]; } out.push(t.replace(m[0], 'URI="' + (await wrap(self, abs, exp, secret)) + '"')); continue; }
            }
            out.push(line);
            continue;
        }
        let abs;
        try { abs = new URL(t, base).href; } catch (e) { out.push(line); continue; }
        out.push(await wrap(self, abs, exp, secret));
    }
    return out.join('\n');
}
async function rewriteMpd(text, base, self, exp, secret) {
    const re = /<BaseURL([^>]*)>([^<]*)<\/BaseURL>/g;
    let out = '', last = 0, m, n = 0;
    while ((m = re.exec(text))) {
        let abs;
        try { abs = new URL(xmlUnesc(m[2].trim()), base).href; } catch (e) { abs = null; }
        out += text.slice(last, m.index) + (abs ? `<BaseURL${m[1]}>${xmlEsc(await wrap(self, abs, exp, secret))}</BaseURL>` : m[0]);
        last = m.index + m[0].length; n++;
    }
    out += text.slice(last);
    // 没有 <BaseURL> 的 mpd:分片相对 mpd 地址 —— 那会相对到中转地址上去,给 MPD 补一个指向原地址目录的 BaseURL
    if (!n) {
        const dir = new URL('./', base).href;
        out = out.replace(/(<MPD\b[^>]*>)/i, `$1<BaseURL>${xmlEsc(await wrap(self, dir, exp, secret))}</BaseURL>`);
    }
    return out;
}

export default {
    async fetch(req, env) {
        if (req.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: cors(new Headers({ 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Max-Age': '86400' })) });
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method not allowed', { status: 405, headers: cors(new Headers()) });
        const me = new URL(req.url);
        const secret = String((env && env.FY_RELAY_SECRET) || '');
        if (secret.length < 16) return new Response('relay not configured', { status: 500, headers: cors(new Headers()) });
        const q = me.searchParams;
        const target = b64urlDecStr(q.get('u') || '');
        const exp = parseInt(q.get('e') || '', 10);
        const sig = q.get('s') || '';
        if (!target || !Number.isFinite(exp) || !sig) return new Response('bad request', { status: 400, headers: cors(new Headers()) });
        if (exp * 1000 < Date.now()) return new Response('expired', { status: 410, headers: cors(new Headers()) });
        if (!sameStr(sig, await sign(target, exp, secret))) return new Response('forbidden', { status: 403, headers: cors(new Headers()) });

        let url;
        try { url = new URL(target); } catch (e) { return new Response('bad url', { status: 400, headers: cors(new Headers()) }); }
        if (!/^https?:$/.test(url.protocol) || !allowed(url.hostname)) return new Response('host not allowed', { status: 403, headers: cors(new Headers()) });

        // 跟跳转要逐跳查白名单(redirect:'manual')
        const range = req.headers.get('Range');
        let up;
        for (let hop = 0; hop < 4; hop++) {
            up = await fetch(url.href, { method: req.method, headers: upHeaders(url.hostname, range), redirect: 'manual' });
            if (up.status >= 300 && up.status < 400 && up.headers.get('Location')) {
                let next;
                try { next = new URL(up.headers.get('Location'), url); } catch (e) { break; }
                if (!/^https?:$/.test(next.protocol) || !allowed(next.hostname)) return new Response('redirect not allowed', { status: 502, headers: cors(new Headers()) });
                url = next;
                continue;
            }
            break;
        }
        if (!up) return new Response('upstream error', { status: 502, headers: cors(new Headers()) });

        const ct = (up.headers.get('Content-Type') || '').toLowerCase();
        const path = url.pathname.toLowerCase();
        const isM3u8 = /mpegurl/.test(ct) || path.endsWith('.m3u8');
        const isMpd = /dash\+xml/.test(ct) || path.endsWith('.mpd');
        const h = new Headers();
        ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Last-Modified', 'ETag'].forEach((k) => { const v = up.headers.get(k); if (v) h.set(k, v); });
        h.set('Cache-Control', 'no-store');
        cors(h);
        if (req.method === 'GET' && up.ok && (isM3u8 || isMpd)) {
            const len = parseInt(up.headers.get('Content-Length') || '0', 10);
            if (len > MAX_TEXT) return new Response('playlist too large', { status: 502, headers: cors(new Headers()) });
            const text = await up.text();
            if (text.length > MAX_TEXT) return new Response('playlist too large', { status: 502, headers: cors(new Headers()) });
            const self = me.origin + me.pathname.replace(/\/+$/, '');
            const body = isM3u8 ? await rewriteM3u8(text, url.href, self, exp, secret) : await rewriteMpd(text, url.href, self, exp, secret);
            h.delete('Content-Length'); h.delete('Content-Range'); h.delete('Accept-Ranges'); h.delete('ETag');
            h.set('Content-Type', isM3u8 ? 'application/vnd.apple.mpegurl' : 'application/dash+xml');
            return new Response(body, { status: 200, headers: h });
        }
        return new Response(up.body, { status: up.status, headers: h });
    },
};
