#!/usr/bin/env node
// 真实客户端 IP + 每 IP 限流 回归(离线、零外网):node scripts/ip-trust-test.mjs
//  ① server.js 里 <dg-client-ip> 那段(getClientIP 和它的帮手)抽出来在 vm 里真跑:
//     直连带假 CF 头 → 对端自己;本机 nginx + X-Real-IP 是 Cloudflare → 信 CF-Connecting-IP;nginx + X-Real-IP 不是 CF → X-Real-IP;
//     IPv6 Cloudflare、::ffff: 映射、多层反代沿 XFF 往回找、端口 / 方括号 / 垃圾头、TRUSTED_PROXY_CIDRS
//  ② 网段比对和一个 BigInt 参考实现逐个对拍(网段边界上下各一个地址)
//  ③ api/index.js(Vercel)的 getClientIP:XFF 优先,CF-Connecting-IP 只在前两个头都没有时才用
//  ④ 弹幕回源配额:每 IP 30 次 / 分钟封顶、别的 IP 不受影响、全站 300 次照旧、窗口到点清零(两个后端)
//  ⑤ TMDB 代理 / 海报代理的每 IP 限流:抽出 server.js 那段,在真 express + express-rate-limit 上跑到 429(带 no-store)
//  ⑥ 接线(静态):限流都走 ipKey → getClientIP、TMDB 限流挂在路由之前、通用限流 skip 转小写、别处不再直接读转发头
// 改 getClientIP / 限流 / 弹幕配额 后必跑。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').split('\r\n').join('\n');
const SJ = read('server.js'), AJ = read('api/index.js');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };

const blockM = /\/\/ <dg-client-ip>\n([\s\S]*?)\n\/\/ <\/dg-client-ip>/.exec(SJ);
if (!blockM) { console.log('✗ server.js 里找不到 <dg-client-ip> 段'); process.exit(1); }
const warns = [];
const loadIp = (env) => vm.runInNewContext(blockM[1] + '\n;({ getClientIP, viaCloudflare, ipNorm, ipParse, ipIsCloudflare, ipIsProxyHop, CF_IP_CIDRS, LOCAL_PROXY_CIDRS });', {
    require, process: { env: env || {} }, console: { warn: (...a) => warns.push(a.join(' ')), log() { } }
});
const IP = loadIp({});
const R = (peer, headers) => ({ socket: peer === undefined ? undefined : { remoteAddress: peer }, headers: headers || {} });
const G = (peer, headers) => IP.getClientIP(R(peer, headers));

console.log('① getClientIP(server.js)');
{
    // 直连源站(不经 nginx / CF)带一堆假头 → 只认对端
    ok(G('203.0.113.9', { 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '1.1.1.2', 'x-forwarded-for': '1.1.1.3' }) === '203.0.113.9', '直连 + 假 CF-Connecting-IP / X-Real-IP / XFF → 对端 IP');
    ok(G('::ffff:203.0.113.9', { 'cf-connecting-ip': '1.1.1.1' }) === '203.0.113.9', '直连(::ffff: 映射)+ 假 CF 头 → 对端 IPv4');
    // 线上链路:CF → 本机 nginx(X-Real-IP = CF 边缘)→ node
    ok(G('::ffff:127.0.0.1', { 'x-real-ip': '172.70.12.34', 'x-forwarded-for': '198.51.100.7, 172.70.12.34', 'cf-connecting-ip': '198.51.100.7' }) === '198.51.100.7', 'nginx(loopback)+ X-Real-IP 是 CF 边缘 → CF-Connecting-IP');
    ok(G('127.0.0.1', { 'x-real-ip': '162.158.200.1', 'cf-connecting-ip': '2001:db8:abcd::42' }) === '2001:db8:abcd::42', 'CF 回源 + 客户端是 IPv6 → IPv6 的 CF-Connecting-IP');
    // 绕过 CF 直连源站 443:nginx 的 X-Real-IP 是攻击者自己 → 假 CF 头不信
    ok(G('127.0.0.1', { 'x-real-ip': '203.0.113.50', 'x-forwarded-for': '9.9.9.9, 203.0.113.50', 'cf-connecting-ip': '8.8.8.8' }) === '203.0.113.50', 'nginx + X-Real-IP 不是 CF + 假 CF 头 → X-Real-IP');
    // nginx 只写 XFF 不写 X-Real-IP → 取最后一段(nginx 追加的),前面客户端自己填的不信
    ok(G('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 203.0.113.51' }) === '203.0.113.51', '没 X-Real-IP → XFF 最后一段');
    ok(G('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 162.158.1.2', 'cf-connecting-ip': '198.51.100.8' }) === '198.51.100.8', '没 X-Real-IP、XFF 最后一段是 CF → CF-Connecting-IP');
    // 多层反代:X-Real-IP 也是内网(内层 nginx 看到的是外层)→ 沿 XFF 跳过内网段
    ok(G('127.0.0.1', { 'x-real-ip': '172.18.0.2', 'x-forwarded-for': '6.6.6.6, 198.51.100.20, 172.18.0.2' }) === '198.51.100.20', '多层反代 → XFF 从右往左第一个外网地址');
    ok(G('10.0.0.5', { 'x-real-ip': '192.168.1.5' }) === '192.168.1.5', '局域网用户经 nginx → 局域网地址(没有 XFF 可找)');
    ok(G('172.17.0.1', { 'x-forwarded-for': '198.51.100.30' }) === '198.51.100.30', 'docker 网桥 + XFF → XFF');
    // 只有对端,没头
    ok(G('127.0.0.1', {}) === '127.0.0.1' && G('::1', {}) === '::1' && G('::ffff:127.0.0.1') === '127.0.0.1', '本机直连没头 → 本机地址');
    ok(G('2001:db8::9', { 'x-real-ip': '1.2.3.4' }) === '2001:db8::9', '公网 IPv6 对端带 X-Real-IP → 不信');
    // CF 直连 node(没有 nginx)
    ok(G('104.16.5.6', { 'cf-connecting-ip': '198.51.100.9' }) === '198.51.100.9', 'CF 直连 node(IPv4 边缘)→ CF-Connecting-IP');
    ok(G('2606:4700:10::6816:1234', { 'cf-connecting-ip': '2001:db8::5' }) === '2001:db8::5', 'CF 直连 node(IPv6 边缘)→ CF-Connecting-IP');
    ok(G('::1', { 'x-real-ip': '2a06:98c1:3120::3', 'cf-connecting-ip': '198.51.100.10' }) === '198.51.100.10', 'nginx + X-Real-IP 是 CF IPv6(2a06:98c0::/29)→ CF-Connecting-IP');
    ok(G('::1', { 'x-real-ip': '2606:4701::1', 'cf-connecting-ip': '198.51.100.10' }) === '2606:4701::1', '2606:4701::(紧挨 CF 网段外)→ 不信 CF 头');
    ok(G('::ffff:162.158.1.1', { 'cf-connecting-ip': '198.51.100.11' }) === '198.51.100.11' && G('::ffff:a29e:101', { 'cf-connecting-ip': '198.51.100.11' }) === '198.51.100.11', 'IPv4 映射写法的 CF 边缘(点分 / 十六进制)→ 认得出');
    // 垃圾 / 端口 / 方括号
    ok(G('127.0.0.1', { 'x-real-ip': 'not-an-ip', 'x-forwarded-for': '203.0.113.60' }) === '203.0.113.60', 'X-Real-IP 是垃圾 → 退到 XFF');
    ok(G('127.0.0.1', { 'x-real-ip': '1.2.3.4, 5.6.7.8' }) === '127.0.0.1', 'X-Real-IP 有两个值(重复头)→ 不认,也没 XFF → 本机');
    ok(G('104.16.5.6', { 'cf-connecting-ip': '<script>' }) === '104.16.5.6', 'CF 边缘带垃圾 CF 头 → 边缘 IP');
    ok(G('127.0.0.1', { 'x-forwarded-for': '203.0.113.61:4567' }) === '203.0.113.61' && G('127.0.0.1', { 'x-forwarded-for': '[2001:db8::61]:443' }) === '2001:db8::61', 'XFF 带端口 / 方括号 → 去掉');
    ok(G('127.0.0.1', { 'x-forwarded-for': '203.0.113.62, garbage' }) === '127.0.0.1', 'XFF 最后一段是垃圾 → 不往前找(前面的可能是客户端填的)');
    ok(G('127.0.0.1', { 'x-real-ip': 'x'.repeat(5000) }) === '127.0.0.1', '超长头 → 当没有');
    ok(G(undefined, { 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '1.1.1.2' }) === '', '拿不到对端(连接已断)→ 空串,不读头');
    ok(IP.getClientIP({ headers: {}, connection: { remoteAddress: '203.0.113.70' } }) === '203.0.113.70', '只有 req.connection 也行');
    ok(G('FE80::1%eth0', { 'x-real-ip': '203.0.113.71' }) === '203.0.113.71', '链路本地(带网卡后缀、大写)算内网反代');
    ok(G('fd12:3456::1', { 'x-real-ip': '203.0.113.72' }) === '203.0.113.72' && G('fc00::1', { 'x-real-ip': '203.0.113.72' }) === '203.0.113.72', 'fc00::/7 唯一本地地址算内网反代');
    ok(G('172.15.255.255', { 'x-real-ip': '1.2.3.4' }) === '172.15.255.255' && G('172.32.0.0', { 'x-real-ip': '1.2.3.4' }) === '172.32.0.0' && G('172.31.255.255', { 'x-real-ip': '1.2.3.4' }) === '1.2.3.4', '172.16.0.0/12 边界');
    ok(G('100.64.0.1', { 'x-real-ip': '1.2.3.4' }) === '100.64.0.1', '100.64/10(运营商 NAT)不算自家反代');
    // viaCloudflare:CF 加的头(CF-IPCountry)只在这一跳真是 CF 时才信(测速共享按国家分)
    const V = (peer, headers) => IP.viaCloudflare(R(peer, headers));
    ok(V('127.0.0.1', { 'x-real-ip': '172.70.12.34', 'cf-connecting-ip': '198.51.100.7' }) === true && V('104.16.5.6', {}) === true, 'viaCloudflare:nginx + X-Real-IP 是 CF / CF 直连 node → 是');
    ok(V('203.0.113.9', { 'cf-connecting-ip': '1.1.1.1' }) === false && V('127.0.0.1', { 'x-real-ip': '203.0.113.50' }) === false && V('127.0.0.1', {}) === false && V(undefined, {}) === false, 'viaCloudflare:直连 / 绕过 CF 打源站 / 本机 / 断开 → 不是');
    // XFF 很长:最多往回看 20 段
    const longXff = ['198.51.100.99'].concat(Array.from({ length: 30 }, (_, i) => '10.0.0.' + (i + 1))).join(', ');
    ok(G('127.0.0.1', { 'x-forwarded-for': longXff }) === '10.0.0.11', 'XFF 超长全是内网 → 最多往回 20 段,停在内网地址', G('127.0.0.1', { 'x-forwarded-for': longXff }));
    // TRUSTED_PROXY_CIDRS
    warns.length = 0;
    const T = loadIp({ TRUSTED_PROXY_CIDRS: ' 203.0.113.0/24 ,2001:db8:aa::/48, 198.51.100.77, bogus/99, 10.0.0.0/33, ::ffff:192.0.2.0/120' });
    ok(T.getClientIP(R('203.0.113.5', { 'x-real-ip': '198.51.100.1' })) === '198.51.100.1', 'TRUSTED_PROXY_CIDRS 里的 IPv4 网段 → 读 X-Real-IP');
    ok(T.getClientIP(R('2001:db8:aa:1::5', { 'x-forwarded-for': '6.6.6.6, 198.51.100.2' })) === '198.51.100.2', 'TRUSTED_PROXY_CIDRS 里的 IPv6 网段 → 读 XFF');
    ok(T.getClientIP(R('198.51.100.77', { 'x-real-ip': '198.51.100.3' })) === '198.51.100.3' && T.getClientIP(R('198.51.100.78', { 'x-real-ip': '198.51.100.3' })) === '198.51.100.78', '单个 IP(不带前缀)只认它自己');
    ok(T.getClientIP(R('192.0.2.9', { 'x-real-ip': '198.51.100.4' })) === '198.51.100.4', '::ffff:a.b.c.d/120 映射写法换算成 v4 /24');
    ok(warns.length === 2 && warns.some(w => w.includes('bogus/99')) && warns.some(w => w.includes('10.0.0.0/33')), '写错的网段跳过并在日志里说一声', warns);
    ok(G('203.0.113.5', { 'x-real-ip': '198.51.100.1' }) === '203.0.113.5', '不配 TRUSTED_PROXY_CIDRS 时同一个请求 → 对端自己');
}

console.log('② 网段比对 ↔ BigInt 参考实现');
{
    const v4n = (s) => s.split('.').reduce((a, x) => a * 256n + BigInt(x), 0n);
    const v6n = (s) => {   // 只给测试用的合法 IPv6(无嵌入 v4)
        const [h, t] = s.includes('::') ? s.split('::') : [s, null];
        const a = h ? h.split(':') : [], b = t ? t.split(':') : [];
        const w = t === null ? a : a.concat(Array(8 - a.length - b.length).fill('0'), b);
        return w.reduce((acc, x) => acc * 65536n + BigInt(parseInt(x, 16)), 0n);
    };
    const fromN = (n, v) => {
        if (v === 4) return [24n, 16n, 8n, 0n].map(k => String((n >> k) & 255n)).join('.');
        const w = []; for (let i = 7n; i >= 0n; i--) w.push(((n >> (i * 16n)) & 65535n).toString(16)); return w.join(':');
    };
    const cidrs = IP.CF_IP_CIDRS.map(c => { const [a, b] = c.split('/'); const v = a.includes(':') ? 6 : 4; const W = v === 4 ? 32n : 128n; const n = v === 4 ? v4n(a) : v6n(a); return { v, lo: n, hi: n + (1n << (W - BigInt(b))) - 1n, W }; });
    const inRef = (n, v) => cidrs.some(c => c.v === v && n >= c.lo && n <= c.hi);
    let checked = 0, mism = [];
    for (const c of cidrs) {
        const max = (1n << c.W) - 1n;
        for (const n of [c.lo - 1n, c.lo, c.lo + 1n, (c.lo + c.hi) / 2n, c.hi - 1n, c.hi, c.hi + 1n]) {
            if (n < 0n || n > max) continue;
            const s = fromN(n, c.v);
            checked++;
            if (IP.ipIsCloudflare(s) !== inRef(n, c.v)) mism.push(s);
        }
    }
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 3000; i++) {
        const c = cidrs[Math.floor(rnd() * cidrs.length)];
        const span = c.hi - c.lo + 1n, pad = span * 2n;
        let n = c.lo - pad + BigInt(Math.floor(rnd() * 1e9)) * (span * 5n) / 1000000000n;
        if (n < 0n) n = 0n;
        const s = fromN(n, c.v);
        checked++;
        if (IP.ipIsCloudflare(s) !== inRef(n, c.v)) mism.push(s);
    }
    ok(mism.length === 0, `CF 网段比对与参考实现一致(${checked} 个地址)`, mism.slice(0, 10));
    // 网段表本身抄错一位,上面对拍查不出(参考实现读的是同一张表):按 https://www.cloudflare.com/ips/ 抽几个边界点钉死。CF 改了网段这里一起改
    const cfIn = ['173.245.63.255', '103.21.247.255', '103.22.203.1', '103.31.7.255', '141.101.127.255', '108.162.255.1', '190.93.255.255', '188.114.111.255',
        '197.234.243.255', '198.41.255.255', '162.159.255.255', '104.23.255.255', '104.27.255.255', '172.71.255.255', '131.0.75.255',
        '2400:cb00:ffff::1', '2606:4700:ffff::1', '2803:f800::1', '2405:b500::1', '2405:8100::1', '2a06:98c7:ffff::1', '2c0f:f248::1'];
    const cfOut = ['173.245.64.0', '103.21.248.0', '103.31.8.0', '141.101.128.0', '108.163.0.0', '190.94.0.0', '188.114.112.0', '197.234.244.0', '198.42.0.0',
        '162.160.0.0', '162.157.255.255', '104.15.255.255', '104.28.0.0', '172.63.255.255', '172.72.0.0', '131.0.76.0', '2400:cb01::1', '2a06:98c8::1', '2a06:98bf::1', '2c0f:f249::1'];
    ok(cfIn.every(s => IP.ipIsCloudflare(s)) && cfOut.every(s => !IP.ipIsCloudflare(s)), 'CF 网段边界点(网段表没抄错)',
        { notIn: cfIn.filter(s => !IP.ipIsCloudflare(s)), wrongIn: cfOut.filter(s => IP.ipIsCloudflare(s)) });
    ok(IP.CF_IP_CIDRS.length === 22, 'CF 网段 15 条 IPv4 + 7 条 IPv6', IP.CF_IP_CIDRS.length);
    ok(IP.ipNorm('::FFFF:1.2.3.4') === '1.2.3.4' && IP.ipNorm(' 2001:DB8::1 ') === '2001:db8::1' && IP.ipNorm('1.2.3') === '' && IP.ipNorm('') === '' && IP.ipNorm(null) === '', 'ipNorm 规范化 / 拒绝非法');
    const p6 = IP.ipParse('64:ff9b::1.2.3.4');
    ok(p6 && p6.v === 6 && p6.w.join(',') === [0x64, 0xff9b, 0, 0, 0, 0, 0x102, 0x304].join(','), 'ipParse 嵌 v4 的 IPv6', p6);
    ok(IP.ipParse('::').w.every(x => x === 0) && IP.ipParse('1::').w[0] === 1 && IP.ipParse('::1').w[7] === 1, 'ipParse :: 各种位置');
    ok(IP.ipIsProxyHop('127.255.255.255') && IP.ipIsProxyHop('::1') && !IP.ipIsProxyHop('::2') && !IP.ipIsProxyHop('128.0.0.1') && !IP.ipIsProxyHop(''), '本机 / 内网判定');
}

console.log('③ getClientIP(api/index.js,Vercel)');
{
    const m = /\nconst netIsIP = require\('net'\)\.isIP;\n(function getClientIP\(req\) \{[\s\S]*?\n\})\n/.exec(AJ);
    ok(!!m, 'api/index.js 里有 netIsIP + getClientIP');
    if (m) {
        const A = vm.runInNewContext("const netIsIP = require('net').isIP;\n" + m[1] + '\n;getClientIP;', { require });
        const g = (peer, headers) => A(R(peer, headers));
        ok(g('10.0.0.1', { 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.2', 'cf-connecting-ip': '198.51.100.3' }) === '198.51.100.1', 'XFF 优先');
        ok(g('10.0.0.1', { 'x-forwarded-for': '198.51.100.1, 10.1.1.1' }) === '198.51.100.1', 'XFF 取第一段(Vercel 只写一段)');
        ok(g('10.0.0.1', { 'x-real-ip': '198.51.100.2', 'cf-connecting-ip': '198.51.100.3' }) === '198.51.100.2', '没 XFF → X-Real-IP');
        ok(g('10.0.0.1', { 'x-forwarded-for': 'garbage', 'cf-connecting-ip': '198.51.100.3' }) === '10.0.0.1', '有 XFF(哪怕是垃圾)就不信 CF 头');
        ok(g('10.0.0.1', { 'cf-connecting-ip': '198.51.100.3' }) === '198.51.100.3', 'CF 头是唯一的头 → 用它');
        ok(g('::ffff:10.0.0.1', {}) === '10.0.0.1' && g(undefined, {}) === '', '只有对端:去 ::ffff:;没有对端 → 空串');
        ok(g('10.0.0.1', { 'x-forwarded-for': '::FFFF:198.51.100.4' }) === '198.51.100.4', 'XFF 里的 ::ffff: 映射也去掉');
    }
}

console.log('④ 弹幕回源配额(每 IP 封顶)');
{
    const runBudget = (src, label, keyFn, keyName) => {
        const m = /let danmakuWinStart = 0, danmakuWinCount = 0;\n[\s\S]*?\nfunction danmakuBudgetOk\(req\) \{[\s\S]*?\n\}\n/.exec(src);
        ok(!!m, label + ':有 danmakuBudgetOk(req)');
        if (!m) return;
        let now = 1e12;
        const ctx = { Date: { now: () => now }, Map, [keyName]: keyFn };
        const ok1 = vm.runInNewContext(m[0] + ';danmakuBudgetOk;', ctx);
        const rq = (ip) => ({ ip });
        let a = 0; for (let i = 0; i < 40; i++) if (ok1(rq('1.1.1.1'))) a++;
        ok(a === 30, label + ':同一 IP 一分钟最多 30 次', a);
        ok(ok1(rq('2.2.2.2')) === true, label + ':别的 IP 不受影响');
        let g = 0; for (let i = 0; i < 400; i++) if (ok1(rq('9.0.' + Math.floor(i / 25) + '.' + (i % 25)))) g++;
        ok(g === 300 - 31, label + ':全站 300 次照旧(被拒的不占全站配额)', g);
        ok(ok1() === false, label + ':不带 req(后台调用)只看全站配额');
        now += 60001;
        ok(ok1(rq('1.1.1.1')) === true && ok1() === true, label + ':窗口到点 → 每 IP 计数一起清零');
    };
    runBudget(SJ, 'server.js', (req) => req.ip, 'ipKey');
    runBudget(AJ, 'api/index.js', (req) => req.ip, 'getClientIP');
    ok(/danmakuStore\.refreshAllowed\(storeKey\) && \(!upgrade \|\| danmakuUpgradeOk\(\)\) && danmakuBudgetOk\(req\)\)/.test(SJ), 'server.js:过期重抓也按请求者 IP 算');
    ok(/if \(!danmakuBudgetOk\(req\)\) return res\.json\(Object\.assign\(\{\}, empty, \{ why: 'busy' \}\)\);/.test(SJ) && /if \(!danmakuBudgetOk\(req\)\) return res\.json\(Object\.assign\(\{\}, empty, \{ why: 'busy' \}\)\);/.test(AJ), '两个后端:前台回源带 req,超了回 why:busy');
    ok(!/danmakuBudgetOk\(\)/.test(SJ.replace(/function danmakuBudgetOk\(req\)/, '')) && !/danmakuBudgetOk\(\)/.test(AJ.replace(/function danmakuBudgetOk\(req\)/, '')), '没有漏掉不带 req 的调用');
}

console.log('⑤ TMDB 代理 / 海报代理每 IP 限流(真 express + express-rate-limit)');
{
    const m = /\n(\/\/ 🎬 TMDB 代理 \/ 海报代理[\s\S]*?app\.use\('\/api\/tmdb-image', tmdbImageLimiter\);)\n/.exec(SJ);
    ok(!!m, 'server.js 里有 TMDB 限流那段');
    const ipKeyM = /\nconst ipKey = (\(req\) => ipKeyGenerator\(getClientIP\(req\) \|\| req\.ip \|\| '0\.0\.0\.0'\));\n/.exec(SJ);
    ok(!!ipKeyM, 'ipKey = ipKeyGenerator(getClientIP(req) || req.ip || ...)');
    if (m && ipKeyM) {
        const express = dep('express');
        const erl = dep('express-rate-limit');
        const app = express();
        const errs = [];
        const origErr = console.error, origWarn = console.warn;
        console.error = (...a) => errs.push(a.map(String).join(' '));
        console.warn = (...a) => errs.push(a.map(String).join(' '));
        try {
            const ctx = { app, rateLimit: erl.rateLimit || erl.default || erl, ipKeyGenerator: erl.ipKeyGenerator, getClientIP: IP.getClientIP, console };
            vm.runInNewContext('const ipKey = ' + ipKeyM[1] + ';\n' + m[1], ctx);
        } finally { console.error = origErr; console.warn = origWarn; }
        app.get('/api/tmdb-proxy', (req, res) => res.json({ results: [] }));
        app.get('/api/tmdb-image/:size/:file', (req, res) => res.type('image/jpeg').send('x'));
        const srv = http.createServer(app);
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const base = 'http://127.0.0.1:' + srv.address().port;
        const hit = async (p, ip, n) => {
            const st = {}; let last = null;
            for (let i = 0; i < n; i++) {
                const r = await fetch(base + p, { headers: ip ? { 'x-real-ip': ip } : {} });
                st[r.status] = (st[r.status] || 0) + 1;
                if (r.status === 429) last = { cc: r.headers.get('cache-control'), body: await r.text(), rl: r.headers.get('x-ratelimit-limit') }; else await r.arrayBuffer();
            }
            return { st, last };
        };
        try {
            let r = await hit('/api/tmdb-proxy?path=/trending/all/week', '198.51.100.1', 245);
            ok(r.st[200] === 240 && r.st[429] === 5, '/api/tmdb-proxy 每 IP 每分钟 240 次', r.st);
            ok(r.last && r.last.cc === 'no-store' && JSON.parse(r.last.body).error && r.last.rl === null, '超了 429 + no-store + JSON,不带 X-RateLimit 旧头', r.last);
            r = await hit('/api/tmdb-proxy?path=/trending/all/week', '198.51.100.2', 3);
            ok(r.st[200] === 3, '别的 IP(nginx 写的 X-Real-IP)不受影响', r.st);
            r = await hit('/API/TMDB-PROXY?path=/x', '198.51.100.1', 2);
            ok(r.st[429] === 2, '大写路径也算同一个限流(Express 路由不分大小写)', r.st);
            r = await hit('/api/tmdb-image/w500/abc.jpg', '198.51.100.3', 1205);
            ok(r.st[200] === 1200 && r.st[429] === 5, '/api/tmdb-image 每 IP 每分钟 1200 次', r.st);
            ok(r.last && r.last.cc === 'no-store' && r.last.body === 'Too many requests', '海报超了 429 + no-store + 纯文本', r.last);
            r = await hit('/api/tmdb-image/w500/abc.jpg', '198.51.100.1', 2);
            ok(r.st[200] === 2, '两个限流各算各的(刷满 TMDB 代理的 IP 照样能拉海报)', r.st);
        } finally { await new Promise(r => srv.close(r)); }
        ok(!errs.some(e => /ERR_ERL_/.test(e)), 'express-rate-limit 没报配置校验错误', errs.filter(e => /ERR_ERL_/.test(e)));
    }
}

console.log('⑥ 接线(静态)');
{
    const outside = SJ.replace(blockM[0], '');
    ok(!/['"](cf-connecting-ip|x-real-ip|x-forwarded-for)['"]/i.test(outside), 'server.js 别处不再直接读 CF-Connecting-IP / X-Real-IP / X-Forwarded-For');
    ok(!/trust proxy/.test(SJ), "没开 Express 'trust proxy'(req.ip 只当兜底)");
    const kg = SJ.split('\n').filter(l => /keyGenerator\s*:/.test(l) && !/^\s*\/\//.test(l));
    ok(kg.length >= 10 && kg.every(l => /\bipKey\b/.test(l)), 'server.js 里所有 rateLimit 的 keyGenerator 都经过 ipKey(真实 IP + IPv6 子网归并)', kg.filter(l => !/\bipKey\b/.test(l)));
    const use = (p) => SJ.indexOf("app.use('" + p + "', ");
    ok(use('/api/tmdb-proxy') > 0 && use('/api/tmdb-proxy') < SJ.indexOf("app.get('/api/tmdb-proxy'"), 'TMDB 代理限流挂在路由之前');
    ok(use('/api/tmdb-image') > 0 && use('/api/tmdb-image') < SJ.indexOf("app.get('/api/tmdb-image/"), '海报代理限流挂在路由之前');
    const skipM = /const apiLimiter = rateLimit\(\{[\s\S]*?skip: \(req\) => \{([\s\S]*?)\n    \}\n\}\);/.exec(SJ);
    ok(!!skipM && /const p = String\(req\.path \|\| ''\)\.toLowerCase\(\);/.test(skipM[1]) && !/req\.path/.test(skipM[1].replace(/const p = String\(req\.path \|\| ''\)\.toLowerCase\(\);/, '')), '通用限流 skip 统一用转小写后的路径');
    if (skipM) {
        const skip = vm.runInNewContext('(req) => {' + skipM[1] + '\n}', { String });
        ok(skip({ path: '/API/SEARCH' }) === false && skip({ path: '/api/search' }) === false, '大写 /API/SEARCH 不再绕过通用限流');
        ok(skip({ path: '/api/tmdb-proxy' }) && skip({ path: '/API/TMDB-PROXY' }) && skip({ path: '/api/tmdb-image/w500/a.jpg' }) && skip({ path: '/api/config' }) && skip({ path: '/index.html' }), 'TMDB / 配置 / 静态照旧不占通用额度');
    }
    ok(/const getClientIP|function getClientIP\(req\)/.test(blockM[1]) && (SJ.match(/function getClientIP\(/g) || []).length === 1, 'server.js 只有一个 getClientIP');
    ok(/const detectedIP = getClientIP\(req\);/.test(SJ), '地区判断(isChineseIP)照旧走 getClientIP');
}

console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
