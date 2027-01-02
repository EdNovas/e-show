// Vercel 环境会自动注入环境变量，无需加载 .env 文件
if (!process.env.VERCEL) {
    require('dotenv').config();
}
// 照着示例抄、没换掉的占位 key(your_api_key…)当没填:首页改用豆瓣,而不是拿它去问 TMDB 全是 401
if (/^your_api_key/i.test(process.env.TMDB_API_KEY || '')) process.env.TMDB_API_KEY = '';

const express = require('express');
const axios = require('axios');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const stream = require('stream');
const { promisify } = require('util');
const pipeline = promisify(stream.pipeline);

// ========== 🔌 出网连接池硬限制(全站可用性的保命阀) ==========
// 事故(2026-08,v1.1.174):Node 默认 globalAgent.maxSockets = Infinity。前端每开一部剧就对 50+ 资源站
//   并发测速/搜索,曾有一版 /api/check 还会逐站真拉 m3u8——出网连接无上限增长,超时/中止的 socket 未及时
//   回收,累积撞穿容器 fd 上限(ulimit -n 通常 1024)后【所有新出网请求全部失败】:资源站、TMDB、弹幕、
//   甚至连自家 Cloudflare Worker 都连不上,而缓存接口照常返回 → 表现为"搜索全 0 / 资源站全灭",极难自诊断。
//   (泄漏源已删,但进程不重启则已泄漏的 fd 不释放——这正是"播放修好了搜索还坏"的原因。)
// 修:全局 Agent 显式限流 + keepAlive 复用连接(同一资源站多次请求复用同一条 TCP,fd 占用降一个数量级),
//   并设 socket 空闲超时,任何路径的泄漏都被 maxSockets 挡在天花板下,永远不会再撞穿 fd 上限。
const http = require('http');
const https = require('https');
const AGENT_OPTS = { keepAlive: true, keepAliveMsecs: 15000, maxSockets: 96, maxFreeSockets: 32, timeout: 30000, scheduling: 'lifo' };
http.globalAgent = new http.Agent(AGENT_OPTS);
https.globalAgent = new https.Agent(AGENT_OPTS);
axios.defaults.httpAgent = http.globalAgent;
axios.defaults.httpsAgent = https.globalAgent;
// 🩺 出网健康自检:fd 逼近上限时明确告警(而不是让全站静默变成"搜不到")
setInterval(() => {
    try {
        const n = (https.globalAgent.sockets ? Object.values(https.globalAgent.sockets).reduce((a, b) => a + b.length, 0) : 0)
            + (http.globalAgent.sockets ? Object.values(http.globalAgent.sockets).reduce((a, b) => a + b.length, 0) : 0);
        if (n >= AGENT_OPTS.maxSockets * 0.9) console.warn(`[出网告警] 活跃 socket ${n}/${AGENT_OPTS.maxSockets} 接近上限——上游普遍变慢或出网受阻`);
    } catch (e) { }
}, 60000).unref();

const app = express();

// 🎌 Kazumi 规则源(七色番/动漫巴士等 HTML 刮削站,规则格式效仿 Predidit/Kazumi):共享模块 lib/kazumi,
//    server.js 与 Vercel api/index.js 共用同一份实现(不再重蹈弹幕匹配"两处手抄、改一处漏一处"的覆辙)。
//    模块加载失败(如部署时缺 parse5 依赖)只禁用这批源,绝不拖垮主站;KAZUMI_DISABLE=1 可整体关闭。
let kazumi = null;
try { kazumi = require('./lib/kazumi'); } catch (e) { console.warn('[Kazumi] 模块加载失败,规则源已禁用:', e.message); }
// 🍚 稀饭动漫(lib/kazumi/xifan):搜索只查自己存的片名表,点了线路才去问它。片名表存 cache_xifan.json(丢了会自己再取一遍)
if (kazumi) { try { kazumi.initXifan({ file: path.join(__dirname, 'cache_xifan.json'), log: (m) => console.log('[稀饭]', m) }); } catch (e) { console.warn('[稀饭] 没接上:', e.message); } }
// 🏷️ 资源站档案(clean/noburn/insert/unknown/ads 档位 + 分辨率 + 海外受限;前端显示 无广告/有插播/未评测/有水印):共享模块 lib/site-profiles(api/index.js 同一份)。
//    只用于前端徽章与"同一可达档内"的选源偏好;加载失败/查询抛错只是不带徽章,绝不影响搜索与播放。
let siteProfiles = null;
let relevance = null;   // 🔎 搜索结果相关度(见 lib/search-relevance):资源站顺带返回的不相干片子不发给前端
try { relevance = require('./lib/search-relevance'); } catch (e) { console.warn('[Relevance] 模块加载失败,搜索结果不过滤:', e.message); }
// 🐢 搜索别被慢站拖住(见 lib/search-patience)
const searchPatience = require('./lib/search-patience');
const patience = searchPatience.createBook({ log: (...a) => console.log('[Search]', ...a) });
let toHans = (s) => s;   // 🈶 繁体搜索词 → 简体(见 lib/title-fix/hans.js):资源站片名基本都是简体
try { toHans = require('./lib/title-fix/hans').toHans; } catch (e) { console.warn('[Hans] 模块加载失败,繁体词照原样搜:', e.message); }
try { siteProfiles = require('./lib/site-profiles'); } catch (e) { console.warn('[SiteProfiles] 模块加载失败,线路徽章已禁用:', e.message); }
function profOf(site) {
    if (!siteProfiles) return undefined;   // undefined → JSON 里直接没有 site_profile 字段,前端回退 /api/sites 的 profiles 表
    try { return siteProfiles.profileFor(site); } catch (e) { return undefined; }
}
// /api/sites 附带的 {key: 档案} 表(含内置规则站)。返回新对象,绝不改 remoteDbCache/db.json 读出的原对象
function withSiteProfiles(sitesData) {
    if (!siteProfiles || !sitesData || typeof sitesData !== 'object') return sitesData;
    try {
        const base = Array.isArray(sitesData.sites) ? sitesData.sites : [];
        return Object.assign({}, sitesData, { profiles: siteProfiles.profileMap(withKzSites(base)), profiles_version: siteProfiles.version });
    } catch (e) { console.warn('[SiteProfiles] profileMap 失败,本次不带徽章:', e.message); return sitesData; }
}
// 站点全集 = db.json/远程配置的 maccms 站 + 内置 Kazumi 规则站(db.json 里同 key 的条目优先,便于覆盖/停用)
function allSites() { return withKzSites(((getDB() || {}).sites) || []); }
function withKzSites(base) {
    if (!kazumi) return base;
    let kz = [];
    try { kz = kazumi.getSites(); } catch (e) { console.warn('[Kazumi] getSites 失败,本次只用 maccms 站:', e.message); }
    const have = new Set(base.map(x => x.key));
    return base.concat(kz.filter(x => !have.has(x.key)));
}
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'db.json');
const TEMPLATE_FILE = path.join(__dirname, 'db.template.json');

// 图片缓存目录 (仅本地/Docker 环境)
const IMAGE_CACHE_DIR = path.join(__dirname, 'public/cache/images');
if (!process.env.VERCEL && !fs.existsSync(IMAGE_CACHE_DIR)) {
    fs.mkdirSync(IMAGE_CACHE_DIR, { recursive: true });
}

// 访问密码配置（支持多密码）
// 格式：ACCESS_PASSWORD=password1 或 ACCESS_PASSWORD=password1,password2,password3
const ACCESS_PASSWORD_RAW = process.env['ACCESS_PASSWORD'] || '';
const ACCESS_PASSWORDS = ACCESS_PASSWORD_RAW ? ACCESS_PASSWORD_RAW.split(',').map(p => p.trim()).filter(p => p) : [];

// 第一个密码的哈希（兼容旧逻辑）
const PASSWORD_HASH = ACCESS_PASSWORDS.length > 0
    ? crypto.createHash('sha256').update(ACCESS_PASSWORDS[0]).digest('hex')
    : '';

// 生成密码到哈希的映射（用于历史同步）
// ⚠️ 必须无原型:普通 {} 上 PASSWORD_HASH_MAP['constructor'] / ['__proto__'] / ['toString'] 都是真值,
//    passwordHash:'constructor' 就能通过 /api/auth/verify 和各接口的 !PASSWORD_HASH_MAP[token] 校验(审查实锤)
const PASSWORD_HASH_MAP = Object.create(null);
ACCESS_PASSWORDS.forEach((pwd, index) => {
    const hash = crypto.createHash('sha256').update(pwd).digest('hex');
    PASSWORD_HASH_MAP[hash] = {
        index: index,
        // 第一个密码不启用同步（保持现有设计），其他密码启用同步
        syncEnabled: index > 0
    };
});

console.log(`[System] Password mode: ${ACCESS_PASSWORDS.length > 1 ? 'Multi-user' : 'Single'} (${ACCESS_PASSWORDS.length} passwords)`);

// 🎟️ 分享链接试看:没登录的人打开分享链接(?play=)先能看这么久(按每部剧在本机累计),到点再要求登录。0 = 关(直接锁定要登录)
//   只是前端的软门槛:搜索 / 详情接口本来就不校验令牌,登录墙一直是前端拦的
const SHARE_TRIAL_SEC = (() => {
    const raw = process.env.SHARE_TRIAL_MINUTES;
    const m = (raw === undefined || String(raw).trim() === '') ? 5 : Number(raw);
    return Number.isFinite(m) && m > 0 ? Math.round(Math.min(m, 120) * 60) : 0;
})();

// ⏳ 开放访问没登录的人每天能免费看多少分钟(只算画面真正往前走的时间,按设备、按浏览器所在时区的自然日;0 / off = 不限)。
//   默认 30(2026-12-21 从 60 改的,邀请到新朋友每天再加 1 小时,见 lib/invite;12-08 试过 120 又改回:1 小时限制上线后点购买的人从每天 0~5 涨到 13~14,大半是被这个提示带出来的;到点时在看的那一集剩不到 30 分钟的可以看完,剩得更多的当场停下来)。前端(网页 / 电视版)从 /api/config 的 anon_daily_min 读;
//   站上没账号可登时恒为 0(没人能登录,限了没意义)
const ANON_DAILY_MIN = (() => {
    const raw = String(process.env.ANON_DAILY_MINUTES == null ? '' : process.env.ANON_DAILY_MINUTES).trim();
    if (raw === '') return 30;
    if (/^(off|false|no|none)$/i.test(raw)) return 0;
    const m = Number(raw);
    return Number.isFinite(m) && m > 0 ? Math.min(Math.round(m), 24 * 60) : 0;
})();

// 🔓 开放访问(OPEN_ACCESS=1,或站长后台「开放 / SEO」页随时开关;开关 openAccessOn() 在下面 envFlag 之后才定义,所以下面两个函数只能在请求时调用):不登录也能搜、看全站
//    (线路、选集、弹幕、直播、追剧日历,本机记住每集看到哪),登录变成可选,解锁观看历史、多设备同步、收藏追剧和推送、片单、
//    去广告、自动跳过片头片尾、离线下载、AI 找片。不开 = 跟以前一模一样(配了访问密码就整站要登录)。
// [v2board 分支专用] VPN 账号登录(/api/auth/v2board)一直开着(面板域名表内置,见 getV2BoardDomains);main 分支没有,那边只有访问密码
const V2BOARD_LOGIN = true;
// 站上有没有账号可登:配了访问密码,或者开了开放访问、能用 VPN 账号登。
//   没开开放访问又没配密码的站,前端根本不出登录页(/api/auth/check 报 requirePassword:false 就直接进站),VPN 账号无处可登 → 不算;
//   要是算了,AI 找片 / 片头标记上报会把所有人挡在外面。所以开放访问关着时它就是 ACCESS_PASSWORDS.length > 0(老行为)
function accountsExist() { return ACCESS_PASSWORDS.length > 0 || (openAccessOn() && V2BOARD_LOGIN); }
// 整站登录墙:配了访问密码且没开开放访问。大家都在看 / 收藏状态 / 公开片单 / 评论这些读接口的 authRequired 都按它
function wallOn() { return ACCESS_PASSWORDS.length > 0 && !openAccessOn(); }

// 反查：token(=SHA256(独立密码)) → 原始独立密码。仅用于站长后台辨认"是哪个独立密码用户"
// (v2board 用户用 email 辨认)。只在 ADMIN_TOKEN 鉴权后的后台接口里用到，不外泄。
const HASH_TO_PASSWORD = Object.create(null);
ACCESS_PASSWORDS.forEach(pwd => { HASH_TO_PASSWORD[crypto.createHash('sha256').update(pwd).digest('hex')] = pwd; });
// 求片/统计后台展示用：把 token 翻成人能认的身份
function userIdentity(token, label) {
    if (label && String(label).trim()) return String(label).trim();              // v2board email
    if (token && HASH_TO_PASSWORD[token]) return ((PASSWORD_HASH_MAP[token] && PASSWORD_HASH_MAP[token].index === 0) ? '主密码: ' : '独立密码: ') + HASH_TO_PASSWORD[token];
    if (token && String(token).startsWith('v2board_')) return 'v2board用户#' + String(token).slice(8, 16);
    return (token ? String(token).slice(0, 12) : '匿名');
}
// 后台显示用的邮箱(label)只认机场令牌自己的:机场令牌 = 'v2board_' + sha256(登录邮箱小写),算得上才收,其它一律不记。
//   以前照收客户端发来的 label:同一台设备退出机场账号、再用独立密码登录,浏览器里残留的邮箱跟着历史同步/求片发上来,
//   别人的邮箱就贴到了独立密码那一行(后台显示成「某某邮箱 · 独立密码」);也能随手给自己那行冒充任意邮箱。
function v2bLabelOf(token, label) {
    if (typeof token !== 'string' || !token.startsWith('v2board_') || label == null) return '';
    const raw = String(label), t = raw.trim();
    if (!t || raw.length > 320) return '';
    const h = token.slice(8);
    // 账密登录按输入原样(没 trim)小写算令牌,/check 按面板返回的邮箱 trim 后算 —— 两种都认
    for (const s of (t === raw ? [t] : [t, raw])) {
        if (crypto.createHash('sha256').update(s.toLowerCase()).digest('hex') === h) return t;
    }
    return '';
}

// v2board 用户 token 是运行时动态加入 PASSWORD_HASH_MAP 的，永不删除 → 长跑会无限增长。
// 这里只对“运行时加入的 v2board token”做容量上限+FIFO 淘汰，绝不淘汰启动时配置的密码哈希。
const V2BOARD_TOKEN_CAP = 20000;
const _v2boardTokenOrder = [];
function registerV2boardToken(token, info) {
    if (!Object.prototype.hasOwnProperty.call(PASSWORD_HASH_MAP, token)) {
        _v2boardTokenOrder.push(token);
        while (_v2boardTokenOrder.length > V2BOARD_TOKEN_CAP) {
            const old = _v2boardTokenOrder.shift();
            if (old && old !== token) delete PASSWORD_HASH_MAP[old];
        }
    }
    PASSWORD_HASH_MAP[token] = info;
}

// 👑 会员 = 登录而且现在还有效,以服务器为准(前端 localStorage 里的登录状态只是缓存,改了它骗不过这里):
//   · 独立 / 主密码令牌:配置里有、没被封
//   · VPN 账号令牌:登录 / 续期(/api/auth/v2board、/check)时面板核过 —— 有套餐、没过期、流量没用完。记下套餐到期时间(exp,0 = 不限期)
//     和这次核实的时间(at)。到期了令牌直接撤销(整条删掉,同步 / 收藏这些一起停,见 ownToken 和下面每 10 分钟的扫描);
//     核实超过 2 天也不算会员 —— 前端每天找面板核一次(index.html / 电视版 V2B_CHECK_INTERVAL),开着不关的页面由 2 小时定时器补核
//   没账号可登的站(没配密码、也没开开放访问)谁都算会员:以前就是谁都能用全部功能(main 分支的默认部署就是这样)
const V2B_VERIFY_TTL = 2 * 24 * 3600 * 1000;
function v2bTokenInfo(expiresAtMs) {
    const exp = Number(expiresAtMs);
    return { index: -1, syncEnabled: true, exp: Number.isFinite(exp) && exp > 0 ? exp : 0, at: Date.now() };
}
function memberOk(token) {
    if (!ownToken(token) || isBanned(token)) return false;
    const i = PASSWORD_HASH_MAP[token];
    if (i.index >= 0) return true;
    return !!i.at && Date.now() - i.at < V2B_VERIFY_TTL;
}
function memberOrOpen(token) { return !accountsExist() || memberOk(token); }
// 请求里的登录令牌:?token= / JSON 正文的 token(只认字符串)
function reqToken(req) {
    const q = req.query && req.query.token, b = req.body && typeof req.body === 'object' ? req.body.token : undefined;
    return typeof q === 'string' && q ? q : (typeof b === 'string' ? b : '');
}
// 套餐到期的 VPN 令牌:每 10 分钟扫一遍撤销(接口里 ownToken 碰到也会当场撤)
setInterval(() => {
    const now = Date.now();
    for (let i = _v2boardTokenOrder.length - 1; i >= 0; i--) {
        const t = _v2boardTokenOrder[i], info = PASSWORD_HASH_MAP[t];
        if (!info) { _v2boardTokenOrder.splice(i, 1); continue; }
        if (info.exp && now > info.exp) { delete PASSWORD_HASH_MAP[t]; _v2boardTokenOrder.splice(i, 1); }
    }
}, 10 * 60 * 1000).unref();

// [v2board 分支专用] 机场令牌故意只活在内存、绝不落盘/重启恢复:令牌 = 'v2board_' + 未加盐 sha256(邮箱),
//   谁知道邮箱谁就算得出来。曾把它存进 SQLite 并在重启时放回(30 天),结果任何知道某人邮箱的人在重启后都能读他的历史/收藏/求片、
//   把他的推送订阅换成自己的(审查实锤)。要持久化必须先做 HMAC(密钥, 邮箱) 令牌迁移(待站长拍板)。
//   重启后 VPN 用户的 /api/config 报 sync_enabled:false,前端每次页面加载会补做一次 /api/auth/v2board/check(用面板 auth_data,
//   不是邮箱)重新登记;推送/收藏通知不因重启断档,见 notifyTokenOk。早期测试版建过的 v2board_tokens 表不再读写(不删:不碍事)。

// 远程配置URL
const REMOTE_DB_URL = process.env['REMOTE_DB_URL'] || '';

// CORS 代理 URL（用于中转无法直接访问的资源站 API）
// 支持配多个(逗号/空格分隔)做冗余:CORS_PROXY_URL=https://cors.a.com,https://cors.b.com
//   每个都归一化(trim + 去尾部斜杠,拼接时统一 `${u}/?url=`)。CORS_PROXY_URL 取第一个作主代理,
//   所有历史单代理代码零改动照常用;完整列表经 /api/config 下发前端,前端在过滤代理故障时自动轮换到备用。
const CORS_PROXY_URLS = (process.env['CORS_PROXY_URL'] || '')
    .split(/[,\s]+/).map(s => s.trim().replace(/\/+$/, '')).filter(s => /^https?:\/\//i.test(s));
const CORS_PROXY_URL = CORS_PROXY_URLS[0] || '';

// 📺 直播(IPTV)：上游 M3U 源(vbskycn/iptv，每6h更新)。可用 LIVE_M3U_URL 覆盖主源、LIVE_M3U_FALLBACK 覆盖备源；
//    设 LIVE_TV_DISABLED=1 整体关闭(前端隐藏直播区、后端 /api/live/channels 返回 enabled:false)。
const LIVE_M3U_URL = process.env['LIVE_M3U_URL'] || 'https://live.zbds.top/tv/iptv4.m3u';
const LIVE_M3U_FALLBACK = process.env['LIVE_M3U_FALLBACK'] || 'https://gh-proxy.com/raw.githubusercontent.com/vbskycn/iptv/refs/heads/master/tv/iptv4.m3u';
// 第二上游(iptv-org cn)：补 CDN 域名源——vbskycn 的 CCTV 多是运营商 IP(封 Cloudflare 放不了)，iptv-org 有 cctvplus 等 CDN 源。
const LIVE_M3U_IPTVORG = process.env['LIVE_M3U_IPTVORG'] || 'https://iptv-org.github.io/iptv/countries/cn.m3u';
// 第三上游(iptv-org 中文语言表)：countries/cn 多是运营商 IP；languages/zho 反而收录大量【海外 CDN】华语源——
// CCTV-1~17 完整 + CGTN 全家(News/Doc/西/阿/俄/法,多带 ACAO:*) + CCTV-4 America/Europe/Asia + 卫视。实测海外可播的关键补充。
const LIVE_M3U_ZHO = process.env['LIVE_M3U_ZHO'] || 'https://iptv-org.github.io/iptv/languages/zho.m3u';
// 自定义上游(可选)：用户有付费 IPTV 的 m3u 可设 LIVE_M3U_EXTRA(逗号分隔多个)，并入合并 → 能播什么由它决定。
const LIVE_M3U_EXTRA = (process.env['LIVE_M3U_EXTRA'] || '').split(',').map(s => s.trim()).filter(Boolean);
// 原来内置的免费 CCTV5 / CCTV5+ 源 2026-11-30 域名失效，已删。海外没找到 https + 全程 CORS 的替代
// (官方 CDN 海外地域封、咪咕 Cloudflare 连不上、能放的都是 http 运营商源)，别再加回死源。
// 布尔型环境变量：0/false/no/off/空 都算"未开启"——JS 里 "0"/"false" 是 truthy，
// 用户把 LIVE_TV_DISABLED=0 当"不禁用"填时曾把整个直播关掉(线上事故:首页直播频道消失)。
const envFlag = (name) => { const v = String(process.env[name] ?? '').trim().toLowerCase(); return v !== '' && v !== '0' && v !== 'false' && v !== 'no' && v !== 'off'; };
// 🎬 TMDB 两个官方域名 + 站长的反代自动切换(见 lib/tmdb-host):服务器在国内也能直连,不用先搭反代。
//    SERVER_IN_CHINA=true:配了 TMDB_PROXY_URL 时,服务器自己的请求一律先走反代
const SERVER_IN_CHINA = envFlag('SERVER_IN_CHINA');
const tmdbHost = require('./lib/tmdb-host').createTmdbHost({
    http: axios, key: () => process.env.TMDB_API_KEY, proxyUrl: () => process.env['TMDB_PROXY_URL'],
    log: (m) => console.log('[TMDB]', m),
});
// 🚦 问豆瓣的唯一出口(见 lib/douban-gate):「相关推荐」和「首页用豆瓣」共用一个限速
const doubanGate = require('./lib/douban-gate').createDoubanGate({
    httpGet: (url, o) => axios.get(url, { headers: o.headers, timeout: o.timeout, maxRedirects: 0, maxContentLength: 4 * 1024 * 1024 }),
    log: (m) => console.log('[豆瓣]', m),
});
// 🏠 首页的轮播和榜单用 TMDB 还是豆瓣(见 lib/home-douban):站长后台「概览」页能切,HOME_SOURCE=tmdb|douban 是默认;没配 TMDB_API_KEY = 豆瓣
const homeDouban = require('./lib/home-douban').createHomeDouban({
    http: axios, gate: doubanGate, hasTmdb: () => !!process.env.TMDB_API_KEY, env: () => process.env.HOME_SOURCE,
    db: () => (cacheManager.type === 'sqlite' ? cacheManager.db : null),
    dbWhy: () => (cacheManager.dbError ? 'CACHE_TYPE 是 sqlite，但数据库没打开：' + cacheManager.dbError : 'CACHE_TYPE 现在是 ' + CACHE_TYPE + '，要设成 sqlite 再重启'),
    cacheGet: (k) => cacheManager.get('detail', k), cacheSet: (k, v, ttl) => cacheManager.set('detail', k, v, ttl),
    log: (m) => console.log('[豆瓣首页]', m),
});
const LIVE_TV_ENABLED = !envFlag('LIVE_TV_DISABLED');
// LIVE_M3U_DISABLE=1：关掉所有内置上游(vbskycn/iptv-org/国际)，只用 LIVE_M3U_EXTRA 自定义源。
const LIVE_BUILTIN = !envFlag('LIVE_M3U_DISABLE');
// 后台验证：每次刷新后通过 worker(http源)/直连(https源)实测每个频道首条线路能否播，标 ok 并把能播的排前。
// 不删频道(全列出),只标记+排序。设 LIVE_NO_VALIDATE=1 关闭(纯全列出、不打 worker)。
const LIVE_VALIDATE = !envFlag('LIVE_NO_VALIDATE');
// 🔓 开放访问开关(做什么、管哪些接口见上面访问密码一节的 accountsExist / wallOn;用 envFlag 解析,所以只能定义在它后面):
//    环境变量 OPEN_ACCESS 是默认值;站长后台「开放 / SEO」页可以随时改、不用重启(存 cache.db 的 site_settings.open_access:
//    '1' 开 / '0' 关 / 没有 = 跟环境变量;没 sqlite 只在内存,重启回到环境变量)。各处一律调 openAccessOn() 现取,不缓存
const OPEN_ACCESS_ENV = envFlag('OPEN_ACCESS');
let siteSettings = null;    // lib/site-settings(在站长后台「开放 / SEO」一节创建;没建 / 加载失败 = null → 只看环境变量)
let trafficStats = null;    // lib/traffic-stats(同上;null = 不计数)
let visitorLog = null;      // lib/visitor-log(没登录访客的逐次访问记录;同上一节创建,上报接口注册得早、用的时候现取;null = 不记)
function openAccessOn() {
    let o = null;
    try { o = siteSettings ? siteSettings.get('open_access') : null; } catch (e) { o = null; }
    return o === '1' ? true : o === '0' ? false : OPEN_ACCESS_ENV;
}
console.log(`[System] 开放访问(OPEN_ACCESS): ${OPEN_ACCESS_ENV ? '✓ 开启 —— 不登录也能看,登录解锁观看历史 / 同步 / 去广告等' : '关(配了访问密码就整站要登录)'}`);

// 环境变量加载状态日志（用于 Vercel 调试）
console.log(`[System] Environment: ${process.env.VERCEL ? 'Vercel Serverless' : 'Local/VPS'}`);
console.log(`[System] TMDB_API_KEY: ${process.env.TMDB_API_KEY ? '✓ Configured' : '✗ Missing'}`);
console.log(`[System] TMDB_PROXY_URL: ${process.env['TMDB_PROXY_URL'] || '(not set)'}`);
console.log(`[System] CORS_PROXY_URL: ${CORS_PROXY_URL || '(not set)'}${CORS_PROXY_URLS.length > 1 ? ` (+${CORS_PROXY_URLS.length - 1} 备用: ${CORS_PROXY_URLS.slice(1).join(', ')})` : ''}`);
console.log(`[System] REMOTE_DB_URL: ${REMOTE_DB_URL ? '✓ Configured' : '(not set)'}`);
console.log(`[System] 直播(IPTV): ${LIVE_TV_ENABLED ? '✓ 启用 (' + LIVE_M3U_URL + ')' : '✗ 已禁用 (LIVE_TV_DISABLED)'}`);



// 远程配置缓存
let remoteDbCache = null;
let remoteDbLastFetch = 0;
const REMOTE_DB_CACHE_TTL = 5 * 60 * 1000; // 5分钟缓存

// 记录需要使用代理的站点（自动学习，带过期时间）
// 格式：{ siteKey: expireTimestamp }
const proxyRequiredSites = new Map();
const PROXY_MEMORY_TTL = 24 * 60 * 60 * 1000; // 24小时后重新尝试直连
const SLOW_THRESHOLD_MS = 1500; // 直连延迟超过此值视为慢速，尝试代理

// IP 地理位置缓存 (避免频繁调用外部 API)
const ipLocationCache = new Map();
const IP_CACHE_TTL = 3600 * 1000; // 缓存1小时

// ========== 🛡️ 请求者的真实 IP(限流 / 统计 / 地区判断共用) ==========
// 线上链路:Cloudflare → 本机 nginx(aaPanel,proxy_set_header X-Real-IP $remote_addr,没配 real_ip 模块)→ node。
//   源站 IP 不经 Cloudflare 也能直连,客户端自己填的 CF-Connecting-IP / X-Real-IP / X-Forwarded-For 都不能直接信
//   (以前 CF 头排第一:随便带个假头就能绕过所有按 IP 的限流,还能把别人的 IP 刷进限流表)。现在按"这一跳是谁"逐层认:
//   ① 对端(socket)是本机 / 内网反代(nginx、docker 网桥,或 TRUSTED_PROXY_CIDRS 里的)→ 换成它写的 X-Real-IP;
//      没写 / 也是内网地址(多层反代)→ 沿 X-Forwarded-For 从右往左跳过内网地址(最右边那段是反代自己追加的)
//   ② 认到的这一跳在 Cloudflare 公布的出口网段里 → 才信 CF-Connecting-IP
//   ③ 其余就是对端自己。取到的值都要是合法 IP(去端口 / 方括号,::ffff:a.b.c.d → a.b.c.d),否则当没有
// 每个请求都要跑(限流的 keyGenerator):只有字符串解析 + 几十个网段比对,网段启动时解析好。
// scripts/ip-trust-test.mjs 按下面这对标记把整段抽出来跑
// <dg-client-ip>
const netIsIP = require('net').isIP;
// Cloudflare 边缘出口网段(https://www.cloudflare.com/ips/ ,2026-11-28 取)。CF 加了新网段要来这里补,
//   否则从新网段回源的请求会按边缘 IP 计数(很多人共用一个限流额度)
const CF_IP_CIDRS = [
    '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
    '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
    '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
    '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'
];
// 本机 / 内网地址:只有从这些地址连进来的请求,才读它带的 X-Real-IP / X-Forwarded-For
const LOCAL_PROXY_CIDRS = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10'];
// 规范化:去端口 / 方括号 / 网卡后缀(%eth0),::ffff:a.b.c.d → a.b.c.d,转小写;不是合法 IP → ''
function ipNorm(v) {
    let s = String(v == null ? '' : v).trim();
    if (!s || s.length > 64) return '';
    if (s[0] === '[') { const k = s.indexOf(']'); if (k < 0) return ''; s = s.slice(1, k); }
    else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(s)) s = s.slice(0, s.lastIndexOf(':'));
    const z = s.indexOf('%');
    if (z > 0) s = s.slice(0, z);
    s = s.toLowerCase();
    if (s.startsWith('::ffff:') && s.indexOf('.') > 0) s = s.slice(7);
    return netIsIP(s) ? s : '';
}
// 合法 IP 字符串 → { v: 4, n: 32 位无符号 } / { v: 6, w: [8 个 16 位] };IPv4 映射地址(::ffff:a29e:101 这种写法)按 v4 算
function ipParse(s) {
    const k = netIsIP(s);
    if (k === 4) { const p = s.split('.'); return { v: 4, n: ((+p[0] << 24) >>> 0) + (+p[1] << 16) + (+p[2] << 8) + (+p[3]) }; }
    if (k !== 6) return null;
    let tail = [];
    if (s.indexOf('.') > 0) {   // 结尾嵌着 IPv4(::ffff:1.2.3.4、64:ff9b::1.2.3.4)
        const c = s.lastIndexOf(':'), q = ipParse(s.slice(c + 1));
        if (!q || q.v !== 4) return null;
        tail = [q.n >>> 16, q.n & 0xffff];
        s = s.slice(0, c + 1);
        if (!s.endsWith('::')) s = s.slice(0, -1);
    }
    const d = s.indexOf('::');
    const head = d >= 0 ? s.slice(0, d) : s, rest = d >= 0 ? s.slice(d + 2) : '';
    const a = head ? head.split(':') : [], b = rest ? rest.split(':') : [];
    const fill = 8 - tail.length - a.length - b.length;
    if (fill < 0 || (d < 0 && fill !== 0)) return null;
    const w = a.map(x => parseInt(x, 16)).concat(new Array(fill).fill(0), b.map(x => parseInt(x, 16)), tail);
    if (w.length !== 8 || w.some(x => !(x >= 0 && x <= 0xffff))) return null;
    if (!w[0] && !w[1] && !w[2] && !w[3] && !w[4] && w[5] === 0xffff) return { v: 4, n: ((w[6] << 16) >>> 0) + w[7] };
    return { v: 6, w };
}
// 网段表 → { v4: [[网络号, 掩码]], v6: [[8 个 16 位, 前缀长]] };写错的条目跳过并在日志里说一声
function ipCidrSet(list) {
    const set = { v4: [], v6: [] };
    for (const raw of list) {
        const str = String(raw == null ? '' : raw).trim();
        if (!str) continue;
        const k = str.indexOf('/'), ipPart = k >= 0 ? str.slice(0, k) : str;
        const p = ipParse(ipNorm(ipPart));
        const mapped = !!p && p.v === 4 && ipPart.indexOf(':') >= 0;   // ::ffff:a.b.c.d/104 这种映射写法 → 换算成 v4 前缀
        let bits = k >= 0 ? (/^\d{1,3}$/.test(str.slice(k + 1)) ? Number(str.slice(k + 1)) : NaN) : (p && p.v === 4 && !mapped ? 32 : 128);
        if (mapped) bits -= 96;
        if (!p || !(bits >= 0 && bits <= (p.v === 4 ? 32 : 128))) { console.warn('[IP] 网段写法不对,跳过:', str); continue; }
        if (p.v === 4) { const m = bits ? (0xffffffff << (32 - bits)) >>> 0 : 0; set.v4.push([(p.n & m) >>> 0, m]); }
        else set.v6.push([p.w, bits]);
    }
    return set;
}
function ipInSet(set, p) {
    if (!p) return false;
    if (p.v === 4) { for (const c of set.v4) if (((p.n & c[1]) >>> 0) === c[0]) return true; return false; }
    for (const c of set.v6) {
        let hit = true;
        for (let i = 0, left = c[1]; left > 0; i++, left -= 16) {
            const m = left >= 16 ? 0xffff : (0xffff << (16 - left)) & 0xffff;
            if ((p.w[i] & m) !== (c[0][i] & m)) { hit = false; break; }
        }
        if (hit) return true;
    }
    return false;
}
const CF_IP_SET = ipCidrSet(CF_IP_CIDRS);
// TRUSTED_PROXY_CIDRS(可选,逗号分隔的网段或单个 IP):额外当成"自家反代"的地址 —— 比如前面不是 Cloudflare 而是别家 CDN / 负载均衡
//   直连 node 时填它的回源网段,就像本机 nginx 一样读它写的 X-Real-IP / X-Forwarded-For。不填 = 只认本机 / 内网
const PROXY_IP_SET = ipCidrSet(LOCAL_PROXY_CIDRS.concat(String(process.env.TRUSTED_PROXY_CIDRS || '').split(',')));
const ipIsProxyHop = (ip) => !!ip && ipInSet(PROXY_IP_SET, ipParse(ip));
const ipIsCloudflare = (ip) => !!ip && ipInSet(CF_IP_SET, ipParse(ip));
// ① 那一步:跳过本机 / 内网反代以后认到的这一跳(Cloudflare 边缘,或者直连的客户端自己)
function ipEdgeHop(req) {
    const h = (req && req.headers) || {};
    const sock = req && (req.socket || req.connection);
    let ip = ipNorm(sock && sock.remoteAddress);   // 拿不到对端(连接已断)→ '',不去读任何头
    if (ipIsProxyHop(ip)) {
        let next = ipNorm(h['x-real-ip']);
        if (!next || ipIsProxyHop(next)) {
            const xff = String(h['x-forwarded-for'] || '').split(',');
            for (let i = xff.length - 1; i >= 0 && i >= xff.length - 20; i--) {
                const x = ipNorm(xff[i]);
                if (!x) break;
                next = x;
                if (!ipIsProxyHop(x)) break;
            }
        }
        if (next) ip = next;
    }
    return ip;
}
function getClientIP(req) {
    const ip = ipEdgeHop(req);
    if (ipIsCloudflare(ip)) {
        const cf = ipNorm(((req && req.headers) || {})['cf-connecting-ip']);
        if (cf) return cf;
    }
    return ip;
}
// 这个请求是不是真经 Cloudflare 转来的(同 ② 的判断)—— CF 加的别的头(CF-IPCountry 国家等)只有这时才可信;
//   直连源站的人随便带个 CF-IPCountry 都能冒充别的国家
function viaCloudflare(req) { return ipIsCloudflare(ipEdgeHop(req)); }
// </dg-client-ip>

/**
 * HTML 转义：用于把不可信数据(如 TMDB 标题/简介)安全地插入服务端渲染的 HTML/属性，
 * 防止 XSS。覆盖 & < > " ' 五个字符。
 */
function escapeHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 检测是否为私有/内网 IP 地址
 * @param {string} ip - IP 地址
 * @returns {boolean} - 是否是私有 IP
 */
function isPrivateIP(ip) {
    if (!ip) return false;
    // IPv4 私有地址
    if (/^127\./.test(ip)) return true;  // 127.0.0.0/8 (loopback)
    if (/^10\./.test(ip)) return true;   // 10.0.0.0/8
    if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) return true;  // 172.16.0.0/12
    if (/^192\.168\./.test(ip)) return true;  // 192.168.0.0/16
    if (/^169\.254\./.test(ip)) return true;  // 169.254.0.0/16 (link-local)
    // IPv6 私有/特殊地址
    if (ip === '::1') return true;  // loopback
    if (/^fe80:/i.test(ip)) return true;  // link-local
    if (/^fc00:/i.test(ip) || /^fd[0-9a-f]{2}:/i.test(ip)) return true;  // unique local
    return false;
}

/**
 * 检测 IP 是否来自中国大陆（需要使用代理）
 * 支持从 X-Client-Public-IP 头获取客户端提供的公网 IP
 * 私有 IP 默认视为需要代理（假设部署在中国大陆内网环境）
 * @param {object} req - Express 请求对象
 * @returns {Promise<boolean>} - 是否需要使用代理
 */
async function isChineseIP(req) {
    // 1. 优先使用客户端提供的公网 IP (由前端从 api.ip.sb 获取)
    const clientProvidedIP = req.headers['x-client-public-ip'];
    // 2. 回退到服务端检测的 IP
    const detectedIP = getClientIP(req);

    // 使用客户端提供的 IP（如果有效且非私有）
    let effectiveIP = clientProvidedIP && !isPrivateIP(clientProvidedIP) ? clientProvidedIP : detectedIP;

    // 3. 如果有效 IP 仍然是私有的，直接返回 true（视为需要代理）
    if (!effectiveIP || isPrivateIP(effectiveIP)) {
        console.log(`[IP Detection] Private/LAN IP detected (${detectedIP}), treating as CN (proxy required)`);
        return true;
    }

    // 检查缓存
    const cached = ipLocationCache.get(effectiveIP);
    if (cached && (Date.now() - cached.time < IP_CACHE_TTL)) {
        return cached.isCN;
    }

    try {
        const response = await axios.get(`https://api.ip.sb/geoip/${effectiveIP}`, {
            timeout: 3000,
            headers: { 'User-Agent': 'DongguaTV/1.0' }
        });

        const data = response.data;
        // 检查是否是中国大陆 (排除港澳台)
        let isCN = false;
        if (data.country_code === 'CN') {
            const excludeRegions = ['Hong Kong', 'Macau', 'Taiwan', '香港', '澳门', '台湾'];
            const region = data.region || data.city || '';
            if (!excludeRegions.some(r => region.includes(r))) {
                isCN = true;
            }
        }

        // 缓存结果
        ipLocationCache.set(effectiveIP, { isCN, time: Date.now() });
        console.log(`[IP Detection] ${effectiveIP} -> ${isCN ? '中国大陆' : '海外'}${clientProvidedIP ? ' (client-provided)' : ''}`);
        return isCN;

    } catch (error) {
        // API 调用失败，默认不使用代理
        console.error(`[IP Detection Error] ${effectiveIP}:`, error.message);
        return false;
    }
}

/**
 * 检测字符串是否主要包含英文字符（用于判断是否需要翻译）
 * @param {string} text - 待检测文本
 * @returns {boolean} - 是否主要是英文
 */
function isMainlyEnglish(text) {
    if (!text) return false;
    // 去除空格和标点后检测
    const cleaned = text.replace(/[\s\d\-\_\:\.\,\!\?\'\"\(\)\[\]]/g, '');
    if (cleaned.length === 0) return false;

    // 计算英文字母占比
    const englishChars = (cleaned.match(/[a-zA-Z]/g) || []).length;
    const ratio = englishChars / cleaned.length;

    // 如果英文字符占比超过 70%，认为是英文
    return ratio > 0.7;
}

/**
 * 通过 TMDB 搜索获取影片的中文名称
 * 利用 TMDB 的多语言支持，查询英文标题对应的中文翻译
 * 注意：会自动使用 TMDB_PROXY_URL 代理（如果配置）
 * @param {string} englishTitle - 英文标题
 * @returns {Promise<string[]>} - 找到的中文标题数组
 */
async function fetchChineseTitleFromTMDB(englishTitle) {
    if (!process.env.TMDB_API_KEY) return [];

    try {
        // 先用英文搜索找到影片 ID
        const found = await tmdbHost.get('/search/multi', { query: englishTitle, language: 'en-US' }, { timeout: 8000, proxyFirst: true });

        if (!found.results || found.results.length === 0) {
            return [];
        }

        const firstResult = found.results[0];
        const mediaType = firstResult.media_type;  // movie 或 tv
        const id = firstResult.id;

        if (!id || (mediaType !== 'movie' && mediaType !== 'tv')) {
            return [];
        }

        // 用中文语言获取详情，TMDB 会返回中文标题
        const detail = await tmdbHost.get(`/${mediaType}/${id}`, { language: 'zh-CN' }, { timeout: 8000, proxyFirst: true });

        const chineseTitles = [];
        const chineseTitle = detail.title || detail.name;

        if (chineseTitle && chineseTitle !== englishTitle) {
            chineseTitles.push(chineseTitle);
            console.log(`[TMDB Translation] "${englishTitle}" => "${chineseTitle}"`);
        }

        // 尝试获取更多别名（alternative_titles）- 使用较短超时，失败不影响主流程
        try {
            const altData = await tmdbHost.get(`/${mediaType}/${id}/alternative_titles`, null, { timeout: 5000, proxyFirst: true });

            // 电影用 titles，电视剧用 results
            const alternatives = altData.titles || altData.results || [];

            // 查找中文地区的别名 (CN, TW, HK)
            for (const alt of alternatives) {
                const country = alt.iso_3166_1;
                if (['CN', 'TW', 'HK'].includes(country) && alt.title) {
                    if (!chineseTitles.includes(alt.title) && alt.title !== englishTitle) {
                        chineseTitles.push(alt.title);
                    }
                }
            }
        } catch (e) {
            // 别名获取失败不影响主流程
        }

        return chineseTitles;
    } catch (error) {
        // 翻译失败不阻塞搜索，静默返回空数组
        if (error.code !== 'ECONNABORTED') {
            console.error(`[TMDB Translation Error] ${englishTitle}:`, error.message);
        }
        return [];
    }
}

/**
 * 智能生成搜索关键词变体
 * 用于提高搜索命中率，解决 TMDB 标题与资源站标题不匹配的问题
 * 例如："利刃出鞘3：亡者归来" -> ["利刃出鞘3：亡者归来", "利刃出鞘3", "利刃出鞘"]
 * @param {string} keyword - 原始搜索关键词
 * @param {string} originalTitle - 可选的原始标题（如英文名）
 * @returns {string[]} - 关键词变体数组（已去重）
 */
function generateSearchKeywords(keyword, originalTitle = '') {
    const keywords = new Set();

    if (!keyword) return [];

    // 1. 原始关键词
    keywords.add(keyword.trim());

    // 2. 如果有原始标题（英文名），也加入
    if (originalTitle && originalTitle.trim() && originalTitle !== keyword) {
        keywords.add(originalTitle.trim());
    }

    // 3. 去除常见分隔符后的主标题
    // 常见分隔符：：、:、-、—、·、|、/
    const separators = ['：', ':', '–', '—', '-', '·', '|', '/', '~'];
    for (const sep of separators) {
        if (keyword.includes(sep)) {
            const mainTitle = keyword.split(sep)[0].trim();
            if (mainTitle && mainTitle.length >= 2) {
                keywords.add(mainTitle);
            }
        }
    }

    // 4. 去除括号内容：《》、()、（）、【】、[]
    const bracketPatterns = [
        /《[^》]*》/g,
        /\([^)]*\)/g,
        /（[^）]*）/g,
        /\[[^\]]*\]/g,
        /【[^】]*】/g
    ];
    let cleanedKeyword = keyword;
    for (const pattern of bracketPatterns) {
        cleanedKeyword = cleanedKeyword.replace(pattern, '').trim();
    }
    if (cleanedKeyword && cleanedKeyword !== keyword && cleanedKeyword.length >= 2) {
        keywords.add(cleanedKeyword);
    }

    // 5. 对于带数字续集的影片，尝试只保留数字前面的部分
    // 例如："利刃出鞘3" -> "利刃出鞘"  (但不移除如 "007" 这样的数字标题)
    const numericMatch = keyword.match(/^(.+?)\d+$/);
    if (numericMatch && numericMatch[1] && numericMatch[1].length >= 2) {
        // 只有当前面有足够长的标题时才添加
        const baseTitle = numericMatch[1].trim();
        if (baseTitle.length >= 2) {
            keywords.add(baseTitle);
        }
    }

    // 6. 去除 "第X季"、"第X部"、"Season X" 等后缀;"第X期" / "第X集" 资源站的片名里没有,也去掉(后会友期第2期)
    const seasonPatterns = [
        /第[一二三四五六七八九十百\d]+[期集话]$/,
        /第[一二三四五六七八九十\d]+季$/,
        /第[一二三四五六七八九十\d]+部$/,
        /Season\s*\d+$/i,
        /S\d+$/i
    ];
    let noSeasonKeyword = keyword;
    for (const pattern of seasonPatterns) {
        noSeasonKeyword = noSeasonKeyword.replace(pattern, '').trim();
    }
    if (noSeasonKeyword && noSeasonKeyword !== keyword && noSeasonKeyword.length >= 2) {
        keywords.add(noSeasonKeyword);
    }

    return Array.from(keywords);
}


/**
 * 检查站点是否需要使用代理（未过期）
 */
function shouldUseProxy(siteKey) {
    if (!proxyRequiredSites.has(siteKey)) return false;
    const expireTime = proxyRequiredSites.get(siteKey);
    if (Date.now() > expireTime) {
        // 已过期，移除记录，下次会重新尝试直连
        proxyRequiredSites.delete(siteKey);
        console.log(`[Proxy Memory] ${siteKey} 代理记录已过期，将重新尝试直连`);
        return false;
    }
    return true;
}

/**
 * 标记站点需要使用代理
 */
function markSiteNeedsProxy(siteKey, reason = '') {
    const expireTime = Date.now() + PROXY_MEMORY_TTL;
    proxyRequiredSites.set(siteKey, expireTime);
    const expireDate = new Date(expireTime).toLocaleString('zh-CN');
    console.log(`[Proxy Memory] ${siteKey} 已标记为需要代理${reason ? ` (${reason})` : ''}，有效期至 ${expireDate}`);
}

/**
 * 带代理回退的请求函数
 * 先尝试直接请求，失败或太慢时通过 CORS 代理重试
 * @param {string} url - 请求 URL
 * @param {object} options - axios 配置
 * @param {string} siteKey - 站点标识（用于记忆）
 * @returns {Promise<object>} - { data, usedProxy, latency }
 */
async function fetchWithProxyFallback(url, options = {}, siteKey = '') {
    // 后台任务(收藏更新检查)走单独的分支;交互请求(/api/search、/api/detail…)下面的逻辑一字未改
    if (options && options.bg) return fetchWithProxyFallbackBg(url, options, siteKey);
    const timeout = options.timeout || 8000;

    // 如果该站点之前需要代理且未过期，直接使用代理
    if (CORS_PROXY_URL && siteKey && shouldUseProxy(siteKey)) {
        try {
            const startTime = Date.now();
            const proxyUrl = `${CORS_PROXY_URL}/?url=${encodeURIComponent(url)}`;
            const response = await axios.get(proxyUrl, { ...options, timeout });
            const latency = Date.now() - startTime;
            return { data: response.data, usedProxy: true, latency };
        } catch (proxyError) {
            // 代理也失败，移除记忆，下次重新尝试直连
            proxyRequiredSites.delete(siteKey);
            console.log(`[Proxy Fallback] ${siteKey} 代理失败，已清除记录`);
            throw proxyError;
        }
    }

    // 尝试直接请求
    const startTime = Date.now();
    try {
        const response = await axios.get(url, { ...options, timeout });
        const directLatency = Date.now() - startTime;

        // 检查是否太慢，如果配置了代理，尝试代理看是否更快
        if (CORS_PROXY_URL && directLatency > SLOW_THRESHOLD_MS) {
            console.log(`[Proxy Fallback] ${siteKey || url} 直连较慢 (${directLatency}ms)，尝试代理对比...`);

            try {
                const proxyStartTime = Date.now();
                const proxyUrl = `${CORS_PROXY_URL}/?url=${encodeURIComponent(url)}`;
                const proxyResponse = await axios.get(proxyUrl, { ...options, timeout: timeout + 2000 });
                const proxyLatency = Date.now() - proxyStartTime;

                // 如果代理更快（至少快 30%），使用代理结果并记住
                if (proxyLatency < directLatency * 0.7) {
                    console.log(`[Proxy Fallback] ${siteKey || url} 代理更快 (${proxyLatency}ms vs ${directLatency}ms)，使用代理`);
                    if (siteKey) {
                        markSiteNeedsProxy(siteKey, `代理更快: ${proxyLatency}ms vs 直连 ${directLatency}ms`);
                    }
                    return { data: proxyResponse.data, usedProxy: true, latency: proxyLatency };
                } else {
                    console.log(`[Proxy Fallback] ${siteKey || url} 直连仍更快 (${directLatency}ms vs ${proxyLatency}ms)，继续使用直连`);
                }
            } catch (proxyError) {
                // 代理失败，继续使用直连结果
                console.log(`[Proxy Fallback] ${siteKey || url} 代理测试失败，继续使用直连`);
            }
        }

        return { data: response.data, usedProxy: false, latency: directLatency };
    } catch (directError) {
        // 直接请求失败，如果配置了代理，尝试通过代理
        if (CORS_PROXY_URL) {
            try {
                console.log(`[Proxy Fallback] ${siteKey || url} 直连失败，尝试代理...`);
                const proxyStartTime = Date.now();
                const proxyUrl = `${CORS_PROXY_URL}/?url=${encodeURIComponent(url)}`;
                const response = await axios.get(proxyUrl, { ...options, timeout: timeout + 2000 });
                const proxyLatency = Date.now() - proxyStartTime;

                // 记住该站点需要代理（带过期时间）
                if (siteKey) {
                    markSiteNeedsProxy(siteKey, '直连失败');
                }

                return { data: response.data, usedProxy: true, latency: proxyLatency };
            } catch (proxyError) {
                console.error(`[Proxy Fallback] ${siteKey || url} 代理请求也失败:`, proxyError.message);
                throw proxyError;
            }
        }
        throw directError;
    }
}

// 后台批量请求版(options.bg = true):
//   · 不做"直连慢 → 再走代理比一比"(批量详情 20 个 id 响应大、本来就慢,对比一次就是多一个请求、还耗 Worker 额度);
//   · 只读、绝不写 proxyRequiredSites:后台大批量的慢/超时不能把这个站的用户搜索钉到代理 24h(或把它解钉);
//     已知要代理的站直接走代理;
//   · 直连失败仍可走一次代理,但要先 options.extra() 占一个请求预算(返回 false = 本轮预算用完,直接按失败处理)。
async function fetchWithProxyFallbackBg(url, options, siteKey) {
    const { bg, extra, ...opts } = options;
    const timeout = opts.timeout || 8000;
    const viaProxy = (t) => axios.get(`${CORS_PROXY_URL}/?url=${encodeURIComponent(url)}`, { ...opts, timeout: t });
    const until = siteKey ? proxyRequiredSites.get(siteKey) : 0;   // 只读(shouldUseProxy 会顺手删过期记录)
    if (CORS_PROXY_URL && until && until > Date.now()) {
        const r = await viaProxy(timeout);
        return { data: r.data, usedProxy: true };
    }
    try {
        const r = await axios.get(url, { ...opts, timeout });
        return { data: r.data, usedProxy: false };
    } catch (directError) {
        if (!CORS_PROXY_URL || (typeof extra === 'function' && !extra())) throw directError;
        const r = await viaProxy(timeout + 2000);
        return { data: r.data, usedProxy: true };
    }
}

// 缓存配置
//   只认开头那个单词:值后面带了看不见的空格 / 引号、写成大写也算(以前会悄悄当成没开,日志里也没有报错)
const CACHE_TYPE = (/[a-z]+/i.exec(process.env.CACHE_TYPE || '') || ['json'])[0].toLowerCase(); // json, sqlite, memory, none
const SEARCH_CACHE_JSON = path.join(__dirname, 'cache_search.json');
const DETAIL_CACHE_JSON = path.join(__dirname, 'cache_detail.json');
const INTRO_CACHE_JSON = path.join(__dirname, 'cache_intro.json');
const INTRO_ENV_CACHE_JSON = path.join(__dirname, 'cache_intro_env.json');
// Docker 挂 cache.db 时宿主机上还没有这个文件 → Docker 会建一个同名【目录】挂进来 → 把库放在目录里(一样存得住),不退回内存
const CACHE_DB_FILE = ((f) => { try { return fs.statSync(f).isDirectory() ? path.join(f, 'cache.db') : f; } catch (e) { return f; } })(path.join(__dirname, 'cache.db'));

console.log(`[System] Cache Type: ${CACHE_TYPE}`);

// 初始化数据库文件 (仅本地/Docker 环境)
if (!process.env.VERCEL && !fs.existsSync(DATA_FILE)) {
    if (fs.existsSync(TEMPLATE_FILE)) {
        fs.copyFileSync(TEMPLATE_FILE, DATA_FILE);
        console.log('[Init] 已从模板创建 db.json');
    } else {
        const initialData = { sites: [] };
        fs.writeFileSync(DATA_FILE, JSON.stringify(initialData, null, 2));
        console.log('[Init] 已创建默认 db.json');
    }
}

// ========== 缓存抽象层 ==========
class CacheManager {
    constructor(type) {
        this.type = type;
        this.searchCache = {};
        this.detailCache = {};
        this.introCache = {};   // ⏭️ 片头/片尾标记(json/memory 模式):独立命名空间,不与 VOD 详情缓存串味/共用淘汰
        this.introEnvCache = {}; // 🎵 片头/片尾音频响度包络(客户端学习成果的云备份,跨设备/跨线路复用)
        this.db = null;
        this.init();
    }

    init() {
        if (this.type === 'json') {
            if (fs.existsSync(SEARCH_CACHE_JSON)) {
                try { this.searchCache = JSON.parse(fs.readFileSync(SEARCH_CACHE_JSON)); } catch (e) { }
            }
            if (fs.existsSync(DETAIL_CACHE_JSON)) {
                try { this.detailCache = JSON.parse(fs.readFileSync(DETAIL_CACHE_JSON)); } catch (e) { }
            }
            if (fs.existsSync(INTRO_CACHE_JSON)) {
                try { this.introCache = JSON.parse(fs.readFileSync(INTRO_CACHE_JSON)); } catch (e) { }
            }
            if (fs.existsSync(INTRO_ENV_CACHE_JSON)) {
                try { this.introEnvCache = JSON.parse(fs.readFileSync(INTRO_ENV_CACHE_JSON)); } catch (e) { }
            }
        } else if (this.type === 'sqlite') {
            try {
                const Database = require('better-sqlite3');
                this.db = new Database(CACHE_DB_FILE);

                // WAL 模式 + 自动 checkpoint：之前 DB 处于 WAL 但无自动 checkpoint，
                // WAL 文件会无限增长(已观测到 4MB)占满磁盘。这里显式开启并限制 WAL 大小。
                try {
                    this.db.pragma('journal_mode = WAL');
                    this.db.pragma('wal_autocheckpoint = 1000'); // 约累计 4MB 自动 checkpoint(后台落盘线程接手后关掉,见下面的 dbCheckpoint)
                    this.db.pragma('synchronous = NORMAL');
                } catch (e) { console.warn('[Cache] 设置 WAL pragma 失败:', e.message); }

                // 创建缓存表
                this.db.exec(`
                    CREATE TABLE IF NOT EXISTS cache (
                        category TEXT NOT NULL,
                        key TEXT NOT NULL,
                        value TEXT NOT NULL,
                        expire INTEGER NOT NULL,
                        PRIMARY KEY (category, key)
                    )
                `);

                // 创建用户历史记录表（用于多用户同步）
                this.db.exec(`
                    CREATE TABLE IF NOT EXISTS user_history (
                        user_token TEXT NOT NULL,
                        item_id TEXT NOT NULL,
                        item_data TEXT NOT NULL,
                        updated_at INTEGER NOT NULL,
                        PRIMARY KEY (user_token, item_id)
                    )
                `);

                // 创建用户设置表（多用户同步：弹幕开关等个性化偏好，跨设备记住）
                this.db.exec(`
                    CREATE TABLE IF NOT EXISTS user_settings (
                        user_token TEXT PRIMARY KEY,
                        settings_data TEXT NOT NULL,
                        updated_at INTEGER NOT NULL
                    )
                `);

                // 历史删除墓碑：记录"某条历史在何时被删"，跨设备同步删除，防止别的设备/旧会话把已删记录复活
                this.db.exec(`
                    CREATE TABLE IF NOT EXISTS user_history_deleted (
                        user_token TEXT NOT NULL,
                        item_id TEXT NOT NULL,
                        deleted_at INTEGER NOT NULL,
                        PRIMARY KEY (user_token, item_id)
                    )
                `);

                // 求片：用户提交想看但站内没有的剧；站长在站内后台贴磁力/下载链接履行，用户在"我的求片"看链接自取
                this.db.exec(`
                    CREATE TABLE IF NOT EXISTS content_requests (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_token TEXT NOT NULL,
                        user_label TEXT,
                        name TEXT NOT NULL,
                        tmdb_id TEXT,
                        poster TEXT,
                        note TEXT,
                        year TEXT,
                        aka TEXT,
                        cast_info TEXT,
                        status TEXT NOT NULL DEFAULT 'pending',
                        fulfill_link TEXT,
                        fulfill_note TEXT,
                        created_at INTEGER NOT NULL,
                        updated_at INTEGER NOT NULL,
                        kind TEXT,
                        category TEXT,
                        ctx TEXT,
                        ip_hash TEXT,
                        email TEXT,
                        site TEXT,
                        mail TEXT
                    )
                `);
                // 求片：为帮站长准确找片新增的可选字段(年份/外文名又名/导演主演)。
                // 📣 反馈中心(同一张表):kind 类型(request 求片 / playback 播放问题 / other 其他建议;老行为空 = 求片)、
                //   category 播放问题的具体问题、ctx 自动带上的播放信息(JSON)、ip_hash 访客限流用(IP 加盐哈希,不存原 IP)。
                // ✉️ 回复发邮件(lib/feedback-mail):email 提交时自己填的(选填)、site 在哪个域名交的(信里的链接用)、mail 发信状态(JSON)。
                // 用幂等 ALTER 给【已存在】的旧表补列(SQLite 列已存在会抛错→吞掉即可)，免破坏旧数据。
                for (const col of ['year', 'aka', 'cast_info', 'kind', 'category', 'ctx', 'ip_hash', 'email', 'site', 'mail']) {
                    try { this.db.exec(`ALTER TABLE content_requests ADD COLUMN ${col} TEXT`); } catch (e) { /* 列已存在 */ }
                }
                this.db.exec(`CREATE INDEX IF NOT EXISTS idx_req_ip ON content_requests(ip_hash, created_at)`);

                // 用户统计/封禁：站长后台据此看每个用户的活跃/封禁。观看数据另从 user_history 现算。
                this.db.exec(`
                    CREATE TABLE IF NOT EXISTS user_stats (
                        user_token TEXT PRIMARY KEY,
                        label TEXT,
                        first_seen INTEGER,
                        last_login INTEGER,
                        last_active INTEGER,
                        banned INTEGER NOT NULL DEFAULT 0,
                        banned_at INTEGER
                    )
                `);

                // 创建索引加速过期查询
                this.db.exec(`CREATE INDEX IF NOT EXISTS idx_expire ON cache(expire)`);
                this.db.exec(`CREATE INDEX IF NOT EXISTS idx_history_user ON user_history(user_token)`);
                this.db.exec(`CREATE INDEX IF NOT EXISTS idx_req_user ON content_requests(user_token)`);
                this.db.exec(`CREATE INDEX IF NOT EXISTS idx_req_status ON content_requests(status)`);
                this.db.exec(`CREATE INDEX IF NOT EXISTS idx_stats_active ON user_stats(last_active)`);

                console.log(`[SQLite Cache] Database initialized: ${CACHE_DB_FILE}`);   // 过期数据由下面的 cleanup() 一小批一小批清,不在这里一口气删
            } catch (e) {
                console.error('[SQLite Cache] Init failed, falling back to memory:', e.message);
                this.dbError = String(e.message).split('\n')[0].slice(0, 120);   // 站长后台「概览」页会写出来
                this.type = 'memory';
            }
        }
    }

    _bucket(category) { return category === 'search' ? this.searchCache : category === 'intro' ? this.introCache : category === 'introenv' ? this.introEnvCache : this.detailCache; }
    get(category, key) {
        if (this.type === 'memory' || this.type === 'json') {
            const data = this._bucket(category)[key];
            if (data && data.expire > Date.now()) return data.value;
            return null;
        } else if (this.type === 'sqlite' && this.db) {
            try {
                const row = this.db.prepare(
                    'SELECT value FROM cache WHERE category = ? AND key = ? AND expire > ?'
                ).get(category, key, Date.now());
                return row ? JSON.parse(row.value) : null;
            } catch (e) {
                console.error('[SQLite Cache] Get error:', e.message);
                return null;
            }
        }
        return null;
    }

    set(category, key, value, ttlSeconds = 600) {
        const expire = Date.now() + ttlSeconds * 1000;

        if (this.type === 'memory') {
            this._bucket(category)[key] = { value, expire };
        } else if (this.type === 'json') {
            this._bucket(category)[key] = { value, expire };
            this.saveDisk(category);
        } else if (this.type === 'sqlite' && this.db) {
            try {
                this.db.prepare(`
                    INSERT OR REPLACE INTO cache (category, key, value, expire)
                    VALUES (?, ?, ?, ?)
                `).run(category, key, JSON.stringify(value), expire);
            } catch (e) {
                console.error('[SQLite Cache] Set error:', e.message);
            }
        }
    }

    saveDisk(only) {
        if (this.type !== 'json') return;
        // 只写被改动的桶(片头/片尾提交别每次重写整个详情缓存文件)
        if (!only || only === 'search') fs.writeFileSync(SEARCH_CACHE_JSON, JSON.stringify(this.searchCache));
        if (!only || only === 'intro') fs.writeFileSync(INTRO_CACHE_JSON, JSON.stringify(this.introCache));
        if (!only || only === 'introenv') fs.writeFileSync(INTRO_ENV_CACHE_JSON, JSON.stringify(this.introEnvCache));
        if (!only || (only !== 'search' && only !== 'intro' && only !== 'introenv')) fs.writeFileSync(DETAIL_CACHE_JSON, JSON.stringify(this.detailCache));
    }

    // 按 key 前缀列出某类别下的未过期条目(音频包络"跨线路借用"查同剧其它线路用)。上限截断防大扫描。
    list(category, prefix, limit = 20) {
        const out = [];
        if (this.type === 'memory' || this.type === 'json') {
            const bucket = this._bucket(category), now = Date.now();
            for (const k of Object.keys(bucket)) {
                if (k.indexOf(prefix) !== 0) continue;
                const data = bucket[k];
                if (data && data.expire > now) { out.push({ key: k, value: data.value }); if (out.length >= limit) break; }
            }
        } else if (this.type === 'sqlite' && this.db) {
            try {
                // LIKE 通配符注入防护:剧名归一化不会剥掉 % ,必须转义(否则含 % 的标题会匹配到别的剧)
                const esc = prefix.replace(/[\\%_]/g, ch => '\\' + ch);
                const rows = this.db.prepare(
                    "SELECT key, value FROM cache WHERE category = ? AND key LIKE ? ESCAPE '\\' AND expire > ? LIMIT ?"
                ).all(category, esc + '%', Date.now(), limit);
                for (const r of rows) { try { out.push({ key: r.key, value: JSON.parse(r.value) }); } catch (e) { } }
            } catch (e) {
                console.error('[SQLite Cache] List error:', e.message);
            }
        }
        return out;
    }

    // 定期清理过期缓存。json / memory 模式以前从不删过期条目(get 只是不认),桶只增不减 —— 分类浏览每翻一页就是一条新的
    //   TMDB 缓存,json 还要在每次写入时把整个文件重写一遍;这里删掉过期的,json 有删才落一次盘
    cleanup() {
        if (this.type === 'memory' || this.type === 'json') {
            const now = Date.now();
            for (const cat of ['search', 'detail', 'intro', 'introenv']) {
                const bucket = this._bucket(cat);
                let removed = 0;
                for (const k of Object.keys(bucket)) {
                    const d = bucket[k];
                    if (!d || !(d.expire > now)) { delete bucket[k]; removed++; }
                }
                if (removed && this.type === 'json') {
                    try { this.saveDisk(cat); } catch (e) { console.error('[Cache] Save after cleanup failed:', e.message); }
                }
            }
            return;
        }
        if (this.type === 'sqlite' && this.db) this._sweep();
    }

    // sqlite 清过期:一小批一小批删,每干 SWEEP_SLICE_MS 就歇 SWEEP_GAP_MS,让别的请求先走。
    //   better-sqlite3 是同步的:一小时过期几千条(一条搜索结果十几 KB,散在 2GB 多的库里),以前一句 DELETE 全删完,
    //   磁盘慢的时候要 40 秒 ~ 2 分半,这期间整个网站一个请求都答不了(线上 2026-12-20 每小时停一次,启动时也要先停一次)。
    //   先用 idx_expire 取一批 rowid(只读索引,不碰正文),再逐条删;删之前又被重新写过的(rowid 变了 / 没过期)不会误删。
    _sweep() {
        if (this._sweeping) return;   // 上一轮还没清完
        this._sweeping = true;
        const cut = Date.now();
        let ids = [], removed = 0;
        const slice = () => {
            let more = true;
            try {
                const pick = this.db.prepare('SELECT rowid AS r FROM cache WHERE expire < ? ORDER BY expire LIMIT 200');
                const del = this.db.prepare('DELETE FROM cache WHERE rowid = ? AND expire < ?');
                const t0 = Date.now();
                this.db.transaction(() => {
                    do {
                        if (!ids.length) ids = pick.all(cut).map((x) => x.r);
                        if (!ids.length) { more = false; break; }
                        removed += del.run(ids.pop(), cut).changes;
                    } while (Date.now() - t0 < SWEEP_SLICE_MS);
                })();
            } catch (e) {
                console.error('[SQLite Cache] Cleanup error:', e.message);
                more = false;   // 这一轮算了,下个小时再来
            }
            if (more) { const tm = setTimeout(slice, SWEEP_GAP_MS); if (tm.unref) tm.unref(); return; }
            this._sweeping = false;
            if (removed > 0) console.log(`[SQLite Cache] Cleaned ${removed} expired entries`);
        };
        slice();
    }
}
const SWEEP_SLICE_MS = 25, SWEEP_GAP_MS = 100;

const cacheManager = new CacheManager(CACHE_TYPE);
cacheManager.cleanup();   // json 模式:启动时先把上次留在文件里的过期条目清掉

// 💾 数据库落盘(把 -wal 搬进主文件)交给后台线程(见 lib/db-checkpoint):机械盘上一次要一两秒,以前在主线程做,整个网站跟着停。
//    线程起不来 / 出错会自己改回主线程落盘。片库 title-index.db 的两个连接也交给它(下面建 titleIndex / titleAlias 时的 onOpen)
let dbCheckpoint = null;
if (cacheManager.db && !process.env.VERCEL) {
    try {
        dbCheckpoint = require('./lib/db-checkpoint').createCheckpointer({ log: (...a) => console.log('[DB]', ...a) });
        dbCheckpoint.attach(cacheManager.db, CACHE_DB_FILE);
    } catch (e) { console.warn('[DB] 后台落盘没开,照旧由主线程落盘:', e.message); dbCheckpoint = null; }
}

// 定期清理过期缓存 (每小时执行一次)
setInterval(() => {
    cacheManager.cleanup();
}, 60 * 60 * 1000);

// ========== 中间件配置 ==========

// 启用 Gzip/Brotli 压缩
const compression = require('compression');
app.use(compression({
    level: 6,  // 压缩级别 1-9，6 是性能与压缩率的平衡点
    threshold: 1024,  // 只压缩大于 1KB 的响应
    filter: (req, res) => {
        // 不压缩 SSE 事件流
        if (req.headers['accept'] === 'text/event-stream') {
            return false;
        }
        return compression.filter(req, res);
    }
}));

app.use(cors());
// 👣 没登录访客逐次记录的上报(lib/visitor-log;模块和后台接口在「开放 / SEO」一节):这个接口永远 204、不回内容 ——
//    所以注册在全局 JSON 解析和通用限流前面:body 写坏了 / 超过 16KB / 每 IP 每分钟超过 120 次,都只是这一条不记,不变成 400 / 413 / 429。
//    sendBeacon 发 text/plain,这里不管什么类型一律按文本读(≤ 16KB)交给模块 JSON.parse。
//    IP = getClientIP(信任链同限流),限次按 ipKey(IPv6 归到子网);国家 / 地区 / 城市只读 Cloudflare 加的头(开了「Add visitor location headers」才有)
const visitBeaconLimiter = require('express-rate-limit')({
    windowMs: 60 * 1000, max: 120, standardHeaders: false, legacyHeaders: false, keyGenerator: (req) => ipKey(req),
    handler: (req, res) => { res.set('Cache-Control', 'no-store'); res.status(204).end(); }
});
const visitBeaconText = express.text({ type: () => true, limit: '16kb' });
app.post('/api/stats/visit', visitBeaconLimiter, (req, res, next) => visitBeaconText(req, res, (err) => { if (err) req.body = null; next(); }), (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (visitorLog) {
        try {
            const h = req.headers;
            visitorLog.record({ ip: getClientIP(req), key: ipKey(req), country: h['cf-ipcountry'], region: h['cf-region'], city: h['cf-ipcity'], ua: h['user-agent'], host: h['x-forwarded-host'] || h.host }, req.body);
        } catch (e) { /* 记不上就算了 */ }
    }
    res.status(204).end();
});
// 📶 各国视频测速共享(lib/seg-speed):浏览器测到的各资源站视频速度 / 码率需要交上来,按国家汇总,同一国家第一次来的人打开剧就能直接挑最快的线路。
//    只在内存(重启清空,样本本来 1 小时就过期);服务器【绝不】替客户端拉清单 / 测视频,只汇总交上来的数。不登录也能用(没登录的人一样要选线)。
//    国家 = CF-IPCountry,只在请求真经 Cloudflare 转来时才认(viaCloudflare,同 getClientIP 的信任链),否则 / 没这个头(本机开发)一律 'XX'。
//    上报者 = ipKey 加进程内随机盐的哈希(模块里做,原始 IP 不存);同一 IP 只占一票,至少 2 个不同 IP 报过的站才给出中位数。
//    站名只收站点表里有的(60 秒刷新一次的 key 集合;读不出站点表时只靠格式校验)。
//   GET  /api/seg-speed        → { country, ttl: 秒, minReporters, sites: { 站: { kbps, need, n } } }(no-store,按国家不同不能让 CDN 缓存)
//   POST /api/seg-speed/report { items: [{ k: 站, kbps, need, src: 'probe'|'play' }] }(最多看前 60 条)→ 一律 204
//    这两条注册在全局 JSON 解析和通用限流前面,各自单独按 ipKey 限次:读 120 次/分钟(超了 429),报 20 次/分钟(超了也 204、只是不记);
//    上报 body 任何 Content-Type 都按文本读(sendBeacon 发 text/plain),≤ 16KB,写坏了 / 太大 → 不记、照样 204
const SEG_SPEED_TTL_MS = 3600 * 1000, SEG_SPEED_MIN_REPORTERS = 2;
let _segSiteKeys = null, _segSiteKeysAt = 0;
function segSiteKnown(k) {
    const t = Date.now();
    if (!_segSiteKeys || t - _segSiteKeysAt > 60 * 1000) {
        try { _segSiteKeys = new Set(allSites().map(s => s && s.key).filter(Boolean)); _segSiteKeysAt = t; }
        catch (e) { if (!_segSiteKeys) return true; _segSiteKeysAt = t; }   // 站点表读不出来:有旧表用旧表,从没读到过就只靠格式校验
    }
    return _segSiteKeys.has(k);
}
let segSpeedLib = null, segSpeed = null;
try {
    segSpeedLib = require('./lib/seg-speed');
    segSpeed = segSpeedLib.createSegSpeedStore({ ttlMs: SEG_SPEED_TTL_MS, minReporters: SEG_SPEED_MIN_REPORTERS, isSite: segSiteKnown });
} catch (e) { segSpeedLib = segSpeed = null; console.warn('[SegSpeed] 模块加载失败,测速共享已停用(读接口回空表):', e.message); }
const segCountry = (req) => (viaCloudflare(req) ? String(req.headers['cf-ipcountry'] || '') : '');
const segSpeedReadLimiter = require('express-rate-limit')({
    windowMs: 60 * 1000, max: 120, standardHeaders: false, legacyHeaders: false, keyGenerator: (req) => ipKey(req),
    handler: (req, res) => { res.set('Cache-Control', 'no-store'); res.status(429).json({ error: 'rate' }); }
});
const segSpeedReportLimiter = require('express-rate-limit')({
    windowMs: 60 * 1000, max: 20, standardHeaders: false, legacyHeaders: false, keyGenerator: (req) => ipKey(req),
    handler: (req, res) => { res.set('Cache-Control', 'no-store'); res.status(204).end(); }
});
app.get('/api/seg-speed', segSpeedReadLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const country = segSpeedLib ? segSpeedLib.normCountry(segCountry(req)) : 'XX';
    let sites = {};
    // 测速数字 / 自动选最快是登录后的功能:没登录的拿空表(前端照常本机测,只是不显示数字)
    if (segSpeed && memberOrOpen(reqToken(req))) { try { sites = segSpeed.snapshot(country); } catch (e) { sites = {}; } }
    res.json({ country, ttl: Math.round(SEG_SPEED_TTL_MS / 1000), minReporters: SEG_SPEED_MIN_REPORTERS, sites });
});
const segSpeedText = express.text({ type: () => true, limit: '16kb' });
app.post('/api/seg-speed/report', segSpeedReportLimiter, (req, res, next) => segSpeedText(req, res, (err) => { if (err) req.body = null; next(); }), (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (segSpeed && typeof req.body === 'string' && req.body) {
        try {
            const b = JSON.parse(req.body);
            // 只收会员交的(正文里带 token;没登录的不显示数字,也就不收他们的)
            if (b && Array.isArray(b.items) && memberOrOpen(typeof b.token === 'string' ? b.token : '')) segSpeed.report(segCountry(req), ipKey(req), b.items);
        } catch (e) { /* 写坏了就不记 */ }
    }
    res.status(204).end();
});
app.use(bodyParser.json({ limit: '5mb' }));  // 增大限制以支持历史记录同步

// ========== API 速率限制 ==========
const rateLimit = require('express-rate-limit');
// ipKeyGenerator：把 IP 归一化为限流 key（IPv6 归并到子网前缀，避免同一 /64 轮换绕过限流）
const { ipKeyGenerator } = require('express-rate-limit');
const ipKey = (req) => ipKeyGenerator(getClientIP(req) || req.ip || '0.0.0.0');

// 通用 API 限流：每 IP 每分钟最多 600 次请求
// 注意：页面加载时会发送大量图片和 API 请求，需要足够高的限制
const apiLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 分钟窗口
    max: 600, // 每 IP 最多 600 次（约 10 次/秒）
    standardHeaders: true, // 返回 RateLimit-* 标准头
    legacyHeaders: false, // 禁用 X-RateLimit-* 旧头
    // 用真实客户端 IP 计数（CF-Connecting-IP/X-Real-IP），否则反代后会把所有用户算作同一个 IP
    keyGenerator: ipKey,
    message: { error: '请求过于频繁，请稍后再试 (Rate limit exceeded)' },
    skip: (req) => {
        // Express 路由不分大小写(/API/SEARCH 照样进 /api/search):先转小写再判,否则大写路径整个绕过通用限流
        const p = String(req.path || '').toLowerCase();
        // 跳过静态资源请求
        if (!p.startsWith('/api/')) return true;
        // 配置、认证、站点列表请求不限流（页面加载必需）
        if (p === '/api/config' || p.startsWith('/api/auth/') || p === '/api/sites') return true;
        // 海报代理 / TMDB 代理不占通用额度(首页一屏几十个榜单、几百张海报),各自另有每 IP 限流(见下面 tmdbImageLimiter / tmdbProxyLimiter)
        if (p.startsWith('/api/tmdb-image/')) return true;
        if (p === '/api/tmdb-proxy' || p === '/api/tmdb-proxy/' || p === '/api/home/douban') return true;
        return false;
    }
});

// 搜索 API 更严格的限流：每 IP 每分钟最多 120 次搜索
const searchLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    keyGenerator: ipKey,
    message: { error: '搜索请求过于频繁，请稍后再试' }
});

// 分享深链预览(/api/preview)更严格的限流：未登录可访问的公开接口，会打 TMDB，需防刷
const previewLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 40, // 每 IP 每分钟最多 40 次（真实用户一次开链只调一次，足够宽松）
    keyGenerator: ipKey,
    message: { error: '预览请求过于频繁，请稍后再试' }
});

// 应用通用限流
app.use(apiLimiter);

// 对搜索 API 应用更严格的限流
app.use('/api/search', searchLimiter);
// 🔍 没登录(站上有账号可登时;没账号可登的站照旧):搜索和会员一样 —— 全部站、扩词、翻译英文片名、又名 / 打错字 / 相近的都有
//   (2026-12-21 用户:「免费用户也开放全部的搜索权限,只是没有 AI 搜索」;AI 找片见 aiCaller,要登录)。只有搜出来的线路能不能点不一样:
//   整站能点的资源站 = ANON_SEARCH_SITES(默认 half = 按站长排序隔一个取一个、大约一半;数字 = 前几个;也可以写逗号分隔的站 key;all = 全能点)。
//   另外每 IP 每分钟最多搜 30 次(一次没命中缓存的搜索要打几百个资源站请求,防刷)
const ANON_SEARCH = (() => {
    const raw = String(process.env.ANON_SEARCH_SITES == null ? '' : process.env.ANON_SEARCH_SITES).trim();
    if (/^(all|off|false|none)$/i.test(raw)) return null;
    if (/^\d+$/.test(raw) && +raw > 0) return { n: Math.min(500, +raw) };
    const keys = raw.split(/[,\s]+/).filter(Boolean);
    return keys.length && !/^half$/i.test(raw) && !/^\d+$/.test(raw) ? { keys: new Set(keys) } : { half: true };
})();
function searchLite(req) { return !!ANON_SEARCH && !memberOrOpen(reqToken(req)); }
// 👀 没登录也把全部线路搜出来、显示出来(番剧源、福盈 4K 线路也搜),能看的:哪个站的标清 / 720P 都行,1080P 只有下面 anonOpenSites 那一半站;
//   别的和 2K / 4K 一样挂「会员」锁着,点了出登录 —— 让人看到登录 / 开会员能多看到什么(2026-12-08 用户:
//   "让用户知道原来我本来可以看 4K 但是选不了")。能点哪几个站:/api/config 的 anon_sites + SSE event: lite 的 open。
//   ANON_SEARCH_HIDE_LOCKED=1 退回以前:只搜那几个站(省资源站请求,别的站搜都不搜)
const ANON_SEARCH_SHOW_ALL = !envFlag('ANON_SEARCH_HIDE_LOCKED');
// 没登录整站能点的站(默认按站长排序隔一个取一个 = 大约一半,排前排后的站都有;或前 N 个 / 指定的 key;番剧源不算)。
//   2026-12-08 用户:「标清和 720p 的完全免费开放,1080p 的大概开放一半」—— 不在这里的站,标清 / 720P 的线路照样能点,
//   1080P 和不知道分辨率的标「会员」(分辨率是前端实测的,判断在网页 srcSiteLocked / 电视 api.siteLocked);2K / 4K 哪个站都要登录
function anonOpenSites(sites) {
    const pool = (sites || []).filter(s => !(kazumi && kazumi.isKzSite(s)));
    let out = ANON_SEARCH.keys ? pool.filter(s => ANON_SEARCH.keys.has(s.key)) : ANON_SEARCH.half ? pool.filter((s, i) => i % 2 === 0) : pool.slice(0, ANON_SEARCH.n);
    if (!out.length) out = pool.slice(0, 16);   // key 全写错了:别让没登录的一个站都看不了
    return out;
}
// 这个请求能搜哪些站:{ sites, lite, total, open }。lite = 没登录(有的线路点不了,前端出一行提示);open = 没登录能点的站 key(会员 = null)
function searchSitesFor(req, sites) {
    if (!searchLite(req)) return { sites, lite: false, total: sites.length, open: null };
    const out = anonOpenSites(sites);
    return { sites: ANON_SEARCH_SHOW_ALL ? sites : out, lite: true, total: sites.length, open: out.map(s => s.key) };
}
// 🎬 TMDB 代理 / 海报代理:不占通用额度,各自单独按 IP 限流 —— 以前完全不限,一个 IP 换着参数刷 /api/tmdb-proxy(绕过服务器缓存)
//    就能把全站共用的 TMDB 配额(按本机出口 IP 算)打满,所有人首页一起空。额度按"机场出口 IP 常是很多人共用"放宽:
//    一个人开一次首页约 25 次 TMDB 请求、上百张海报。超了回 429 + no-store(不让 CDN / 浏览器把限流响应记住)
const rateLimitedNoStore = (body) => (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(429);
    if (typeof body === 'string') res.type('text/plain').send(body); else res.json(body);
};
// 没登录的搜索每 IP 每分钟最多 30 次(要在 rateLimitedNoStore 定义之后)
app.use('/api/search', rateLimit({
    windowMs: 60 * 1000, max: 30, legacyHeaders: false, keyGenerator: ipKey,
    skip: (req) => !searchLite(req),
    handler: rateLimitedNoStore({ error: '搜索太频繁了，登录后不限次数' })
}));
const tmdbProxyLimiter = rateLimit({ windowMs: 60 * 1000, max: 240, legacyHeaders: false, keyGenerator: ipKey, handler: rateLimitedNoStore({ error: 'TMDB 请求过于频繁，请稍后再试' }) });
const tmdbImageLimiter = rateLimit({ windowMs: 60 * 1000, max: 1200, legacyHeaders: false, keyGenerator: ipKey, handler: rateLimitedNoStore('Too many requests') });
app.use('/api/tmdb-proxy', tmdbProxyLimiter);
app.use('/api/home/douban', tmdbProxyLimiter);   // 首页换成豆瓣时顶替上面那个,共用一份额度
app.use('/api/tmdb-image', tmdbImageLimiter);
// 🎌 Kazumi 规则源的播放端点:/api/kz/ep(解析成 {type,url})、/api/kz/m3u8(同源清单)、/api/kz/mp4(302 签名直链)
// 📺 福盈 4K 官方线路(lib/fy4k:kz_fy4k 腾讯 / kz_fyrr 人人 / kz_fybl B站 / kz_fymg 芒果默认关):精确路由必须先于 kazumi 的
//    /api/kz/ep/:site/:tok 注册。只给会员解析(按次扣福盈额度),每人每天 / 全站每天都有上限;腾讯 / 人人地址原样给浏览器直连,
//    B站 / 芒果经 cloudflare-fy-relay.js 中转(FY_RELAY_URL + FY_RELAY_SECRET)
if (kazumi) {
    // db / adminAuthed 定义在下面(这里还在 TDZ),一律用闭包,请求进来时才取;海外会员看腾讯4K 的国内中转设置存 cache.db
    try { require('./lib/fy4k').registerRoutes(app, { allow: (req) => memberOrOpen(reqToken(req)), userKey: (req) => reqToken(req) || ('ip:' + ipKey(req)), db: () => REQ_DB_OK() ? cacheManager.db : null, adminAuthed: (req) => adminAuthed(req) }); }
    catch (e) { console.warn('[福盈4K] 路由注册失败:', e.message); }
}
//    allow / country 只有稀饭用:它按 IP 限流、全站共用一个出口,所以也只给会员领地址;它的几条线按看的人在不在国内排先后
if (kazumi) { try { kazumi.registerRoutes(app, { allow: (req) => memberOrOpen(reqToken(req)), denied: '登录会员后才能看', country: segCountry }); } catch (e) { console.warn('[Kazumi] 路由注册失败:', e.message); } }
// ✂️ 剪掉插播后的清单托管(Safari 原生 HLS / AirPlay / 投屏用,见 lib/hls-cut):服务器只存客户端交上来的清单,自己不拉任何 m3u8。
//    POST 不强制登录(内容只是规范化后的公网分片清单,12h 空闲过期;Safari 只拉一次占位清单,续期/重建靠客户端回到前台、emptied 或报错时用同一 id 重新 POST),靠每 IP 限流 + 全站预算防滥用;被封禁的令牌拒绝。
//    HLS_CUT_DISABLE=1 关闭(前端据 /api/config 的 hls_cut 退回"播放中静默跳过")。
const HLS_CUT_ENABLED = !envFlag('HLS_CUT_DISABLE');
let hlsCut = null;
try {
    if (HLS_CUT_ENABLED) {
        const hlsCutLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, keyGenerator: ipKey, message: { error: 'busy' } });
        const own = (token) => typeof token === 'string' && Object.prototype.hasOwnProperty.call(PASSWORD_HASH_MAP, token);
        hlsCut = require('./lib/hls-cut').registerRoutes(app, {
            postLimiter: hlsCutLimiter,
            ipOf: ipKey,
            // 来源 = IP(+ 有效令牌):单密码站所有人共用一个令牌,只按令牌分会把"每来源 12 条"变成全站 12 条
            ownerOf: (req, body) => 'ip:' + ipKey(req) + ((body && own(body.token)) ? '|t:' + body.token : ''),
            // 去插播是登录后的功能(前端没登录本来就不交):站上有账号可登时只收会员的;没账号可登的站照旧谁都收
            authorize: (token) => (token && own(token) && isBanned(token)) ? 'banned' : (memberOrOpen(token) ? 'ok' : 'unauth')
        });
    }
} catch (e) { console.warn('[HlsCut] 路由注册失败,原生 HLS 播放前去插播已禁用:', e.message); }
// 用户令牌校验:只认 PASSWORD_HASH_MAP 自有属性(原型键 'constructor' 等曾绕过登录)。套餐到期的 VPN 令牌当场撤销、不算(见 memberOk 上面)
const ownToken = (token) => {
    if (typeof token !== 'string' || !Object.prototype.hasOwnProperty.call(PASSWORD_HASH_MAP, token)) return false;
    const i = PASSWORD_HASH_MAP[token];
    if (i && i.exp && Date.now() > i.exp) { delete PASSWORD_HASH_MAP[token]; return false; }
    return true;
};
// 后台发通知(收藏更新/求片结果)前的令牌闸门 —— 只管"发不发",接口鉴权仍用 ownToken;封禁在两个模块里另判。
//   · 独立密码/主密码令牌:还在 PASSWORD_HASH_MAP 里才发(站长删了/改了这个密码 → 不再发给旧令牌)
//   · [v2board 分支专用] 机场令牌:不在内存表也照发。它只活在内存(见 registerV2boardToken 下的说明),重启后要等用户再打开网站
//     才回来 —— 推送恰恰是给不常打开网站的人用的,按内存表判会让每次重启后所有 VPN 用户静默收不到通知。
//     推送订阅/收藏行只可能是当时通过鉴权的令牌建的,发给它们不扩大谁能拿到什么。main 分支这里只有 ownToken。
const V2B_TOKEN_RE = /^v2board_[0-9a-f]{64}$/;
const notifyTokenOk = (token) => ownToken(token) || (typeof token === 'string' && V2B_TOKEN_RE.test(token));
// 🔔 Web Push(见 lib/webpush):VAPID 密钥优先读 env VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY,没有就首次启动自动生成存 SQLite(站长无需提供);
//    订阅地址只收已知推送服务主机(防 SSRF);发送失败绝不抛给调用方。需 CACHE_TYPE=sqlite,否则 /api/push/key 报 enabled:false、前端隐藏开关。
let webPush = null;
try {
    webPush = require('./lib/webpush').createWebPush({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        tokenOk: ownToken,             // 接口鉴权(订阅/退订/测试通知)
        notifyOk: notifyTokenOk,       // 每次发送前现判(见 notifyTokenOk)
        isBanned: (token) => isBanned(token),
    });
    webPush.registerRoutes(app);
} catch (e) { console.warn('[WebPush] 模块加载失败,推送已禁用:', e.message); webPush = null; }
// ✉️ 反馈 / 求片有回复时发邮件提醒(见 lib/feedback-mail):SMTP_HOST / SMTP_USER / SMTP_PASS / MAIL_FROM 配齐才开(/api/config 的 feedback_mail)。
//    收件人 = 提交时自己填的邮箱(选填);机场账号没填就用登录邮箱(按令牌里的哈希核对过的才算,见 v2bLabelOf)
let feedbackMail = null;
try {
    feedbackMail = require('./lib/feedback-mail').createFeedbackMail({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        siteUrl: () => process.env.SITE_URL || '',
        hosts: require('./lib/app-download').OFFICIAL_HOSTS,
        feedbackOn: () => feedbackOn(),
        isBanned: (token) => isBanned(token),
        accountEmail: (token, label) => {
            if (typeof token !== 'string' || !V2B_TOKEN_RE.test(token)) return '';
            const r = v2bLabelOf(token, label) ? null : cacheManager.db.prepare('SELECT label FROM user_stats WHERE user_token = ?').get(token);
            return v2bLabelOf(token, label) || v2bLabelOf(token, r && r.label);
        }
    });
    if (!process.env.VERCEL) feedbackMail.start();
} catch (e) { console.warn('[反馈邮件] 模块加载失败,回复只在站内看:', e.message); feedbackMail = null; }
// 求片状态变为 已履行/需补充/已拒绝 → 推送给提交人 + 发邮件(单条:POST /api/requests/admin;批量:lib/user-stats 回调)。发完不等,失败只记日志
//   📣 播放问题 / 其他建议(kind)用另一套字;访客(anon:… 令牌)没有推送订阅,sendToUser 找不到人就是空操作
const REQ_PUSH_BODY = { fulfilled: '有结果了,点开查看', need_info: '站长需要你补充一些信息', rejected: '暂时没能找到,点开查看说明' };
const FB_PUSH_BODY = { fulfilled: '已经处理好了,点开查看', need_info: '站长需要你补充一些信息', rejected: '站长回复了你的反馈,点开查看' };
function notifyRequestStatus(list) {
    list = Array.isArray(list) ? list : [list];
    if (feedbackMail) feedbackMail.onStatus(list);
    if (!webPush) return;
    for (const r of list) {
        if (!r || !r.user_token || r.from === r.to || !Object.prototype.hasOwnProperty.call(REQ_PUSH_BODY, r.to)) continue;
        if (String(r.user_token).startsWith('anon:')) continue;
        const name = String(r.name || '').slice(0, 40);
        const kind = r.kind || 'request';
        webPush.sendToUser(r.user_token, {
            title: kind === 'request' ? '《' + name + '》求片有结果了' : kind === 'playback' ? '《' + name + '》的播放问题有回复了' : '你的反馈有回复了',
            body: (kind === 'request' ? REQ_PUSH_BODY : FB_PUSH_BODY)[r.to],
            url: '/?requests=1', tag: 'req:' + r.id
        });
    }
}
// 📊 观看/分享实测统计 + 站长后台查询(见 lib/user-stats):前端按"视频真在走且页面在前台"计秒攒批上报,分享链带 s=<分享码> 追踪回流;
//    站长接口(/api/admin/overview|users|user|shares|requests)全是 SQL 聚合 + 20s 缓存,不再逐行解析 user_history 卡死全站。
//    需 CACHE_TYPE=sqlite;STATS_DISABLE=1 关闭采集(上报接口 204,/api/config.watch_stats=false)。
//    deps 全是调用时才取值的闭包:REQ_DB_OK/adminAuthed 定义在下面,构造时还在 TDZ。
const STATS_ENABLED = !envFlag('STATS_DISABLE');
let userStats = null;
try {
    userStats = require('./lib/user-stats').createUserStats({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        enabled: () => STATS_ENABLED && !!REQ_DB_OK(),
        // 只认内存表;重启后还没 /check 的机场 token,模块的三个上报接口另按 user_stats 登录记录放行(不影响其它接口鉴权)
        tokenInfo: (token) => (typeof token === 'string' && Object.prototype.hasOwnProperty.call(PASSWORD_HASH_MAP, token)) ? PASSWORD_HASH_MAP[token] : null,
        isBanned: (token) => isBanned(token),
        identity: (token, label) => userIdentity(token, label),
        adminAuthed: (req) => adminAuthed(req),
        ipKey,
        onRequestStatus: (rows) => notifyRequestStatus(rows),   // 后台批量改求片状态 → 推送提交人
        requestMail: (row) => feedbackMail ? feedbackMail.info(row) : null   // 后台卡片上「回复发到哪个邮箱 / 发了没有」
    });
    userStats.registerRoutes(app);
} catch (e) { console.warn('[UserStats] 模块加载失败,观看/分享统计与新版站长接口已禁用:', e.message); userStats = null; }
// 🔥 大家都在看(见 lib/popular):watch_stats 近 7 天,除调用者自己以外至少 2 个其他用户(每人 ≥120s)看过才上榜,只给片名(不给人数/时长);
//    10 分钟全站候选缓存(贡献者令牌只在内存),每个请求扣掉调用者再筛。配了访问密码要有效令牌(?token=)。需 sqlite + 统计开启
let popular = null;
try {
    popular = require('./lib/popular').createPopular({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        enabled: () => STATS_ENABLED && !!REQ_DB_OK(),
        authRequired: () => wallOn(),
        tokenOk: ownToken,
        isBanned: (token) => isBanned(token)
    });
    popular.registerRoutes(app);
} catch (e) { console.warn('[Popular] 模块加载失败,大家都在看已禁用:', e.message); popular = null; }
// ❤️ 收藏(追剧)+ 更新提醒(见 lib/favorites):每用户 ≤100 部、全站跟踪 ≤3000 个 (站, 片);后台每 10 分钟只调 maccms 详情 API
//    批量查集数(每站每批 ≤20 id、每轮 ≤60 请求、并发 2,绝不拉 m3u8),集数变多 → 推送给收藏了它的用户。
//    需 sqlite;FAV_CHECK_DISABLE=1 只关后台检查(收藏本身照常可用)。匿名 /api/favorites/status 每 IP 30 次/分;
//    配了访问密码时它也要有效令牌(新登记预算按令牌算)。
const FAV_CHECK_ENABLED = !envFlag('FAV_CHECK_DISABLE');
const favSites = () => allSites().filter(s => !(kazumi && kazumi.isKzSite(s)));
let favorites = null;
try {
    favorites = require('./lib/favorites').createFavorites({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        checkEnabled: () => FAV_CHECK_ENABLED && !process.env.VERCEL,
        authRequired: () => wallOn(),
        tokenOk: ownToken,
        notifyOk: notifyTokenOk,       // 集数变多时给谁发(见 notifyTokenOk)
        isBanned: (token) => isBanned(token),
        adminAuthed: (req) => adminAuthed(req),
        ipKey,
        // 只有 maccms 站能查更新(番剧规则站 kz_* 是 HTML 刮削,不查)
        sites: favSites,
        // 后台检查用:配了 REMOTE_DB_URL 而远程配置还没加载过 → 先按 /api/sites 的同一套逻辑拉;拉不到 → null(本轮跳过,不碰任何行)
        loadSites: async () => {
            if (REMOTE_DB_URL && !remoteDbCache && !(await loadRemoteDb())) return null;
            return favSites();
        },
        // bg:不做代理对比、不写共享的代理记忆;直连失败走代理要先 ctl.extra() 占本轮请求预算
        fetchJson: async (url, siteKey, timeout, ctl) => (await fetchWithProxyFallback(url, { timeout: timeout || 10000, maxContentLength: 8 * 1024 * 1024, bg: true, extra: ctl && ctl.extra }, siteKey)).data,
        push: (token, payload) => webPush ? webPush.sendToUser(token, payload) : Promise.resolve(null),
        statusLimiter: rateLimit({ windowMs: 60 * 1000, max: 30, keyGenerator: ipKey, message: { error: '请求过于频繁' } })
    });
    favorites.registerRoutes(app);
    favorites.start();   // 启动 60s 后第一轮,之后每 10 分钟(模块内部到下一轮事件循环才判开关,避开 TDZ)
} catch (e) { console.warn('[Favorites] 模块加载失败,收藏与更新提醒已禁用:', e.message); favorites = null; }
// 📚 片单(见 lib/playlists):同步账号存服务器(每人 50 个 × 每个 500 部、总共 3000 部),可设公开拿分享链接 /?list=<id>。
//    需 sqlite;没有就只存本机(前端看 /api/config 的 playlists_enabled)。写接口按令牌 90 次/分 + 每 IP 120 次/分;
//    公开片单每 IP 60 次/分,配了访问密码时要有效令牌
let playlists = null;
try {
    playlists = require('./lib/playlists').createPlaylists({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        authRequired: () => wallOn(),
        tokenOk: ownToken,
        isBanned: (token) => isBanned(token),
        writeLimiter: rateLimit({ windowMs: 60 * 1000, max: 120, keyGenerator: ipKey, message: { ok: false, error: 'rate' } }),
        readLimiter: rateLimit({ windowMs: 60 * 1000, max: 60, keyGenerator: ipKey, message: { ok: false, error: 'rate' } })
    });
    playlists.registerRoutes(app);
} catch (e) { console.warn('[Playlists] 模块加载失败,片单只存本机:', e.message); playlists = null; }
// 🔥 热门片单(见 lib/hot-playlists):首页「热门片单」一排 + 片单广场。内置种子(从豆瓣榜单 / 豆列整理好存在 seeds.json,线上不抓豆瓣)
//    + 站长后台「片单」页从豆瓣链接 / 粘贴片名导入 + 用户把自己的片单投稿上来(同步账号,站长审核通过才上首页)。
//    每部片对一遍站内片库(title-index),对不上的首页不显示;海报只用 TMDB 的。需 sqlite;HOT_PLAYLISTS_DISABLE=1 关。
//    板块 / 投稿开关在后台改(存 cache.db);没改过 = 下面两个默认值(这个分支都开;main 投稿默认关:自部署一般自用)
const HOT_PL_BOARD_DEFAULT = true;
const HOT_PL_SUBMIT_DEFAULT = true;
let hotPlaylists = null;
if (!envFlag('HOT_PLAYLISTS_DISABLE')) {
    try {
        hotPlaylists = require('./lib/hot-playlists').createHotPlaylists({
            db: () => REQ_DB_OK() ? cacheManager.db : null,
            boardDefault: HOT_PL_BOARD_DEFAULT,
            submitDefault: HOT_PL_SUBMIT_DEFAULT,
            submitPossible: () => !!(playlists && playlists.enabled()),
            authRequired: () => wallOn(),
            tokenOk: ownToken,
            isBanned: (token) => isBanned(token),
            adminOk: (req) => adminTokenMatch(req.headers['x-admin-token'] || (req.body && req.body.admin)),
            identity: (token) => userIdentity(token),
            // 投稿:只认自己的片单(lib/playlists 按令牌查)
            userList: (token, id) => { const r = playlists && playlists._ops.publicView(id, token); return r && r.status === 200 && r.body.mine ? r.body.list : null; },
            titleNames: (b) => (titleIndex ? titleIndex.names(b, 30) : null),
            tmdbGet: process.env.TMDB_API_KEY ? tmdbGetServer : null,
            httpGet: (url, o) => axios.get(url, { headers: o.headers, timeout: o.timeout, maxRedirects: 0, maxContentLength: 2 * 1024 * 1024, validateStatus: () => true }),
            ipHash: (req) => crypto.createHash('sha256').update('hpip|' + (process.env.ADMIN_TOKEN || '') + '|' + (getClientIP(req) || req.ip || '')).digest('hex').slice(0, 16),
            writeLimiter: rateLimit({ windowMs: 60 * 1000, max: 20, keyGenerator: ipKey, message: { ok: false, error: 'rate' } }),
            readLimiter: rateLimit({ windowMs: 60 * 1000, max: 120, keyGenerator: ipKey, message: { ok: false, error: 'rate' } }),
            log: (...a) => console.warn('[HotPl]', ...a)
        });
        hotPlaylists.registerRoutes(app);
        hotPlaylists.start();
    } catch (e) { console.warn('[HotPl] 模块加载失败,首页没有热门片单:', e.message); hotPlaylists = null; }
}

// 💬 评论 + 用户弹幕(见 lib/comments):登录的同步账号能发评论 / 回复 / 点赞 / 举报,播放器发的弹幕存下来给同一集的所有人
//    (播放器经 danmaku.addition 取 /api/udanmaku/v3/,和平台弹幕合进一个列表);站长后台「评论」页隐藏 / 删除 / 封作者 / 改屏蔽词。
//    需 CACHE_TYPE=sqlite(否则 /api/config.comments_enabled=false,前端整块不显示);COMMENTS_DISABLE=1 关。
// 🤖 审核钩子:每条评论 / 弹幕过了屏蔽词之后调一次 reviewText(text, ctx) —— 回 { action:'allow' } 照常发、'reject' 拒收(提示没通过审核)、
//    'hold' 收下但只给作者自己看(站长后台「已隐藏」里能看到原因、恢复)。超过 4 秒或出错一律放行。
//    ctx = { kind:'comment'|'reply'|'danmaku', token, title, ep }。
//    配了 Workers AI 就交给 AI 审(lib/comments createAiReviewer,在下面 Workers AI 一节建好):模型在后台「AI 模型」页「评论审核」选,
//    默认 gemma-4(最便宜)。COMMENT_AI_REVIEW=0 关(只剩屏蔽词);COMMENT_AI_DAILY_LIMIT 每天最多审几条(默认 CF_AI_DAILY_LIMIT 的一半)。
let commentReviewer = null;
async function reviewText(text, ctx) { return commentReviewer ? commentReviewer.review(text, ctx) : { action: 'allow' }; }
const COMMENTS_ENABLED = !envFlag('COMMENTS_DISABLE');
let comments = null;
try {
    if (COMMENTS_ENABLED) {
        comments = require('./lib/comments').createComments({
            db: () => REQ_DB_OK() ? cacheManager.db : null,
            authRequired: () => wallOn(),
            tokenOk: ownToken,
            tokenInfo: (token) => ownToken(token) ? PASSWORD_HASH_MAP[token] : null,
            isBanned: (token) => isBanned(token),
            adminAuthed: (req) => adminAuthed(req),
            identity: (token, label) => userIdentity(token, label),
            reviewText: (text, ctx) => reviewText(text, ctx),
            reviewStatus: () => commentReviewer ? commentReviewer.status()
                : { enabled: false, why: !cfAi.enabled() ? '没配 Workers AI(CF_AI_ACCOUNT_ID / CF_AI_TOKEN)' : !COMMENT_AI_REVIEW ? 'COMMENT_AI_REVIEW=0 关了' : 'AI 审核模块没加载' }
        });
        comments.registerRoutes(app);
    }
} catch (e) { console.warn('[Comments] 模块加载失败,评论与用户弹幕已禁用:', e.message); comments = null; }

// 🗂️ 片名索引(见 lib/title-index):资源站关了关键词搜索(?wd= 回「暂不支持搜索」)但列表 / 详情还开着 →
//    后台把它的片名表爬进本地 SQLite(title-index.db,纯缓存,丢了会自己重爬),搜索时本地查出 vod_id 再 ?ac=detail&ids= 取详情。
//    每天自动探测哪些站关了搜索;db.json 里给站点写 "search": false / true 可强制走 / 不走索引。站长后台「片库」页看进度、手动操作。
//    TITLE_INDEX_DISABLE=1 关闭;TITLE_INDEX_DB 改库文件位置(Docker 想保留就挂载它)。
const TITLE_INDEX_ENABLED = !envFlag('TITLE_INDEX_DISABLE');
const TITLE_INDEX_DB_FILE = process.env.TITLE_INDEX_DB ? path.resolve(process.env.TITLE_INDEX_DB) : path.join(__dirname, 'title-index.db');
let titleIndex = null;
if (!process.env.VERCEL) {
    try {
        titleIndex = require('./lib/title-index').createTitleIndex({
            dbFile: TITLE_INDEX_DB_FILE,
            onOpen: (db) => { if (dbCheckpoint) dbCheckpoint.attach(db, TITLE_INDEX_DB_FILE); },
            sites: () => allSites().filter(s => s && s.active !== false && !(kazumi && kazumi.isKzSite(s))),
            prepare: async () => !(REMOTE_DB_URL && !remoteDbCache && !(await loadRemoteDb())),
            // 只直连、不走 CORS 代理:全量要翻几万页,不能烧 Worker 额度;拿原文,模块自己判断是不是「暂不支持搜索」
            httpGet: async (url, timeout) => (await axios.get(url, { timeout, responseType: 'text', transformResponse: [(x) => x], maxContentLength: 4 * 1024 * 1024 })).data,
            enabled: () => TITLE_INDEX_ENABLED,
            log: (...a) => console.log('[TitleIndex]', ...a)
        });
        titleIndex.start();   // 启动 90s 后第一轮,之后每分钟
    } catch (e) { console.warn('[TitleIndex] 模块加载失败,关了搜索的站继续搜不到:', e.message); titleIndex = null; }
}
// 🔤 名字对不上时怎么搜(见 lib/title-fix):原词在资源站里(几乎)搜不到时,拿片库(上面的 title-index.db)找
//    ① 又名就是它的 ② 打错字的(同音字 / 繁体 / 数字写法 / 多字少字 / 拼音 / 后面带杂词)③ 按字和读音算相近的,
//    插在原词后面一起搜,并告诉前端(SSE event: fix → 「在资源站叫「X」/ 已按「X」搜索 · 只搜原词」)。
//    只在用户自己发起的搜索(?fix=1)里做;在后台线程里算,等不到 0.4 秒就照常搜。TITLE_FIX_DISABLE=1 关闭
const TITLE_FIX_ENABLED = !envFlag('TITLE_FIX_DISABLE');
let titleFix = null;
if (!process.env.VERCEL && titleIndex) {
    try {
        titleFix = require('./lib/title-fix').createTitleFix({
            dbFile: TITLE_INDEX_DB_FILE,
            enabled: () => TITLE_FIX_ENABLED && TITLE_INDEX_ENABLED,
            log: (...a) => console.log('[TitleFix]', ...a)
        });
        titleFix.start();   // 启动 30 秒后建表,之后每 6 小时重读片库
    } catch (e) { console.warn('[TitleFix] 模块加载失败,搜索不纠错:', e.message); titleFix = null; }
}
// 🏷️ 又名库(见 lib/title-alias):同一部剧首页(TMDB)和资源站叫法不一样时,按首页的名字搜什么都没有 → 把几个资源站详情里自带的「又名」
//    收进 title-index.db,搜索时按别名也找得到。默认挑 3 个又名写得全的站(启动 2.5 分钟后开始翻,约 25 分钟翻完,之后每 6 小时收新片);
//    ALIAS_SITES=站点key,逗号分隔 指定用哪几个站;TITLE_ALIAS_DISABLE=1 关闭
let titleAlias = null;
if (titleFix) {
    try {
        titleAlias = require('./lib/title-alias').createTitleAlias({
            dbFile: TITLE_INDEX_DB_FILE,
            onOpen: (db) => { if (dbCheckpoint) dbCheckpoint.attach(db, TITLE_INDEX_DB_FILE); },
            sites: () => allSites().filter(s => s && s.active !== false && !(kazumi && kazumi.isKzSite(s))),
            prepare: async () => !(REMOTE_DB_URL && !remoteDbCache && !(await loadRemoteDb())),
            httpGet: async (url, timeout) => (await axios.get(url, { timeout, responseType: 'text', transformResponse: [(x) => x], maxContentLength: 16 * 1024 * 1024 })).data,
            only: String(process.env.ALIAS_SITES || '').split(',').map(s => s.trim()).filter(Boolean),
            enabled: () => TITLE_FIX_ENABLED && TITLE_INDEX_ENABLED && !envFlag('TITLE_ALIAS_DISABLE'),
            onUpdate: () => titleFix.reload(),   // 新收的又名攒够一批 / 一个站翻完 → 查找线程重读
            log: (...a) => console.log('[TitleAlias]', ...a)
        });
        titleAlias.start();
    } catch (e) { console.warn('[TitleAlias] 模块加载失败,搜索不认又名:', e.message); titleAlias = null; }
}
// 📅 全站追剧周表(见 lib/update-calendar):每 30 分钟拉几个大资源站「最近 N 小时更新」(?ac=detail&h=),按资源站的更新日期归天、
//    按片名去重,分 电视剧/动漫/综艺/电影/纪录片/短剧 存进 cache.db;首页「追剧日历」读 /api/calendar。
//    今天以后的日子(资源站还没有)用 TMDB 排期 + 按前两周规律预计补上,标「待播」。
//    需 CACHE_TYPE=sqlite。CALENDAR_SITES=站点key,逗号分隔 指定更新源(默认从 速播/红牛/非凡/最大/极速 里挑现有的前 3 个);CALENDAR_DISABLE=1 关。
const CALENDAR_ENABLED = !envFlag('CALENDAR_DISABLE');
const CALENDAR_PREFER = ['subocaiji', 'hongniuzy', 'ffzy', 'zuid', 'jisu'];
function calendarSites() {
    const all = allSites().filter(s => s && s.active !== false && !(kazumi && kazumi.isKzSite(s)) && /^https?:\/\//i.test(String(s.api || '')) && !(adultBook && adultBook.isAdult(s)));   // 🔞 成人站的「动漫」「短剧」分类不收
    const want = String(process.env.CALENDAR_SITES || '').split(',').map(s => s.trim()).filter(Boolean);
    if (want.length) return want.map(k => all.find(s => s.key === k)).filter(Boolean);
    const pref = CALENDAR_PREFER.map(k => all.find(s => s.key === k)).filter(Boolean);
    return (pref.length ? pref : all).slice(0, 3);
}
let updateCalendar = null;
if (!process.env.VERCEL && CALENDAR_ENABLED) {
    try {
        updateCalendar = require('./lib/update-calendar').createCalendar({
            db: () => REQ_DB_OK() ? cacheManager.db : null,
            sites: calendarSites,
            httpGet: async (url, timeout) => (await axios.get(url, { timeout, responseType: 'text', transformResponse: [(x) => x], maxContentLength: 8 * 1024 * 1024 })).data,
            // 今天以后的日子:TMDB 排期(每 6 小时一轮,没配 TMDB_API_KEY 就只有「按规律预计」)
            tmdbGet: process.env.TMDB_API_KEY ? tmdbGetServer : null,
            log: (...a) => console.log('[Calendar]', ...a),
            opts: { tmdbImg: process.env['TMDB_PROXY_URL'] ? process.env['TMDB_PROXY_URL'].replace(/\/$/, '') + '/t/p' : 'https://image.tmdb.org/t/p' }
        });
        updateCalendar.start();   // 启动 2 分钟后第一轮(第一次补 3 天),之后每 30 分钟
    } catch (e) { console.warn('[Calendar] 模块加载失败,追剧周表已禁用:', e.message); updateCalendar = null; }
}
app.get('/api/calendar', (req, res) => {
    // tz = 浏览器时区(IANA 名)+ tzo = 浏览器此刻的 UTC 偏移(分钟):「今天」和每条落在哪天都按看的人当地时间算;不传 = 北京时间
    const w = updateCalendar && updateCalendar.week(String(req.query.day || ''), req.query.limit, String(req.query.tz || ''), req.query.tzo);
    if (!w) return res.json({ enabled: false });
    res.set('Cache-Control', 'public, max-age=60');
    res.json(Object.assign({ enabled: true }, w));
});
app.get('/api/calendar/list', (req, res) => {
    const r = updateCalendar && updateCalendar.list(String(req.query.day || ''), String(req.query.cat || ''), req.query.offset, req.query.limit, String(req.query.tz || ''), req.query.tzo);
    if (!r) return res.json({ enabled: false, items: [], total: 0 });
    res.set('Cache-Control', 'public, max-age=60');
    res.json(Object.assign({ enabled: true }, r));
});

// 播放页片名下面那行:这部更新到哪、最新一集什么时候更的、下一集大概什么时候更(见 lib/update-calendar/when.js)。回的都是毫秒时刻,几点 / 周几由页面按看的人当地时间换算
app.get('/api/calendar/show', async (req, res) => {
    let r = null;
    try { r = updateCalendar && await updateCalendar.show(String(req.query.name || ''), { year: req.query.year }); } catch (e) { console.warn('[Calendar] 查一部剧的更新时间失败:', e.message); }
    if (!r) return res.json({ enabled: false });
    res.set('Cache-Control', r.pending ? 'no-store' : 'public, max-age=60');
    res.json(Object.assign({ enabled: true }, r));
});

// ========== ☁️ Cloudflare Workers AI(语音搜索 / AI 找片 / 以后评论审核共用,见 lib/cf-ai) ==========
//    CF_AI_ACCOUNT_ID + CF_AI_TOKEN 都配了才开;CF_AI_DAILY_LIMIT 每天最多调用几次(默认 3000,防刷);VOICE_DISABLE=1 只关语音
//    用哪个模型由站长后台「AI 模型」页管(见 lib/ai-models):每天同步 Cloudflare 模型目录、手动排顺序、快速测评;下架的自动跳过
let aiModels = null;
const cfAi = require('./lib/cf-ai').createCfAi({
    accountId: process.env.CF_AI_ACCOUNT_ID, token: process.env.CF_AI_TOKEN,
    opts: Object.assign({ asrModel: () => (aiModels ? aiModels.asrModel() : '') },
        Number(process.env.CF_AI_DAILY_LIMIT) > 0 ? { dailyLimit: Number(process.env.CF_AI_DAILY_LIMIT) } : {}),
});
if (cfAi.enabled()) {
    try {
        const tmdbImg = process.env['TMDB_PROXY_URL'] ? process.env['TMDB_PROXY_URL'].replace(/\/$/, '') + '/t/p/w780' : 'https://image.tmdb.org/t/p/w780';
        aiModels = require('./lib/ai-models').createAiModels({
            db: () => REQ_DB_OK() ? cacheManager.db : null,
            ai: cfAi, accountId: process.env.CF_AI_ACCOUNT_ID, token: process.env.CF_AI_TOKEN,
            imageBase: tmdbImg,
            log: (...a) => console.log('[AiModels]', ...a),
            opts: { envTextModel: /^@cf\/[\w.-]+\/[\w.-]+$/.test(process.env.CF_AI_FIND_MODEL || '') ? process.env.CF_AI_FIND_MODEL : '' },
        });
        aiModels.start();   // 启动 60s 后同步一次模型目录,之后每 24 小时(读库推到下一轮事件循环,避开 REQ_DB_OK 的 TDZ)
    } catch (e) { console.warn('[AiModels] 模块加载失败,AI 找片 / 语音用内置默认模型:', e.message); aiModels = null; }
}
// 💬 评论 / 弹幕 AI 审核(钩子见上面「评论 + 用户弹幕」一节):配了 Workers AI 默认开,COMMENT_AI_REVIEW=0 关。
//    出错 / 超时(4 秒)/ 额度用完 / 每分钟超过 120 条一律放行;同样的话 10 分钟内只问一次;≤ 3 个字的不问。
//    每天最多审 COMMENT_AI_DAILY_LIMIT 条(默认 CF_AI_DAILY_LIMIT 的一半),给 AI 找片 / 语音留额度
const COMMENT_AI_REVIEW = String(process.env.COMMENT_AI_REVIEW ?? '').trim() === '' || envFlag('COMMENT_AI_REVIEW');
if (comments && cfAi.enabled() && COMMENT_AI_REVIEW) {
    try {
        commentReviewer = require('./lib/comments').createAiReviewer({
            ai: cfAi,
            model: () => (aiModels ? aiModels.reviewCall() : null),   // 后台改了下一条就用新的;没 aiModels → 内置 gemma-4
            enabled: () => cfAi.enabled(),
            log: (...a) => console.warn('[CommentAI]', ...a),
            opts: { dailyMax: Number(process.env.COMMENT_AI_DAILY_LIMIT) > 0 ? Math.floor(Number(process.env.COMMENT_AI_DAILY_LIMIT)) : Math.max(1, Math.floor(cfAi.usage().limit / 2)) },
        });
    } catch (e) { console.warn('[CommentAI] 模块加载失败,评论只过屏蔽词:', e.message); commentReviewer = null; }
}
const VOICE_ENABLED = cfAi.enabled() && !envFlag('VOICE_DISABLE');
// AI 找片 / 语音搜索只给登录了的人用(Workers AI 每天有额度):
//   · 整站要登录(配了访问密码,同 /api/auth/check 的 requirePassword)→ 要有效令牌(第一条)
//   · 🔓 开放访问:不登录也能看,AI 却是登录才有的 —— 站上有账号可登(accountsExist)就要令牌;只有 VPN 账号、没配访问密码的开放站第一条管不到,第二条补上
//   · 根本没账号可登的站(没配密码、也没开开放访问)照旧谁都能用
function aiCaller(req) {
    const token = typeof (req.body && req.body.token) === 'string' ? req.body.token : '';
    if (ACCESS_PASSWORDS.length && !Object.prototype.hasOwnProperty.call(PASSWORD_HASH_MAP, token)) return { status: 401, error: '请先登录' };
    if (accountsExist() && !ownToken(token)) return { status: 401, error: '请先登录' };
    if (token && isBanned(token)) return { status: 403, error: 'banned' };
    return null;
}
// 🎙️ 语音搜索:前端录音转成 16k 单声道 WAV(base64)→ Whisper 转文字。一次最多 ~45 秒
const voiceLimiter = rateLimit({ windowMs: 60 * 1000, max: 12, keyGenerator: ipKey, message: { error: '说得太频繁了,歇一会儿再试' } });
app.post('/api/voice/transcribe', voiceLimiter, async (req, res) => {
    if (!VOICE_ENABLED) return res.status(404).json({ error: 'disabled' });
    const bad = aiCaller(req);
    if (bad) return res.status(bad.status).json({ error: bad.error });
    const audio = req.body && req.body.audio;
    // base64 的 WAV 以 "UklGR"(RIFF)开头
    if (typeof audio !== 'string' || audio.length < 2000 || audio.length > 1600000 || audio.slice(0, 5) !== 'UklGR' || !/^[A-Za-z0-9+/]+=*$/.test(audio.slice(-64))) {
        return res.status(400).json({ error: '录音格式不对' });
    }
    try {
        const text = await cfAi.transcribe(audio);
        res.json({ text: text.slice(0, 200) });
    } catch (e) {
        console.warn('[Voice] 转文字失败:', e.message);
        res.status(e.code === 'quota' ? 429 : 502).json({ error: e.code === 'quota' ? '今天的语音识别次数用完了' : '识别服务暂时不可用' });
    }
});

// ✨ AI 找片:描述剧情 / 演员 / 台词 / 画面,或上传截图 → Workers AI 给候选 → TMDB 核实(编造的片名筛掉)→ 前端点了照常搜线路。
//    AI_FIND_DISABLE=1 关;CF_AI_FIND_MODEL 换默认文字主模型(默认 glm-5.3;截图用 deepseek-v4.1-flash;主模型不可用时按顺序换备用)。
//    站长后台选了模型就按后台的(每次请求现取,改了不用重启)
const AI_FIND_ENABLED = cfAi.enabled() && !envFlag('AI_FIND_DISABLE');
// 🎫 全站 TMDB 出网预算(令牌桶):/api/tmdb-proxy 的缓存未命中 + 服务器自己查 TMDB(tmdbGetServer:追剧日历排期 / AI 找片核实)共用一个桶。
//   开放访问后有人换着参数刷代理(每次都是缓存未命中),出网也只到这个速度,不会把 TMDB key 刷到被限流 / 封掉。
//   每秒补 TMDB_RPS 个(默认 30,1~200)、最多攒同样多;拿不到的排短队(最多 3 秒的量),队满 / 等超时 = 拿不到:
//   代理回 429(前端照「这次没拉到」处理,不写缓存),tmdbGetServer 抛错(调用方各自有失败分支)
const TMDB_BUDGET_RATE = Math.max(1, Math.min(200, parseInt(process.env.TMDB_RPS, 10) || 30));
const TMDB_BUDGET_QUEUE = TMDB_BUDGET_RATE * 3;
const _tmdbBudget = { tokens: TMDB_BUDGET_RATE, at: Date.now(), queue: [], timer: null };
function _tmdbBudgetRefill() {
    const b = _tmdbBudget, now = Date.now();
    b.tokens = Math.min(TMDB_BUDGET_RATE, b.tokens + Math.max(0, now - b.at) * TMDB_BUDGET_RATE / 1000);
    b.at = now;
}
function _tmdbBudgetDrain() {
    const b = _tmdbBudget;
    b.timer = null;
    _tmdbBudgetRefill();
    const now = Date.now();
    // 等超时的先放走(拿不到),剩下的按先来后到发名额
    if (b.queue.some(w => w.until <= now)) {
        const keep = [];
        for (const w of b.queue) { if (w.until > now) keep.push(w); else w.resolve(false); }
        b.queue = keep;
    }
    while (b.queue.length && b.tokens >= 1) { b.tokens -= 1; b.queue.shift().resolve(true); }
    // 下一次醒:攒够一个名额时(最多隔 100ms,好按时放走等超时的)
    if (b.queue.length) b.timer = setTimeout(_tmdbBudgetDrain, Math.max(5, Math.min(100, Math.ceil((1 - b.tokens) * 1000 / TMDB_BUDGET_RATE))));
}
// → Promise<boolean>:true = 拿到一个出网名额;maxWaitMs = 最多排队等多久(默认 3 秒)
function tmdbBudgetTake(maxWaitMs) {
    const b = _tmdbBudget;
    _tmdbBudgetRefill();
    if (!b.queue.length && b.tokens >= 1) { b.tokens -= 1; return Promise.resolve(true); }
    if (b.queue.length >= TMDB_BUDGET_QUEUE) return Promise.resolve(false);
    return new Promise((resolve) => {
        b.queue.push({ resolve, until: Date.now() + (maxWaitMs > 0 ? maxWaitMs : 3000) });
        if (!b.timer) _tmdbBudgetDrain();
    });
}
async function tmdbGetServer(p, params) {
    if (!process.env.TMDB_API_KEY) return null;
    // 和 /api/tmdb-proxy 共用出网预算;后台任务不急,可以多排一会儿
    if (!(await tmdbBudgetTake(8000))) throw new Error('TMDB 出网预算用完,稍后再试');
    return tmdbHost.get(p, params, { timeout: 6000, proxyFirst: true });
}
const aiFind = AI_FIND_ENABLED ? require('./lib/ai-find').createAiFind({
    ai: cfAi,
    tmdbGet: process.env.TMDB_API_KEY ? tmdbGetServer : null,
    hints: async (q) => {   // 打的像片名、只是打错了的:片库里读音 / 写法相近的先给(见 lib/title-fix)
        const f = titleFix ? await titleFix.find(q, [], { full: true }) : null;
        return !f || f.quiet || f.how === 'noise' ? [] : [...(f.how === 'twin' && !f.found ? [q] : []), ...f.list.map((x) => x.name)];
    },
    log: (...a) => console.log('[AiFind]', ...a),
    opts: aiModels ? { textModels: () => aiModels.textModels(), imageModels: () => aiModels.imageModels() }
        : /^@cf\/[\w.-]+\/[\w.-]+$/.test(process.env.CF_AI_FIND_MODEL || '')
            ? { textModels: [{ id: process.env.CF_AI_FIND_MODEL, extra: {} }, { id: '@cf/deepseek-ai/deepseek-v4.1-flash-1017', extra: { reasoning_effort: 'none' } }] } : {},
}) : null;
const aiFindLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, keyGenerator: ipKey, message: { error: '问得太频繁了,歇一会儿再试' } });
const AI_IMG_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]{16}/;
app.post('/api/ai/find', aiFindLimiter, async (req, res) => {
    if (!aiFind) return res.status(404).json({ error: 'disabled' });
    const bad = aiCaller(req);
    if (bad) return res.status(bad.status).json({ error: bad.error });
    const q = typeof req.body.q === 'string' ? req.body.q.trim().slice(0, 300) : '';
    const image = req.body.image == null || req.body.image === '' ? '' : req.body.image;
    if (image && (typeof image !== 'string' || image.length > 2000000 || !AI_IMG_RE.test(image) || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.slice(-64)))) {
        return res.status(400).json({ error: '图片格式不对(支持 jpg / png / webp,最大约 1.5MB)' });
    }
    if (!q && !image) return res.status(400).json({ error: '说说想找什么,或者传一张截图' });
    try {
        res.json(await aiFind.find({ q, image }));
    } catch (e) {
        console.warn('[AiFind] 失败:', e.message);
        res.status(e.code === 'quota' ? 429 : 502).json({ error: e.code === 'quota' ? '今天的 AI 次数用完了,明天再来' : e.code === 'timeout' ? 'AI 想太久了,再试一次' : 'AI 暂时不可用,稍后再试' });
    }
});

// 🤖 站长后台「AI 模型」页(见 lib/ai-models):模型目录 + 测评评级 + 手动选模型 + 快速测评。都要 ADMIN_TOKEN
const aiAdminState = (st) => Object.assign({ enabled: cfAi.enabled(), usage: cfAi.usage() },
    st || (aiModels ? aiModels.state() : { catalogAt: 0, catalogErr: cfAi.enabled() ? 'AI 模型管理模块没加载' : '没配 CF_AI_ACCOUNT_ID / CF_AI_TOKEN', models: [] }));
function aiAdminGuard(req, res) {
    res.set('Cache-Control', 'no-store');
    if (!adminAuthed(req)) { res.status(403).json({ error: 'Forbidden' }); return false; }
    if (!aiModels) { res.status(400).json({ error: cfAi.enabled() ? 'AI 模型管理模块没加载' : '没配 Workers AI(CF_AI_ACCOUNT_ID / CF_AI_TOKEN)' }); return false; }
    return true;
}
app.get('/api/admin/ai', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    res.json(aiAdminState());
});
app.post('/api/admin/ai/refresh', async (req, res) => {
    if (!aiAdminGuard(req, res)) return;
    try { await aiModels.refresh(); res.json(aiAdminState()); }
    catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/ai/settings', (req, res) => {
    if (!aiAdminGuard(req, res)) return;
    try { res.json(aiAdminState(aiModels.saveSettings(req.body || {}))); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/admin/ai/bench', (req, res) => {
    if (!aiAdminGuard(req, res)) return;
    try { res.json(aiAdminState(aiModels.queueBench((req.body || {}).names))); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// 📱 短剧竖屏刷(见 lib/shorts-feed):每 30 分钟从各站的短剧分类拉最新的,只收一集一集的(「全集」单文件不收)、每部留一条 m3u8 选集,
//    按片名去重存进 cache.db(没 sqlite 放内存)。首页「短剧」整屏刷读 /api/shorts/feed?offset=&limit=,播放照常走前端的去广告代理 + 线路分级。
//    SHORTS_SITES=站点key,逗号分隔 只用这些站;SHORTS_DISABLE=1 关。
//    只收短剧的站(不进全站搜索 / 线路):放在 shorts-sites.json(与 db.json 同形状 {sites:[{key,name,api}]},gitignore,
//    SHORTS_SITES_FILE 可指定路径);key 撞到 db.json 里已有的站就不要。一分钟看一次文件有没有改。
const SHORTS_ENABLED = !envFlag('SHORTS_DISABLE');
const SHORTS_SITES_FILE = process.env.SHORTS_SITES_FILE || path.join(__dirname, 'shorts-sites.json');
let _shortsExtra = { at: 0, mtime: 0, sites: [] };
function shortsExtraSites() {
    const t = Date.now();
    if (t - _shortsExtra.at < 60e3) return _shortsExtra.sites;
    _shortsExtra.at = t;
    try {
        const st = fs.statSync(SHORTS_SITES_FILE);
        if (st.mtimeMs !== _shortsExtra.mtime) {
            const j = JSON.parse(fs.readFileSync(SHORTS_SITES_FILE, 'utf8').replace(/^﻿/, ''));
            const main = new Set(allSites().map(s => s && s.key));
            _shortsExtra.sites = ((j && j.sites) || []).filter(s => s && s.key && s.api && s.active !== false && !main.has(s.key) && /^https?:\/\//i.test(String(s.api)))
                .map(s => ({ key: String(s.key), name: String(s.name || s.key), api: String(s.api), shortsOnly: true }));
            _shortsExtra.mtime = st.mtimeMs;
            console.log(`[Shorts] 只收短剧的站 ${_shortsExtra.sites.length} 个(${SHORTS_SITES_FILE})`);
        }
    } catch (e) { if (_shortsExtra.mtime) console.warn('[Shorts] shorts-sites.json 读不了:', e.message); _shortsExtra = { at: t, mtime: 0, sites: [] }; }
    return _shortsExtra.sites;
}
const shortsAllSites = () => allSites().filter(s => s && s.active !== false && !(kazumi && kazumi.isKzSite(s))).concat(shortsExtraSites()).filter(s => !(adultBook && adultBook.isAdult(s)));   // 🔞 成人站的「原创短剧」不收,以前收了的也不出
// 片库里的线路 → 补上站名和广告分级档案;站被删了的线路不要
function shortsMapItem(it, byKey) {
    return Object.assign({}, it, {
        srcs: (it.srcs || []).filter(x => byKey.has(x.site_key)).map(x => { const s = byKey.get(x.site_key); return Object.assign({}, x, { site_name: s.name, site_profile: profOf(s) }); })
    });
}
let shortsFeed = null;
if (!process.env.VERCEL && SHORTS_ENABLED) {
    try {
        shortsFeed = require('./lib/shorts-feed').createShortsFeed({
            db: () => REQ_DB_OK() ? cacheManager.db : null,
            sites: shortsAllSites,
            only: process.env.SHORTS_SITES || '',
            tierOf: (() => {   // 同一部的线路按广告分级排(无广告在前);一批里要问几百次,站表 60s 一取
                let at = 0, m = new Map();
                return (key) => {
                    if (Date.now() - at > 60e3) { at = Date.now(); m = new Map(shortsAllSites().map(s => [s.key, (profOf(s) || {}).tier || 'unknown'])); }
                    return m.get(key) || 'unknown';
                };
            })(),
            httpGet: async (url, timeout) => (await axios.get(url, { timeout, responseType: 'text', transformResponse: [(x) => x], maxContentLength: 8 * 1024 * 1024 })).data,
            log: (...a) => console.log('[Shorts]', ...a)
        });
        shortsFeed.start();   // 启动 75s 后第一轮,之后每 30 分钟;片库空着时有人来刷会提前开一轮
    } catch (e) { console.warn('[Shorts] 模块加载失败,短剧竖屏刷已禁用:', e.message); shortsFeed = null; }
}
// 📱 竖屏刷短剧是登录后的功能(站上有账号可登时):没登录的 feed / 带线路的 list(full=1)/ item 回 needLogin,前端出登录提示。
//    「短剧」分类页的卡片(不带线路)照常给,当个门面
function shortsNeedLogin(req, res) {
    if (memberOrOpen(reqToken(req))) return false;
    res.set('Cache-Control', 'no-store');
    res.status(401).json({ enabled: true, needLogin: true, items: [], total: 0, error: '登录后刷短剧' });
    return true;
}
app.get('/api/shorts/feed', (req, res) => {
    if (!shortsFeed) return res.json({ enabled: false, items: [], total: 0 });
    if (shortsNeedLogin(req, res)) return;
    shortsFeed.kick();   // 片库还空着(刚启动)才会真的开一轮
    const r = shortsFeed.feed(req.query.offset, req.query.limit);
    const byKey = new Map(shortsAllSites().map(s => [s.key, s]));
    const items = r.items.map(it => shortsMapItem(it, byKey)).filter(it => it.srcs.length);
    res.set('Cache-Control', r.total ? 'private, max-age=60' : 'no-store');   // 要登录了:不让 CDN 存
    res.json(Object.assign({ enabled: true }, r, { items }));
});
// 🎞️「短剧」分类页:?cat=<题材>&sort=new|hot&q=<片名>&only=eps&offset=&limit=(卡片不带选集串;full=1 带,竖屏刷接着往下刷用)
app.get('/api/shorts/list', (req, res) => {
    if (!shortsFeed) return res.json({ enabled: false, items: [], total: 0 });
    shortsFeed.kick();
    const full = req.query.full === '1';
    if (full && shortsNeedLogin(req, res)) return;
    const r = shortsFeed.list({ cat: req.query.cat, sort: req.query.sort, q: req.query.q, only: req.query.only, offset: req.query.offset, limit: req.query.limit, full });
    let items = r.items;
    if (full) { const byKey = new Map(shortsAllSites().map(s => [s.key, s])); items = items.map(it => shortsMapItem(it, byKey)).filter(it => it.srcs.length); }
    res.set('Cache-Control', r.total ? (full ? 'private' : 'public') + ', max-age=60' : 'no-store');
    res.json(Object.assign({ enabled: true }, r, { items }));
});
app.get('/api/shorts/item', (req, res) => {
    if (!shortsFeed) return res.status(404).json({ error: '短剧没开' });
    if (shortsNeedLogin(req, res)) return;
    const it = shortsFeed.item(req.query.id);
    const out = it && shortsMapItem(it, new Map(shortsAllSites().map(s => [s.key, s])));
    if (!out || !out.srcs.length) return res.status(404).json({ error: '没有这部' });
    res.set('Cache-Control', 'private, max-age=60');
    res.json(out);
});
app.get('/api/shorts/cats', (req, res) => {
    if (!shortsFeed) return res.json({ enabled: false, total: 0, tags: [] });
    res.set('Cache-Control', 'public, max-age=120');
    res.json(Object.assign({ enabled: true }, shortsFeed.cats()));
});

// 搜索一个站:正常站照旧 ?ac=detail&wd=;走索引的站 → 本地查 vod_id → ?ac=detail&ids=(一次最多 20 个)。返回形状同 fetchWithProxyFallback
async function siteSearchFetch(site, kw) {
    if (titleIndex && titleIndex.useFor(site)) {
        let ids = [];
        try { ids = await titleIndex.lookup(site.key, kw, 20); } catch (e) { console.error(`[TitleIndex] ${site.key} 查询失败:`, e.message); }
        if (!ids.length) return { data: { list: [] }, usedProxy: false };
        return fetchWithProxyFallback(`${site.api}?ac=detail&ids=${ids.map(encodeURIComponent).join(',')}`, { timeout: 8000 }, site.key);
    }
    return fetchWithProxyFallback(`${site.api}?ac=detail&wd=${encodeURIComponent(kw)}`, { timeout: 8000 }, site.key);
}

// 站点表读不出来(db.json 正在改 / 写坏了)时 allSites() 会抛:async 路由里抛出去 = 没人接的 rejection,Node 直接退出整个进程。
//   搜索 / 详情路由改用它,读不出来回 503
function sitesSafe() {
    try { return allSites(); } catch (e) { console.error('[Sites] 站点表读取失败:', e.message); return null; }
}

// 🔎 一个站搜一个词;带逗号的片名,有的站把逗号当「或者」→ 回来一整批都不相干的话,换成最长的一段再搜一次
async function siteSearchSmart(site, kw, K, onMiss) {
    const r = await siteSearchCached(site, kw, onMiss);
    const frag = relevance && r.list.length >= 10 ? relevance.fragment(kw) : '';
    if (!frag || relevance.levels(r.list, K).some((l) => l >= 2)) return r;
    try { const r2 = await siteSearchCached(site, frag); return { ...r, list: r.list.concat(r2.list) }; } catch (e) { return r; }
}

// 🔞 搜索结果里的成人内容过滤(见 lib/adult-filter):成人站整站不搜、福利 / 里番这类分类不发,伦理片要别的站放在普通分类里才发。
//    「过滤成人内容」关掉时前端带 ?nsfw=1;ADULT_FILTER_DISABLE=1 整个不用
let adultFilter = null, adultBook = null;
if (!envFlag('ADULT_FILTER_DISABLE')) {
    try {
        adultFilter = require('./lib/adult-filter');
        adultBook = adultFilter.createSiteBook({
            get: async (site) => (kazumi && kazumi.isKzSite(site)) ? null : (await fetchWithProxyFallback(`${site.api}?ac=list`, { timeout: 8000, bg: true }, site.key)).data,
            log: (...a) => console.log('[Adult]', ...a),
        });
        // 启动 20 秒后先把各站看一遍:头一次搜不用等;刷短剧(75 秒)、追剧日历(2 分钟)开始收之前也知道哪些是成人站
        if (!process.env.VERCEL) setTimeout(() => { for (const s of sitesSafe() || []) adultBook.ready(s); }, 20e3).unref();
    } catch (e) { console.warn('[Adult] 模块加载失败,搜索结果不过滤成人内容:', e.message); adultFilter = null; adultBook = null; }
}
// 🚫 按版权方要求下架的片子(名单和说明见 lib/takedown):搜索、详情、/?play= 都不给。不包 try:名单写坏了要当场报错,不能悄悄放行
const takedown = require('./lib/takedown');
let scoresLib = null;
if (!envFlag('SCORES_DISABLE')) { try { scoresLib = require('./lib/scores'); } catch (e) { console.warn('[Scores] 模块加载失败,没有豆瓣评分:', e.message); } }
// 🔎 搜索关键词归一化。回源词 searchKwUpstream 只做肯定无害的:去首尾空白、内部连续空白并成一个、最多 40 个字
//    (资源站是 LIKE '%wd%' 子串匹配,截短只会多搜到、不会漏);全角→半角、大小写【不改】—— 全角「：」改成半角就搜不到片名里带全角冒号的片。
//    缓存键 searchKwKey 在回源词上再做 NFKC(全角→半角等)+ ASCII 字母转小写:同一个词换个写法共用一条缓存
const SEARCH_KW_MAX = 40;
function searchKwUpstream(kw) {
    const s = String(kw == null ? '' : kw).replace(/\s+/g, ' ').trim();
    const cp = Array.from(s);   // 按码点截,不切坏代理对
    return cp.length > SEARCH_KW_MAX ? cp.slice(0, SEARCH_KW_MAX).join('').trim() : s;
}
function searchKwKey(kw) {
    let s = searchKwUpstream(kw);
    try { s = s.normalize('NFKC'); } catch (e) { }
    return s.replace(/\s+/g, ' ').trim().replace(/[A-Z]+/g, (m) => m.toLowerCase());
}
// 搜索缓存里存完整字段(流式要的那一套);GET JSON 原样带出,POST 只挑简要字段
function searchItemOf(item) {
    const x = relevance ? relevance.extra(item) : null;   // 别名 / 演员 / 导演 / 拼音:只在服务器上判断相关度用,发出去前去掉(relevance.strip)
    return {
        vod_id: item.vod_id,
        vod_name: item.vod_name,
        vod_pic: item.vod_pic,
        vod_remarks: item.vod_remarks,
        vod_year: item.vod_year,
        type_name: item.type_name,
        vod_content: item.vod_content,
        vod_play_from: item.vod_play_from,
        vod_play_url: item.vod_play_url,
        ...(x && Object.keys(x).length ? { _x: x } : {})
    };
}
const SEARCH_OK_TTL = 3 * 3600, SEARCH_EMPTY_TTL = 30 * 60;      // 秒:有结果的存 3 小时,空结果 30 分钟
const SEARCH_SOFT_MS = 3600e3, SEARCH_SOFT_RETRY_MS = 5 * 60e3;  // 有结果的缓存过了 1 小时:先照发旧的、后台换新(同一个词失败后 5 分钟内不再试)
const searchInflight = new Map();   // 站 + 回源词 → Promise<{ list, usedProxy }>
const searchSoftAt = new Map();     // 站 + 回源词 → 上次后台换新的时间
// 回源一次并写缓存:同一个站同一个回源词同时只回源一次,后来的等同一个结果。失败照旧抛错、不缓存
function siteSearchUpstream(site, q, ck) {
    const fk = site.key + '|' + q;
    let p = searchInflight.get(fk);
    if (p) return { p, mine: false };
    p = siteSearchFetch(site, q).then(({ data, usedProxy }) => {
        const sc = scoresLib && data.list ? scoresLib.itemScores(data.list, site.api) : null;   // 资源站自带的豆瓣分(见 lib/scores)
        const list = data.list ? data.list.map((it, i) => Object.assign(searchItemOf(it), sc ? sc[i] : null)) : [];
        if (list.length) cacheManager.set('search', ck, { list, q: [q], at: Date.now() }, SEARCH_OK_TTL);
        else {
            // 空结果:缓存里记下「哪些写法搜过是空的」(q 列表);别的写法刚刚搜到了结果 → 留着它的,不拿空的盖掉
            const cur = cacheManager.get('search', ck);
            const curOk = !!(cur && Array.isArray(cur.list) && cur.list.length);
            if (!(curOk && !(Array.isArray(cur.q) && cur.q.includes(q)))) {
                const qs = (!curOk && cur && Array.isArray(cur.q)) ? cur.q.filter((x) => x !== q).slice(-7) : [];
                qs.push(q);
                cacheManager.set('search', ck, { list, q: qs, at: Date.now() }, SEARCH_EMPTY_TTL);
            }
        }
        return { list, usedProxy };
    }).finally(() => searchInflight.delete(fk));
    searchInflight.set(fk, p);
    return { p, mine: true };
}
// 一个站 × 一个关键词的搜索:GET 流式 / GET JSON / POST 三条路共用这一份缓存和同一次回源(爬虫 / 匿名流量同时打同一部剧时不再 N 倍回源)。
//   缓存键 = 站 + searchKwKey;换了写法(大小写 / 全半角)的请求直接用别人【有结果】的缓存,别人是空的就按自己的写法再搜一次
//   (全角「：」和半角「:」在资源站是两回事,不能让一个写法的空结果把另一个写法挡 30 分钟)。
//   返回 { list, cached, usedProxy };onMiss:这次请求真要回源时先调一下(调用方打日志用)
async function siteSearchCached(site, kw, onMiss) {
    const q = searchKwUpstream(kw);
    if (!q) return { list: [], cached: false, usedProxy: false };   // 只剩空白:不回源
    const ck = `${site.key}_${searchKwKey(q)}`;
    const hit = cacheManager.get('search', ck);
    if (hit && Array.isArray(hit.list) && (hit.list.length || !Array.isArray(hit.q) || hit.q.includes(q))) {
        const now = Date.now();
        if (hit.list.length && hit.at && now - hit.at > SEARCH_SOFT_MS) {
            const rq = (Array.isArray(hit.q) && typeof hit.q[0] === 'string' && hit.q[0]) || q;   // 用当初搜到这批结果的写法换新
            const fk = site.key + '|' + rq;
            if (!(now - (searchSoftAt.get(fk) || 0) < SEARCH_SOFT_RETRY_MS)) {
                if (searchSoftAt.size >= 5000) searchSoftAt.clear();
                searchSoftAt.set(fk, now);
                siteSearchUpstream(site, rq, ck).p.catch(() => { });   // 后台换新:失败就继续用旧的,到 3 小时自然过期
            }
        }
        return { list: hit.list, cached: true, usedProxy: false };
    }
    const r = siteSearchUpstream(site, q, ck);
    if (r.mine && onMiss) onMiss();
    const out = await r.p;
    return { list: out.list, cached: false, usedProxy: out.usedProxy };
}
// 🌐 英文关键词 → TMDB 中文名(每次 2~3 个 TMDB 请求):按归一化关键词记 6 小时(没查到 / 出错 10 分钟),同一个词同时只查一次
const zhTitleCache = new Map(), zhTitleInflight = new Map();
function chineseTitlesCached(keyword) {
    const k = searchKwKey(keyword);
    if (!k) return Promise.resolve([]);
    const hit = zhTitleCache.get(k);
    if (hit && hit.exp > Date.now()) return Promise.resolve(hit.titles);
    let p = zhTitleInflight.get(k);
    if (!p) {
        p = fetchChineseTitleFromTMDB(keyword).catch(() => []).then((titles) => {
            const t = Array.isArray(titles) ? titles : [];
            zhTitleCache.delete(k);
            if (zhTitleCache.size >= 2000) zhTitleCache.delete(zhTitleCache.keys().next().value);
            zhTitleCache.set(k, { titles: t, exp: Date.now() + (t.length ? 6 * 3600e3 : 10 * 60e3) });
            return t;
        }).finally(() => zhTitleInflight.delete(k));
        zhTitleInflight.set(k, p);
    }
    return p;
}

// 对分享预览 API 应用更严格的限流
app.use('/api/preview', previewLimiter);

// ========== 静态资源配置 ==========

// 静态资源 30天缓存 (libs 目录 - CSS/JS) - 这些文件不会变化
app.use('/libs', express.static('public/libs', {
    maxAge: '30d',
    immutable: true,
    etag: true,
    lastModified: true
}));

// 图片缓存目录 - 30天缓存
app.use('/cache', express.static('public/cache', {
    maxAge: '30d',
    immutable: true,
    etag: true
}));

// ========== 自动识别站点 URL ==========

/**
 * 从请求自动识别当前站点的 URL
 * 优先级：SITE_URL 环境变量 > 请求头自动检测
 * @param {object} req - Express 请求对象
 * @returns {string} - 站点 URL，如 https://mysite.com（不带尾部斜杠）
 */
function getSiteUrl(req) {
    // 1. 优先使用环境变量（用户显式配置的优先级最高）
    if (process.env.SITE_URL) {
        return process.env.SITE_URL.replace(/\/$/, '');
    }
    // 2. 从请求头自动检测
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers['x-forwarded-host'] || req.get('host');
    if (host) {
        return `${protocol}://${host}`;
    }
    // 3. 兜底默认值
    return 'https://ednovas.video';
}

// robots.txt 原文(避免每次请求都读磁盘);首页的整页缓存见下面 _spaCache
let robotsTxtTemplate = null;

const DEFAULT_SITE_URL = 'https://ednovas.video';
// 🔎 SEO 模块(lib/seo,文件后面「SEO」一节创建):首页 / 分享卡片的 canonical 问它这部剧有没有落地页,页底的可抓取链接也从它来。没装 / 加载失败 = null
let seo = null;
// 🔔 IndexNow(lib/seo-indexnow,在「SEO」一节创建):落地页新出 / 变了告诉必应等;/<key>.txt 密钥文件也问它。没装 / 加载失败 = null
let indexNow = null;
// ?play=剧名 的 canonical:lib/seo 缓存里有这部剧的落地页就给它(只查缓存、不现查),落在 siteUrl 这个站点上;没有 / 模块没开 = null
function _seoPlayCanonical(name, siteUrl) {
    if (!seo || !name) return null;
    try {
        const u = seo.canonicalForPlaySync(name, siteUrl);
        return typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null;
    } catch (e) { return null; }
}
// 同上,但冷缓存时多等一轮事件循环:lib/seo 没查过的剧这次先回 null、把查库(两次带索引的小查询)排到下一轮(setImmediate)——
//   排在它后面再问一次,搜索引擎第一次抓 /?play= 就能拿到落地页 canonical(而不是先被当成没有落地页、打上 noindex)。→ Promise
function _seoPlayCanonicalWait(name, siteUrl) {
    const u = _seoPlayCanonical(name, siteUrl);
    if (u || !seo || !name) return Promise.resolve(u);
    return new Promise((resolve) => setImmediate(() => resolve(_seoPlayCanonical(name, siteUrl))));
}

// 🔗 社交平台 / 聊天软件抓链接预览卡片的 UA(FB/Twitter/Telegram/WhatsApp/Slack/Discord/LinkedIn/LINE/Pinterest/Embedly/Skype/VK/Reddit),
//    外加微信 / QQ / 微博的内置浏览器(真人也会先落到卡片页,再跳回 SPA)。
//    ⚠️ 不认搜索引擎(Googlebot/Bingbot/百度/搜狗/360/神马/头条/Yandex/DuckDuckGo/Applebot…),也不再拿 bot/crawl/spider 泛匹配:
//    搜索引擎必须拿到和真人一模一样的页面(给它另一份 = cloaking),它们该收录的是 lib/seo 的落地页(/movie/:id、/tv/:id …)
function isSocialCrawler(req) {
    const ua = String(req.headers['user-agent'] || '');
    return /facebookexternalhit|twitterbot|telegram|whatsapp|slackbot|discordbot|linkedinbot|line-poker|pinterest|embedly|skypeuripreview|vkshare|redditbot|micromessenger|qqbrowser|qq\/|weibo/i.test(ua);
}

// 🔗 分享深链富预览页：按剧名输出 OG/Twitter 卡片，再 JS 跳转回 SPA。
//    只给社交爬虫返回此页；真实用户照常拿 SPA（SPA 自己解析 ?play= 打开剧）。
const sharePosterCache = new Map();   // 片名 → { url(''=没找到), at }
async function renderSharePage(req, res, rawName) {
    const name = String(rawName || '').slice(0, 100);
    const siteUrl = getSiteUrl(req);
    let poster = `${siteUrl}/icon.png`;
    // 尽力用 TMDB 搜一张海报作为卡片大图（失败/超时则用站点图标，不阻塞）。
    //   同一个片名 6 小时内只问一次 TMDB(以前每次都问:伪装成微信 UA 换着片名刷 /?play= 就能把全站共用的 TMDB 配额打满)
    const cachedPoster = name ? sharePosterCache.get(name) : null;
    if (cachedPoster && Date.now() - cachedPoster.at < 6 * 3600 * 1000) poster = cachedPoster.url || poster;
    else try {
        if (process.env.TMDB_API_KEY && name) {
            const d = await tmdbHost.get('/search/multi', { language: 'zh-CN', query: name }, { timeout: 2500, proxyFirst: SERVER_IN_CHINA });
            const hit = (d.results || []).find(x => x.poster_path || x.backdrop_path);
            if (hit) poster = `https://image.tmdb.org/t/p/w500${hit.poster_path || hit.backdrop_path}`;
            if (sharePosterCache.size >= 2000) sharePosterCache.delete(sharePosterCache.keys().next().value);
            sharePosterCache.set(name, { url: hit ? poster : '', at: Date.now() });   // 没找到也记(站点图标),同样 6 小时
        }
    } catch (e) { /* 忽略，用站点图标(超时 / 出错不记,下次再试) */ }

    const eName = escapeHtml(name);
    const ePoster = escapeHtml(poster);
    // 简介里不写「免费」(标题 / meta description 一律不写「免费」「无广告」)
    const desc = escapeHtml(`在 E视界 在线观看《${name}》，多线路高清播放。`);
    const playUrl = `${siteUrl}/?play=${encodeURIComponent(name)}`;
    // canonical:这部剧有落地页(lib/seo 里有)就指过去,没有就是规范域名上的 /?play=剧名 + noindex(和 SPA 那边一样);og:url 仍是分享出去的播放链接
    const landing = await _seoPlayCanonicalWait(name, siteUrl);
    const canonUrl = landing || playUrl;
    // 📊 分享码 s 要跟着跳回 SPA:微信/QQ 内置浏览器的真人也会先落到这一页(isSocialCrawler 把它们算进来了),丢了就记不到"带来登录"
    const shareCode = /^[A-Za-z0-9]{6,16}$/.test(String(req.query.s || '')) ? String(req.query.s) : '';
    // 第几集 / 第几秒 / 同名的哪一部也要带上:在微信里点开「第 5 集」的链接、登录后刷新,都还是那一集那一秒
    const where = ['ep', 't', 'w'].map(k => typeof req.query[k] === 'string' && req.query[k] ? `&${k}=${encodeURIComponent(req.query[k].slice(0, 100))}` : '').join('');
    const spaUrl = `/?play=${encodeURIComponent(name)}${where}&_spa=1${shareCode ? '&s=' + shareCode : ''}`;
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${eName} - 在线观看 | E视界</title>
<meta name="description" content="${desc}">
<link rel="canonical" href="${escapeHtml(canonUrl)}">${landing ? '' : '\n<meta name="robots" content="noindex, follow">'}
<meta property="og:type" content="video.other">
<meta property="og:title" content="${eName} - 在线观看">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${ePoster}">
<meta property="og:url" content="${escapeHtml(playUrl)}">
<meta property="og:site_name" content="E视界">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${eName} - 在线观看">
<meta name="twitter:description" content="${desc}">
<meta name="twitter:image" content="${ePoster}">
<meta http-equiv="refresh" content="0;url=${escapeHtml(spaUrl)}">
<script>location.replace(${JSON.stringify(spaUrl)});</script>
</head>
<body style="background:#141414;color:#fff;font-family:-apple-system,sans-serif;text-align:center;padding:40px;">
<h1>${eName}</h1>
<p>正在进入播放页…若未自动跳转，请 <a href="${escapeHtml(spaUrl)}" style="color:#e50914;">点此进入</a></p>
</body>
</html>`;
    res.set('Cache-Control', 'public, max-age=600');
    res.type('html').send(html);
}

// 📄 首页(SPA)整页缓存:index.html 原文 → 换站点地址 → 插站长验证 meta + WebSite 结构化数据 / 页底 SEO 链接 → 记在内存里,
//    再在后台压一份 br(最高档)和 gzip,之后直接发压好的(省掉每次请求现压 2MB,也比现压的小 ~25%),带 ETag。
//    改了 index.html 不用重启:每次请求 stat 一下,修改时间 / 大小变了就整份重做。
//    按 站点地址 × 哪一种 分份:真首页(没带 ?play= / ?list= / ?search= 这些状态参数)页底放 seo.homeHtml(一个真 <h1> + 四个分类最近更新的片子链接),
//    别的(打开某部剧 / 片单 / 搜索…)放 seo.footerHtml(列表页 + 今天更新的几部)。最多记 SPA_HOSTS_MAX 份
//    (没设 SITE_URL 时地址取自 Host 头,请求方可以乱填,不能无限记);同一时间只压一份。
//    ?play= 的 canonical 每部剧不一样 → 不进缓存:拿缓存的整页换掉 canonical(没有落地页再加 noindex),再交给 compression 现压(和以前一样)
//    📦 瘦身:index.html 一变,后台(异步)把打了 data-dg-ext 标记的大段 CSS / JS 抽成 /assets/<名字>.<指纹>.css|js(lib/spa-assets,
//    去空白 + 预压 br / gzip,全在内存里),做好了才换掉 _spaCache.tpl(页面从 ~2.3MB 降到 ~250KB);没做好之前照发整段内联的新页面。
//    外部文件一年 immutable;上一版的文件多留一份(改版那一刻已经拿到旧页面的浏览器还取得到),别的指纹一律 404 + no-store
const _spaZlib = require('zlib');
let spaAssets = null;
try { spaAssets = require('./lib/spa-assets'); } catch (e) { spaAssets = null; console.warn('[SPA] lib/spa-assets 没加载上,首页照旧整段内联:', e.message); }
const SPA_FILE = path.join(__dirname, 'public/index.html');
const SPA_HOSTS_MAX = 8;
const SPA_FOOT_TTL = 60 * 1000;   // 页底链接 / 首页片单(lib/seo 按自己的资料刷新,~10 分钟一换)隔这么久问一次,变了才重做整页
const SPA_CANON = '<link rel="canonical" href="';
const SPA_ROBOTS = '<meta name="robots" content="index, follow">';
// 首页的「状态」参数:带了这些就是 SPA 的某个状态(打开某部剧 / 片单 / 直播 / 搜索 / 扫码登录 / 求片),页底用 footerHtml;
//   别的参数(?s= 分享码、?tv=0、utm_ / gclid 这类跟踪参数)不算,还是首页(canonical 本来就是首页)
const SPA_STATE_RE = /^(play|ep|t|w|list|live|search|tvlogin|requests)$/;
// raw = index.html 原文;tpl = 拿来拼页面的模板(抽好以后是换成外部文件的那份);gen 每读到一份新原文加一;
// ext = 正在抽的那次(Promise);again = 抽的时候文件又变了,抽完再来一次;assets / oldAssets = 这一版 / 上一版的外部文件(文件名 → 内容)
const _spaCache = { mtime: -1, size: -1, tpl: null, hosts: new Map(), busy: false, raw: null, gen: 0, ext: null, again: false, assets: new Map(), oldAssets: new Map() };
// 把 s 里第一处 mark 换成 val;val 为空就原样不动(不用 String.replace:val 里的 $& / $' 会被当成替换模式)
function _spaSwap(s, mark, val) {
    const i = val ? s.indexOf(mark) : -1;
    return i < 0 ? s : s.slice(0, i) + val + s.slice(i + mark.length);
}
// 🔎 站长验证码的生效值:后台「开放 / SEO」页填了(site_settings 的 verify_google / verify_bing / verify_baidu)用后台的,
//    没填用环境变量 GOOGLE_ / BING_ / BAIDU_SITE_VERIFICATION;fromEnv.x = 这个值来自环境变量。后台改了会作废首页整页缓存(见站长后台一节)
const SEO_VERIFY_ENV = { google: 'GOOGLE_SITE_VERIFICATION', bing: 'BING_SITE_VERIFICATION', baidu: 'BAIDU_SITE_VERIFICATION' };
function seoVerifyCodes() {
    const out = { google: '', bing: '', baidu: '', fromEnv: { google: false, bing: false, baidu: false } };
    for (const k of Object.keys(SEO_VERIFY_ENV)) {
        let s = '';
        try { s = siteSettings ? String(siteSettings.get('verify_' + k) || '').trim() : ''; } catch (e) { s = ''; }
        const env = String(process.env[SEO_VERIFY_ENV[k]] || '').trim();
        out[k] = s || env;
        out.fromEnv[k] = !s && !!env;
    }
    return out;
}
// 站长验证 meta(Google Search Console / 必应 / 百度站长平台):codes = { google, bing, baidu }(seoVerifyCodes() 的生效值),
//    不传 = 只看环境变量。逗号分隔可填多个,一律转义
function _spaVerifyMeta(codes) {
    const c = codes || { google: process.env.GOOGLE_SITE_VERIFICATION, bing: process.env.BING_SITE_VERIFICATION, baidu: process.env.BAIDU_SITE_VERIFICATION };
    const out = [];
    const add = (name, v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 5)
        .forEach(x => out.push(`<meta name="${name}" content="${escapeHtml(x.slice(0, 200))}">`));
    add('google-site-verification', c.google);
    add('msvalidate.01', c.bing);
    add('baidu-site-verification', c.baidu);
    return out.join('\n    ');
}
function _spaFoot(siteUrl) {
    if (!seo) return '';
    try { const h = seo.footerHtml(siteUrl); return typeof h === 'string' ? h : ''; } catch (e) { return ''; }
}
// 真首页的页底:seo.homeHtml(真 <h1> + 四个分类最近更新的片子链接 + 今日更新 / 分类入口);lib/seo 没有这个函数 / 回 '' / 出错 → 退回 footerHtml
function _spaHome(siteUrl) {
    if (!seo) return '';
    if (typeof seo.homeHtml === 'function') {
        try { const h = seo.homeHtml(siteUrl); if (typeof h === 'string' && h) return h; } catch (e) { /* 退回页底链接 */ }
    }
    return _spaFoot(siteUrl);
}
// 首页没带状态参数(见 SPA_STATE_RE)= 真首页
function _spaIsHome(query) {
    return !Object.keys(query || {}).some((k) => SPA_STATE_RE.test(k));
}
// 🔎 WebSite + Organization 结构化数据(Google 按 WebSite 定搜索结果里显示的站名「E视界」;SearchAction 指向 SPA 自己会处理的 /?search=关键词)。
//    siteUrl 在首页路由里已经滤掉了带引号 / 尖括号的;JSON 里的 < 还是一律写成 JSON 的 Unicode 转义(反斜杠 + u003c;反斜杠用 fromCharCode 拼,免得编辑器把转义吃掉),拼进 <script> 收不了尾
function _spaJsonLd(siteUrl) {
    const s = String(siteUrl || '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s"'<>`]+$/i.test(s)) return '';
    let host = '';
    try { host = new URL(s).hostname.toLowerCase(); } catch (e) { return ''; }
    const site = {
        '@type': 'WebSite', '@id': s + '/#website', name: 'E视界', url: s + '/', inLanguage: 'zh-CN', publisher: { '@id': s + '/#organization' },
        potentialAction: { '@type': 'SearchAction', target: { '@type': 'EntryPoint', urlTemplate: s + '/?search={search_term_string}' }, 'query-input': 'required name=search_term_string' }
    };
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && !/^[\d.]+$/.test(host)) site.alternateName = [host];
    const org = { '@type': 'Organization', '@id': s + '/#organization', name: 'E视界', url: s + '/', logo: { '@type': 'ImageObject', url: s + '/icon.png' } };
    const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': [site, org] });
    return '<script type="application/ld+json">' + json.split('<').join(String.fromCharCode(92) + 'u003c') + '</script>';
}
// ?play= 没有落地页:这一页只是 SPA 的一个状态(内容是空壳 + 首页的标题简介),不进索引,链接照跟
function _spaNoindex(html) {
    const noindex = '<meta name="robots" content="noindex, follow">';
    const i = html.indexOf(SPA_ROBOTS);
    if (i >= 0) return html.slice(0, i) + noindex + html.slice(i + SPA_ROBOTS.length);
    const c = html.indexOf(SPA_CANON);
    return c < 0 ? html : html.slice(0, c) + noindex + '\n    ' + html.slice(c);
}
// codes = 站长验证码生效值(seoVerifyCodes());不传 = 只看环境变量
function _spaBuild(tpl, siteUrl, foot, codes) {
    // 替换所有 hardcoded 的默认 URL(当前就是默认地址就不用换)
    let html = siteUrl === DEFAULT_SITE_URL ? tpl : tpl.split(DEFAULT_SITE_URL).join(siteUrl);
    html = _spaSwap(html, '<!--DG_SEO_VERIFY-->', [_spaVerifyMeta(codes), _spaJsonLd(siteUrl)].filter(Boolean).join('\n    '));
    html = _spaSwap(html, '<!--DG_SEO_FOOT-->', foot);
    return html;
}
// stat 一下 index.html,变了就重读(先用整段内联的新原文),再在后台抽外部文件
function _spaLoad() {
    const st = fs.statSync(SPA_FILE);
    if (_spaCache.tpl === null || st.mtimeMs !== _spaCache.mtime || st.size !== _spaCache.size) {
        const buf = fs.readFileSync(SPA_FILE);
        _spaCache.tpl = _spaCache.raw = buf.toString('utf-8');
        // 读的时候文件正在被覆盖(部署中)→ 长度对不上:这次照用,下次请求再读(读全了才抽)
        _spaCache.mtime = buf.length === st.size ? st.mtimeMs : -1;
        _spaCache.size = st.size;
        _spaCache.hosts.clear();
        _spaCache.gen++;
        if (_spaCache.mtime !== -1) _spaExtract();
    }
}
// 后台抽外部文件(同一时间只抽一份;抽的时候文件又变了 → 这份作废,抽完按最新的原文再抽一次)
function _spaExtract() {
    if (!spaAssets) return;
    if (_spaCache.ext) { _spaCache.again = true; return; }
    const gen = _spaCache.gen, t0 = Date.now();
    _spaCache.ext = spaAssets.extract(_spaCache.raw, { avoid: [DEFAULT_SITE_URL, '<!--DG_SEO_'] }).then((r) => {
        if (gen !== _spaCache.gen || !r) return;   // 文件又变了 / 没有打标记的块:照旧整段内联
        _spaCache.oldAssets = _spaCache.assets;
        _spaCache.assets = new Map(r.assets.map((a) => [a.file, a]));
        _spaCache.tpl = r.tpl;
        _spaCache.raw = null;   // 原文 2MB 多,用不着了(文件再变会重读)
        _spaCache.hosts.clear();
        const sum = (k) => r.assets.reduce((n, a) => n + a[k].length, 0);
        console.log(`[SPA] 首页外部文件 ${r.assets.length} 个(${spaAssets.hasMinifier() ? '已去空白' : '没装 esbuild,未压缩'}):${Math.round(sum('buf') / 1024)}KB,br ${Math.round(sum('br') / 1024)}KB,页面 ${Math.round(Buffer.byteLength(r.tpl) / 1024)}KB,用时 ${Date.now() - t0}ms`);
    }).catch((e) => {
        console.warn('[SPA] 抽首页外部文件失败,照旧整段内联:', e && e.message);
    }).finally(() => {
        _spaCache.ext = null;
        if (_spaCache.again) { _spaCache.again = false; _spaExtract(); }
    });
}
// 外部文件:这一版 / 上一版里有就给
function _spaAsset(file) {
    return _spaCache.assets.get(file) || _spaCache.oldAssets.get(file) || null;
}
// home = 真首页(页底用 homeHtml);两种各记一份
function _spaEntry(siteUrl, home) {
    _spaLoad();
    const now = Date.now();
    const key = (home ? 'H ' : 'A ') + siteUrl, footOf = home ? _spaHome : _spaFoot;
    let e = _spaCache.hosts.get(key), foot = null;
    if (e && now - e.footAt > SPA_FOOT_TTL) {
        foot = footOf(siteUrl);
        if (foot === e.foot) e.footAt = now; else e = null;
    }
    if (!e) {
        if (foot === null) foot = footOf(siteUrl);
        const html = _spaBuild(_spaCache.tpl, siteUrl, foot, seoVerifyCodes());
        e = { html, foot, footAt: now, tag: crypto.createHash('sha1').update(html).digest('hex').slice(0, 20), gz: null, br: null, hits: 0, tried: false };
    }
    // 按最近用到排(Map 的顺序 = 插入顺序):删了再放到最后,超出的从最久没用的删
    _spaCache.hosts.delete(key);
    _spaCache.hosts.set(key, e);
    while (_spaCache.hosts.size > SPA_HOSTS_MAX) _spaCache.hosts.delete(_spaCache.hosts.keys().next().value);
    return e;
}
// 后台压 br + gzip(zlib 异步接口在线程池里跑,不卡主线程;br 最高档压 2MB 约 2 秒)。同一份第二次被请求才压,同一时间只压一份
function _spaWarm(e) {
    e.hits++;
    if (e.tried || _spaCache.busy || e.hits < 2) return;
    e.tried = _spaCache.busy = true;
    const buf = Buffer.from(e.html, 'utf8');
    _spaZlib.gzip(buf, { level: 9 }, (err, gz) => {
        if (!err) e.gz = gz;
        const C = _spaZlib.constants;
        _spaZlib.brotliCompress(buf, { params: { [C.BROTLI_PARAM_QUALITY]: 11, [C.BROTLI_PARAM_MODE]: C.BROTLI_MODE_TEXT, [C.BROTLI_PARAM_SIZE_HINT]: buf.length } }, (err2, br) => {
            if (!err2) e.br = br;
            _spaCache.busy = false;
        });
    });
}
// 请求头 Accept-Encoding 里有没有 enc(q=0 算不要)
function _spaAccepts(req, enc) {
    return String(req.headers['accept-encoding'] || '').toLowerCase().split(',').some(part => {
        const bits = part.split(';').map(x => x.trim());
        if (bits[0] !== enc) return false;
        const q = bits.find(x => x.startsWith('q='));
        return !q || Number(q.slice(2)) > 0;
    });
}
function _spaSend(req, res, e) {
    _spaWarm(e);
    res.type('html');
    const enc = e.br && _spaAccepts(req, 'br') ? 'br' : e.gz && _spaAccepts(req, 'gzip') ? 'gzip' : '';
    if (!enc) return res.send(e.html);   // 还没压好 / 客户端不收:原样交给 compression 现压(和以前一样)
    res.vary('Accept-Encoding');
    res.set('Content-Encoding', enc);   // compression 看到已经有 Content-Encoding 就不再压
    res.set('ETag', `"${e.tag}-${enc === 'br' ? 'br' : 'gz'}"`);   // express 遇到 If-None-Match 对上会回 304
    return res.send(enc === 'br' ? e.br : e.gz);
}
// ?play= 的剧名(数组取第一个,对象 / 空 = 没有)
function _spaPlayName(v) {
    if (Array.isArray(v)) v = v[0];
    return typeof v === 'string' ? v.trim().slice(0, 100) : '';
}
// 把整页里 <link rel="canonical" href="…"> 的地址换成 url(转义后)
function _spaWithCanonical(html, url) {
    const i = html.indexOf(SPA_CANON);
    if (i < 0) return html;
    const a = i + SPA_CANON.length, b = html.indexOf('"', a);
    return b < 0 ? html : html.slice(0, a) + escapeHtml(url) + html.slice(b);
}

// ⚠️ 关键：动态注入站点 URL 到 index.html
// 自动将 meta 标签中的 ednovas.video 替换为当前访问的网站地址
app.get(['/', '/index.html'], async (req, res) => {
    // 🚫 下架的片子:播放页(/?play=片名)回 410,来的是人、搜索引擎还是抓分享卡片的都一样
    if (takedown.play(req.query.play)) return takedown.sendGone(res);
    // 🔁 /index.html → 301 到 /(参数原样带上;同一份页面只留一个网址)。脚本 / Service Worker 预缓存取的(Sec-Fetch-Dest: empty)照旧回页面:
    //    SW 预缓存了 ./index.html、PWA 的 start_url 也是它 —— 存成跳转过的响应,断网时拿它回导航请求浏览器会报错(redirected response)
    if (req.path === '/index.html') {
        res.vary('Sec-Fetch-Dest');
        if (String(req.headers['sec-fetch-dest'] || '').toLowerCase() !== 'empty') {
            res.set('Cache-Control', 'no-cache');
            const qi = req.originalUrl.indexOf('?');
            return res.redirect(301, '/' + (qi >= 0 ? req.originalUrl.slice(qi) : ''));
        }
    }
    // 下面按 UA 分岔(分享卡片页 / 老内核跳电视版),共享缓存要按 UA 分开存
    res.vary('User-Agent');
    // 📊 分享回流:?s=<分享码> → 记一次打开(真人)/预览(平台抓卡片)。放在分支之前 = 爬虫页与 SPA 两条路都覆盖;
    //    同步的几次索引小查询,异常在模块里吞掉,这里再包一层,绝不影响页面返回。
    //    打开/预览由模块按 UA 自己判:isSocialCrawler 连微信/QQ/微博的真人浏览器都算(为了出卡片页),不能拿来区分。
    if (req.query.s && userStats) { try { userStats.recordShareOpen(req); } catch (e) { } }
    // 🔗 分享深链：社交平台抓卡片的爬虫(和微信/QQ/微博内置浏览器)请求 /?play=剧名 时返回富预览卡片；搜索引擎、真人(或带 _spa)照常拿 SPA
    if (req.query.play && !req.query._spa && isSocialCrawler(req)) {
        try { return await renderSharePage(req, res, req.query.play); }
        catch (e) { console.error('[SharePage] error:', e.message); /* 失败则继续返回 SPA */ }
    }
    // 📺 老安卓内核(Chrome < 80,电视盒子自带的 WebView 多半是)读不懂网页版的脚本,直接去电视版,省下 2MB 的首页下载。
    //    手机扫电视登录码打开的 ?tvlogin= 是手机那一侧,不跳;页面里的启动检测还会再判一次(Vercel 没有这个服务器跳转)
    if (!req.query.tvlogin && req.query.tv !== '0') {
        const ua = String(req.headers['user-agent'] || '');
        const cv = /Android/i.test(ua) && /Chrome\/(\d+)/.exec(ua);
        if (cv && +cv[1] < 80) {
            const qi = req.originalUrl.indexOf('?');
            return res.redirect(302, '/tv/' + (qi >= 0 ? req.originalUrl.slice(qi) : ''));
        }
    }

    // 用 no-cache 而不是 no-store:每次仍向服务器核对 ETag(更新立刻生效、未变回 304 省流量),同时不再禁用浏览器 BFCache(从 /app 等页点后退可瞬间恢复首页)
    res.set('Cache-Control', 'no-cache, must-revalidate');

    try {
        let siteUrl = getSiteUrl(req);
        // 没设 SITE_URL 时站点地址取自请求头(请求方可以乱填):带空白 / 引号 / 尖括号的不可能是真域名,当默认站点,不拼进页面
        if (/[\s"'<>`]/.test(siteUrl)) siteUrl = DEFAULT_SITE_URL;
        // canonical:?play=剧名 → 这部剧的落地页(lib/seo 里有才给,不现查 TMDB)/ 没有就是规范域名上的 /?play=剧名 + noindex(SPA 空壳,不进索引);
        //   别的参数(?list= / ?live= / ?search= / ?tv= / ?s= …)只是首页的不同状态 → 首页(模板里本来就是首页,直接发整页缓存)
        const play = _spaPlayName(req.query.play);
        const e = _spaEntry(siteUrl, !play && _spaIsHome(req.query));
        if (play) {
            const landing = await _seoPlayCanonicalWait(play, siteUrl);
            _spaWarm(e);
            const html = _spaWithCanonical(e.html, landing || `${siteUrl}/?play=${encodeURIComponent(play)}`);
            res.type('html').send(landing ? html : _spaNoindex(html));
            return;
        }
        _spaSend(req, res, e);
    } catch (err) {
        console.error('[Dynamic HTML] Error:', err.message);
        // 回退到静态文件(先撤掉给预压版本设的头)
        if (res.headersSent) return;
        res.removeHeader('Content-Encoding');
        res.removeHeader('ETag');
        res.sendFile(path.join(__dirname, 'public/index.html'));
    }
});

// 📦 首页抽出来的外部文件 /assets/<名字>.<指纹>.css|js(见上面 _spaExtract):从内存发,按 Accept-Encoding 发预压的 br / gzip。
//    文件名里带内容指纹,内容永远不变 → 一年 immutable(Cloudflare 边缘和浏览器都存)。
//    找不到(旧指纹 / 乱填)→ 404 + no-store:不然 Cloudflare 会把 404 存几分钟,那个节点上的人全都打不开首页。
//    刚启动 / 刚改了 index.html 还在抽:等这一轮抽完再找一次(页面可能是重启前拿到的,指纹没变)
app.get(/^\/assets\//, async (req, res) => {
    const file = req.path.slice('/assets/'.length);
    let a = null;
    try {
        _spaLoad();
        a = _spaAsset(file);
        if (!a && _spaCache.ext) { await _spaCache.ext.catch(() => { }); a = _spaAsset(file); }
    } catch (e) { a = null; }
    if (!a) {
        res.set('Cache-Control', 'no-store');
        return res.status(404).type('text/plain; charset=utf-8').send('Not Found');
    }
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    res.vary('Accept-Encoding');
    res.type(a.type);
    const enc = _spaAccepts(req, 'br') ? 'br' : _spaAccepts(req, 'gzip') ? 'gzip' : '';
    res.set('ETag', `"${a.hash}${enc === 'br' ? '-br' : enc ? '-gz' : ''}"`);   // express 遇到 If-None-Match 对上会回 304
    if (!enc) return res.send(a.buf);
    res.set('Content-Encoding', enc);   // compression 看到已经有 Content-Encoding 就不再压
    return res.send(enc === 'br' ? a.br : a.gz);
});
// 启动就先抽一次(不等第一个访客):抽完之前首页照发整段内联的
setImmediate(() => { try { _spaLoad(); } catch (e) { } });

// 📱 安卓 App 下载页 /app、直链 /app.apk、/api/app/latest + 站长后台「App」页(/api/admin/app),见 lib/app-download。
//    下载链接在后台填(安装包或 R2 的 latest.json);后台没保存过时只有 ednovas.video / 设了 APP_DOWNLOAD_JSON 的站默认开 ——
//    官方 App 打开的是 ednovas.video。安装包只在 GitHub Actions 里打包签名,网站服务器上不编译、不放签名密钥
let appDownload = null;
try {
    // db / adminAuthed 定义在下面(构造时还在 TDZ),一律用闭包,请求进来时才取
    appDownload = require('./lib/app-download').createAppDownload({
        axios,
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        adminAuthed: (req) => adminAuthed(req),
        log: (...a) => console.log('[AppDownload]', ...a)
    });
    appDownload.registerRoutes(app);
} catch (e) { console.warn('[AppDownload] 模块加载失败,下载页已禁用:', e.message); appDownload = null; }

// 📺 电视版(public/tv,遥控器为主的独立页面;首页的启动检测把电视 / 盒子 / 老内核分流到这里)。
//   页面本身不缓存;里面 ?v=__TVV__ 换成 public/tv 下文件(名字 + 大小 + 修改时间)的指纹 —— 改了脚本电视上立刻生效,
//   不用等 1 小时的静态缓存过期,也不用重启(每次只 stat 十几个文件,指纹没变就用记住的页面)。
let _tvPage = { key: '', html: '' };
app.get(['/tv', '/tv/', '/tv/index.html'], (req, res) => {
    if (takedown.play(req.query.play)) return takedown.sendGone(res);   // 🚫 同首页
    if (req.path === '/tv') return res.redirect(302, '/tv/' + req.url.slice(3));
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    try {
        const dir = path.join(__dirname, 'public/tv');
        let key = '';
        for (const f of fs.readdirSync(dir).sort()) {
            if (!/\.(js|css|html)$/.test(f)) continue;
            const st = fs.statSync(path.join(dir, f));
            key += f + ':' + st.size + ':' + st.mtimeMs + ';';
        }
        if (key !== _tvPage.key) {
            const v = crypto.createHash('md5').update(key).digest('hex').slice(0, 10);
            _tvPage = { key, html: fs.readFileSync(path.join(dir, 'index.html'), 'utf8').replace(/__TVV__/g, v) };
        }
        res.type('html').send(_tvPage.html);
    } catch (e) {
        console.error('[TV page] error:', e.message);
        res.sendFile(path.join(__dirname, 'public/tv/index.html'));
    }
});

// 站长后台：独立页面(非首页弹窗)。鉴权在前端输入 ADMIN_TOKEN 后由 /api/admin/* 服务端校验。
app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public/admin.html'));
});

// 动态注入站点 URL 到 robots.txt
app.get('/robots.txt', (req, res) => {
    try {
        if (!robotsTxtTemplate) {
            robotsTxtTemplate = fs.readFileSync(path.join(__dirname, 'public/robots.txt'), 'utf-8');
        }

        const siteUrl = getSiteUrl(req);

        if (siteUrl === DEFAULT_SITE_URL) {
            res.type('text').send(robotsTxtTemplate);
            return;
        }

        const txt = robotsTxtTemplate.replace(
            new RegExp(DEFAULT_SITE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'),
            siteUrl
        );
        res.type('text').send(txt);
    } catch (err) {
        console.error('[Dynamic robots.txt] Error:', err.message);
        res.sendFile(path.join(__dirname, 'public/robots.txt'));
    }
});

// 🔔 IndexNow 密钥文件 /<key>.txt(lib/seo-indexnow):必应等收到提交后来这里核对是不是站长本人。
//    只有正好是这串密钥才回(纯文本,就是密钥本身),别的 .txt 交给后面的静态文件
app.get(/^\/([A-Za-z0-9-]{8,128})\.txt$/, (req, res, next) => {
    let k = '';
    try { k = indexNow ? indexNow.key() : ''; } catch (e) { k = ''; }
    if (!k || req.params[0] !== k) return next();
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('text/plain; charset=utf-8').send(k);
});

// Service Worker 不缓存
app.get('/sw.js', (req, res, next) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    next();
});

// 其他静态文件 - 1小时缓存
app.use(express.static('public', {
    maxAge: '1h',
    etag: true,
    lastModified: true
}));

// ========== 路由定义 ==========

const IS_VERCEL = !!process.env.VERCEL;

// ========== 📺 直播(IPTV)频道：拉取上游 M3U → 解析 → 精选 → 缓存(6h) ==========
// 服务器只负责"拉取+精选+缓存+定时更新"；真正的"测速/线路选择/可用性"放在客户端做——
// 直播多为 http:// 运营商源(混合内容)，实际播放走 CF Worker 代理，客户端在自己网络上测才准。
const LIVE_CACHE_TTL = 6 * 60 * 60 * 1000;
let _liveCache = { at: 0, data: [], ok: false };
let _liveInflight = null;

// 分类映射 + 展示顺序。用户选"全列出不验证"：上游全部频道按分类下发，主页行显示前几类，
// 播放页"快速换台"出 grid + 分类筛选。客户端测线路挑能播的(运营商 IP 源封 CF，放不了)。
const LIVE_GROUP_MAP = {
    '央视频道': '央视', '卫视频道': '卫视', '体育频道': '体育', '电影频道': '影视',
    '纪录频道': '纪实', '儿童频道': '少儿', '音乐频道': '音乐', '春晚频道': '专题',
    '地方频道': '地方', '直播中国': '地方', '数字频道': '数字', '解说频道': '体育'
};
const LIVE_GROUP_ORDER = ['央视', '卫视', '体育', '影视', '电影', '电视剧', '综艺', '新闻', '纪实', '少儿', '音乐', '文化', '教育', '科教', '财经', '生活', '宗教', '购物', '专题', '数字', '地方', '成人', '其他'];
// 主页一行显示的分类(其余靠播放页 grid + 分类浏览)
const LIVE_HOME_GROUPS = new Set(['央视', '卫视', '体育']);

// 🌍 国际频道：iptv-org 按语言的播放列表(每种封顶，控制总量/内存)。lang 从播放列表来，genre 从 group-title。
const LIVE_LANGS = [
    { code: 'eng', name: 'English', cap: 150 }, { code: 'spa', name: 'Español', cap: 150 },
    { code: 'fra', name: 'Français', cap: 150 }, { code: 'deu', name: 'Deutsch', cap: 120 },
    { code: 'rus', name: 'Русский', cap: 120 }, { code: 'ara', name: 'العربية', cap: 120 },
    { code: 'por', name: 'Português', cap: 120 }, { code: 'ita', name: 'Italiano', cap: 100 },
    { code: 'jpn', name: '日本語', cap: 80 }, { code: 'kor', name: '한국어', cap: 80 },
    { code: 'hin', name: 'हिन्दी', cap: 80 }, { code: 'vie', name: 'Tiếng Việt', cap: 80 }
];
const LIVE_LANG_URL = (code) => `https://iptv-org.github.io/iptv/languages/${code}.m3u`;
// 🔞 成人直播源(可选)：由站长用 LIVE_M3U_ADULT(逗号分隔)注入；归入"成人"分类，受前端 NSFW 过滤开关控制显隐。
const LIVE_M3U_ADULT = (process.env['LIVE_M3U_ADULT'] || '').split(',').map(s => s.trim()).filter(Boolean);

// iptv-org group-title(英文 genre) → 中文分类
const LIVE_INTL_GENRE = {
    general: '综艺', news: '新闻', movies: '电影', movie: '电影', series: '电视剧', drama: '电视剧',
    music: '音乐', entertainment: '综艺', sports: '体育', sport: '体育', kids: '少儿', animation: '少儿',
    documentary: '纪实', culture: '文化', education: '教育', science: '科教', business: '财经',
    religious: '宗教', shop: '购物', lifestyle: '生活', cooking: '生活', travel: '生活', comedy: '综艺',
    classic: '电影', family: '综艺', outdoor: '生活', auto: '生活', relax: '生活', weather: '其他', legislative: '新闻'
};
function liveIntlGenre(groupTitle) {
    const g = String(groupTitle || '').toLowerCase().split(';')[0].trim();
    return LIVE_INTL_GENRE[g] || '其他';
}

// 名称归一(合并/去重 key)：去掉清晰度/HD/台/频道等噪声、空格横杠，大写
function liveNormName(name) {
    return String(name || '')
        .replace(/\((?:\d{3,4}[pi]|[^)]*?)\)/gi, '')   // (1080p)/(720p)/(...)
        .replace(/\[[^\]]*\]/g, '')                     // [Not 24/7]
        .replace(/(高清|超清|蓝光|频道|台|HD|FHD|UHD|4K|8K|IPV6|IPV4)/gi, '')
        .replace(/[\s\-_·｜|]/g, '')
        .toUpperCase();
}
// 展示名清理(去清晰度/方括号噪声，保留中文台名)
function liveCleanName(name) {
    return String(name || '').replace(/\s*\((?:\d{3,4}[pi])\)\s*/gi, ' ').replace(/\s*\[[^\]]*\]\s*/g, ' ').replace(/\s+/g, ' ').trim();
}
function liveHostIsIP(u) { try { return /^\d{1,3}(\.\d{1,3}){3}$/.test(new URL(u).hostname); } catch (e) { return true; } }
// 线路可达性打分(越小越靠前)。关键：CF Worker 的 fetch() 只允许标准端口(80/443/8080…)，
// 运营商源多在 :9901/:82 等非标端口 → worker 取不到(403)；裸 IP 也常被封。域名+标准端口才能过。
const LIVE_STD_PORTS = new Set([80, 443, 8080, 8443, 2052, 2053, 2082, 2083, 2086, 2087, 2095, 2096, 8880]);
function liveSrcRank(u) {
    try {
        const url = new URL(u);
        const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname);
        const https = url.protocol === 'https:';
        const port = url.port ? parseInt(url.port, 10) : (https ? 443 : 80);
        const stdPort = LIVE_STD_PORTS.has(port);
        // 智能路由后的可达性：
        //   ① 域名 https → rank 0：客户端【直连】(原生 HLS 免 CORS；hls.js 若带 CORS)，不经 worker，端口/CF 限制都绕开。
        //   ② 域名 http + 标准端口 → rank 1：http 在 https 页是混合内容，必须经 worker 升 https；worker 又只接标准端口。
        //   ③ 裸 IP / 非标端口 http → rank 10+：worker 取不到 + 直连又是混合内容 → 基本放不了。
        if (!ip && https) return 0;
        if (!ip && stdPort) return 1;
        return 10 + (ip ? 2 : 0) + (stdPort ? 0 : 4) + (https ? 0 : 1);
    } catch (e) { return 99; }
}
// 分类判定：先看名字(跨两个上游更稳)，再回退 group-title 映射
function liveCategoryOf(name, groupTitle) {
    const n = String(name || '');
    if (/CCTV|央视|CGTN/i.test(n)) return /(CCTV-?5($|[^0-9])|5\s*[＋+]|体育|赛事|高尔夫|网球|台球|风云足球|斯诺克)/.test(n) ? '体育' : '央视';
    if (/卫视/.test(n)) return '卫视';
    if (/(体育|赛事|足球|篮球|网球|高尔夫|台球|斯诺克|搏击|NBA|ESPN)/i.test(n)) return '体育';
    if (/(电影|影院|剧场|影视|院线)/.test(n)) return '影视';
    if (/(少儿|动画|卡通|动漫|儿童|宝贝|金鹰卡通|嘉佳)/.test(n)) return '少儿';
    if (/(纪录|纪实|探索|科教|地理|discovery)/i.test(n)) return '纪实';
    if (/(新闻|资讯|凤凰)/.test(n)) return '新闻';
    if (/(音乐|MTV|演唱)/i.test(n)) return '音乐';
    return LIVE_GROUP_MAP[groupTitle] || '其他';
}

function parseM3U(text) {
    const out = [];
    const lines = String(text).split(/\r?\n/);
    let cur = null;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#EXTINF')) {
            const name = line.includes(',') ? line.slice(line.lastIndexOf(',') + 1).trim() : '';
            const logo = (line.match(/tvg-logo="([^"]*)"/i) || [])[1] || '';
            const group = (line.match(/group-title="([^"]*)"/i) || [])[1] || '';
            const tvgId = (line.match(/tvg-id="([^"]*)"/i) || [])[1] || '';
            cur = { name, logo, group, tvgId };
        } else if (line[0] !== '#') {
            if (cur) { cur.url = line; out.push(cur); cur = null; }
        }
    }
    return out;
}

// 合并多路上游 → 按归一名去重 → 分类(语言+种类) → 线路域名优先排序。返回 { channels, groups, langs }。
// 每条上游频道可带 lang(语言显示名)/intl(国际,用 group-title 映射种类)/adult(成人) 标记。
function buildLiveChannels(lists) {
    const map = new Map();   // 归一名 → bucket
    for (const list of lists) {
        for (const c of (list || [])) {
            const u = (c.url || '').trim();
            if (!/^https?:\/\//i.test(u)) continue;   // 浏览器只能播 http(s) m3u8
            const key = liveNormName(c.name);
            if (!key) continue;
            if (/支持作者|更新时间|请刷新|公众号|演示频道|测试频道|^熊猫直播$/.test(c.name)) continue;   // 过滤上游推广/占位条目
            let b = map.get(key);
            if (!b) {
                const adult = !!c.adult;
                const group = adult ? '成人' : (c.intl ? liveIntlGenre(c.group) : liveCategoryOf(c.name, c.group));
                b = { name: liveCleanName(c.name) || c.name, group, lang: c.lang || '中文', adult, logo: '', seen: new Set(), sources: [] };
                map.set(key, b);
            } else {
                const cn = liveCleanName(c.name);
                if (cn && cn.length < b.name.length) b.name = cn;   // 取更短更干净的展示名
            }
            // 台标只收 https(挡混合内容 + 恶意上游 data:/追踪像素)
            if (!b.logo && c.logo && /^https:\/\//i.test(c.logo)) b.logo = c.logo;
            if (!b.seen.has(u) && b.sources.length < 12) {
                b.seen.add(u);
                b.sources.push({ url: u, rank: liveSrcRank(u) });
            }
        }
    }
    const channels = [];
    for (const [key, b] of map) {
        // 线路排序：可达性打分(域名+标准端口 worker 才取得到；运营商非标端口/裸 IP 排最后)
        b.sources.sort((a, z) => a.rank - z.rank);
        channels.push({
            // 保留 '+' —— 否则 "CCTV+1"(归一名 CCTV+1)和 "CCTV1" 去掉加号都成 lv_CCTV1、id 撞车 → 多个频道同时高亮
            id: 'lv_' + key.replace(/[^a-zA-Z0-9一-龥+]/g, '').slice(0, 40),
            name: b.name, group: b.group, lang: b.lang, adult: b.adult, logo: b.logo,
            rank: b.sources.length ? b.sources[0].rank : 99,   // 最优线路可达性(前端把可能能播的排前面)
            sources: b.sources.slice(0, 8).map(s => ({ url: s.url }))
        });
    }
    const langOrder = ['中文', ...LIVE_LANGS.map(l => l.name)];
    const li = (l) => { const i = langOrder.indexOf(l); return i < 0 ? 999 : i; };
    const gi = (g) => { const i = LIVE_GROUP_ORDER.indexOf(g); return i < 0 ? 999 : i; };
    channels.sort((a, z) => li(a.lang) - li(z.lang) || gi(a.group) - gi(z.group) || a.name.localeCompare(z.name, 'zh'));
    const groups = LIVE_GROUP_ORDER.filter(g => channels.some(c => c.group === g));
    const langs = langOrder.filter(l => channels.some(c => c.lang === l));
    return { channels, groups, langs };
}

// 实测一条线路能否播：http 走 worker(=客户端播放路径)、https 直连(≈客户端直连)。拿到 #EXTM3U 即活。
async function probeLiveSource(url) {
    const https = /^https:\/\//i.test(url);
    const target = https ? url : (CORS_PROXY_URL ? `${CORS_PROXY_URL}/?url=${encodeURIComponent(url)}` : null);
    if (!target) return false;   // http 源无 worker 没法验证(也没法播)
    try {
        const r = await axios.get(target, { timeout: 8000, maxContentLength: 8000, responseType: 'text', validateStatus: () => true, headers: { 'User-Agent': 'Mozilla/5.0', 'Range': 'bytes=0-5000' } });
        if (!(r.status === 200 || r.status === 206)) return false;
        const body = String(r.data || '');
        if (!body.includes('#EXTM3U')) return false;
        // 待机/占位/死台不算"能播"(如 catvod 的 backup.m3u8、无信号轮播)——它们返回 200+m3u8 但放不出实际频道
        if (/backup\.m3u8|backup_\d|无\s*信\s*号|no[\s_-]?signal|maintain|stand.?by|占位|轮播图/i.test(body)) return false;
        return true;
    } catch (e) { return false; }
}

// 后台验证：标 ch.ok(首条线路能否播)，能播的在组内排前。不删频道。原地 mutate channels。
async function validateLiveChannels(channels) {
    let i = 0;
    const CONC = 32;
    await Promise.all(Array.from({ length: CONC }, async () => {
        while (i < channels.length) {
            const ch = channels[i++];
            let ok = false;
            for (const s of (ch.sources || []).slice(0, 2)) { if (await probeLiveSource(s.url)) { ok = true; break; } }
            ch.ok = ok;
        }
    }));
    const langOrder = ['中文', ...LIVE_LANGS.map(l => l.name)];
    const li = (l) => { const x = langOrder.indexOf(l); return x < 0 ? 999 : x; };
    const gi = (g) => { const x = LIVE_GROUP_ORDER.indexOf(g); return x < 0 ? 999 : x; };
    // 语言 → 分类 → 能播优先 → rank → 名称
    channels.sort((a, z) => li(a.lang) - li(z.lang) || gi(a.group) - gi(z.group) || ((z.ok ? 1 : 0) - (a.ok ? 1 : 0)) || (a.rank - z.rank) || a.name.localeCompare(z.name, 'zh'));
    return channels;
}

async function fetchLiveUpstream() {
    const get = async (urls) => {
        for (const u of urls) {
            try {
                const r = await axios.get(u, { timeout: 12000, responseType: 'text', headers: { 'User-Agent': 'Mozilla/5.0' } });
                if (r.data && String(r.data).includes('#EXTINF')) return String(r.data);
            } catch (e) { /* 试下一个 */ }
        }
        return '';
    };
    // LIVE_M3U_DISABLE=1 时只拉 LIVE_M3U_EXTRA，关掉所有内置上游(vbskycn/iptv-org/国际)
    const [vbText, orgText, zhoText, ...extraTexts] = await Promise.all([
        LIVE_BUILTIN ? get([LIVE_M3U_URL, LIVE_M3U_FALLBACK].filter(Boolean)) : Promise.resolve(''),
        LIVE_BUILTIN ? get([LIVE_M3U_IPTVORG].filter(Boolean)) : Promise.resolve(''),
        LIVE_BUILTIN ? get([LIVE_M3U_ZHO].filter(Boolean)) : Promise.resolve(''),
        ...LIVE_M3U_EXTRA.map(u => get([u]))
    ]);
    if (!vbText && !orgText && !zhoText && !extraTexts.some(Boolean) && LIVE_BUILTIN) throw new Error('upstream M3U fetch failed');
    const vbList = parseM3U(vbText), orgList = parseM3U(orgText), zhoList = parseM3U(zhoText);   // 中文(lang 默认中文)；zho 含海外 CDN 华语源
    const extraLists = extraTexts.map(t => parseM3U(t));           // 用户自定义付费源(LIVE_M3U_EXTRA)优先
    // 🌍 国际：按语言拉 iptv-org，每种封顶；intl 标记 → 用 group-title 映射种类
    const langLists = LIVE_BUILTIN ? await Promise.all(LIVE_LANGS.map(async lg => {
        const t = await get([LIVE_LANG_URL(lg.code)]);
        return parseM3U(t).slice(0, lg.cap).map(c => ({ ...c, lang: lg.name, intl: true }));
    })) : [];
    // 🔞 成人(站长用 LIVE_M3U_ADULT 注入)：归入"成人"分类，受前端 NSFW 过滤控制
    const adultTexts = await Promise.all(LIVE_M3U_ADULT.map(u => get([u])));
    const adultList = adultTexts.flatMap(t => parseM3U(t).map(c => ({ ...c, adult: true })));
    const built = buildLiveChannels([...extraLists, vbList, orgList, zhoList, ...langLists, adultList]);
    const intlN = langLists.reduce((s, l) => s + l.length, 0);
    console.log(`[直播] 上游拉取：中文 ${vbList.length + orgList.length}${zhoList.length ? '+zho' + zhoList.length : ''}${LIVE_M3U_EXTRA.length ? '+extra' + extraLists.reduce((s, l) => s + l.length, 0) : ''} + 国际 ${intlN}(${LIVE_LANGS.length}语) + 成人 ${adultList.length} → 合并 ${built.channels.length} 频道 / ${built.groups.length} 类 / ${built.langs.length} 语`);
    // 后台验证(不阻塞返回)：完成后原地标 ok + 重排，并刷新缓存时间戳让客户端 SWR 取到新版
    if (LIVE_VALIDATE && CORS_PROXY_URL) {
        validateLiveChannels(built.channels).then(() => {
            _liveCache.at = Date.now();
            console.log(`[直播] 验证完成：${built.channels.filter(c => c.ok).length}/${built.channels.length} 可播`);
        }).catch(e => console.error('[直播] 验证失败:', e.message));
    }
    return built;
}

// 取直播频道(带 6h 缓存 + 并发合并 + 旧缓存兜底)
async function getLiveChannels(force = false) {
    if (!force && _liveCache.ok && (Date.now() - _liveCache.at) < LIVE_CACHE_TTL) return _liveCache.data;
    if (_liveInflight) return _liveInflight;
    _liveInflight = (async () => {
        try {
            const data = await fetchLiveUpstream();
            _liveCache = { at: Date.now(), data, ok: true };
            return data;
        } catch (e) {
            console.error('[直播] 刷新失败:', e.message);
            if (_liveCache.ok) return _liveCache.data;   // 拉取失败时沿用旧缓存
            _liveCache = { at: Date.now(), data: { channels: [], groups: [], langs: [] }, ok: false };
            return _liveCache.data;
        } finally { _liveInflight = null; }
    })();
    return _liveInflight;
}

// 📺 直播频道列表(精选 + 6h 缓存)。前端再本地缓存。
app.get('/api/live/channels', async (req, res) => {
    if (!LIVE_TV_ENABLED) return res.json({ enabled: false, channels: [], groups: [], langs: [] });
    // 📺 直播只给登录的人(站上有账号可登时):http 直播源整条走我们的转发,很费额度。needLogin 让前端出「登录后看直播」
    if (!memberOrOpen(reqToken(req))) {
        res.set('Cache-Control', 'no-store');
        return res.json({ enabled: true, needLogin: true, channels: [], groups: [], langs: [] });
    }
    try {
        const data = await getLiveChannels(false);
        res.set('Cache-Control', 'private, max-age=1800');   // 客户端缓存 30 分钟(要登录了,不让 CDN 存一份给所有人)
        res.json({ enabled: true, updatedAt: _liveCache.at, count: data.channels.length, channels: data.channels, groups: data.groups, langs: data.langs });
    } catch (e) {
        res.json({ enabled: true, channels: [], groups: [], langs: [], error: 'fetch_failed' });
    }
});

// 📺 电视版搜索联想:/api/tv/suggest?q=庆余年 或 qyn(拼音首字母也认)→ { list: [{ title, year, kind }] }(最多 12 条)
//   先问爱奇艺的联想接口(认拼音首字母:qyn → 庆余年),它不通 / 没结果再退 360 搜索联想(只有词,去掉「电视剧全集免费观看」这类尾巴)。
//   再加上自己片库里读音 / 首字母对得上的(lib/title-fix:吼汇由期 → 后会友期;爱奇艺没有的短剧):爱奇艺有结果时排后面,没有时排前面。
//   只是片名联想,不要登录;每个词缓存 10 分钟(最多 500 个);每 IP 每分钟 60 次。scripts/tv-api-test.mjs 抽 <tv-suggest-core> 这段离线测
// <tv-suggest-core>
const TV_SUG_KINDS = /^(电视剧|电影|综艺|动漫|动画|纪录片|短剧|漫剧|少儿)$/;
// 360 联想里不是片名的词(演员表 / 小说 / 什么时候上映……);只用在 360 上:爱奇艺回的是片名(演员请就位 / 延禧攻略 都是真片名)
const TV_SUG_JUNK = /演员表|小说|什么时候|上映时间|阅读|下载|主题曲|插曲|歌曲|百科|原著|txt|剧情介绍|分集剧情|结局是|拍摄地|豆瓣|评分|壁纸|头像|图片|手游/i;
// 片名后面的 SEO 尾巴,一层层剥(「庆余年第二季40集免费观看」→「庆余年第二季」)
const TV_SUG_TAIL = /(免费观看完整版|在线观看完整版|在线观看免费|免费在线观看|免费观看|在线观看|在线播放|免费播放|完整版|免费版|全集免费|全集|免费|高清|在线|观看|播放|电视连续剧|连续剧|电视剧|电影版|动漫版|动画片|综艺|大结局|未删减版?|国语版|粤语版|中字|第?\d+集全?)$/;
function tvSugClean(s) {
    let t = String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    for (let i = 0; i < 8; i++) {
        const n = t.replace(TV_SUG_TAIL, '').trim();
        if (n === t || !n) break;
        t = n;
    }
    return t.slice(0, 40);
}
// 爱奇艺:data[].name / year / cname;aid 为 0 的是"联想词"不是片子,年份是假的(当年或 2010)
function tvSugFromIqiyi(d) {
    const arr = d && Array.isArray(d.data) ? d.data : [];
    const out = [];
    for (const x of arr) {
        if (!x || !x.name) continue;
        const title = tvSugClean(x.name);
        if (!title) continue;
        const real = Number(x.aid) > 0;
        const tags = (x.presentation_element && Array.isArray(x.presentation_element.tags)) ? x.presentation_element.tags.map(t => t && t.name).filter(Boolean) : [];
        const kind = [x.cname].concat(tags).find(k => TV_SUG_KINDS.test(String(k || ''))) || '';
        const y = Number(x.year);
        out.push({ title, year: real && y > 1900 && y < 2100 ? String(y) : '', kind: String(kind) });
    }
    return out;
}
// 360:result[].word,只有词
function tvSugFrom360(d) {
    const arr = d && Array.isArray(d.result) ? d.result : [];
    const out = [];
    for (const x of arr) {
        const w = x && (x.word || x.w);
        if (!w || TV_SUG_JUNK.test(String(w))) continue;
        const title = tvSugClean(w);
        if (title && !TV_SUG_JUNK.test(title)) out.push({ title, year: '', kind: '' });
    }
    return out;
}
// 去重(忽略空格 / 大小写;后来的同名条目把缺的年份 / 类型补上),最多 12 条
function tvSugMerge(lists, max) {
    const out = [], by = new Map();
    for (const list of lists) for (const it of (list || [])) {
        const k = String(it.title || '').replace(/\s+/g, '').toLowerCase();
        if (!k) continue;
        const ex = by.get(k);
        if (ex) { if (!ex.year && it.year) ex.year = it.year; if (!ex.kind && it.kind) ex.kind = it.kind; continue; }
        if (out.length >= (max || 12)) continue;
        const o = { title: it.title, year: it.year || '', kind: it.kind || '' };
        by.set(k, o); out.push(o);
    }
    return out;
}
// 输入只认 字母 / 数字 / 汉字(空格和常见标点先去掉),最多 20 个字
function tvSugQuery(q) {
    const s = String(typeof q === 'string' ? q : '').replace(/[\s·・:：,，.。!！?？'"“”‘’\-—_]+/g, '');
    return (s && s.length <= 20 && /^[A-Za-z0-9㐀-䶿一-鿿豈-﫿]+$/.test(s)) ? s : '';
}
// </tv-suggest-core>
const _tvSugCache = new Map(), _tvSugInflight = new Map();
const TV_SUG_TTL = 10 * 60 * 1000, TV_SUG_MAX = 500;
const tvSuggestLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, keyGenerator: ipKey, message: { list: [], error: 'rate' } });
const TV_SUG_UA = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36', 'Accept': 'application/json' };
async function tvSugFetch(url) {
    const r = await axios.get(url, { timeout: 4000, maxContentLength: 512 * 1024, headers: TV_SUG_UA, validateStatus: s => s >= 200 && s < 300 });
    let d = r.data;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
    return d;
}
async function tvSuggest(q) {
    let iq = null, so = null, own = [];
    try { const f = titleFix ? await titleFix.find(q, [], { full: true }) : null; own = (f && !f.quiet && f.list || []).map((x) => ({ title: x.name, year: '', kind: '' })); } catch (e) { }
    try { iq = tvSugFromIqiyi(await tvSugFetch('https://suggest.video.iqiyi.com/?if=mobile&key=' + encodeURIComponent(q))); } catch (e) { }
    if (!iq || !iq.length) {
        try { so = tvSugFrom360(await tvSugFetch('https://sug.so.360.cn/suggest?word=' + encodeURIComponent(q) + '&encodein=utf-8&encodeout=utf-8&format=json')); } catch (e) { }
    }
    return { ok: !!(iq || so), list: tvSugMerge(iq && iq.length ? [iq, own] : [own, so], 12) };
}
app.get('/api/tv/suggest', tvSuggestLimiter, async (req, res) => {
    const q = tvSugQuery(req.query.q);
    if (!q) return res.json({ list: [] });
    const key = q.toLowerCase();
    const hit = _tvSugCache.get(key);
    if (hit && Date.now() - hit.at < TV_SUG_TTL) { res.set('Cache-Control', 'public, max-age=600'); return res.json({ list: hit.list }); }
    try {
        let p = _tvSugInflight.get(key);
        if (!p) { p = tvSuggest(q).finally(() => _tvSugInflight.delete(key)); _tvSugInflight.set(key, p); }
        const r = await p;
        if (r.ok) {
            _tvSugCache.delete(key);
            _tvSugCache.set(key, { at: Date.now(), list: r.list });
            while (_tvSugCache.size > TV_SUG_MAX) _tvSugCache.delete(_tvSugCache.keys().next().value);
            res.set('Cache-Control', 'public, max-age=600');
        }
        res.json({ list: r.list });
    } catch (e) {
        res.json({ list: [] });
    }
});

// 启动后预热缓存(非阻塞)，让首位用户也能秒开直播区
if (LIVE_TV_ENABLED && !IS_VERCEL) { getLiveChannels(false).catch(() => {}); }

app.get('/api/config', (req, res) => {
    // 检查请求中的 token 是否支持同步
    const userToken = typeof req.query.token === 'string' ? req.query.token : '';
    const userInfo = ownToken(userToken) ? PASSWORD_HASH_MAP[userToken] : null;
    const syncEnabled = userInfo ? userInfo.syncEnabled : false;
    // 👑 去广告代理(CF worker)地址只给会员:以前发给每个打开页面的人,没登录的照样能拿它去广告。
    //    没登录的直连资源站(本来就是);只能经代理才放得出来的线路他们放不了,自动换下一条。没账号可登的站照旧发给所有人
    const member = memberOrOpen(userToken);
    const inv = member ? null : inviteInfo(req.query.vid);

    res.set('Cache-Control', 'private, no-store');   // 按令牌回的不一样(代理地址只给会员):别让任何共享缓存记住
    res.json({
        member,
        // 🌏 现在这个网络在国内(大陆)还是海外:true / false;不知道(没经过 Cloudflare)= null。放不了的线路按它分成「仅国内可用」「仅海外可用」
        cn: (c => (/^[A-Z]{2}$/.test(c) && c !== 'XX' ? c === 'CN' : null))(segCountry(req).trim().toUpperCase()),
        // ⏳ 没登录每天免费看几分钟(0 = 不限;会员 / 没账号可登的站 = 0;这台设备有邀请加时的已经加上)
        anon_daily_min: member ? 0 : inv ? inv.min : ANON_DAILY_MIN,
        // 🎁 邀请加时长的现状(带了 ?vid= 的没登录设备才有,见 inviteInfo);null = 没开
        invite: inv,
        // 👀 没登录能点的资源站 key(别的线路照样显示、挂「会员」锁;见 searchSitesFor)。会员 / 不降级 = null
        anon_sites: (member || !ANON_SEARCH) ? null : anonOpenSites(sitesSafe()).map(s => s.key),
        // 🔑 TMDB key 不再下发(以前原样发给任何打开页面的人):前端只拿它当「配没配 TMDB」的开关,真正的请求全走 /api/tmdb-proxy。
        //   tmdb_api_key 留给还开着旧页面的浏览器(只看真假),新页面看 tmdb_enabled
        tmdb_api_key: process.env.TMDB_API_KEY ? 'proxy' : '',
        tmdb_enabled: !!process.env.TMDB_API_KEY,
        tmdb_proxy_url: process.env['TMDB_PROXY_URL'],
        // 🏠 首页的轮播和榜单用谁的:'tmdb' / 'douban'(douban = 前端改问 /api/home/douban)
        home_source: homeDouban.source(),
        // CORS 代理 URL（用于中转无法直接访问的资源站 API）。cors_proxy_url=主代理(向后兼容);
        // cors_proxy_urls=全部代理(前端故障时轮换到备用 worker)
        cors_proxy_url: member ? (CORS_PROXY_URL || null) : null,
        cors_proxy_urls: member ? CORS_PROXY_URLS : [],
        // Vercel 环境下禁用本地图片缓存，防止写入报错
        enable_local_image_cache: !IS_VERCEL,
        // 多用户同步功能
        sync_enabled: syncEnabled,
        multi_user_mode: ACCESS_PASSWORDS.length > 1,
        // 🗨️ 弹幕：配置了 DANMU_API_URL 才开启(前端据此决定是否给播放器挂弹幕)
        danmaku_enabled: !!process.env.DANMU_API_URL,
        // 📮 求片：必须配置 ADMIN_TOKEN(站长才能履行)才开启;否则前端整个隐藏入口、后端拒收
        requests_enabled: !!process.env.ADMIN_TOKEN,
        // 📣 反馈中心(求片 / 播放问题 / 其他建议)跟着求片开关;没登录也能交(整站登录墙开着时不行,反正访客进不来)
        feedback_enabled: feedbackOn(),   // 📣 反馈中心开关(后台「反馈」页):关 = 只有原来的求片
        feedback_anon: feedbackOn() && !wallOn(),
        // ✉️ 有回复时能发邮件(配了 SMTP_*):提交时可以留邮箱
        feedback_mail: !!process.env.ADMIN_TOKEN && !!(feedbackMail && feedbackMail.enabled()),
        // 📺 直播(IPTV)：默认开启，设 LIVE_TV_DISABLED=1 关闭 → 前端隐藏直播区
        live_enabled: LIVE_TV_ENABLED,
        // ✂️ 剪掉插播后的清单托管可用(Safari 原生 HLS 播放前去插播要它;Vercel 无状态 → false)
        hls_cut: !!hlsCut,
        // 📊 观看计时/分享追踪上报开关(需 sqlite;STATS_DISABLE=1 关)
        watch_stats: !!(userStats && userStats.enabled()),
        // 🔔 推送可用(需 sqlite + web-push 依赖;密钥自动生成)/ ❤️ 服务器收藏可用(需 sqlite;没开就只用本机收藏)
        push_enabled: !!(webPush && webPush.enabled()),
        favorites_enabled: !!(favorites && favorites.enabled()),
        // 🎙️ 语音搜索走服务器转文字(配了 Workers AI 才有;没有时前端退回浏览器自带的识别)
        voice_asr: VOICE_ENABLED,
        // ✨ AI 找片(配了 Workers AI 才有)
        ai_find: !!aiFind,
        // 📚 片单存服务器 / 分享可用(需 sqlite;没开就只存本机、不能分享)
        playlists_enabled: !!(playlists && playlists.enabled()),
        // 🔥 首页热门片单 / 片单广场(站长后台能关)、能不能投稿(要同步账号,站长后台能关)
        hot_playlists: !!(hotPlaylists && hotPlaylists.boardOn()),
        hot_pl_submit: !!(hotPlaylists && hotPlaylists.submitOn()),
        // 📱 安卓 App 下载({ page:'/app', version, size, minAndroid } 或 null;前端右下角的 APP 按钮看它)
        app_download: appDownload ? appDownload.configField(req) : null,
        // 💬 评论 + 用户弹幕(需 sqlite;COMMENTS_DISABLE=1 关)
        comments_enabled: !!(comments && comments.enabled()),
        // 🚫 封禁：站长在后台封了这个用户 → 前端锁屏
        banned: isBanned(userToken)
    });
});

// 健康检查端点（不泄露环境配置：原先会暴露密码数量、各 env 是否配置，便于攻击者侦察）
app.get('/api/debug', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString()
    });
});

// ========== 历史记录同步 API ==========
// 📦 历史条目瘦身(只留上次线路的选集串、去掉简介与本机测速字段),与前端推送前的规则一致(lib/history-slim)
const { slimHistoryItem } = require('./lib/history-slim');

// 获取服务器上的历史记录
app.get('/api/history/pull', (req, res) => {
    const userToken = req.query.token;

    if (!userToken) {
        return res.status(400).json({ error: 'Missing token' });
    }

    // 验证 token 是否有效且启用同步
    const userInfo = PASSWORD_HASH_MAP[userToken];
    if (!userInfo) {
        return res.status(401).json({ error: 'Invalid token' });
    }
    if (isBanned(userToken)) return res.status(403).json({ error: 'banned', banned: true });
    if (!userInfo.syncEnabled) {
        return res.json({ sync_enabled: false, history: [] });
    }

    // 从 SQLite 获取历史记录
    if (cacheManager.type !== 'sqlite' || !cacheManager.db) {
        return res.json({ sync_enabled: true, history: [], message: 'SQLite not available' });
    }
    touchUser(userToken);  // 记录活跃

    try {
        // 只下发最近 100 部(客户端本地只留 50):旧版每次启动整份下发,历史只增不减时越来越大
        const stmt = cacheManager.db.prepare('SELECT item_id, item_data, updated_at FROM user_history WHERE user_token = ? ORDER BY updated_at DESC LIMIT 100');
        const rows = stmt.all(userToken);

        // 旧客户端存进来的胖条目(每条线路的完整选集串、简介、测速字段)下发时瘦身,并顺手写回(一次性迁移,之后就小了)
        const rewrite = cacheManager.db.prepare('UPDATE user_history SET item_data = ? WHERE user_token = ? AND item_id = ? AND updated_at = ?');
        const history = rows.map(row => {
            let data = JSON.parse(row.item_data);
            if (row.item_data.length > 20000) {
                data = slimHistoryItem(data);
                try { rewrite.run(JSON.stringify(data), userToken, row.item_id, row.updated_at); } catch (e) { }
            }
            return { id: row.item_id, data, updated_at: row.updated_at };
        });

        // 删除墓碑：让其它设备据此压制"已删但本地还在"的记录,不再复活
        const deleted = cacheManager.db.prepare('SELECT item_id, deleted_at FROM user_history_deleted WHERE user_token = ?').all(userToken).map(r => ({ id: r.item_id, deleted_at: r.deleted_at }));

        res.json({ sync_enabled: true, history: history, deleted: deleted });
    } catch (e) {
        console.error('[History Pull Error]', e.message);
        res.status(500).json({ error: 'Database error' });
    }
});

// 推送历史记录到服务器
app.post('/api/history/push', (req, res) => {
    const { token, history, deleted, label } = req.body;

    if (!token || !Array.isArray(history)) {
        return res.status(400).json({ error: 'Missing token or history' });
    }

    // 验证 token
    const userInfo = PASSWORD_HASH_MAP[token];
    if (!userInfo) {
        return res.status(401).json({ error: 'Invalid token' });
    }
    if (isBanned(token)) return res.status(403).json({ error: 'banned', banned: true });
    if (!userInfo.syncEnabled) {
        return res.json({ sync_enabled: false, saved: 0 });
    }

    // 保存到 SQLite
    if (cacheManager.type !== 'sqlite' || !cacheManager.db) {
        return res.json({ sync_enabled: true, saved: 0, message: 'SQLite not available' });
    }
    touchUser(token, { label });  // 记录活跃 + 邮箱身份(后台显示用)

    try {
        const insertStmt = cacheManager.db.prepare(`
            INSERT OR REPLACE INTO user_history (user_token, item_id, item_data, updated_at)
            VALUES (?, ?, ?, ?)
        `);
        const deleteHist = cacheManager.db.prepare('DELETE FROM user_history WHERE user_token = ? AND item_id = ?');
        const upsertTomb = cacheManager.db.prepare('INSERT OR REPLACE INTO user_history_deleted (user_token, item_id, deleted_at) VALUES (?, ?, ?)');

        // 现有墓碑 + 本次上报的墓碑(取较新的 deleted_at)
        const tomb = new Map(cacheManager.db.prepare('SELECT item_id, deleted_at FROM user_history_deleted WHERE user_token = ?').all(token).map(r => [r.item_id, r.deleted_at]));
        for (const d of (Array.isArray(deleted) ? deleted : [])) {
            if (!d || !d.id) continue;
            const at = Number(d.deleted_at) || Date.now();
            if (!(tomb.get(d.id) >= at)) tomb.set(d.id, at);
        }

        // 取每条现有的 updated_at，用于"更新者胜"——防陈旧设备用旧进度覆盖服务器上更新的进度
        const existingUpd = new Map(cacheManager.db.prepare('SELECT item_id, updated_at FROM user_history WHERE user_token = ?').all(token).map(row => [row.item_id, row.updated_at]));
        const PRUNE_MS = 120 * 24 * 60 * 60 * 1000;  // 墓碑保留 120 天，过期剪枝避免无限增长

        let saved = 0;
        const transaction = cacheManager.db.transaction(() => {
            // 1. 插入历史，但被【更新的删除墓碑】压制的不入库(防复活)；若该条比墓碑更新=重新观看,清墓碑后入库
            // 增量推送后一次只有几条;老客户端全量推送也最多收 200 条
            for (const item of history.slice(0, 200)) {
                if (!item.id || !item.data) continue;
                const upd = item.updated_at || Date.now();
                const td = tomb.get(item.id);
                if (td != null && td >= upd) { deleteHist.run(token, item.id); continue; }  // 删除比这次观看新 → 压制
                if (td != null) tomb.delete(item.id);  // 这次观看更新 → 重新观看,墓碑作废
                // ⏱️ 更新者胜(last-writer-wins)：服务器已有更新的版本(别的设备看到了更靠后的集/进度) → 不被旧推送覆盖。
                //    根治"iPad 看到16集、手机却把进度压回14集"——陈旧设备的旧 updated_at 推送不再 INSERT OR REPLACE 掉新数据。
                const cur = existingUpd.get(item.id);
                // 时间戳相同 = 同一个版本(旧版全量推送每分钟都会把所有行重写一遍),跳过
                if (cur != null && cur >= upd) continue;
                // 入库前瘦身(老客户端推的胖条目也一样);瘦身后仍超 64KB 的异常条目不收
                const json = JSON.stringify(slimHistoryItem(item.data));
                if (json.length > 65536) continue;
                insertStmt.run(token, item.id, json, upd);
                saved++;
            }
            // 2. 墓碑驱动删除（替代危险的"服务器有、推送里没有就删"隐式删除——那会在多设备/本地条数上限不一致
            //    (本地50 vs 服务器50)/配额降级时，把别的设备刚加/刚续看的剧误删，是经典多端同步反模式）。
            //    现在只删【显式打了墓碑】的项(removeFromHistory/clearWatchHistory 都打墓碑)：墓碑不早于服务器版本才删，
            //    re-watch(td<upd, 步骤1已 tomb.delete)的不在此列、别的设备没墓碑的剧一律不动。
            for (const [id, at] of tomb) {
                const cur = existingUpd.get(id);
                if (cur != null && cur <= at) deleteHist.run(token, id);
            }
            // 3. 持久化墓碑(剪枝过期)
            cacheManager.db.prepare('DELETE FROM user_history_deleted WHERE user_token = ?').run(token);
            const cutoff = Date.now() - PRUNE_MS;
            for (const [id, at] of tomb) { if (at >= cutoff) upsertTomb.run(token, id, at); }
        });
        transaction();

        res.json({ sync_enabled: true, saved: saved, deleted: 0 });
    } catch (e) {
        console.error('[History Push Error]', e.message);
        res.status(500).json({ error: 'Database error' });
    }
});

// 清除用户历史记录 (服务器端)
app.post('/api/history/clear', (req, res) => {
    const { token } = req.body;

    if (!token) {
        return res.status(400).json({ error: 'Missing token' });
    }

    // 验证 token
    const userInfo = PASSWORD_HASH_MAP[token];
    if (!userInfo) {
        return res.status(401).json({ error: 'Invalid token' });
    }
    if (isBanned(token)) return res.status(403).json({ error: 'banned', banned: true });

    // 从 SQLite 删除该用户的所有历史
    if (cacheManager.type !== 'sqlite' || !cacheManager.db) {
        return res.json({ success: true, message: 'SQLite not available' });
    }

    try {
        const deleteStmt = cacheManager.db.prepare(`
            DELETE FROM user_history WHERE user_token = ?
        `);
        const result = deleteStmt.run(token);
        console.log(`[History Clear] 用户 ${token.substring(0, 8)}... 删除了 ${result.changes} 条记录`);
        res.json({ success: true, deleted: result.changes });
    } catch (e) {
        console.error('[History Clear Error]', e.message);
        res.status(500).json({ error: 'Database error' });
    }
});

// ========== 用户设置同步 API（跨设备记住偏好，如弹幕开关）==========

// 拉取用户设置
app.get('/api/settings/pull', (req, res) => {
    const userToken = req.query.token;
    if (!userToken) return res.status(400).json({ error: 'Missing token' });
    const userInfo = PASSWORD_HASH_MAP[userToken];
    if (!userInfo) return res.status(401).json({ error: 'Invalid token' });
    if (isBanned(userToken)) return res.status(403).json({ error: 'banned', banned: true });
    if (!userInfo.syncEnabled) return res.json({ sync_enabled: false, settings: {} });
    if (cacheManager.type !== 'sqlite' || !cacheManager.db) {
        return res.json({ sync_enabled: true, settings: {}, message: 'SQLite not available' });
    }
    try {
        const row = cacheManager.db.prepare('SELECT settings_data FROM user_settings WHERE user_token = ?').get(userToken);
        let settings = {};
        if (row && row.settings_data) { try { settings = JSON.parse(row.settings_data) || {}; } catch (e) { } }
        res.json({ sync_enabled: true, settings });
    } catch (e) {
        console.error('[Settings Pull Error]', e.message);
        res.status(500).json({ error: 'Database error' });
    }
});

// 推送用户设置（整体合并保存；前端只传变化的键也可，这里做浅合并）
app.post('/api/settings/push', (req, res) => {
    const { token, settings } = req.body;
    if (!token || typeof settings !== 'object' || settings === null) {
        return res.status(400).json({ error: 'Missing token or settings' });
    }
    const userInfo = PASSWORD_HASH_MAP[token];
    if (!userInfo) return res.status(401).json({ error: 'Invalid token' });
    if (isBanned(token)) return res.status(403).json({ error: 'banned', banned: true });
    if (!userInfo.syncEnabled) return res.json({ sync_enabled: false, saved: 0 });
    if (cacheManager.type !== 'sqlite' || !cacheManager.db) {
        return res.json({ sync_enabled: true, saved: 0, message: 'SQLite not available' });
    }
    try {
        // 浅合并已存在的设置，避免一次只传一个键时把其它键覆盖丢失
        const existing = cacheManager.db.prepare('SELECT settings_data FROM user_settings WHERE user_token = ?').get(token);
        let merged = {};
        if (existing && existing.settings_data) { try { merged = JSON.parse(existing.settings_data) || {}; } catch (e) { } }
        merged = { ...merged, ...settings };
        cacheManager.db.prepare(`
            INSERT OR REPLACE INTO user_settings (user_token, settings_data, updated_at) VALUES (?, ?, ?)
        `).run(token, JSON.stringify(merged), Date.now());
        res.json({ sync_enabled: true, saved: 1, settings: merged });
    } catch (e) {
        console.error('[Settings Push Error]', e.message);
        res.status(500).json({ error: 'Database error' });
    }
});

// ========== ⏭️ 跳过片头 API：共享的片头/片尾时间标记(客户端音频指纹自动学习上报) ==========
// 存储走 cacheManager KV(category='intro')——json/sqlite/memory 全兼容,不像历史同步只限 sqlite。
// 键 = 归一剧名|线路site_key(不同线路时间轴不同,不能混用);值 = { "<集号>|<通道>[|<部分>]": {os,oe,mv,pid,pend,bs,be,bmv,ed,emv,at} } 整剧一条。
// 必须按【集】存:每集冷开场长度不同,片头起点不同;不能按剧存一个时间。
// bs/be = 可选"开头贴片"区间(网络视听许可证/平台方片头贴片,与片头曲是两个独立可跳区间)。线上旧数据里的 v/bv/ev/src 留着不读。
// mv/emv = 片头/片尾是新算法算的,bmv = 贴片算法版本(3 才自动跳,2 只亮按钮)(合并规则见 lib/intro-marks);pid/pend = 学习对 id、待确认(第三集确认);miss/mt = 墓碑(这一集算不出来,1 定位不中 2 学不出 3 两样都不中)及时间。
// 部分 = 同一期的上/中/下(1/2/3),各用各的标记;老页面不带,写不到这些键上。
const { MARK_V: INTRO_MARK_V, BUMP_V: INTRO_BUMP_V, mergeOp: introMergeOp, mergeBump: introMergeBump, mergeOutro: introMergeOutro, applyMiss: introApplyMiss, settlePair: introSettlePair, marksForRead: introMarksForRead } = require('./lib/intro-marks');
const INTRO_TTL = 365 * 24 * 3600;   // 秒。每次写入续期
function introNormTitle(s) {
    // 与前端 _introTitleKey 保持一致：去括号内容/空格/标点,小写。改这里必须同步改前端。
    return String(s || '').replace(/[(（【\[][^)）】\]]*[)）】\]]/g, '').replace(/[\s·:：\-—_~～!！?？"'「」『』]/g, '').toLowerCase().slice(0, 60);
}
function introKey(title, site) { return introNormTitle(title) + '|' + String(site || '').slice(0, 40); }
const introLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, keyGenerator: ipKey, message: { error: '请求过于频繁' } });

// 拉取某剧某线路的全部片头/片尾标记
app.get('/api/intro/marks', introLimiter, (req, res) => {
    const title = String(req.query.title || '').trim();
    if (!title) return res.json({ marks: {} });
    // ⏭️ 跳过片头片尾(按钮和自动跳)是登录后的功能:没登录的不给标记(站上没账号可登的照旧给)
    if (!memberOrOpen(reqToken(req))) { res.set('Cache-Control', 'no-store'); return res.json({ marks: {}, needLogin: true }); }
    const map = cacheManager.get('intro', introKey(title, req.query.site)) || {};
    res.json({ marks: introMarksForRead(map) });
});

// 提交一集的片头/片尾标记(客户端音频指纹/包络自动学习)。登录站点即可提交(限流防刷)。
app.post('/api/intro/mark', introLimiter, (req, res) => {
    try {
        const b = req.body || {};
        // 站上有账号可登(accountsExist:配了访问密码,或开放访问下的机场登录)就要有效 token(与历史同步同一套;自动跳过片头是登录才有的);没账号可登的站不强求。
        //   以前看 PASSWORD_HASH_MAP 里有没有条目:没配密码的站只要有人登过 VPN 账号(动态登记进这张表),就突然全站要令牌
        if (accountsExist()) {
            const u = PASSWORD_HASH_MAP[b.token];
            if (!u) return res.status(401).json({ error: 'Invalid token' });
            if (isBanned(b.token)) return res.status(403).json({ error: 'banned' });
        }
        const title = String(b.title || '').trim();
        const site = String(b.site || '').trim();
        const ep = parseInt(b.ep, 10);
        const opProvided = b.op_start != null || b.op_end != null;
        let os = Math.round(Number(b.op_start) * 10) / 10, oe = Math.round(Number(b.op_end) * 10) / 10;
        const hasOp = opProvided && isFinite(os) && isFinite(oe);
        let ed = b.ed_start == null ? null : Math.round(Number(b.ed_start) * 10) / 10;
        const dur = b.duration == null ? null : Math.round(Number(b.duration) * 10) / 10;
        // 🧭 时间轴通道:'f'=经去广告代理(贴片/中插已剔除) / 'r'=原始(直连/nofilter)。同一集两条通道时间轴差=被删广告时长,
        //    必须分开存(键 ep|ch),否则两边互相覆盖,观众看到的是另一条时间轴的值 → "跳过片头多跳二十秒"。
        //    老客户端不带 ch → 继续用裸 ep 键(老行为)。
        const ch = b.ch === 'f' || b.ch === 'r' ? b.ch : null;
        // 校验：ep 放宽到 8 位(综艺用日期做集号,如 20240105);片头起点前 25 分钟内、时长 10~240s(挡滥用载荷;曾是 150s,修掉中段掉窗后真实片头已到 144s,新页面超限按算不出记墓碑,不会反复重算)
        if (!title || !site || !Number.isInteger(ep) || ep < 0 || ep > 99999999) return res.status(400).json({ error: 'bad params' });
        if (opProvided && (!hasOp || os < 0 || oe <= os || os > 1500 || (oe - os) < 10 || (oe - os) > 240)) return res.status(400).json({ error: 'bad range' });
        const validDur = isFinite(dur) && dur > 0 && dur <= 6 * 3600 ? dur : null;
        if (ed != null && (!isFinite(ed) || ed <= 0 || ed > 6 * 3600 || (hasOp && ed <= oe) || (validDur && (ed < validDur * 0.45 || ed > validDur - 2)))) ed = null;
        // 可选"开头贴片"区间(网络视听许可证/平台方片头贴片):必须贴近片头部(起点≤120s)、3~90s、且在片头曲之前;非法就静默丢弃不拒整单
        let bs = b.b_start == null ? null : Math.round(Number(b.b_start) * 10) / 10;
        let be = b.b_end == null ? null : Math.round(Number(b.b_end) * 10) / 10;
        if (!hasOp || bs == null || be == null || !isFinite(bs) || !isFinite(be) || bs < 0 || bs > 120 || be <= bs || (be - bs) < 3 || (be - bs) > 90 || be > os + 5) { bs = null; be = null; }
        const key = introKey(title, site);
        const map = cacheManager.get('intro', key) || {};
        // 同一期的上/中/下各用各的标记:ep 已被日期式集号占满 8 位,所以部分单独进键。老页面不带这个字段,键不变
        const part = ch && (b.part === 1 || b.part === 2 || b.part === 3) ? b.part : 0;
        const epKey = ch ? (ep + '|' + ch + (part ? '|' + part : '')) : String(ep);
        const old = map[epKey];
        // 🧭 老页面留下的裸键(不带 ch)是每条通道读取时的兜底(m[ep|ch] || m[ep]),ep|ch 一落地就把它遮住了:只写一个墓碑或片尾,旧片头按钮和片尾就都没了。
        //    所以第一次写 ep|ch 要把裸键的内容带过来。片头值怎么合只看 ep|ch 自己(old);带上部分的键没有兜底,裸键分不清是上半还是下半
        const base = old || (ch && !part ? map[String(ep)] : undefined);
        if (ed != null && !hasOp && base && base.oe > base.os && ed <= base.oe) ed = null;
        const miss = !opProvided && (b.miss === 1 || b.miss === 2 || b.miss === 3) && b.mv === INTRO_MARK_V ? b.miss : 0;   // 🪦 墓碑只来自新页面,且不能夹带时间
        if (!hasOp && ed == null && !miss) return res.status(400).json({ error: 'bad range' });
        const mv2 = b.mv === INTRO_MARK_V;
        // 学习对 id:这一对算出来的标记和包络都带它,第三集确认只认它(见 lib/intro-marks)
        const pid = mv2 && typeof b.pid === 'string' && /^[a-z0-9]{4,24}$/.test(b.pid) ? b.pid : '';
        const pend = mv2 && b.pend === 1;
        const incBump = { bs, be, mv: mv2 ? INTRO_MARK_V : 0, bmv: mv2 && b.bmv === INTRO_BUMP_V ? INTRO_BUMP_V : 0, pend };
        const incOutro = { ed, emv: b.emv === INTRO_MARK_V ? INTRO_MARK_V : 0 };
        const now = Date.now();
        let rec;
        if (hasOp) rec = introMergeOp(old, { os, oe, mv: mv2 ? INTRO_MARK_V : 0, pid, pend }, now);
        else if (miss) rec = introApplyMiss(base, miss, now);
        else rec = { ...(base || {}), os: base?.os || 0, oe: base?.oe || 0, at: now };
        map[epKey] = introMergeOutro(introMergeBump(rec, base, incBump), base, incOutro);
        if (hasOp) introSettlePair(map, epKey, { mv: mv2 ? INTRO_MARK_V : 0, pid, pend });
        if (ch && map[epKey]) map[epKey].ch = ch;
        // 单剧集数上限(防灌爆一条 KV)
        const keys = Object.keys(map);
        if (keys.length > 500) { keys.sort((a, z) => (map[a].at || 0) - (map[z].at || 0)); for (const k of keys.slice(0, keys.length - 500)) delete map[k]; }
        cacheManager.set('intro', key, map, INTRO_TTL);
        res.json({ ok: true, mark: map[epKey] || null });
    } catch (e) {
        console.error('[Intro Mark Error]', e.message);
        res.status(500).json({ error: 'server error' });
    }
});

// ========== 🎵 片头/片尾音频包络云备份：客户端学习成果(10Hz响度包络,量化Uint8→base64,约1~2KB/段)存服务器 ==========
// 为什么值得存:marks 是"时间坐标",绑死线路时间轴,不能跨线路;包络是"剧集内容音频的形状",与时间轴无关——
//   A线路学出的片头曲包络,在B线路上滑动互相关(Pearson≥0.6 实测校验)就能"定位"出 B 自己的时间点。
//   于是①新设备/清了 localStorage 免两集冷启动(只抓本集定位,流量约减半);②资源站再多,一部剧全站只需学一次。
// 键 = 归一剧名|线路(每线路一条自洽记录:开头贴片是线路特有的,跟着记录走);GET 本线路没有→借同剧其它线路(borrowed),
//   借用的包络客户端必须实测定位命中才会转正回传登记到本线路,失配自动回退冷启动学习——坏/不匹配数据自灭,不会长期占坑。
const INTRO_ENV_TTL = 365 * 24 * 3600;   // 秒。每次写入/被采用回传都会续期
const INTRO_ENV_B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const INTRO_ENV_DV = 2;   // 片头包络组件版本,与前端 IntroCore.ENV_DV 一致

// 拉取某剧某线路的包络;本线路没有时借同剧其它线路最新一条(borrowed=true)
app.get('/api/intro/env', introLimiter, (req, res) => {
    const title = String(req.query.title || '').trim();
    if (!title) return res.json({ env: null });
    const norm = introNormTitle(title);
    if (!norm) return res.json({ env: null });
    const site = String(req.query.site || '').slice(0, 40);
    // dv=新页面要的片头组件版本:本线路的片头是旧版时,顺带给一份别的线路的新版片头(片尾/贴片还用本线路的);老页面不带 dv,行为不变
    const wantDv = req.query.dv === String(INTRO_ENV_DV);
    const isNew = r => !!(r && r.d && r.dv === INTRO_ENV_DV);
    const exact = cacheManager.get('introenv', norm + '|' + site);
    if (exact && (!wantDv || isNew(exact))) return res.json({ env: exact, from: site, borrowed: false });
    let best = null, bestKey = '', bestNew = null, bestNewKey = '';
    for (const { key, value } of cacheManager.list('introenv', norm + '|')) {
        if (!value || value.v !== 2) continue;
        if ((value.at || 0) > (best ? best.at || 0 : -1)) { best = value; bestKey = key; }
        // 新版片头优先借最长的:短包络定位命中也只能跳短的一截,转正后还不会再重算(一样长才看新旧)
        const durNew = value.dur || 0, durBest = bestNew ? bestNew.dur || 0 : -1;
        if (isNew(value) && (durNew > durBest || (durNew === durBest && (value.at || 0) > (bestNew.at || 0)))) { bestNew = value; bestNewKey = key; }
    }
    if (exact) {
        const introBorrow = bestNew ? { dv: bestNew.dv, pid: bestNew.pid, peps: bestNew.peps, psite: bestNew.psite, pk: bestNew.pk, d: bestNew.d, sec: bestNew.sec, dur: bestNew.dur, maxStart: bestNew.maxStart || 0, from: bestNewKey.slice(norm.length + 1) } : undefined;
        return res.json({ env: exact, from: site, borrowed: false, introBorrow });
    }
    const pick = wantDv && bestNew ? bestNew : best, pickKey = wantDv && bestNew ? bestNewKey : bestKey;
    if (!pick) return res.json({ env: null });
    res.json({ env: pick, from: pickKey.slice(norm.length + 1), borrowed: true });
});

// 上传学习成果包络。env 字段与客户端本地记录同构:{v:2, dv, pid, peps, psite, pk, d,sec,dur,maxStart, bd,bdur,bdv, od,odur}
//   bdv=贴片包络算法版本(3 = 新算法学的,和标记的 bmv 同一个数):老页面传来的、没版本的 bd 盖不掉 bdv:3 的 bd;没版本的 bd 新页面定位出来只亮按钮
//   pid/peps=学出这条片头包络的学习对 id 和那两集的集号,在学习对之外的集定位命中才算确认(第三集确认,见 lib/intro-marks)。
//   psite/pk=学出它的线路、集号体系(d 日期 j 第N集 q 第N期):同一期在别的线路上可能是另一个数字,集号比得上才算确认,客户端判(IntroCore.pairWitness),转正登记到别的线路也不变。
//   dv=片头组件版本(新算法=2;片尾算法没变,贴片看 bdv,记录级 v 仍是 2,老页面照样能读能传):老页面传来的 d 盖不掉新版 d,新版 d 可以盖旧版 d。
//   d=片头曲包络 bd=开头贴片包络 od=片尾包络(都是 base64(Uint8) 10Hz 采样;量化不损 Pearson——尺度无关)。
// 组件级合并:来的组件覆盖,没带的组件保留旧值(先学出片头、后学出片尾的两次上传互不 clobber)。
app.post('/api/intro/env', introLimiter, (req, res) => {
    try {
        const b = req.body || {};
        // 同 /api/intro/mark:站上有账号可登就要有效 token
        if (accountsExist()) {
            const u = PASSWORD_HASH_MAP[b.token];
            if (!u) return res.status(401).json({ error: 'Invalid token' });
            if (isBanned(b.token)) return res.status(403).json({ error: 'banned' });
        }
        const title = String(b.title || '').trim();
        const site = String(b.site || '').trim().slice(0, 40);
        const e = b.env || {};
        if (!title || !introNormTitle(title) || !site || e.v !== 2) return res.status(400).json({ error: 'bad params' });
        // 逐组件校验:base64 字符集 + 长度上限(10Hz 包络≈10B/s;片头包络经跨空洞续接可到几百秒,给到 400s)
        //   + 秒数与包络字节数一致性(声称 150s 却只有 10s 数据的畸形载荷直接拒)
        const num = (x, lo, hi) => { const n = Math.round(Number(x) * 10) / 10; return isFinite(n) && n >= lo && n <= hi ? n : null; };
        const bytesOf = s => Math.floor(s.length * 3 / 4) - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);
        const b64 = (s, max, sec) => (typeof s === 'string' && s.length >= 40 && s.length <= max && INTRO_ENV_B64.test(s) && sec != null && Math.abs(bytesOf(s) / 10 - sec) <= 3) ? s : null;
        const rec = { v: 2, at: Date.now() };
        const sec = num(e.sec, 10, 400), dur = num(e.dur, 10, 250), d = b64(e.d, 5600, sec);
        if (d && dur) {
            rec.d = d; rec.sec = sec; rec.dur = dur; rec.maxStart = num(e.maxStart, 0, 1500) || 0;
            if (e.dv === INTRO_ENV_DV) {
                rec.dv = INTRO_ENV_DV;
                if (typeof e.pid === 'string' && /^[a-z0-9]{4,24}$/.test(e.pid) && Array.isArray(e.peps) && e.peps.length === 2 && e.peps.every(x => Number.isInteger(x) && x >= 0 && x <= 99999999)) {
                    rec.pid = e.pid; rec.peps = e.peps;
                    if (typeof e.psite === 'string' && e.psite.length >= 1 && e.psite.length <= 40) rec.psite = e.psite;
                    if (e.pk === 'd' || e.pk === 'j' || e.pk === 'q') rec.pk = e.pk;
                }
            }
        }
        const bdur = num(e.bdur, 3, 90), bd = b64(e.bd, 1200, bdur);
        if (bd) { rec.bd = bd; rec.bdur = bdur; if (e.bdv === INTRO_BUMP_V) rec.bdv = INTRO_BUMP_V; }
        const odur = num(e.odur, 10, 160), od = b64(e.od, 2400, odur);
        if (od) { rec.od = od; rec.odur = odur; }
        if (!rec.d && !rec.od) return res.status(400).json({ error: 'no payload' });
        const key = introNormTitle(title) + '|' + site;
        const old = cacheManager.get('introenv', key);
        if (old && old.v === 2) {
            if (old.d && (!rec.d || (old.dv === INTRO_ENV_DV && rec.dv !== INTRO_ENV_DV))) {
                rec.d = old.d; rec.sec = old.sec; rec.dur = old.dur; rec.maxStart = old.maxStart || 0;
                if (old.dv) rec.dv = old.dv; else delete rec.dv;
                if (old.pid) { rec.pid = old.pid; rec.peps = old.peps; if (old.psite) rec.psite = old.psite; if (old.pk) rec.pk = old.pk; }
            }
            if (old.bd && (!rec.bd || (old.bdv === INTRO_BUMP_V && rec.bdv !== INTRO_BUMP_V))) { rec.bd = old.bd; rec.bdur = old.bdur; if (old.bdv) rec.bdv = old.bdv; else delete rec.bdv; }
            if (!rec.od && old.od) { rec.od = old.od; rec.odur = old.odur; }
        }
        cacheManager.set('introenv', key, rec, INTRO_ENV_TTL);
        res.json({ ok: true });
    } catch (e) {
        console.error('[Intro Env Error]', e.message);
        res.status(500).json({ error: 'server error' });
    }
});

// ========== 求片 API（用户提交想看的剧；站长后台贴磁力/下载链接履行）==========
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const REQ_DB_OK = () => cacheManager.type === 'sqlite' && cacheManager.db;

// ========== 用户统计/封禁 助手 ==========
// 记录用户活跃(last_active)、登录(last_login)、身份标签(label=email,只收和机场令牌对得上的,见 v2bLabelOf)。在历史同步/求片/登录处调用。
function touchUser(token, opts) {
    opts = opts || {};
    if (!REQ_DB_OK() || !token) return;
    try {
        const now = Date.now();
        const label = v2bLabelOf(token, opts.label) || null;
        const exists = cacheManager.db.prepare('SELECT 1 FROM user_stats WHERE user_token = ?').get(token);
        if (exists) {
            // first_seen 可能为空(后台封禁时给没记录的 token 插的行),第一次真活跃时补上
            cacheManager.db.prepare('UPDATE user_stats SET last_active = ?, first_seen = COALESCE(first_seen, ?), last_login = COALESCE(?, last_login), label = COALESCE(?, label) WHERE user_token = ?')
                .run(now, now, opts.login ? now : null, label, token);
        } else {
            cacheManager.db.prepare('INSERT INTO user_stats (user_token, label, first_seen, last_login, last_active, banned) VALUES (?, ?, ?, ?, ?, 0)')
                .run(token, label, now, opts.login ? now : null, now);
        }
    } catch (e) { /* 统计失败不影响主流程 */ }
}
// 清掉以前贴错的身份标签:和令牌对不上的 user_stats.label / content_requests.user_label 置空,
//   后台回落成「独立密码: xxx」/「v2board用户#…」,真机场用户下次同步/登录会按自己的邮箱补回。幂等,每次启动扫一遍(只看有标签的行)。
function cleanMismatchedLabels() {
    if (!REQ_DB_OK()) return;
    try {
        const db = cacheManager.db;
        const clrUser = db.prepare('UPDATE user_stats SET label = NULL WHERE user_token = ?');
        const clrReq = db.prepare('UPDATE content_requests SET user_label = NULL WHERE id = ?');
        let nu = 0, nr = 0;
        db.transaction(() => {
            for (const r of db.prepare("SELECT user_token, label FROM user_stats WHERE label IS NOT NULL AND label != ''").all()) {
                if (!v2bLabelOf(r.user_token, r.label)) { clrUser.run(r.user_token); nu++; }
            }
            for (const r of db.prepare("SELECT id, user_token, user_label FROM content_requests WHERE user_label IS NOT NULL AND user_label != ''").all()) {
                if (!v2bLabelOf(r.user_token, r.user_label)) { clrReq.run(r.id); nr++; }
            }
        })();
        if (nu || nr) console.log(`[身份标签] 清掉和令牌对不上的: 用户 ${nu} 行, 求片 ${nr} 行`);
    } catch (e) { console.warn('[身份标签] 清理失败:', e.message); }
}
setImmediate(cleanMismatchedLabels);
function isBanned(token) {
    if (!REQ_DB_OK() || !token) return false;
    try { const r = cacheManager.db.prepare('SELECT banned FROM user_stats WHERE user_token = ?').get(token); return !!(r && r.banned); }
    catch (e) { return false; }
}
// 恒定时间比较 ADMIN_TOKEN（后台接口会吐出全站独立密码明文，避免计时侧信道猜令牌）
function adminTokenMatch(provided) {
    if (!ADMIN_TOKEN || !provided) return false;
    const a = Buffer.from(String(provided)), b = Buffer.from(ADMIN_TOKEN);
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

// 求片海报只收 TMDB:路径 '/xxx.jpg' 或 image.tmdb.org 的完整地址(统一存成路径,后台经 /api/tmdb-image 代理显示)。
//   其它地址一律存空 —— 后台会渲染海报,任意外链 = 站长一打开求片页,IP/UA/查看时间就送到提交者的服务器。
//   文件名规则与 /api/tmdb-image 的白名单一致。
function tmdbPosterPath(p) {
    const s = String(p || '').trim();
    if (/^\/[A-Za-z0-9]+\.(jpg|jpeg|png|webp)$/i.test(s)) return s;
    const m = s.match(/^https?:\/\/image\.tmdb\.org\/t\/p\/[A-Za-z0-9]+\/([A-Za-z0-9]+\.(?:jpg|jpeg|png|webp))$/i);
    return m ? '/' + m[1] : '';
}

// 📣 反馈中心:求片 / 播放问题 / 其他建议,同一张 content_requests 表(kind 区分,老行为空 = 求片),接口还是这几个。
//   · 登录用户按令牌;没登录的访客按本机随机生成的 anon 键(只存它的哈希 'anon:…',回复只在同一台设备「我的反馈」里看得到)。
//     整站登录墙开着(配了访问密码、没开开放访问)时访客进不来,接口也不收访客的。
//   · 限流:每 IP 每分钟 6 次(express-rate-limit);访客按 IP(加盐哈希)每小时 3 条、每天 10 条,全站访客每天合计 300 条;
//     登录用户每人每天 20 条;没处理完的求片每人 3 条(老规矩)、播放问题 + 其他建议合计 5 条。
//   · 邮箱(选填,email):有回复时发邮件提醒;不填就只在站内看。补充信息重新提交时(refill = 原来那条的 id)没另填就沿用原来留的。
//     库里存原文(站长后台看得到),用户自己的「我的反馈」里只回打码的。
const FB_KINDS = ['request', 'playback', 'other'];
const FB_CATS = ['stall', 'fail', 'audio', 'ad', 'danmaku', 'wrong', 'other'];   // 卡顿 / 播不了 / 声音 / 广告 / 弹幕错位 / 内容集数不对 / 其他
const FB_STATUSES = ['pending', 'processing', 'need_info', 'fulfilled', 'rejected'];
const FB_ANON_RE = /^[A-Za-z0-9_-]{16,64}$/;
const FB_ANON_DAILY_CAP = 300;
// 📣 反馈中心总开关(站长后台「反馈」页顶上那一行,改了立刻生效):
//   开 = 首页右下角「反馈」按钮、播放页「反馈」按钮 / 齿轮「反馈问题」、能报播放问题 / 提建议、没登录也能提交(整站登录墙开着时除外)
//   关 = 只剩原来的求片(要登录);已经收到的反馈后台照常能看能回。
//   存 cache.db 的 feedback_settings(k='on','1' / '0');没设过 = FEEDBACK_DEFAULT_ON(这个分支默认开;main 默认关:自部署一般是自用)
const FEEDBACK_DEFAULT_ON = true;
let _fbOn = null, _fbOnAt = 0, _fbTable = null;
function fbSettingsDb() {
    const d = REQ_DB_OK() ? cacheManager.db : null;
    if (d && _fbTable !== d) { d.exec('CREATE TABLE IF NOT EXISTS feedback_settings (k TEXT PRIMARY KEY, v TEXT)'); _fbTable = d; }
    return d;
}
function feedbackSaved() {
    try { const d = fbSettingsDb(); const r = d && d.prepare("SELECT v FROM feedback_settings WHERE k = 'on'").get(); return r ? r.v : null; } catch (e) { return null; }
}
function feedbackOn() {
    if (!ADMIN_TOKEN || !REQ_DB_OK()) return false;   // 没 ADMIN_TOKEN = 求片 / 反馈整个关;没 sqlite 存不了
    const t = Date.now();
    if (_fbOn === null || t - _fbOnAt > 30e3) {
        const v = feedbackSaved();
        _fbOn = v === '1' ? true : v === '0' ? false : FEEDBACK_DEFAULT_ON;
        _fbOnAt = t;
    }
    return _fbOn;
}
const fbAnonToken = (k) => 'anon:' + crypto.createHash('sha256').update('fb|' + k).digest('hex').slice(0, 32);
const fbIpHash = (req) => crypto.createHash('sha256').update('fbip|' + ADMIN_TOKEN + '|' + (getClientIP(req) || req.ip || '')).digest('hex').slice(0, 16);
// 自动带上的播放信息:只收白名单里的键、只收字符串 / 数字 / 布尔,字符串按键截断(数字给 0 = 不收字符串)
const FB_CTX_KEYS = {
    title: 200, ep: 100, epIdx: 0, epTotal: 0, line: 100, site: 80, res: 20, w: 0, h: 0, t: 0, dur: 0, url: 1000, chan: 30, info: 120,
    err: 200, rs: 0, ns: 0, buf: 0, paused: 0, muted: 0, amute: 0, vol: 0, dm: 0, dmOff: 0, adcut: 60, ua: 400, dev: 40, scr: 40, net: 20,
    lang: 20, tz: 60, theme: 40, sw: 40, page: 300, app: 40, logged: 0, at: 0, live: 0, gate: 20,   // gate = 'daily':今天的免费时间用完了,没在放
    sk: 0, rate: 0, bufr: 80, fr: 0, cast: 0, pm: 30, clk: 60   // 查「卡在 0 秒」:拖动中 / 倍速 / 缓冲区间 / 已解帧数 / 投屏 / 全屏画中画 / 原生时钟冻住
};
function fbCleanCtx(c) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return '';
    const o = {};
    for (const k of Object.keys(FB_CTX_KEYS)) {
        if (!Object.prototype.hasOwnProperty.call(c, k)) continue;
        const v = c[k], max = FB_CTX_KEYS[k];
        if (typeof v === 'boolean') o[k] = v;
        else if (typeof v === 'number' && Number.isFinite(v)) o[k] = Math.round(v * 100) / 100;
        else if (typeof v === 'string' && max > 0) { const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max); if (s) o[k] = s; }
    }
    const s = JSON.stringify(o);
    return s === '{}' ? '' : s;
}
// 这次请求是谁的:{ owners: [令牌…], err } —— 带了 token 就必须有效(无效 401,不悄悄退成访客,免得记到别人名下);
//   mine / cancel 可以同时带 token + anon(登录前在这台设备交过的反馈,登录后也看得到)
function fbOwners(src, allowBoth) {
    const token = src && src.token, anon = src && src.anon;
    const owners = [];
    if (token) {
        if (!ownToken(token)) return { err: [401, { error: 'Invalid token' }] };
        if (isBanned(token)) return { err: [403, { error: 'banned', banned: true }] };
        owners.push(token);
    }
    if ((allowBoth || !owners.length) && typeof anon === 'string' && FB_ANON_RE.test(anon)) owners.push(fbAnonToken(anon));
    if (!owners.length) return { err: [401, { error: 'Missing token' }] };
    return { owners };
}
//   每分钟 6 次只管没带有效令牌的(访客 / 乱发的);登录用户有每天 20 条兜着
const feedbackBurst = rateLimit({
    windowMs: 60 * 1000, max: 6, legacyHeaders: false, keyGenerator: ipKey,
    skip: (req) => ownToken(req.body && req.body.token),
    handler: rateLimitedNoStore({ error: '提交太频繁了，歇一会儿再试' })
});

// 邮箱域名收不收信:只有明确「没有这个域名 / 没有收信服务器」才算不收(多半是打错了,发出去会退信);查不出来的一律放行
async function mailDomainOk(email) {
    if (/^off$/i.test(process.env.SMTP_SECURE || '')) return true;   // 本机测试:不查 DNS
    const dns = require('dns').promises, host = email.split('@')[1];
    const slow = new Promise((r) => { const t = setTimeout(() => r(true), 2500); if (t.unref) t.unref(); });
    const none = (e) => !!e && (e.code === 'ENOTFOUND' || e.code === 'ENODATA');
    const ask = dns.resolveMx(host).then((mx) => mx.some(x => x.exchange && x.exchange !== '.'),
        (e) => none(e) ? dns.resolve4(host).then(() => true, (e2) => !none(e2)) : true);   // 没 MX 但有 A 记录的也能收
    return Promise.race([ask, slow]).catch(() => true);
}

// 提交求片 / 反馈
app.post('/api/requests', feedbackBurst, async (req, res, next) => {
    const raw = feedbackMail && feedbackMail.enabled() && req.body ? String(req.body.email || '').trim() : '';
    req.fbEmail = '';
    if (!raw) return next();
    const email = feedbackMail.cleanEmail(raw);
    if (!email) return res.status(400).json({ error: '邮箱格式不对，检查一下；不想留邮箱就清空' });
    if (!await mailDomainOk(email)) return res.status(400).json({ error: '@' + email.split('@')[1] + ' 收不了信，看看邮箱是不是打错了；不想留邮箱就清空' });
    req.fbEmail = email;
    next();
}, (req, res) => {
    if (!ADMIN_TOKEN) return res.status(403).json({ error: '求片功能未开启' });  // 未配 ADMIN_TOKEN = 功能关闭
    const b = req.body || {};
    const kind = FB_KINDS.includes(b.kind) ? b.kind : 'request';
    const { name, tmdb_id, poster, note, label, year, aka, cast } = b;
    const who = fbOwners(b, false);
    if (who.err) return res.status(who.err[0]).json(who.err[1]);
    const owner = who.owners[0], isAnon = owner.startsWith('anon:');
    if (kind !== 'request' && !feedbackOn()) return res.status(403).json({ error: '站长没有开启问题反馈' });
    if (isAnon && (wallOn() || !feedbackOn())) return res.status(401).json({ error: '请先登录', need_login: true });
    const ctx = kind !== 'request' ? fbCleanCtx(b.ctx) : '';   // 其他建议也带(只有设备 / 浏览器 / 页面这些),界面问题好复现
    let title = String(name || '').trim();
    const noteS = String(note || '').trim().slice(0, 500);
    if (kind === 'playback' && !title) { try { title = String((JSON.parse(ctx || '{}').title) || '').trim(); } catch (e) { } }
    if (kind === 'other' && !title) title = noteS.split('\n')[0].slice(0, 40);
    if (kind === 'other' && noteS.length < 2) return res.status(400).json({ error: '写一句你的建议吧' });
    if (!title) return res.status(400).json({ error: kind === 'request' ? 'Missing token or name' : '缺少片名' });
    if (!REQ_DB_OK()) return res.json({ ok: false, message: 'SQLite not available' });
    if (!isAnon) touchUser(owner, { label });  // 记录活跃 + 身份标签(email)
    try {
        const db = cacheManager.db, now = Date.now(), ipH = fbIpHash(req);
        if (isAnon) {
            // 只数同一 IP 上访客交的(登录用户在同一个网络里交的不算进访客的份)
            const c = db.prepare("SELECT COALESCE(SUM(created_at > ?), 0) h, COUNT(*) d FROM content_requests WHERE ip_hash = ? AND created_at > ? AND user_token >= 'anon:' AND user_token < 'anon;'").get(now - 3600e3, ipH, now - 86400e3);
            if (c.h >= 3) return res.status(429).json({ error: '没登录每小时最多提交 3 条，登录后不受这个限制' });
            if (c.d >= 10) return res.status(429).json({ error: '没登录每天最多提交 10 条，登录后不受这个限制' });
            const g = db.prepare("SELECT COUNT(*) n FROM content_requests WHERE user_token >= 'anon:' AND user_token < 'anon;' AND created_at > ?").get(now - 86400e3).n;
            if (g >= FB_ANON_DAILY_CAP) return res.status(429).json({ error: '今天没登录的反馈太多了，登录后再提交吧' });
        } else {
            const d = db.prepare('SELECT COUNT(*) n FROM content_requests WHERE user_token = ? AND created_at > ?').get(owner, now - 86400e3).n;
            if (d >= 20) return res.status(429).json({ error: '今天提交得太多了，明天再来吧' });
        }
        if (kind === 'request') {
            // 防刷：单用户待处理(pending)上限 3
            const pending = db.prepare("SELECT COUNT(*) c FROM content_requests WHERE user_token = ? AND COALESCE(kind, 'request') = 'request' AND status = 'pending'").get(owner).c;
            if (pending >= 3) return res.status(429).json({ error: '最多同时有 3 条待处理的求片，请等已有的处理完或先撤销' });
        } else {
            const open = db.prepare("SELECT COUNT(*) c FROM content_requests WHERE user_token = ? AND COALESCE(kind, 'request') != 'request' AND status IN ('pending', 'processing')").get(owner).c;
            if (open >= 5) return res.status(429).json({ error: '最多同时有 5 条没处理完的反馈，等处理完或先撤销几条' });
        }
        const mailOn = !!(feedbackMail && feedbackMail.enabled());
        let email = req.fbEmail || '';
        if (mailOn && !email && b.refill) { const old = db.prepare('SELECT email FROM content_requests WHERE id = ? AND user_token = ?').get(Number(b.refill) || 0, owner); email = (old && old.email) || ''; }
        const info = db.prepare(`INSERT INTO content_requests (user_token, user_label, name, tmdb_id, poster, note, year, aka, cast_info, status, created_at, updated_at, kind, category, ctx, ip_hash, email, site)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            owner, isAnon ? '' : v2bLabelOf(owner, label).slice(0, 120), title.slice(0, 200),
            kind === 'request' ? String(tmdb_id || '').slice(0, 40) : '', kind === 'request' ? tmdbPosterPath(poster) : '', noteS,
            kind === 'request' ? String(year || '').slice(0, 20) : '', kind === 'request' ? String(aka || '').slice(0, 200) : '',
            kind === 'request' ? String(cast || '').slice(0, 200) : '', now, now,
            kind, kind === 'playback' ? (FB_CATS.includes(b.category) ? b.category : 'other') : '', ctx, ipH, email, mailOn ? feedbackMail.siteOf(req) : '');
        if (userStats) userStats.invalidate();   // 📊 后台概览/用户列表的求片数有 20s 缓存
        res.json({ ok: true, id: info.lastInsertRowid });
    } catch (e) { console.error('[求片提交]', e.message); res.status(500).json({ error: 'Database error' }); }
});

// 撤销自己的求片 / 反馈（仅限本人；pending 或 need_info 可撤销）→ 让"上限 3"不至于把人卡死，
// 也用于 need_info 补充重提时清掉旧的那条（避免同片堆积孤儿记录）。已履行/已拒绝/处理中的不可删。
app.post('/api/requests/cancel', (req, res) => {
    const b = req.body || {};
    const who = fbOwners(b, true);
    if (who.err) return res.status(who.err[0]).json(who.err[1]);
    const id = b.id;
    if (!REQ_DB_OK() || !id) return res.status(400).json({ error: 'Bad request' });
    try {
        const o = who.owners;
        const info = cacheManager.db.prepare(`DELETE FROM content_requests WHERE id = ? AND user_token IN (?, ?) AND status IN ('pending', 'need_info')`).run(id, o[0], o[1] || o[0]);
        if (info.changes && userStats) userStats.invalidate();
        res.json({ ok: true, deleted: info.changes });
    } catch (e) { res.status(500).json({ error: 'Database error' }); }
});

// 我的求片 / 反馈(登录了也带上这台设备登录前用访客身份交的)
app.get('/api/requests/mine', (req, res) => {
    const who = fbOwners(req.query || {}, true);
    if (who.err) return res.status(who.err[0]).json(who.err[1]);
    if (!REQ_DB_OK()) return res.json({ requests: [] });
    try {
        const o = who.owners;
        const rows = cacheManager.db.prepare(`SELECT id, name, tmdb_id, poster, note, year, aka, cast_info, status, fulfill_link, fulfill_note, created_at, updated_at,
            COALESCE(kind, 'request') kind, category, ctx, user_token, user_label, email
            FROM content_requests WHERE user_token IN (?, ?) ORDER BY created_at DESC LIMIT 100`).all(o[0], o[1] || o[0]);
        for (const r of rows) {
            r.mail_to = feedbackMail ? feedbackMail.maskedFor(r) : '';   // ✉️ 回复会发到哪(打码)
            delete r.user_token; delete r.user_label; delete r.email;
        }
        res.json({ requests: rows });
    } catch (e) { res.status(500).json({ error: 'Database error' }); }
});

// 🏠 首页用豆瓣:GET /api/home/douban?row=&page=;站长切换 GET / POST /api/admin/home-source { source: 'tmdb' | 'douban' | null }(见 lib/home-douban)
homeDouban.registerRoutes(app, { adminOk: (req) => adminTokenMatch(req.headers['x-admin-token'] || (req.body && req.body.admin)) });
if (!process.env.VERCEL) homeDouban.start();

// 📣 站长:反馈中心开关 —— GET 看现状;POST { enabled: true | false | null }(null = 回到默认)
function feedbackState() {
    const v = feedbackSaved();
    return { enabled: feedbackOn(), saved: v === '1' ? true : v === '0' ? false : null, default: FEEDBACK_DEFAULT_ON, dbOk: !!REQ_DB_OK() };
}
app.get('/api/admin/feedback', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!adminTokenMatch(req.headers['x-admin-token'])) return res.status(403).json({ error: 'Forbidden' });
    res.json(feedbackState());
});
app.post('/api/admin/feedback', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!adminTokenMatch(req.headers['x-admin-token'] || (req.body && req.body.admin))) return res.status(403).json({ error: 'Forbidden' });
    const e = req.body && req.body.enabled;
    if (e !== true && e !== false && e !== null) return res.status(400).json({ error: 'enabled 只能是 true / false / null' });
    try {
        const d = fbSettingsDb();
        if (!d) return res.status(503).json({ error: '没有 sqlite,存不了这个开关' });
        if (e === null) d.prepare("DELETE FROM feedback_settings WHERE k = 'on'").run();
        else d.prepare("INSERT INTO feedback_settings (k, v) VALUES ('on', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(e ? '1' : '0');
        _fbOn = null;   // 立刻生效
        res.json(feedbackState());
    } catch (err) { console.error('[反馈开关]', err.message); res.status(500).json({ error: 'Database error' }); }
});

// 站长：列出全部求片（用 ADMIN_TOKEN 鉴权）
app.get('/api/requests/admin', (req, res) => {
    // 优先从请求头取令牌(避免 ADMIN_TOKEN 落入访问日志/Referer/浏览器历史)；兼容旧的 query 传参
    const admin = req.headers['x-admin-token'] || req.query.admin;
    if (!adminTokenMatch(admin)) return res.status(403).json({ error: 'Forbidden' });
    if (!REQ_DB_OK()) return res.json({ requests: [] });
    try {
        const status = req.query.status;
        const rows = status
            ? cacheManager.db.prepare(`SELECT * FROM content_requests WHERE status = ? ORDER BY created_at DESC LIMIT 500`).all(status)
            : cacheManager.db.prepare(`SELECT * FROM content_requests ORDER BY (status='pending') DESC, created_at DESC LIMIT 500`).all();
        // 加上求片人身份(邮箱/独立密码/token前缀)，方便站长确认是谁提的
        rows.forEach(r => { r.identity = userIdentity(r.user_token, r.user_label); });
        res.json({ requests: rows });
    } catch (e) { res.status(500).json({ error: 'Database error' }); }
});

// 站长：履行/更新求片（贴链接、改状态、删除）
app.post('/api/requests/admin', (req, res) => {
    const { admin, id, action, status, fulfill_link, fulfill_note } = req.body || {};
    if (!adminTokenMatch(admin)) return res.status(403).json({ error: 'Forbidden' });
    if (!REQ_DB_OK() || !id) return res.status(400).json({ error: 'Bad request' });
    try {
        // 📊 改完都清统计缓存:否则后台概览"待处理求片"、用户的求片数要过 20s 才变(批量接口/封禁早就清了)
        if (action === 'delete') {
            cacheManager.db.prepare('DELETE FROM content_requests WHERE id = ?').run(id);
            if (userStats) userStats.invalidate();
            return res.json({ ok: true, deleted: true });
        }
        // ✉️ 补发 / 再发一次提醒邮件(状态没变时不会自动发)
        if (action === 'mail') {
            const ok = !!(feedbackMail && feedbackMail.resend(id));
            return res.json(ok ? { ok: true, mail: feedbackMail.infoById(id) } : { ok: false, error: '发不了：这条还没回复，或者没有能用的邮箱' });
        }
        const st = FB_STATUSES.includes(status) ? status : 'fulfilled';   // processing = 处理中(反馈中心加的)
        const prev = cacheManager.db.prepare('SELECT user_token, name, status, kind FROM content_requests WHERE id = ?').get(id);
        cacheManager.db.prepare(`UPDATE content_requests SET status = ?, fulfill_link = ?, fulfill_note = ?, updated_at = ? WHERE id = ?`)
            .run(st, String(fulfill_link || '').slice(0, 2000), String(fulfill_note || '').slice(0, 500), Date.now(), id);
        if (userStats) userStats.invalidate();
        // 🔔 状态真的变了才推送(只改链接/说明不打扰)
        if (prev && prev.status !== st) notifyRequestStatus({ id, user_token: prev.user_token, name: prev.name, kind: prev.kind, from: prev.status, to: st });
        res.json({ ok: true, mail: feedbackMail ? feedbackMail.infoById(id) : null });
    } catch (e) { console.error('[求片履行]', e.message); res.status(500).json({ error: 'Database error' }); }
});

// ========== 站长后台：用户统计 / 封禁（均 ADMIN_TOKEN 鉴权，仅 网址#admin 用得到）==========
const adminAuthed = (req) => {
    const t = req.headers['x-admin-token'] || req.query.admin || (req.body && req.body.admin);
    return adminTokenMatch(t);
};

// ========== 🌐 站长后台「开放 / SEO」页:开放访问开关、搜索引擎验证码、SEO 状态、没登录的流量 ==========
//   运行时设置 → lib/site-settings(cache.db 的 site_settings 表,改了立刻生效;没 sqlite 只在内存,重启回到环境变量)
//   流量计数 → lib/traffic-stats(按北京时间的天只存计数;访客去重只用 HMAC(当天随机盐, IP|UA),不存 IP / UA)
//   GET  /api/admin/growth           现状(要 ADMIN_TOKEN,同其它后台接口)
//   POST /api/admin/growth/settings  { openAccess?: true | false | null, verify?: { google?, bing?, baidu? } } → 改完的现状;null / 空 = 跟环境变量
//   POST /api/stats/anon-play        没登录的人在开放访问下真播了 ~30 秒(前端每个 剧+集 每次打开页面最多报一次)→ 一律 204
//   访客在 /api/auth/check 记(首页 / 电视版每次加载调一次);登录在 VPN 账号登录、独立密码登录、扫码确认三处记
try {
    siteSettings = require('./lib/site-settings').createSiteSettings({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        log: (...a) => console.warn('[SiteSettings]', ...a)
    });
    // 验证码变了 → 首页整页缓存作废(下次请求按新值重做,压好的 br / gzip 一起丢)
    siteSettings.onChange((k) => { if (/^verify_/.test(k)) _spaCache.hosts.clear(); });
    const o = siteSettings.get('open_access');
    if (o === '1' || o === '0') console.log(`[System] 开放访问:后台「开放 / SEO」页设成了${o === '1' ? '开' : '关'}(盖过环境变量 OPEN_ACCESS)`);
} catch (e) { console.warn('[SiteSettings] 模块加载失败,开放访问 / 验证码只看环境变量:', e.message); siteSettings = null; }
try {
    trafficStats = require('./lib/traffic-stats').createTrafficStats({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        log: (...a) => console.warn('[Traffic]', ...a)
    });
    if (!process.env.VERCEL) trafficStats.start();   // 每 60 秒写一次库 + 进程退出时再写一次
} catch (e) { console.warn('[Traffic] 模块加载失败,不记没登录的流量:', e.message); trafficStats = null; }

// 流量模块没加载时的空报表(形状同 lib/traffic-stats 的 report:最近 n 天,今天在最前)
function emptyTrafficReport(n) {
    const t = Date.now(), days = [];
    for (let i = 0; i < n; i++) days.push({ day: new Date(t + 8 * 3600e3 - i * 86400e3).toISOString().slice(0, 10), visitors: 0, anonPlays: 0, logins: 0, loginsV2b: 0, loginsPwd: 0, loginsQr: 0 });
    return { today: Object.assign({}, days[0]), days };
}
// 后台要的现状(GET 和改完设置都回这个)
function growthState(req) {
    let o = null;
    try { o = siteSettings ? siteSettings.get('open_access') : null; } catch (e) { o = null; }
    let seoSt = null;
    if (seo) { try { seoSt = seo.status() || null; } catch (e) { seoSt = null; } }
    let traffic = null;
    if (trafficStats) { try { traffic = trafficStats.report(30); } catch (e) { traffic = null; } }
    let inSt = null;
    if (indexNow) { try { inSt = indexNow.status() || null; } catch (e) { inSt = null; } }
    return {
        openAccess: {
            effective: openAccessOn(),
            env: OPEN_ACCESS_ENV,
            override: o === '1' ? true : o === '0' ? false : null,
            // 站上有没有能登的账号(配了访问密码,或这个分支的 VPN 账号登录);跟开关无关 —— 没有的话开了开放访问也只是"不用登录"
            accounts: ACCESS_PASSWORDS.length > 0 || V2BOARD_LOGIN
        },
        verify: seoVerifyCodes(),
        siteUrl: String(getSiteUrl(req) || '').replace(/\/+$/, ''),
        seo: seoSt,
        traffic: traffic || emptyTrafficReport(30),
        // 🔔 IndexNow 现状(lib/seo-indexnow 的 status():开没开 / 为什么没开、密钥、今天交了多少、最近一次的结果);模块没加载 = null
        indexnow: inSt,
        // 🎁 注册送会员(lib/signup-member):送几天、多少账号用过、后来多少买了套餐
        signup: signupMember.stats(),
        // 🎁 邀请加时长(lib/invite):多少设备打开过 / 分享了,带来几个新朋友、几个看满 5 分钟
        invite: invite.stats()
    };
}
app.get('/api/admin/growth', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    res.json(growthState(req));
});
// 验证码:只填 <meta content="…"> 里那串(Google / 必应 / 百度的码只有这些字符),逗号隔开可填多个
const GROWTH_VERIFY_RE = /^[A-Za-z0-9_\-=.,:+/]*$/;
const GROWTH_VERIFY_NAME = { google: 'Google', bing: '必应', baidu: '百度' };
app.post('/api/admin/growth/settings', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!siteSettings) return res.status(503).json({ error: '设置模块没加载,只能改环境变量' });
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const ops = [];   // 先全部校验,都对了才一起改(有一项不对就一项都不改)
    if (b.openAccess !== undefined) {
        if (b.openAccess !== true && b.openAccess !== false && b.openAccess !== null) return res.status(400).json({ error: 'openAccess 只能是 true(开)/ false(关)/ null(跟环境变量)' });
        ops.push(['open_access', b.openAccess === null ? null : (b.openAccess ? '1' : '0')]);
    }
    if (b.verify !== undefined && b.verify !== null) {
        if (typeof b.verify !== 'object' || Array.isArray(b.verify)) return res.status(400).json({ error: 'verify 要是 { google, bing, baidu }' });
        for (const k of Object.keys(SEO_VERIFY_ENV)) {
            if (!Object.prototype.hasOwnProperty.call(b.verify, k)) continue;
            const raw = b.verify[k] === null ? '' : b.verify[k], name = GROWTH_VERIFY_NAME[k];
            if (typeof raw !== 'string') return res.status(400).json({ error: name + ' 验证码要是字符串' });
            const v = raw.trim();
            if (v.length > 200) return res.status(400).json({ error: name + ' 验证码太长(最多 200 个字符)' });
            if (!GROWTH_VERIFY_RE.test(v)) {
                return res.status(400).json({ error: /<meta|content\s*=/i.test(v) ? name + ':只填 content="…" 引号里那串码,不要整段 <meta> 标签'
                    : name + ' 验证码只能有字母、数字和 _ - = . , : + /(多个用逗号隔开,不要空格)' });
            }
            ops.push(['verify_' + k, v || null]);
        }
    }
    try { for (const [k, v] of ops) siteSettings.set(k, v); }
    catch (e) { return res.status(500).json({ error: e.message }); }
    // 日志只写改了哪几项,不写验证码本身
    if (ops.length) console.log('[SiteSettings] 站长改了:', ops.map(([k, v]) => k + '=' + (v === null ? '(跟环境变量)' : k === 'open_access' ? v : '已填')).join(', '));
    res.json(growthState(req));
});
// 🚫 SEO 下架(版权投诉),都要 ADMIN_TOKEN:
//   GET  /api/admin/seo/block → seo.blocked() 原样([{ type, id, name, reason, at }])
//   POST /api/admin/seo/block { action: 'block' | 'unblock', url_or_id: 'https://站点/tv/123' | 'tv/123' | 'movie/456', reason? }
//        → { ok, action, type, id, items: 下架后的列表 }。下架的片子回 410,从站点地图 / 列表页 / 首页 / 页底 / ?play= 的 canonical 里消失,
//        也不会再被现查认回来(lib/seo 的 seo_block 表);整部剧下架(贴分集页网址也按整部剧算)。
//        改完把它的落地页交给 IndexNow(410 也要告诉搜索引擎)、首页整页缓存作废(首页片单 / 页底链接里可能有它)
// 网址 / 「tv/123」/「movie:456」/ TMDB 网址(…/tv/123-名字)→ { type, id };认不出 = null
function parseSeoTarget(v) {
    let s = String(v == null ? '' : v).trim();
    if (!s || s.length > 500) return null;
    if (/^https?:\/\//i.test(s)) { try { s = new URL(s).pathname; } catch (e) { return null; } }
    s = s.split(/[?#]/)[0];
    const m = /^\/?(tv|movie)[/:](\d{1,9})(?:-[^/]*)?(?:\/(?:season\/)?\d{1,4}(?:\/\d{1,5})?)?\/?$/i.exec(s);
    const id = m ? Number(m[2]) : 0;
    return id > 0 ? { type: m[1].toLowerCase(), id } : null;
}
const seoCanBlock = () => !!(seo && typeof seo.block === 'function' && typeof seo.unblock === 'function' && typeof seo.blocked === 'function');
const SEO_NO_BLOCK = 'SEO 模块没加载(或版本太旧),不能下架';
app.get('/api/admin/seo/block', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!seoCanBlock()) return res.status(503).json({ error: SEO_NO_BLOCK });
    try { const a = seo.blocked(); res.json(Array.isArray(a) ? a : []); }
    catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/seo/block', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!seoCanBlock()) return res.status(503).json({ error: SEO_NO_BLOCK });
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const action = b.action;
    if (action !== 'block' && action !== 'unblock') return res.status(400).json({ error: "action 只能是 'block'(下架)或 'unblock'(恢复)" });
    if (b.url_or_id != null && typeof b.url_or_id !== 'string' && typeof b.url_or_id !== 'number') return res.status(400).json({ error: 'url_or_id 要是字符串' });
    const t = parseSeoTarget(b.url_or_id);
    if (!t) return res.status(400).json({ error: '认不出是哪部片:填落地页网址(…/tv/123、…/movie/456),或者 tv/123、movie/456' });
    if (b.reason != null && typeof b.reason !== 'string') return res.status(400).json({ error: 'reason 要是字符串' });
    const reason = String(b.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    try {
        if (action === 'block') await seo.block({ type: t.type, id: t.id, reason });
        else await seo.unblock({ type: t.type, id: t.id });
    } catch (e) { return res.status(500).json({ error: e && e.message ? e.message : String(e) }); }
    _spaCache.hosts.clear();
    if (indexNow) { try { indexNow.addPaths(['/' + t.type + '/' + t.id]); } catch (e) { /* 只是没交 */ } }
    console.log('[SEO] 站长' + (action === 'block' ? '下架' : '恢复') + '了 ' + t.type + '/' + t.id);
    let items = [];
    try { const a = seo.blocked(); items = Array.isArray(a) ? a : []; } catch (e) { items = []; }
    res.json({ ok: true, action, type: t.type, id: t.id, items });
});
// 没登录的人在开放访问下真播了一会儿。永远 204(前端不用管结果);开放访问关着 / 爬虫 / 同一 IP 这个钟点超过 120 次 → 不算。
//   按 ipKey(真实 IP,IPv6 归到子网)限次,模块里也只认 HMAC
app.post('/api/stats/anon-play', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (trafficStats && openAccessOn()) trafficStats.anonPlay(ipKey(req), String(req.headers['user-agent'] || ''));
    res.status(204).end();
});
// 👣 没登录访客的逐次访问记录(lib/visitor-log,站长后台「访客」页):每次访问一行 —— IP / 地区 / 设备 / 域名 / 从哪来 / 落地页 / 看了哪些页、
//    点开了哪些剧、哪集看了多久 / 待了多久 / 弹没弹登录框 / 点没点「开通 VPN」/ 后来登录没有。登录了的人不记。
//    上报接口 POST /api/stats/visit 注册在全局 JSON 解析前面(见那里,永远 204)。IP 原文存,最后活动超过 visitor_log_days 天(默认 30,1~180)
//    每小时删一次;site_settings.visitor_log = '0' 关掉。没 sqlite = 不记,后台接口回 dbOk:false。四个后台接口都要 ADMIN_TOKEN:
//   GET  /api/admin/visitors?range=1|7|30&source=all|search|<来源>&f=watched,buy,login,prompt&q=&page=&size=  → 列表 + 汇总(汇总只按 range)
//   GET  /api/admin/visitor?sid=                    → 一次访问的全部 + 同一访客(vid)/ 同一 IP 的别的访问
//   POST /api/admin/visitors/settings { enabled?, days? } → { enabled, days }
//   POST /api/admin/visitors/clear                  → { ok, deleted }
// 登录转化认的令牌:现在认得、没被封 —— 配置里的密码 / 内存里的机场令牌;或者重启后还没 /check 回来、但 user_stats 里真登录过
//   (有 last_login 或邮箱)的机场令牌(同 lib/user-stats 的 statsAuth)。记成谁:机场账号 = 邮箱;
//   密码用户只记「主密码 / 独立密码 #序号」(ACCESS_PASSWORD 里的位置,从 0 数)—— userIdentity 会带出密码原文,不往库里写
function visitorLoginOf(token) {
    if (typeof token !== 'string' || !token || token.length > 200 || isBanned(token)) return null;
    let row = null;
    if (REQ_DB_OK()) { try { row = cacheManager.db.prepare('SELECT last_login, label FROM user_stats WHERE user_token = ?').get(token) || null; } catch (e) { row = null; } }
    const label = row && row.label && String(row.label).trim() ? String(row.label).trim() : '';
    if (!ownToken(token) && !(V2B_TOKEN_RE.test(token) && row && (row.last_login != null || label))) return null;
    if (token.startsWith('v2board_')) return { kind: 'v2b', label: userIdentity(token, label) };
    const info = PASSWORD_HASH_MAP[token];
    return { kind: 'pwd', label: info && info.index === 0 ? '主密码' : '独立密码 #' + (info && info.index > 0 ? info.index : '?') };
}
try {
    visitorLog = require('./lib/visitor-log').createVisitorLog({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        settings: siteSettings,
        log: (...a) => console.warn('[Visitors]', ...a),
        isBot: require('./lib/traffic-stats').isBot,
        deviceOf: require('./lib/user-stats').deviceOf,
        loginOf: visitorLoginOf,
        onRow: (row) => { if (inviteOn()) invite.onVisit(row); }
    });
    if (!process.env.VERCEL) visitorLog.start();   // 每小时删一次超期的(定时器 unref,不拖住退出)
} catch (e) { console.warn('[Visitors] 模块加载失败,不记访客:', e.message); visitorLog = null; }
// 🎁 邀请加时长(见 lib/invite):没登录的人分享链接带来的新朋友看满 5 分钟 → 两边 7 天里每天多看 INVITE_BONUS_MINUTES 分钟(默认 60;0 = 不开)。
//    要:开放访问、没登录有每天时长限制、访客记录开着(朋友看了多久靠它)、sqlite。现状跟着 /api/config?vid= 走,
//    POST /api/invite { vid, code?, shared? } 登记邀请码(打开分享面板时)/ 问现状 → { invite: null | {…} }
const invite = require('./lib/invite').createInvite({
    db: () => REQ_DB_OK() ? cacheManager.db : null,
    minutes: process.env.INVITE_BONUS_MINUTES,
    memberCode: (code) => { try { return !!cacheManager.db.prepare('SELECT 1 FROM share_links WHERE code = ?').get(code); } catch (e) { return false; } }   // 关了统计 = 没有这张表
});
function inviteOn() { return invite.per > 0 && ANON_DAILY_MIN > 0 && openAccessOn() && accountsExist() && !!visitorLog && visitorLog.settings().enabled; }
function inviteInfo(vid) {
    const o = inviteOn() ? invite.info(vid) : null;
    return o && Object.assign(o, { min: ANON_DAILY_MIN + o.bonus });
}
app.post('/api/invite', rateLimit({ windowMs: 60 * 1000, max: 60, legacyHeaders: false, keyGenerator: ipKey, handler: rateLimitedNoStore({ invite: null }) }), (req, res) => {
    res.set('Cache-Control', 'no-store');
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof b.code === 'string' && inviteOn()) invite.claim(b.vid, b.code, !!b.shared);
    res.json({ invite: inviteInfo(b.vid) });
});
function visitorAdmin(fn) {
    return (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
        try { fn(req, res); }
        catch (e) { if (!res.headersSent) res.status(500).json({ error: String(e && e.message || e).slice(0, 200) }); }
    };
}
function visitorEmptyList(q) {
    try { return require('./lib/visitor-log').emptyList(q); }
    catch (e) { return { dbOk: false, enabled: false, days: 30, range: 1, total: 0, page: 1, size: 30, summary: null, rows: [] }; }
}
app.get('/api/admin/visitors', visitorAdmin((req, res) => res.json(visitorLog ? visitorLog.list(req.query || {}) : visitorEmptyList(req.query || {}))));
app.get('/api/admin/visitor', visitorAdmin((req, res) => res.json(visitorLog ? visitorLog.detail(String(req.query.sid || '')) : { dbOk: false, row: null, sameVid: [], sameIp: [] })));
app.post('/api/admin/visitors/settings', visitorAdmin((req, res) => {
    if (!visitorLog) return res.status(503).json({ error: '访客记录模块没加载' });
    const r = visitorLog.saveSettings(req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
    if (r.error) return res.status(400).json(r);
    console.log('[Visitors] 站长改了访客记录设置:', JSON.stringify(r));
    res.json(r);
}));
app.post('/api/admin/visitors/clear', visitorAdmin((req, res) => {
    if (!visitorLog) return res.json({ ok: false, dbOk: false, deleted: 0 });
    const r = visitorLog.clear();
    if (r.ok) console.log('[Visitors] 站长清空了访客记录:', r.deleted, '条');
    res.json(r);
}));

// 用户统计列表/概览/详情 → 见 lib/user-stats(GET /api/admin/users|overview|user|shares|requests,SQL 聚合 + 20s 缓存)。
// 旧实现同步 JSON.parse 最多 20 万行 user_history 估算时长,会阻塞事件循环把全站一起卡死,已删除。

// 🗂️ 片库(片名索引)管理:各站是否关了搜索、索引进度,手动 探测 / 重建 / 清空 / 暂停 / 强制走或不走索引;试搜只查本地
app.get('/api/admin/title-index', (req, res) => {
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!titleIndex) return res.json({ available: false, enabled: false, sites: [] });
    try { res.json(Object.assign({ available: true }, titleIndex.status(), { titleFix: titleFix ? titleFix.status() : null, titleAlias: titleAlias ? titleAlias.status() : null })); }
    catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/admin/title-index/sample', (req, res) => {
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!titleIndex) return res.status(400).json({ error: '片名索引没启用' });
    const site = String(req.query.site || ''), q = String(req.query.q || '').slice(0, 60);
    try { res.json({ items: titleIndex.sample(site, q, 20) }); }
    catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/title-index/action', async (req, res) => {
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!titleIndex) return res.status(400).json({ error: '片名索引没启用' });
    const { action, site } = req.body || {};
    try { res.json(Object.assign({ available: true }, await titleIndex.action(String(action || ''), site ? String(site) : ''))); }
    catch (e) { res.status(400).json({ error: e.message }); }
});

// 封禁 / 解封（被封用户：/api/config 返回 banned→前端锁屏；历史同步/求片接口一律 403）
app.post('/api/admin/ban', (req, res) => {
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!REQ_DB_OK()) return res.status(400).json({ error: 'SQLite not available' });
    const { token, banned } = req.body || {};
    if (!token) return res.status(400).json({ error: 'Missing token' });
    try {
        const b = banned ? 1 : 0, now = Date.now();
        const exists = cacheManager.db.prepare('SELECT 1 FROM user_stats WHERE user_token = ?').get(token);
        if (exists) cacheManager.db.prepare('UPDATE user_stats SET banned = ?, banned_at = ? WHERE user_token = ?').run(b, b ? now : null, token);
        // 没有统计行的老用户(只有旧同步历史/求片):不能写 first_seen/last_active = now —— 后台会把这个封禁的沉睡用户算成"今日活跃""7 日新增"。
        //   last_active 留空;first_seen 取他最早的同步历史/求片时间(都没有就留空)
        else cacheManager.db.prepare(`INSERT INTO user_stats (user_token, first_seen, banned, banned_at) VALUES (?, (SELECT MIN(t) FROM (
                SELECT MIN(updated_at) t FROM user_history WHERE user_token = ?
                UNION ALL SELECT MIN(created_at) FROM content_requests WHERE user_token = ?)), ?, ?)`).run(token, token, token, b, b ? now : null);
        if (userStats) userStats.invalidate();   // 📊 用户列表有 20s 缓存,封禁/解封要立刻反映
        res.json({ ok: true, banned: !!b });
    } catch (e) { res.status(500).json({ error: 'Database error' }); }
});

// 某用户的观看记录（站长 drill-in 看详情）
app.get('/api/admin/user-history', (req, res) => {
    if (!adminAuthed(req)) return res.status(403).json({ error: 'Forbidden' });
    if (!REQ_DB_OK()) return res.json({ history: [] });
    const token = req.query.token;
    if (!token) return res.status(400).json({ error: 'Missing token' });
    try {
        const rows = cacheManager.db.prepare('SELECT item_id, item_data, updated_at FROM user_history WHERE user_token = ? ORDER BY updated_at DESC LIMIT 300').all(token);
        const history = rows.map(r => {
            let d = {}; try { d = JSON.parse(r.item_data) || {}; } catch (e) { }
            return {
                name: d.name || r.item_id, episode: d.episode || null, progress: d.progress || 0,
                progressTime: d.progressTime || 0, progressDuration: d.progressDuration || 0,
                watchedAt: d.watchedAt || null, updated_at: r.updated_at
            };
        });
        res.json({ history });
    } catch (e) { res.status(500).json({ error: 'Database error' }); }
});

// TMDB 通用代理与缓存 API
const TMDB_CACHE_TTL = 3600 * 10; // 缓存 10 小时
// /tv/{id}(不带 append_to_response)= 追更日历读 next_episode_to_air:只缓存 1 小时 ——
//   前端自己还缓存 6 小时,这里缓存 10 小时会让"下一集"最长旧 16 小时(播出日过了还报"今天更新"、延播了还报原来那天)。
//   /tv/{id}/season/{n}(/episode/{e})同理:只在 next_episode_to_air 还停在昨天那集时才查(按集往后找 ≥ 今天的那集),排期也会改
function tmdbCacheTtl(p, params) {
    return /^\/tv\/\d+(\/season\/\d+(\/episode\/\d+)?)?$/.test(String(p || '')) && !(params && params.append_to_response) ? 3600 : TMDB_CACHE_TTL;
}
// 🔒 /api/tmdb-proxy 只转发前端 / 电视版真在用的东西(以前任意路径 + 任意参数都原样带着 key 转发 = 一个公开的 TMDB 代理)。
//   路径:首页榜单 /trending/{all|movie|tv}/{day|week}、首页行 / 分类浏览 / 推荐 /discover/{movie|tv}、搜索 /search/{multi|tv}、
//        追更日历 /tv/{id}、/tv/{id}/season/{n}/episode/{e}(连同 /season/{n})。别的路径 → 400。
//   参数:下表里的才转发,值按格式校验(不对 → 400);表外的参数(包括客户端自己带的 api_key)直接丢掉。
//        language 上游固定 zh-CN,只认 zh-CN(换着值刷不出新的缓存键)。
//   ⚠️ 前端要用新的 TMDB 路径 / 参数,先加到这里
const TMDB_PROXY_PATH_RE = /^\/(?:trending\/(?:all|movie|tv)\/(?:day|week)|discover\/(?:movie|tv)|search\/(?:multi|tv)|tv\/\d{1,9}(?:\/season\/\d{1,4}(?:\/episode\/\d{1,5})?)?)$/;
const TMDB_P_IDS = /^\d{1,9}(?:[,|]\d{1,9}){0,60}$/;   // 类型 / 关键词 / 电视台 id 列表(逗号 = 且,竖线 = 或)
const TMDB_P_DAY = /^\d{4}-\d{2}-\d{2}$/;
const TMDB_PROXY_PARAMS = {
    page: /^\d{1,3}$/,
    query: /^[\s\S]{0,200}$/,
    sort_by: /^[a-z_]{1,40}\.(?:asc|desc)$/,
    include_adult: /^(?:true|false)$/,
    with_genres: TMDB_P_IDS, without_genres: TMDB_P_IDS, with_keywords: TMDB_P_IDS, without_keywords: TMDB_P_IDS,
    with_networks: TMDB_P_IDS, with_companies: TMDB_P_IDS,
    with_origin_country: /^[A-Z]{2}(?:[,|][A-Z]{2}){0,60}$/,
    with_original_language: /^[a-z]{2}(?:[,|][a-z]{2}){0,30}$/,
    'vote_count.gte': /^\d{1,7}$/,
    'first_air_date.gte': TMDB_P_DAY, 'first_air_date.lte': TMDB_P_DAY,
    'primary_release_date.gte': TMDB_P_DAY, 'primary_release_date.lte': TMDB_P_DAY,
    'air_date.gte': TMDB_P_DAY, 'air_date.lte': TMDB_P_DAY,
    first_air_date_year: /^\d{4}$/, year: /^\d{4}$/,
    certification_country: /^[A-Z]{2}$/, 'certification.lte': /^[A-Za-z0-9-]{1,10}$/,
    region: /^[A-Z]{2}$/,
    timezone: /^[A-Za-z_]{1,32}\/[A-Za-z_]{1,32}$/,
};
// 缓存键里的值:带 & = % 的转义(否则 query=「a&page=2」能拼出别的请求的键,把那条缓存换成自己要的结果);普通值原样,已有的缓存键不变
const tmdbKeyPart = (v) => (/[&=%]/.test(v) ? encodeURIComponent(v) : v);
// 同一个缓存键正在向 TMDB 要:后来的跟着等这一个,不重复出网(冷缓存时一批人同时打开首页)
const _tmdbProxyInflight = new Map();
app.get('/api/tmdb-proxy', async (req, res) => {
    const q = req.query;
    const tmdbPath = typeof q.path === 'string' ? q.path : '';

    if (!tmdbPath) return res.status(400).json({ error: 'Missing path' });
    // 只放行白名单路径(见 TMDB_PROXY_PATH_RE)
    if (!TMDB_PROXY_PATH_RE.test(tmdbPath)) return res.status(400).json({ error: 'Path not allowed' });

    if (!process.env.TMDB_API_KEY) return res.status(500).json({ error: 'API Key not configured' });

    // 只留白名单里的参数(值格式不对 → 400,表外的丢掉);重复的参数(数组)/ 嵌套对象一律不认
    const params = {};
    for (const k of Object.keys(TMDB_PROXY_PARAMS)) {
        if (!Object.prototype.hasOwnProperty.call(q, k)) continue;
        const v = q[k];
        if (typeof v !== 'string' || !TMDB_PROXY_PARAMS[k].test(v)) return res.status(400).json({ error: 'Bad param: ' + k });
        params[k] = v;
    }
    if (q.language === 'zh-CN') params.language = 'zh-CN';

    // 构建唯一的缓存 Key (排序参数以确保 Key 稳定)
    const sortedParams = Object.keys(params).sort().map(k => `${k}=${tmdbKeyPart(params[k])}`).join('&');
    const cacheKey = `tmdb_proxy_${tmdbPath}_${sortedParams}`;

    const cached = cacheManager.get('detail', cacheKey);
    if (cached) {
        // console.log(`[TMDB Proxy] Cache Hit: ${cacheKey}`);
        return res.json(cached);
    }

    // 同一个键已经在向 TMDB 要了 → 跟着等那一个(不重复出网,也不重复占预算)
    let job = _tmdbProxyInflight.get(cacheKey);
    if (!job) {
        job = (async () => {
            // 🎫 全站出网预算(见 tmdbBudgetTake):排不上 → 429
            if (!(await tmdbBudgetTake())) { const e = new Error('TMDB budget exhausted'); e.busy = true; throw e; }

            // 配了反代时:服务器在国内,或者访客来自大陆(支持 X-Client-Public-IP 头和私有 IP 检测),先走反代;不通再换官方域名(见 lib/tmdb-host)
            const proxyFirst = !!process.env['TMDB_PROXY_URL'] && (SERVER_IN_CHINA || await isChineseIP(req));

            // tmdbPath 格式如 /trending/all/week, /discover/movie 等
            const data = await tmdbHost.get(tmdbPath, { ...params, language: 'zh-CN' }, { timeout: 15000, proxyFirst });

            // 缓存结果
            cacheManager.set('detail', cacheKey, data, tmdbCacheTtl(tmdbPath, params));
            return data;
        })();
        _tmdbProxyInflight.set(cacheKey, job);
        const done = () => { if (_tmdbProxyInflight.get(cacheKey) === job) _tmdbProxyInflight.delete(cacheKey); };
        job.then(done, done);
    }

    try {
        res.json(await job);
    } catch (error) {
        if (error && error.busy) return res.status(429).set('Retry-After', '2').json({ error: 'TMDB busy, retry later' });
        console.error(`[TMDB Proxy Error] ${tmdbPath}:`, error.message);
        res.status(error.response?.status || 500).json({ error: 'Proxy request failed' });
    }
});

// 🎯 播放页「相关推荐」(见 lib/related):豆瓣「喜欢这部的人也喜欢」→ 片库里有的才给 → 配 TMDB 海报;豆瓣没有 / 拉不到就用 TMDB 推荐。
//    GET /api/related?name=&year=&kind=(movie|tv|anime|variety)&src=站:编号,站:编号(正在看的线路,拿豆瓣编号用,可空) → { from, items, pending? };
//    pending = 豆瓣还在排队(限速,见 lib/related),先给 TMDB 的,前端过一会儿再问一次。RELATED_DISABLE=1 关
let related = null;
if (!envFlag('RELATED_DISABLE')) {
    try {
        related = require('./lib/related').createRelated({
            gate: doubanGate,
            tmdbGet: process.env.TMDB_API_KEY ? tmdbGetServer : null,
            cacheGet: (k) => cacheManager.get('detail', k),
            cacheSet: (k, v, ttl) => cacheManager.set('detail', k, v, ttl),
            titleNames: titleIndex ? (b) => titleIndex.names(b, 30) : null,
            detailOf: async (siteKey, id) => {
                const site = (sitesSafe() || []).find((s) => s.key === siteKey);
                if (!site || !detailIdOk(id) || (kazumi && kazumi.isKzSite(site))) return null;
                return cacheManager.get('detail', `${site.key}_detail_${id}`) || siteDetailFetch(site, id);
            },
            log: (...a) => console.log('[Related]', ...a)
        });
    } catch (e) { console.warn('[Related] 模块加载失败,播放页没有相关推荐:', e.message); }
}
// ⭐ 海报上的豆瓣评分(见 lib/scores):只用资源站自带的分,不问豆瓣。没查过的后台慢慢查(1.2 秒一部),查到给大家共用。
//    POST /api/scores { items: [[片名, 年份, 'movie'|'tv'], …最多 150] } → { s: [分 | 0, …] }。SCORES_DISABLE=1 关(搜索结果里的也没有)
let scores = null;
if (scoresLib) {
    const SCORE_KEY = 'dbs:1:all';
    scores = scoresLib.createScores({
        sites: () => (sitesSafe() || []).filter((s) => s && s.api && !(kazumi && kazumi.isKzSite(s)) && !(titleIndex && titleIndex.useFor(s))),
        fetchList: async (s, name) => {
            const { data } = await fetchWithProxyFallback(`${s.api}?ac=detail&wd=${encodeURIComponent(name)}`, { timeout: 8000, maxContentLength: 8 * 1024 * 1024, bg: true }, s.key);
            if (!data || !Array.isArray(data.list)) throw new Error('不是数据');   // 拦截页 / 「暂不支持搜索」:当没问到
            return data.list;
        },
        load: () => cacheManager.get('detail', SCORE_KEY),
        save: (d) => cacheManager.set('detail', SCORE_KEY, d, 60 * 86400),
        log: (...a) => console.log('[Scores]', ...a)
    });
}
const scoresLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, legacyHeaders: false, keyGenerator: ipKey, handler: rateLimitedNoStore({ s: [] }) });
app.post('/api/scores', scoresLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const raw = req.body && Array.isArray(req.body.items) ? req.body.items.slice(0, 150) : [];
    const list = raw.map((a) => (Array.isArray(a) ? { name: String(a[0] || ''), year: String(a[1] || ''), type: String(a[2] || '') } : { name: '' }));
    let s = [];
    if (scores) { try { s = scores.get(list, ipKey(req)); } catch (e) { console.warn('[Scores]', e.message); } }
    res.json({ s });
});
const relatedLimiter = rateLimit({ windowMs: 60 * 1000, max: 40, legacyHeaders: false, keyGenerator: ipKey, handler: rateLimitedNoStore({ from: '', items: [] }) });
app.get('/api/related', relatedLimiter, async (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    let out = { from: '', items: [] };
    const srcs = String(req.query.src || '').slice(0, 300).split(',').map((s) => s.split(':')).filter((a) => a.length === 2 && a[0] && a[1]).slice(0, 3);
    if (related && name.trim()) {
        try { out = await related.find({ name, year: String(req.query.year || ''), kind: String(req.query.kind || ''), srcs }); } catch (e) { console.warn('[Related]', e.message); }
    }
    if (scores && out.from === 'douban') for (const it of out.items) scores.learn(it, it.score);   // 顺带拿到的真豆瓣分
    res.set('Cache-Control', out.from === 'douban' ? 'public, max-age=21600' : 'no-store');
    res.json(out);
});

// 📖 播放页作品详情聚合(见 lib/work-meta):本地 seo_tmdb 索引 + 资源站多线路聚合 + TMDB API + 豆瓣条目(经 doubanGate 限速缓存)
let workMeta = null;
if (!envFlag('WORK_META_DISABLE')) {
    try {
        workMeta = require('./lib/work-meta').createWorkMeta({
            db: () => (cacheManager.type === 'sqlite' ? cacheManager.db : null),
            gate: doubanGate,
            tmdbGet: process.env.TMDB_API_KEY ? tmdbGetServer : null,
            cacheGet: (k) => cacheManager.get('detail', k),
            cacheSet: (k, v, ttl) => cacheManager.set('detail', k, v, ttl),
            detailOf: async (siteKey, id) => {
                const site = (sitesSafe() || []).find((s) => s.key === siteKey);
                if (!site || !detailIdOk(id) || (kazumi && kazumi.isKzSite(site))) return null;
                return cacheManager.get('detail', `${site.key}_detail_${id}`) || siteDetailFetch(site, id);
            },
            log: (...a) => console.log('[WorkMeta]', ...a)
        });
    } catch (e) { console.warn('[WorkMeta] 模块加载失败:', e.message); }
}
const workMetaLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, legacyHeaders: false, keyGenerator: ipKey, handler: rateLimitedNoStore({ ok: false }) });
app.get('/api/meta', workMetaLimiter, async (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    const srcs = String(req.query.src || '').slice(0, 500).split(',').map((s) => s.split(':')).filter((a) => a.length === 2 && a[0] && a[1]).slice(0, 5);
    let out = { ok: false };
    if (workMeta && name.trim()) {
        try { out = await workMeta.lookup({ name, year: String(req.query.year || ''), kind: String(req.query.kind || ''), srcs }); } catch (e) { console.warn('[WorkMeta]', e.message); }
    }
    res.set('Cache-Control', out.ok && !out.pending && out.overview ? 'public, max-age=3600' : 'no-store');
    res.json(out);
});

// 注：M3U8 广告过滤已移至 Cloudflare Worker (cloudflare-cors-proxy.js)
// 客户端通过 CORS_PROXY_URL 路由 M3U8 请求到 CF Worker 进行广告过滤

// 远程站点配置(REMOTE_DB_URL):缓存 5 分钟内直接用,否则拉一次;拉到 → 写缓存并返回,拉不到 → null(调用方自己决定回退)。
//   /api/sites 与收藏后台检查(lib/favorites 的 loadSites)共用:以前只有 /api/sites 会拉,重启后没人打开首页时
//   getDB() 一直读本地模板,收藏检查把所有到期行当"站点已删除"推迟一天
async function loadRemoteDb() {
    if (!REMOTE_DB_URL) return null;
    const now = Date.now();
    if (remoteDbCache && now - remoteDbLastFetch < REMOTE_DB_CACHE_TTL) return remoteDbCache;
    try {
        const response = await axios.get(REMOTE_DB_URL, { timeout: 5000 });
        if (response.data && Array.isArray(response.data.sites)) {
            remoteDbCache = response.data;
            remoteDbLastFetch = now;
            console.log('[Remote] Config loaded successfully');
            return remoteDbCache;
        }
    } catch (err) {
        console.error('[Remote] Failed to load config:', err.message);
    }
    return null;
}

// 1. 获取站点列表
// 🧾 只发前端要用的:站 key / 名字 + 广告分级档案。以前把整份 db.json(含每个资源站的 API 地址)发给任何人,
//    前端从来没读过 api(sitesMap 只存不读,电视版只看 profiles),等于把采集站清单白送出去
function sitesPublic(d) {
    d = d || {};
    return {
        sites: (Array.isArray(d.sites) ? d.sites : []).filter(s => s && typeof s.key === 'string').map(s => ({ key: s.key, name: s.name })),
        profiles: d.profiles, profiles_version: d.profiles_version
    };
}
app.get('/api/sites', async (req, res) => {
    // 尝试从远程加载
    let sitesData = REMOTE_DB_URL ? await loadRemoteDb() : null;

    // 回退到本地
    if (!sitesData) {
        sitesData = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8').replace(/^\uFEFF/, ''));
    }

    res.json(sitesPublic(withSiteProfiles(sitesData)));
});

// 服务器端测速兜底：客户端直连+代理都失败时(混合内容/CORS)由服务器测资源站 API 延迟。
// 注：此接口在早期重构中丢失，前端一直调用导致 404 → 服务器测速这条兜底失效，已恢复。
// 🗄️ 内存缓存 + 同站并发合并:海外用户每开一部剧,所有"海外受限"站都会走到这里(实测每次 p50 245ms、最慢 1.6s,
//    且每次 1-2 个上游请求)。通的缓存 5 分钟、不通的 90 秒;上游【超时】得出的 9999 带 transient:true 且不缓存
//    ——前端据此不写 12h 死亡缓存(超时是瞬态,不能把站封半天)。只用内存(不进 detail 缓存:json 模式每写一次整文件重写)。
// 🔄 nocache=1(「刷新选集」「刷新线路」的强制真测)以前谁带都照办 —— 匿名流量一多,每个请求都能变成回源。
//    现在:带有效登录令牌(?token= / body.token,只认 PASSWORD_HASH_MAP 自有键,被封禁的不算)照办;
//    没登录的每个 IP 每分钟每种接口最多 10 次,超了当普通请求(照样走缓存,不报错)。/api/check、/api/detail 共用
const NOCACHE_IP_MAX = 10, NOCACHE_WIN_MS = 60 * 1000, NOCACHE_TRACK_MAX = 20000;
const nocacheHits = new Map();   // 接口|IP → { start, n }
function nocacheAllowed(req, kind) {
    const t = (req.query && req.query.token) || (req.body && req.body.token);
    if (ownToken(t) && !isBanned(t)) return true;
    const k = kind + '|' + ipKey(req), now = Date.now();
    let w = nocacheHits.get(k);
    if (!w || now - w.start >= NOCACHE_WIN_MS) {
        if (!w && nocacheHits.size >= NOCACHE_TRACK_MAX) {
            for (const [x, v] of nocacheHits) if (now - v.start >= NOCACHE_WIN_MS) nocacheHits.delete(x);
            if (nocacheHits.size >= NOCACHE_TRACK_MAX) nocacheHits.clear();
        }
        w = { start: now, n: 0 };
        nocacheHits.set(k, w);
    }
    if (w.n >= NOCACHE_IP_MAX) return false;
    w.n++;
    return true;
}
const CHECK_NO_SITE = Object.freeze({ latency: 9999 });   // 站点表里没有这个 key:照旧回 9999,但不进缓存(乱填的 key 挤不掉真站的测速结果)
const checkCache = new Map();      // key -> { data, expiry }
const checkInflight = new Map();   // key -> Promise<data>
const CHECK_OK_TTL = 5 * 60 * 1000, CHECK_FAIL_TTL = 90 * 1000, CHECK_CACHE_MAX = 1000;
const isTimeoutErr = (e) => !!e && (e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT' || /timeout/i.test(String(e.message || '')));
app.get('/api/check', async (req, res) => {
    const key = String(req.query.key || '');
    // 「刷新线路」带 nocache=1:跳过读缓存强制真测(结果照样写回、照样并发合并)。没登录的每 IP 每分钟 10 次,超了照常读缓存(nocacheAllowed)
    const hit = (req.query.nocache === '1' && nocacheAllowed(req, 'check')) ? null : checkCache.get(key);
    // 缓存里的失败只当【瞬态】发给别的用户:一次上游抖动(502/连接重置)不能经 90s 缓存扩散成每个人本地 12h 的死亡记录;
    //   只有亲自跑了这次探测的那个请求拿到非 transient 的失败
    if (hit && hit.expiry > Date.now()) return res.json(hit.data.latency >= 9000 ? Object.assign({}, hit.data, { transient: true }) : hit.data);
    let p = checkInflight.get(key);
    const mine = !p;   // 这次请求亲自跑探测;并发合并进来的请求拿到失败时一律按瞬态(同缓存命中的规则)
    if (!p) {
        p = runSiteCheck(key).then((data) => {
            if (!data.transient && data !== CHECK_NO_SITE) {
                if (checkCache.size >= CHECK_CACHE_MAX) checkCache.delete(checkCache.keys().next().value);
                checkCache.set(key, { data, expiry: Date.now() + (data.latency < 9000 ? CHECK_OK_TTL : CHECK_FAIL_TTL) });
            }
            return data;
        }).catch(() => ({ latency: 9999, transient: true })).finally(() => checkInflight.delete(key));
        checkInflight.set(key, p);
    }
    const d = await p;
    res.json(!mine && d.latency >= 9000 && !d.transient ? Object.assign({}, d, { transient: true }) : d);
});
async function runSiteCheck(key) {
    try {
        const sites = allSites();
        const site = sites.find(s => s.key === key);
        // 🎌 规则站没有 maccms API:只测站点首页可达(绝不拉媒体,同下方铁律)
        if (site && kazumi && kazumi.isKzSite(site)) return await kazumi.check(site.key);
        if (!site) return CHECK_NO_SITE;
        if (!site.api) return { latency: 9999 };
        const start = Date.now();
        try {
            // 必须返回【有效 videolist JSON 且有 http 播放地址】才算通——挡掉返回 200 的死站
            // (域名停放页/Cloudflare 人机校验页/HTML 报错页,它们解析不出 JSON list → 9999)。
            // ⚠️ 但【绝不在服务器上真拉 m3u8 验证】:VPS 是数据中心 IP,视频 CDN 普遍封机房出口(这正是要建
            //    CORS worker 的原因)——曾加过"抽样 m3u8 拉一次验 #EXTM3U",结果生产上【所有站】全判 9999
            //    (可用性检查形同虚设,前端超时死锁下全站不可播,事故)。且抽样的是榜单第一页随机片,住宅网络实测
            //    健康站也常抽到 403/404 过期链接。真实可播性只能由【客户端】直连/代理测速把关,服务器只管
            //    "API 活着且返回正经片库"这一层。
            const UA_HDRS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36', 'Accept': 'application/json' };
            let list = null, timedOut = false;
            try {
                const r = await axios.get(`${site.api}?ac=videolist&pg=1`, { timeout: 4000, responseType: 'json', headers: UA_HDRS });
                list = r.data && Array.isArray(r.data.list) ? r.data.list : null;
            } catch (e) { timedOut = isTimeoutErr(e); }
            if (!list || !list.length) {
                // 部分 CMS 变体对 ac=videolist 返回空/不支持 → 退回 ac=detail 再试一次(资源站验活的既定铁律)
                try {
                    const r2 = await axios.get(`${site.api}?ac=detail&pg=1`, { timeout: 4000, responseType: 'json', headers: UA_HDRS });
                    list = r2.data && Array.isArray(r2.data.list) ? r2.data.list : null;
                    timedOut = false;
                } catch (e) { timedOut = timedOut || isTimeoutErr(e); }
            }
            if (!list || !list.length) return timedOut ? { latency: 9999, transient: true } : { latency: 9999 };
            if (!list.some(v => /https?:\/\//.test(String(v.vod_play_url || '')))) return { latency: 9999 };
            return { latency: Date.now() - start, _testType: 'server' };
        } catch (e) {
            return isTimeoutErr(e) ? { latency: 9999, transient: true } : { latency: 9999 };
        }
    } catch (e) {
        return { latency: 9999, transient: true };
    }
}

// 🔗 分享深链预览：未登录用户打开 /?play=剧名 时，前端用本接口拿 TMDB 简介+海报渲染"锁定框架"
//   （标题+简介+黑屏播放器+登录提示），全程不碰任何资源站(不搜索/不取播放地址)。带内存缓存+限流防刷。
const previewCache = new Map(); // name -> { data, expiry }
const PREVIEW_CACHE_TTL = 6 * 60 * 60 * 1000;   // 命中(有简介/海报)缓存 6 小时
const PREVIEW_MISS_TTL = 10 * 60 * 1000;        // 未命中(降级)缓存 10 分钟，便于稍后重试
const PREVIEW_CACHE_MAX = 2000;                  // FIFO 容量上限，防止无限增长
// 全站 TMDB 调用封顶：即使有人伪造 X-Forwarded-For 绕过单 IP 限流 + 用不同 name 绕过缓存，
// 也无法把 /api/preview 变成无限的 TMDB 放大器(超额则只返回降级的"仅剧名"数据)。
let previewTmdbWindowStart = 0, previewTmdbCount = 0;
const PREVIEW_TMDB_WINDOW = 60 * 1000;
const PREVIEW_TMDB_MAX = 300;                     // 全站每分钟最多 300 次 TMDB 查询
function previewTmdbBudgetOk() {
    const now = Date.now();
    if (now - previewTmdbWindowStart > PREVIEW_TMDB_WINDOW) { previewTmdbWindowStart = now; previewTmdbCount = 0; }
    if (previewTmdbCount >= PREVIEW_TMDB_MAX) return false;
    previewTmdbCount++;
    return true;
}
app.get('/api/preview', async (req, res) => {
    const name = String(req.query.name || '').slice(0, 100).trim();
    if (!name) return res.json({ name: '', title: '', synopsis: '', poster: '', year: '' });

    const cached = previewCache.get(name);
    if (cached && cached.expiry > Date.now()) {
        res.set('Cache-Control', 'public, max-age=3600');
        return res.json(cached.data);
    }

    const data = { name, title: name, synopsis: '', poster: '', year: '' };
    try {
        if (process.env.TMDB_API_KEY && previewTmdbBudgetOk()) {
            const found = await tmdbHost.get('/search/multi', { language: 'zh-CN', query: name }, { timeout: 2500, proxyFirst: SERVER_IN_CHINA });
            const results = found.results || [];
            // 优先选既有海报又有简介的，其次有海报的，最后第一个
            const hit = results.find(x => (x.poster_path || x.backdrop_path) && x.overview)
                || results.find(x => x.poster_path || x.backdrop_path)
                || results[0];
            if (hit) {
                data.title = hit.title || hit.name || name;
                data.synopsis = hit.overview || '';
                if (hit.poster_path || hit.backdrop_path) data.poster = `https://image.tmdb.org/t/p/w500${hit.poster_path || hit.backdrop_path}`;
                const d = hit.release_date || hit.first_air_date || '';
                data.year = d ? String(d).slice(0, 4) : '';
            }
        }
    } catch (e) { /* 忽略，返回降级数据(仅剧名) */ }

    // 写缓存(含降级结果，FIFO 容量上限)；命中与未命中用不同 TTL
    if (previewCache.size >= PREVIEW_CACHE_MAX) {
        const firstKey = previewCache.keys().next().value;
        if (firstKey !== undefined) previewCache.delete(firstKey);
    }
    const ttl = (data.synopsis || data.poster) ? PREVIEW_CACHE_TTL : PREVIEW_MISS_TTL;
    previewCache.set(name, { data, expiry: Date.now() + ttl });

    res.set('Cache-Control', 'public, max-age=3600');
    return res.json(data);
});

// 🗨️ 弹幕代理：把"剧名+集名"映射到自建第三方弹幕聚合服务(danmu_api，兼容弹弹play，聚合爱优腾芒B等平台弹幕)，
//   再转成 DPlayer v3 格式。按 DPlayer 约定 danmaku.api='/api/danmaku/'，它会 GET /api/danmaku/v3/?id=<剧名|集名>。
//   需配置环境变量 DANMU_API_URL(你部署的 danmu_api 地址)；未配置则返回空弹幕(功能优雅降级，不报错)。
const danmakuCache = new Map(); // "剧名|集名" -> { data, lowConf, expiry }  只放空结果/低置信结果(短期);高贴合非空结果进 danmakuStore
const danmakuSearchCache = new Map(); // norm(剧名) -> { animes, expiry } 同剧各集复用搜索结果
const danmakuAltTitle = new Map();    // 实例||norm(剧名) -> { alt, expiry } 换写法才搜得到 / { none, expiry } 换写法也搜不到
const danmakuUrlMode = new Map();    // danmu_api 实例 -> 发现它不认 comment?url=(老版本,只能按 id)的时间
const DANMAKU_MISS_TTL = 90 * 1000; // 空结果只缓存 90s：弹幕空多为 danmu_api 被上游(iqiyi)限流的瞬时失败，短缓存让下次很快重试成功(成功后再长缓存)
const DANMAKU_LOWCONF_TTL = 10 * 60 * 1000;
// ⏳ 弹幕端点前台最多等多久(到点回 pending,见 /api/danmaku/v3/);后台抓取不受它限制。DANMAKU_FG_WAIT_MS 只是给回归测试调小用的
const DANMAKU_FG_WAIT = Number(process.env.DANMAKU_FG_WAIT_MS) > 0 ? Number(process.env.DANMAKU_FG_WAIT_MS) : 45000;
const DANMAKU_CACHE_MAX = 1000;
// 🗄️ 高贴合非空弹幕的服务器长缓存(见 lib/danmaku-store):SQLite 持久(gzip)+ 内存热层,7 天新鲜、过期先回旧的再后台重抓,
//    同一集并发只打一次 danmu_api。热剧大家都在看的那几集,一周最多回源一次,重启也不丢。
//    DANMAKU_STORE_VER:改了弹幕匹配逻辑(哪集配哪份弹幕)就 bump,旧的持久结果整体作废。
const DANMAKU_STORE_VER = 'm2';   // m1→m2(2026-12-08):福盈弹幕有时只给开头几分钟的,12-07 晚起存的半截弹幕作废
const danmakuStore = require('./lib/danmaku-store').createStore({
    db: () => (cacheManager.type === 'sqlite' && cacheManager.db) ? cacheManager.db : null,
    freshMs: (Number(process.env.DANMAKU_CACHE_DAYS) > 0 ? Number(process.env.DANMAKU_CACHE_DAYS) : 7) * 86400e3,
});
const DANMAKU_MAX = 12000; // 单集弹幕上限(超出按时间均匀采样)。提到 1.2w 让峰值更密、"海量弹幕"开关效果明显；unlimited 关时 DPlayer 仍按轨道限并发渲染，不会卡
const DANMAKU_SEARCH_TTL = 3 * 60 * 1000; // danmu_api 的 episodeId 会过期(实测<10min)，搜索结果只短存，防复用过期id取到空弹幕
let danmakuWinStart = 0, danmakuWinCount = 0;
// 每 IP 每分钟最多占 DANMAKU_IP_PER_MIN 次(和全站 300 次同一个窗口清零):一个 IP 换着集名刷,吃不光全站配额。
//   只在真要回源时才数(命中服务器缓存的请求走不到这里)—— 机场出口 IP 常是很多人共用,不按请求数一刀切。
//   超了与全站配额用完一样回 why:'busy'(前端提示"弹幕服务繁忙"),不回 429(DPlayer 会报"弹幕加载失败")
const DANMAKU_IP_PER_MIN = 30;
let danmakuIpCount = new Map();   // ipKey → 本窗口已占次数;只在占到全站配额时才记,条数 ≤ 300
function danmakuBudgetOk(req) { // 全站每分钟最多 300 次上游弹幕查询，防刷；带 req 时再按 IP 封顶
    const now = Date.now();
    if (now - danmakuWinStart > 60000) { danmakuWinStart = now; danmakuWinCount = 0; danmakuIpCount = new Map(); }
    const ip = req ? ipKey(req) : '';
    const used = ip ? (danmakuIpCount.get(ip) || 0) : 0;
    if (ip && used >= DANMAKU_IP_PER_MIN) return false;
    if (danmakuWinCount >= 300) return false;
    danmakuWinCount++;
    if (ip) danmakuIpCount.set(ip, used + 1);
    return true;
}
// danmu_api 这边的配置问题(版本太旧、开着限流)在前台只表现为"没弹幕":每类每实例 10 分钟在日志里提醒一次怎么改
const danmakuWarnedAt = new Map();
function danmakuWarnOnce(key, msg) {
    if (Date.now() - (danmakuWarnedAt.get(key) || 0) < 600e3) return;
    danmakuWarnedAt.set(key, Date.now());
    console.warn(msg);
}
// danmu_api 自带按来源 IP 的取弹幕限流(RATE_LIMIT_MAX_REQUESTS,默认每分钟 3 次),本站替所有观众去取,在它看来只有一个 IP
function danmakuWarnRateLimited(base) {
    danmakuWarnOnce('429|' + base, `⚠️ [弹幕] ${base} 取弹幕返回 429 限流:多半是 danmu_api 没设 RATE_LIMIT_MAX_REQUESTS=0(它默认每个来源 IP 每分钟只放 3 次,本站替所有观众去取,在它看来只有一个 IP)。` +
        `给 danmu_api 设上这个环境变量再重启即可(Docker 要带 -e 重建容器,见 README「弹幕服务 danmu_api」)`);
}
// danmu_api v1.20.10 起搜索结果才带视频地址(url);更老的版本在多实例部署上按地址取不了、按 id 又会串剧
function danmakuWarnNoUrl(base) {
    danmakuWarnOnce('nourl|' + base, `⚠️ [弹幕] ${base} 的 danmu_api 太旧:搜索结果不带视频地址(url 字段 v1.20.10 起才有),本站按视频地址取弹幕,从这个实例一条都取不到。` +
        `请把 danmu_api 升级到最新版(自己服务器上只跑一个实例的,也可以设 DANMU_API_SINGLE_INSTANCE=1 改按 id 取)`);
}
// 🎯 福盈弹幕模块(见下面 danmakuViaFy;放在纯函数区外,两个后端的 require 路径不一样)
let fyDm = null;
try { fyDm = require('./lib/fy4k/dm'); } catch (e) { console.warn('[福盈弹幕] 模块加载失败:', e.message); }
function dandanToDplayer(comments) {
    // dandanplay: { p:"秒,模式,颜色,uid", m:"文本" } → DPlayer: [时间, 类型(0滚/1顶/2底), 颜色, 作者, 文本]
    const modeMap = { '1': 0, '6': 0, '5': 1, '4': 2 };
    const out = [];
    for (const c of (comments || [])) {
        const p = String(c.p || '').split(',');
        if (p.length < 3) continue;
        const t = parseFloat(p[0]);
        if (!isFinite(t)) continue;
        out.push([t, (modeMap[p[1]] != null ? modeMap[p[1]] : 0), parseInt(p[2], 10) || 16777215, '', String(c.m || '')]);
    }
    return out;
}
function danmakuCn2Num(t) {
    // 中文数字/阿拉伯数字 → int("一/十二/二十三/一百零五"，集数场景到几百足够)
    t = String(t || '');
    if (/^\d+$/.test(t)) return parseInt(t, 10);
    const D = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    let n = 0, cur = 0, any = false;
    for (const ch of t) {
        if (D[ch] != null) { cur = D[ch]; any = true; }
        else if (ch === '十') { n += (cur || 1) * 10; cur = 0; any = true; }
        else if (ch === '百') { n += (cur || 1) * 100; cur = 0; any = true; }
        else return null;
    }
    return any ? n + cur : null;
}
function danmakuEpNum(s) {
    // 优先取"第N集/话/期"里的 N(支持中文数字"第一集"；忽略"破事精英2第17集"里的剧名数字2)；取不到再退回第一个数字
    const str = String(s || '');
    let m = str.match(/第\s*0*(\d+)\s*[集话話期]/);
    if (m) return parseInt(m[1], 10);
    m = str.match(/第\s*([一二两三四五六七八九十百零]+)\s*[集话話期]/);
    if (m) { const n = danmakuCn2Num(m[1]); if (n != null) return n; }
    const m2 = str.match(/\d+/);
    return m2 ? parseInt(m2[0], 10) : null;
}
// 集名先剥离【同内容标签】(语言/画质/权益标注，不改变内容本体)——"第24集(会员版)"就是第24集、"第10期 中字"就是第10期，
//   拉丁标签(HD/BD/1080P/HDR…)要求【词边界】且允许连写，防误剥 BTS/HDTV/CATCH；剥后残留仅剩数字(+版/帧)且【确实剥过标签】视同全标签(电影 "BD1280高清";裸集号 02/03 不清)。
const DANMAKU_LABEL_LATIN = /(?<![A-Za-z0-9])(?:HDR|HD|BD|TC|TS|HC|UHD|SD|DVD|WEB-?DL|WEBRip|BluRay|REMUX|\d{3,4}[Pp]|[48][Kk])+(?![A-Za-z])/gi;
const DANMAKU_LABEL_CN = /(中文字幕|中字|双字|双语|国语|粤语|台配|日语|韩语|英语|无水印|完整版|会员加长版|加长版|未删减|超清|高清|蓝光|标清|修复版|导演剪辑版|杜比视界|会员版|超前点播|超前版|抢先版|点映版|点映|VIP版?)/g;
function danmakuCleanEpName(s) {
    const orig = String(s || '');
    let r = orig.replace(DANMAKU_LABEL_LATIN, '').replace(DANMAKU_LABEL_CN, '');
    if (r !== orig && !/[集话話期]/.test(r) && /^[\s·]*\d{2,4}[\s·]*(?:版|帧|周年?)?[\s·]*$/.test(r)) r = '';
    return r;
}
// 变体词(正片的不同剪辑/子场,时间轴不同 → 须精确匹配,不回落正片)；额外内容(与正片时间轴完全无关 → 只配同类)。
//   刻意【不含】会员/超前/抢先(会员版/超前点播/抢先版是标签,已由 DANMAKU_LABEL_CN 剥掉;裸"会员福利"是看点)、
//   【不含】幕后/反应(连锁反应/幕后玩家是真实片名/剧名,极易误判)——对抗审查三轮抓出的高频误伤词。
const DM_VARIANT = '纯享|加更|特辑|发布会|见面会|专场|访谈|饭局|plus';
const DM_EXTRA = '先导|预告|彩蛋|花絮|片花|直拍|reaction|repo';
const DM_VAR_RE = new RegExp('^(?:' + DM_VARIANT + ')', 'i');
const DM_EXTRA_RE = new RegExp('^(?:' + DM_EXTRA + ')', 'i');
const DM_TOK_VAR = new RegExp('^(?:' + DM_VARIANT + ')$', 'i');
// 额外内容【标签形态】：可选短前缀(独家/幕后/正片…) + 额外词 + 可选后缀(片/版/集锦…)。用于识别 "独家花絮"/"第5集独家花絮"/"预告片",
//   但不误判 "末日预告"/"连锁反应"(内容词+关键词,前缀不在白名单)。
const DM_EXTRA_LABEL = new RegExp('^(?:独家|幕后|正片|精彩|完整|删减|未播|拍摄|花絮|片花)?(?:' + DM_EXTRA + ')(?:片|版|集锦|合集|篇|特辑)?$', 'i');
const dmExtraKw = str => { const km = String(str).match(new RegExp('(?:' + DM_EXTRA + ')', 'i')); return km ? km[0].toLowerCase() : ''; };
const DM_SEP = /[\s:：,，、;；。•‧＆&|/·\-—~～!！?？()（）【】\[\]「」『』"']/;
// 🎪 集名 → { num, date, split, variant, extra, extraKw, bare, residual }。
//   **关键(对抗审查三轮的核心)**:标记(上中下/纯享/预告/幕后…)只从【结构位置】认——紧贴集号/期号 token(glued)或独立成 token(分隔围起的纯标记),
//   绝不从自由文本副标题里扫。所以"第6集 幕后黑手"/"第5期 聊聊人生"/"幕后玩家"(电影) 的关键词都是内容,不当额外/变体 → 照常按集号/正片匹配,不丢弹幕。
function danmakuMarkers(s) {
    const raw = danmakuCleanEpName(s);
    const isDrama = /第\s*(?:\d+|[一二两三四五六七八九十百零]+)\s*[集话話]/.test(raw);
    const mdOk = (mm, dd) => +mm >= 1 && +mm <= 12 && +dd >= 1 && +dd <= 31;
    const pad = v => String(v).padStart(2, '0');
    let date = null, tokEnd = -1, dateStart = -1, dateEnd = -1, qiEnd = -1, m;
    // dateStart 取【首个数字】位置(带 (?:^|\D) 前缀的规则 m.index 会多含一个非数字字符);dateEnd=日期 token 终点,供 num 去污染判独立性
    const dSpan = () => { dateStart = m.index + m[0].indexOf(m[1]); dateEnd = m.index + m[0].length; };
    if (isDrama) { const um = raw.match(/第\s*(?:\d+|[一二两三四五六七八九十百零]+)\s*[集话話]/); tokEnd = um.index + um[0].length; }
    else {
        if ((m = raw.match(/(?:^|\D)(\d{4})(\d{2})(\d{2})(?=\D|$)/)) && mdOk(m[2], m[3])) { date = m[1] + m[2] + m[3]; dSpan(); tokEnd = dateEnd; }
        else if ((m = raw.match(/(?:^|\D)(\d{2})(\d{2})(\d{2})(?=\D|$)/)) && mdOk(m[2], m[3])) { date = m[1] + m[2] + m[3]; dSpan(); tokEnd = dateEnd; }
        else if ((m = raw.match(/(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})/)) && mdOk(m[2], m[3])) { date = m[1] + pad(m[2]) + pad(m[3]); dSpan(); tokEnd = dateEnd; }
        // "2017年7月1日"式:必须排在纯月日规则【之前】——否则年份被丢、date 只剩4位月日,绕过②的年份门禁(对抗审查实锤:事故B机制原样复活)
        else if ((m = raw.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/)) && mdOk(m[2], m[3])) { date = m[1] + pad(m[2]) + pad(m[3]); dSpan(); tokEnd = dateEnd; }
        else if ((m = raw.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日?/)) && mdOk(m[1], m[2])) { date = pad(m[1]) + pad(m[2]); dSpan(); tokEnd = dateEnd; }
        else if ((m = raw.match(/(?:^|\D)(\d{2})(\d{2})\s*期/)) && mdOk(m[1], m[2])) { date = m[1] + m[2]; dSpan(); tokEnd = dateEnd; }
        // "2026-03期"月刊式:date=YYYYMM(6位,自然纳入②的年份门禁,只与同为YYYYMM的条目相等)。
        //   不识别的话 danmakuEpNum 回退首数字=年份2026,同年所有月份塌缩同号→固定串到第一期(对抗审查实锤)
        else if ((m = raw.match(/(\d{4})\s*[-./年]\s*(\d{1,2})\s*期/)) && +m[2] >= 1 && +m[2] <= 12) { date = m[1] + pad(m[2]); dSpan(); tokEnd = dateEnd; }
        const qi = raw.match(/第?\s*(?:\d{1,8}|[一二两三四五六七八九十百零]+)\s*期/);
        if (qi) { qiEnd = qi.index + qi[0].length; tokEnd = Math.max(tokEnd, qiEnd); }   // 期与日期并存(第5期20260101)取靠后者,别把日期当 residual
        if (date && tokEnd === dateEnd) { const qm = raw.slice(tokEnd).match(/^\s*期/); if (qm) tokEnd += qm[0].length; }   // "第1期 副标题 2022-09-23期":跳过末尾日期紧跟的"期"
    }
    // 合集/连播条目(第1-2集 / 第2、3集 / 第1-2期)：时间轴=两集拼接,绝不能被单集号命中(错配)。num 置空 → 只能靠 ①a 原文全等(归一保留连字符)匹配同款合集。
    // 合集范围:两侧集/期号≤3位(4位是年份,"2026-01期"是月刊不是合集,别误判);排除已识别的日期段("2022-09-23期"里的"09-23期"是月-日,不是合集)
    const rawForRange = (date && dateStart >= 0) ? raw.slice(0, dateStart) + ' '.repeat(dateEnd - dateStart) + raw.slice(dateEnd) : raw;
    const isRange = /(?<!\d)(?:\d{1,3}|[一二两三四五六七八九十百零]+)\s*[-—~～、,，]\s*(?:\d{1,3}|[一二两三四五六七八九十百零]+)\s*[集话話期]/.test(rawForRange);
    let num = isRange ? null : danmakuEpNum(raw);
    // 🚨 num 去污染:集名带日期 token 时,num 只认【日期 token 之外】的独立 第N期/集 号。否则"6月24日"的 num=6(月份)
    //   会在源候选是纯期号式(日期配不上,②按设计不终结)时经③系统性撞上"第6期";"2026-03期"同理(num=年份)。
    //   "第5期20260101"/"20260101第5期"混合式的 5 来自日期 span 之外的独立 token,不受影响。
    if (num != null && date && dateStart >= 0 && !isDrama) {
        const indep = [...raw.matchAll(/第?\s*(?:0*\d{1,8}|[一二两三四五六七八九十百零]+)\s*[集话話期]/g)]
            .some(mm => mm.index >= dateEnd || mm.index + mm[0].length <= dateStart);
        if (!indep) num = null;
    }
    let split = '', variant = '', extra = false, extraKw = '', residual = false;
    if (tokEnd >= 0) {
        // 有 num/date/期/集 token：① glued run(token 紧贴其后到首分隔符,逐段剥前导标记) ② 独立 token(纯标记才认,否则 residual)
        const peelGlued = (s) => {
            let g = s, sp = '', va = '', ex = false, ek = '';
            for (; g;) {
                if ((m = g.match(DM_VAR_RE))) { va += m[0].toLowerCase(); g = g.slice(m[0].length); continue; }
                if ((m = g.match(DM_EXTRA_RE))) { ex = true; ek += m[0].toLowerCase(); g = g.slice(m[0].length); continue; }
                if ((m = g.match(/^([上中下])(?=$|[上中下]|[^一-龥])/))) { sp += m[1]; g = g.slice(1); continue; }
                break;
            }
            return { g, sp, va, ex, ek };
        };
        const after = raw.slice(tokEnd), sepIdx = after.search(DM_SEP);
        const p1 = peelGlued(sepIdx < 0 ? after : after.slice(0, sepIdx));
        split = p1.sp; variant = p1.va; extra = p1.ex; extraKw = p1.ek;
        const toks = ((p1.g ? p1.g + ' ' : '') + (sepIdx < 0 ? '' : after.slice(sepIdx))).split(DM_SEP).map(t => t.trim()).filter(Boolean);
        for (const tok of toks) {
            const core = tok.replace(/[集部篇赛场]+$/, '');
            if (/^[上中下]+$/.test(core)) split += core;
            else if (DM_TOK_VAR.test(core)) variant += core.toLowerCase();
            else if (DM_EXTRA_LABEL.test(tok) || DM_EXTRA_LABEL.test(core)) { extra = true; extraKw += dmExtraKw(tok); }   // "独家花絮"/"预告片" 等标签形态也认(修 第5集独家花絮 被当正片)
            else residual = true;
        }
        // 混合式("第1期上 副标题 2022-09-23期" / "第1期纯享版 副标题 2022-09-24期"):期号在日期之前,tokEnd 落在末尾日期处,
        //   补剥紧贴在"第N期"后面的 glued 标记(绝不扫后面的自由文本副标题),只补齐末尾未给出的标记,其余文字记 residual
        if (qiEnd > 0 && dateStart >= qiEnd && tokEnd > qiEnd) {
            const mid = raw.slice(qiEnd, dateStart), mSep = mid.search(DM_SEP);
            const p0 = peelGlued(mSep < 0 ? mid : mid.slice(0, mSep));
            if (!split && p0.sp) split = p0.sp;
            if (!variant && p0.va) variant = p0.va;
            if (!extra && p0.ex) { extra = true; extraKw = p0.ek; }
            const rest = ((p0.g ? p0.g + ' ' : '') + (mSep < 0 ? '' : mid.slice(mSep))).split(DM_SEP).map(t => t.trim()).filter(Boolean);
            if (rest.length) residual = true;
        }
    } else {
        // 无 num/date/期/集 token：纯 上集/下集(→split)、纯变体(→variant)、【标签形态】的额外内容(→extra)。
        //   额外只认"预告片/独家花絮/幕后花絮/花絮/彩蛋合集"这类【(可选短前缀)+额外词+(可选 片/版/集锦)】,
        //   绝不把"末日预告/终极预告/连锁反应"这种正常片名(内容词+关键词结尾)误判(对抗审查抓出的电影丢弹幕)。
        const w = raw.replace(/[集部篇赛场]+$/, '');
        if (/^[上中下]+$/.test(w)) split = w;
        else if (DM_TOK_VAR.test(w)) variant = w.toLowerCase();
        else if (DM_EXTRA_LABEL.test(raw) || DM_EXTRA_LABEL.test(w)) { extra = true; extraKw = dmExtraKw(raw); }
    }
    const bare = tokEnd >= 0 && !split && !variant && !extra && !residual;
    return { num, date, split, variant, extra, extraKw, bare, residual, range: isRange };
}
// 归一集名：去空格/括号/标点(小写)。数字间的连字符保留——"第1-2集"(合集)不能归一成"第12集"(对抗审查抓出的假命中)
function danmakuNormEp(s) { return String(s || '').replace(/[-—_](?!\d)|(?<!\d)[-—_]|[\s()（）\[\]【】·:：~～!！?？"'「」『』]/g, '').toLowerCase(); }
function danmakuDateEq(a, b) { return !!a && !!b && (a === b || a.endsWith(b) || b.endsWith(a)); }
function danmakuSufEq(a, b) { return a === b || (!!a && !!b && (a.includes(b) || b.includes(a))); }
// 📅 平台发布日期 + 时长认集(腾讯综艺):资源站常把综艺按播出日期命名(第20261010期),腾讯视频的集名却是"第1期上/第1期加更"、
//   不带日期 → 按集名永远配不上。腾讯选集接口每条都有发布日期和时长,但同一天腾讯常发好几条(正片/加更/纯享/陪看/采访/花絮…),
//   而 danmu_api 的集列表只有其中一部分。所以只在【我方是日期式集名 + 前端给了视频时长 + 这部剧在腾讯】时启用,并且:
//   拿腾讯【那一天所有标签】的条目,时长对得上、离得最近、与我方集名类别相容(纯享对纯享、第N期对第N期)的恰好一条才认,
//   直接按它的视频地址取弹幕(不要求它在 danmu_api 的集列表里);腾讯说不清就没有,不再退回别的平台按集名结构猜。
//   两轮对抗审查的实锤都在 scripts/danmaku-match-test.mjs ⑤⑥ 里。
function danmakuQqVid(url) {
    const m = String(url || '').match(/^https?:\/\/v\.qq\.com\/x\/cover\/([a-z0-9]+)\/([a-z0-9]+)\.html/i);
    return m ? { cid: m[1], vid: m[2] } : null;
}
// 腾讯选集接口(GetPageData vsite_episode_list)响应 → { items:[{vid,date,dur,trailer,title}], tabs:[{title,ctx,name,sub,key}], next }。
//   一页最多 30 条,has_next/next_page_context 是下一页。标签:单季节目是 正片/纯享/陪看/花絮特辑/直播回放…;长寿综艺是按季("2026秋"),
//   季里再分子标签(sub_chapter_name)。别的季(第1季/第2季…)若是别的 cid,标签不带 chapter_name,不要。同一标签每页的 ctx 字符串不同,按 key 去重。
function danmakuQqParseList(j) {
    const items = [], tabs = [], keys = new Set();
    let next = '';
    for (const mod of (j && j.data && j.data.module_list_datas) || []) {
        for (const md of (mod && mod.module_datas) || []) {
            let hasVid = false;
            for (const it of (md && md.item_data_lists && md.item_data_lists.item_datas) || []) {
                const p = (it && it.item_params) || {};
                if (p.vid) {
                    hasVid = true;
                    const dm = String(p.publish_date || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
                    items.push({ vid: String(p.vid), date: dm ? dm[1] + dm[2] + dm[3] : '', dur: Math.round(Number(p.duration)) || 0, trailer: String(p.is_trailer) === '1', title: String(p.title || p.c_title_output || '') });
                } else if (p.page_context) {
                    let q = null;
                    try { q = new URLSearchParams(String(p.page_context)); } catch (e) { }
                    const name = q && q.get('chapter_name');
                    if (!name) continue;
                    const sub = q.get('sub_chapter_name') || '', key = name + '|' + sub;
                    if (keys.has(key)) continue;
                    keys.add(key);
                    tabs.push({ title: String(p.title || sub || name), ctx: String(p.page_context), name, sub, key });
                }
            }
            const mp = (md && md.module_params) || {};
            if (hasVid && !next && String(mp.has_next) === 'true' && mp.next_page_context) next = String(mp.next_page_context);
        }
    }
    return { items, tabs, next };
}
// 我方视频时长 ours ↔ 平台时长 theirs 对不对得上:资源站片源常比平台长 1–3%(插了广告/片头,短视频多 30–60s),个别站剪掉片头反而短 2–3%
function danmakuDurOk(ours, theirs) { return ours > 0 && theirs > 0 && ours >= theirs * 0.97 - 15 && ours <= theirs * 1.035 + 45; }
// 我方集名 → 要找的平台发布日期 YYYYMMDD;不是日期式、合集、或 4 位月日又不知道年份 → ''
function danmakuAirDateTarget(ep, preferYear) {
    const want = danmakuMarkers(ep);
    if (!want.date || want.range) return '';
    const py = String(preferYear || '');
    const t = want.date.length === 8 ? want.date : want.date.length === 6 ? '20' + want.date : (want.date.length === 4 && /^\d{4}$/.test(py) ? py + want.date : '');
    // "2026-03期"这类月刊式 danmakuMarkers 给的是 6 位 YYYYMM,当 YYMMDD 拼出来的月份不合法 → 不是某一天
    const mon = want.date.length === 6 && danmakuCleanEpName(ep).match(/(?:^|\D)((?:19|20)\d{2})\s*[-./年]\s*(\d{1,2})\s*期/);
    if (mon && want.date === mon[1] + mon[2].padStart(2, '0')) return '';
    const mo = +t.slice(4, 6), da = +t.slice(6, 8);
    return /^\d{8}$/.test(t) && mo >= 1 && mo <= 12 && da >= 1 && da <= 31 ? t : '';
}
// 剪辑类别词(纯享/陪看/花絮/直播回放…)。"加更"单独处理:平台写了加更、我方没写 → 照样相容(资源站按日期命名时常不写加更,
//   第20261012期 = 第1期加更);我方写了加更、平台没写 → 不相容(对抗审查:错标日期的加更会配到那天别的条目)
const DM_CUT_KW = ['纯享', '精编', '精华', '高光', '速看', '浓缩', '陪看', '直播', '花絮', '彩蛋', '预告', '采访', '番外', '超前', 'reaction'];
const danmakuQqHead = title => String(title || '').replace(/^【[^】]*】\s*/, '').split(/[：:]/)[0].toLowerCase();
// 期/集/日期后面的 上/中/下(中间可以隔着 加更/纯享/陪看/番外/花絮 或括号):第1期下纯享 → 下、第20261017期纯享上 → 上、第6期加更上 → 上、
//   20260601上 → 上、第10期中（上）→ 中。danmakuMarkers 的拆分要求后面不是汉字("第1期下纯享"认不出),这里单独认
function danmakuQqPart(s, isHead) {
    const m = String(s || '').match(/(?:期|集|(?:^|\D)(?:19|20)\d{6}|\d{1,2}日)\s*[（(]?\s*(?:(?:还有|特别)?加更|纯享|陪看|番外|花絮)?\s*[（(]?\s*([上中下])/);
    if (m) return m[1];
    // 平台标题末尾的 上/中/下 也算("心动的旅行中"、"先导片上";冒号后的副标题已被 danmakuQqHead 去掉)
    const t = isHead ? String(s || '').match(/([上中下])\s*(?:[（(·].*)?$/) : null;
    return t ? t[1] : '';
}
// 集名与平台条目的类别相不相容:2 = 严格相容(类别词两边一致);1 = 宽松(我方没写任何类别词、平台写了——资源站常把陪看/花絮/番外
//   也按日期命名,实测 60 多条);0 = 类别不相容(我方写了纯享/陪看/加更…而平台没写);-1 = 明确是另一条(两边都写了第N期却不是同一期,
//   或都写了 上/中/下 却不一样)
function danmakuAirDateCompatible(ep, title) {
    return danmakuAirDateStructOk(ep, title) ? danmakuAirDateCutLevel(ep, title) : -1;
}
function danmakuAirDateStructOk(ep, title) {
    const ours = danmakuCleanEpName(ep).toLowerCase(), head = danmakuQqHead(title);
    const wn = danmakuMarkers(ep).num, tn = danmakuMarkers(head).num;
    if (wn != null && tn != null && wn !== tn) return false;
    const wp = danmakuQqPart(ours), tp = danmakuQqPart(head, true);
    return !(wp && tp && wp !== tp);
}
function danmakuAirDateCutLevel(ep, title) {
    const ours = danmakuCleanEpName(ep).toLowerCase(), head = danmakuQqHead(title);
    if (ours.includes('加更') && !head.includes('加更')) return 0;
    let loose = false;
    for (const k of DM_CUT_KW) {
        if (ours.includes(k) && !head.includes(k)) return 0;
        if (!ours.includes(k) && head.includes(k)) loose = true;
    }
    if (loose && DM_CUT_KW.some(k => ours.includes(k))) return 0;   // 我方写了一种类别、平台是另一种
    return loose ? 1 : 2;
}
// 在平台某一天的【全部】条目里挑(dayItems 须是那天各标签合起来的全集),挑不出 → null(宁可没弹幕):
//   ① 时长对得上的条目里,严格相容的恰好一条 → 它;不止一条 → 我方写了 上/中/下 且只有一条拆分一致、而且它就是时长最近的那条
//     (或几条时长几乎一样、差 ≤5s,只能看拆分)→ 它。资源站片源常比平台长几十秒(插广告),两半时长差几十秒时光看哪条近靠不住
//   ② 一条严格相容的都没有、而整天只有一条时长对得上 → 宽松相容(我方没写类别词)也认
//   ③ 比选中那条更近(或几乎一样近,差 <5s)的条目里不能有类别不相容/宽松相容的(防"资源站把纯享按日期命名"拿到正片);
//     明确是另一条(-1:拆分/期号对不上)的不算——拆分标签比「哪条更近」可靠(资源站插广告会把我方时长拉长 13–120s,
//     对抗审查用去广告后的真实时长核对:标签一致的全对)
function danmakuAirDatePick(dayItems, ep, preferYear, dur) {
    const target = danmakuAirDateTarget(ep, preferYear);
    if (!target || !(dur > 0)) return null;
    const gap = it => Math.abs(dur - it.dur);
    const fits = (dayItems || []).filter(it => it.date === target && danmakuDurOk(dur, it.dur)).sort((a, b) => gap(a) - gap(b));
    if (!fits.length) return null;
    const lvl = new Map(fits.map(it => [it, danmakuAirDateCompatible(ep, it.title)]));
    const strict = fits.filter(it => lvl.get(it) === 2);
    let pick = null;
    if (strict.length === 1) pick = strict[0];
    else if (strict.length > 1) {
        const sp = danmakuQqPart(danmakuCleanEpName(ep).toLowerCase());
        let same = sp ? strict.filter(it => danmakuQqPart(danmakuQqHead(it.title), true) === sp) : [];
        const wn = danmakuMarkers(ep).num;
        if (same.length > 1 && wn != null) same = same.filter(it => danmakuMarkers(danmakuQqHead(it.title)).num === wn);
        if (same.length === 1 && (same[0] === strict[0] || Math.abs(same[0].dur - strict[0].dur) <= 5)) pick = same[0];
    } else if (fits.length === 1 && lvl.get(fits[0]) === 1) pick = fits[0];
    if (!pick) return null;
    for (const it of fits) {
        if (it === pick) continue;
        const l = lvl.get(it);
        if (l >= 0 && l !== 2 && gap(it) < gap(pick) + 5) return null;
    }
    return pick;
}
// 多实例赛跑怎么取舍(两后端共用,纯函数)。腾讯综艺日期式请求(dated):某实例按腾讯认集给了结论——认到了(_oracle)立即用,
//   认不出/腾讯没抓全(_veto)就以"没有"为准;别的实例没搜到腾讯候选、按旧规则猜的,要等全部实例回来,有 _veto 就作废
//   (对抗审查:那样猜常错,还会抢先赢下赛跑被存 7 天)。其余请求照旧:高贴合立即用,低贴合压 1.5s 等更好的。
function danmakuRaceVerdict(d, dated) {
    if (!d) return '';
    if (d._veto) return 'veto';
    if (!d.length) return '';
    if (d._oracle) return 'finish';
    if (dated) return 'holdAll';
    return (d._tier ?? 9) <= 1 ? 'finish' : 'hold';
}
function danmakuAirDated(title, ep, hints) {
    if (!(hints && Number(hints.dur) > 0)) return false;
    const yearM = String(title || '').match(/(?:19|20)\d{2}/);
    const py = yearM ? yearM[0] : ((hints && Number(hints.year) > 1900) ? String(Number(hints.year)) : '');
    return !!danmakuAirDateTarget(ep, py);
}
const danmakuVetoed = () => Object.assign([], { _veto: true });
// 这一次没取到是因为出错 / 超时(不是真没有):端点据此告诉前端"弹幕源没响应",而不是"本集暂无弹幕"
const danmakuFailed = () => Object.assign([], { _fail: true });
// 候选里这部剧的腾讯 cid:优先腾讯自己的候选(from tencent),否则取各候选腾讯地址里最常见的
function danmakuPoolQqCid(pool) {
    const cnt = new Map();
    let own = '';
    for (const a of (pool || []).slice(0, 3)) {
        const isQq = /from\s+(?:tencent|qq)\b/i.test(String(a && a.animeTitle || ''));
        for (const e of (a && a.episodes) || []) {
            const id = danmakuQqVid(e && e.url);
            if (!id) continue;
            if (isQq && !own) own = id.cid;
            cnt.set(id.cid, (cnt.get(id.cid) || 0) + 1);
        }
    }
    if (own) return own;
    let best = '', n = 0;
    cnt.forEach((c, k) => { if (c > n) { best = k; n = c; } });
    return best;
}
// 🎬 爱奇艺综艺分集认集 + 多段拼接(纯函数,与腾讯 danmakuQq* 同口径):
//   爱奇艺把长综艺拆成 第10期上(一)/(二)/(三)、第11期(一)/(二),资源站则拼成一整条(如 第20221209期上 = 112 分钟);
//   360 源常漏集或只收其中一段(如只收(二)段 → 开头直接错配成中间段落)。用爱奇艺官方 svlistinfo 拿到全年精准播出日期 + 秒级时长,
//   将同日连续(一)(二)(三)...扩充成合集交给 danmakuAirDatePick 按片长匹配,命中后按每段官方时长顺延拼接弹幕。
function danmakuIqiyiVid(url) {
    const m = String(url || '').match(/^https?:\/\/(?:www\.|m\.)?iqiyi\.com\/(v_[a-z0-9]{4,40})\.html(?:\?|$)/i);
    return m ? m[1] : '';
}
function danmakuPoolIqiyiVid(pool) {
    let fallback = '';
    for (const a of (pool || []).slice(0, 3)) {
        const isIq = /from\s+(?:iqiyi|qiyi)\b/i.test(String(a && a.animeTitle || ''));
        for (const e of (a && a.episodes) || []) {
            const v = danmakuIqiyiVid(e && e.url);
            if (!v) continue;
            if (isIq) return v;
            if (!fallback) fallback = v;
        }
    }
    return fallback;
}
// "01:36:57" / "40:51" / 2451 → 秒数
function danmakuParseDur(v) {
    if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
    const s = String(v || '').trim();
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    const m = s.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
    return m ? (+(m[1] || 0) * 3600 + +m[2] * 60 + +m[3]) : 0;
}
function danmakuIqiyiParseList(j) {
    const out = [], seen = new Set();
    const data = j && j.data;
    if (!data || typeof data !== 'object') return out;
    for (const arr of Object.values(data)) {
        if (!Array.isArray(arr)) continue;
        for (const e of arr) {
            const url = String((e && e.playUrl) || '').trim().replace(/^http:\/\//i, 'https://');
            const vid = danmakuIqiyiVid(url);
            if (!vid || seen.has(vid)) continue;
            seen.add(vid);
            const dm = String((e && e.period) || '').match(/^(\d{4})-?(\d{2})-?(\d{2})/);
            const date = dm ? dm[1] + dm[2] + dm[3] : '';
            const dur = danmakuParseDur((e && (e.duration || e.timeLength)) || 0);
            const trailer = e && e.contentType != null && Number(e.contentType) !== 1;
            const title = String((e && (e.shortTitle || e.subtitle || e.name)) || '').trim();
            out.push({ url, vid, date, dur, trailer, title });
        }
    }
    return out;
}
function danmakuIqiyiSubKey(title) {
    const m = String(title || '').match(/^(?:【[^】]*】\s*)?(第\s*(?:\d+|[一二两三四五六七八九十百零]+)\s*期(?:\s*[上中下])?)\s*[（(]\s*([一二三四五六七八九十]+|\d{1,2})\s*[）)]/);
    if (!m) return null;
    const part = danmakuCn2Num(m[2]);
    return (part && part >= 1 && part <= 6) ? { key: m[1].replace(/\s+/g, ''), part } : null;
}
function danmakuIqiyiGroup(items) {
    const out = [], groups = new Map();
    for (const it of (items || [])) {
        if (!it || it.trailer || !it.url) continue;
        out.push({ url: it.url, date: it.date, dur: it.dur, trailer: false, title: it.title, parts: [{ url: it.url, dur: it.dur, title: it.title }] });
        const sk = danmakuIqiyiSubKey(it.title);
        if (!sk) continue;
        const gk = (it.date || '') + '|' + sk.key;
        if (!groups.has(gk)) groups.set(gk, { key: sk.key, date: it.date || '', map: new Map() });
        const g = groups.get(gk);
        if (!g.map.has(sk.part)) g.map.set(sk.part, it);
    }
    for (const g of groups.values()) {
        if (g.map.size < 2) continue;
        const parts = [];
        for (let i = 1; i <= g.map.size; i++) {
            const p = g.map.get(i);
            if (!p) { parts.length = 0; break; }
            parts.push({ url: p.url, dur: p.dur, title: p.title });
        }
        if (parts.length < 2) continue;
        const dur = parts.reduce((s, p) => s + (p.dur || 0), 0);
        if (dur > 0) out.push({ url: parts[0].url, date: g.date, dur, trailer: false, title: g.key, parts });
    }
    return out;
}
function danmakuIqiyiPick(items, ep, preferYear, dur) {
    const target = danmakuAirDateTarget(ep, preferYear);
    if (!target || !(dur > 0)) return null;
    const day = (items || []).filter(it => it && !it.trailer && it.date === target);
    if (!day.length) return null;
    return danmakuAirDatePick(danmakuIqiyiGroup(day), ep, preferYear, dur);
}
// 非日期式集名(如 西瓜资源 "第10期上" / "第11期.")对应爱奇艺列表里连续的 "第10期上(一)/(二)/(三)" / "第11期(一)/(二)"
function danmakuIqiyiSubParts(episodes, epName) {
    const want = danmakuMarkers(epName);
    if (want.date || want.range || want.num == null || want.variant || want.extra) return null;
    if (/[（(]\s*(?:[一二三四五六七八九十]+|\d{1,2})\s*[）)]/.test(String(epName || ''))) return null;
    const map = new Map();
    for (const e of (episodes || [])) {
        const t = String((e && e.episodeTitle) || '');
        const sk = danmakuIqiyiSubKey(t);
        if (!sk) {
            const m = danmakuMarkers(t);
            if (!m.extra && !m.variant && m.num === want.num && m.split === want.split) return null;
            continue;
        }
        const km = danmakuMarkers(sk.key);
        if (km.num !== want.num || km.split !== want.split) continue;
        if (!map.has(sk.part) && e.url) map.set(sk.part, e);
    }
    if (map.size < 2) return null;
    const out = [];
    for (let i = 1; i <= map.size; i++) {
        const e = map.get(i);
        if (!e) return null;
        out.push(e);
    }
    return out;
}
// 多段弹幕按每段时长顺延时间轴拼成一整条(新建元组,绝不原地修改缓存里的数组)
function danmakuStitchParts(parts) {
    const out = [];
    let offset = 0;
    for (const p of (parts || [])) {
        const list = (p && Array.isArray(p.data)) ? p.data : [];
        let maxT = 0;
        for (const x of list) {
            if (!Array.isArray(x) || x.length < 5) continue;
            const t = Number(x[0]);
            if (!Number.isFinite(t) || t < 0) continue;
            if (t > maxT) maxT = t;
            out.push([offset + t, x[1], x[2], x[3], x[4]]);
        }
        offset += (p && p.dur > 0) ? p.dur : Math.ceil(maxT);
    }
    return out;
}
// danmu_api 的搜索按字面匹配:"现在就出发第四季"搜不到、"现在就出发第4季"才有(实测 2026-10-21,平台改了片名写法)。
//   搜不到时换写法再搜:季号 中文数字↔阿拉伯数字、"种地吧4"→"种地吧第4季"。最多 2 个;排序照旧拿我方原名比。
function danmakuTitleVariants(title) {
    const t = String(title || '').trim(), out = [];
    const add = v => { v = v.trim(); if (v && v !== t && !out.includes(v)) out.push(v); };
    let m = t.match(/^(.*?)\s*第\s*([一二两三四五六七八九十]+)\s*季(.*)$/);
    if (m && m[1].trim()) { const n = danmakuCn2Num(m[2]); if (n) { add(m[1] + '第' + n + '季' + m[3]); add(m[1] + ' 第' + n + '季' + m[3]); } }
    m = t.match(/^(.*?)\s*第\s*(\d{1,2})\s*季(.*)$/);
    if (m && m[1].trim()) { const cn = '零一二三四五六七八九十'; const n = +m[2]; if (n >= 1 && n <= 19) add(m[1] + '第' + (n <= 10 ? cn[n] : '十' + cn[n - 10]) + '季' + m[3]); }
    m = t.match(/^(.*[^\d\s])\s*([2-9])$/);
    if (m && !/第\s*\d+\s*季/.test(t)) add(m[1] + '第' + m[2] + '季');
    // 资源站把年份写进片名(新聊斋2026,单独成一张卡):danmu_api 上叫「新聊斋」,带年份搜不到 → 去掉年份再搜。排序照旧拿原名比(去年份同名 + 片名里的年份当年份偏好)
    m = t.match(/^(.*[^\d\s])\s*(?:19|20)\d{2}$/);
    if (m && m[1].trim().length >= 2) add(m[1]);
    return out.slice(0, 2);
}
// 去掉片名末尾季号/部号/续集尾数/年份,得到基础片名("一年一度喜剧大赛第二季" → "一年一度喜剧大赛";"庆余年2" → "庆余年"):
//   主搜索只命中不含播出日期的平台(如 iqiyi 的"第1期上")而资源站集名是日期式(第20220923期上)时,
//   用基础片名补搜能捞出 360 等写了"第2季"且带日期的同季源(排序仍拿原名比、只认高贴合 tier≤1,绝不混进别的季)
function danmakuBaseSeasonTitle(title) {
    const t = String(title || '').trim();
    let m = t.match(/^(.*?)\s*第\s*(?:[0-9一二两三四五六七八九十]+)\s*[季部]$/);
    if (m && m[1].trim().length >= 2) return m[1].trim();
    m = t.match(/^(.*[^\d\s])\s*(?:[2-9]|1[0-9])$/);
    if (m && m[1].trim().length >= 2 && !/(?:19|20)\d{2}$/.test(t)) return m[1].trim();
    m = t.match(/^(.*[^\d\s])\s*(?:19|20)\d{2}$/);
    if (m && m[1].trim().length >= 2) return m[1].trim();
    return '';
}
// episodes: [{episodeId,episodeTitle}]。epName=资源站集名。preferYear='2026'(可选,跨年同月日消歧)。
function pickDanmakuEpisode(episodes, epName, preferYear) {
    if (!episodes || !episodes.length) return null;
    const rawNorm = danmakuNormEp(epName || '');
    const cleaned = danmakuCleanEpName(epName || '').trim();
    const parts = episodes.map(e => ({ e, m: danmakuMarkers(e.episodeTitle), raw: danmakuNormEp(e.episodeTitle), n: danmakuNormEp(danmakuCleanEpName(e.episodeTitle)) }));
    // ①a 原文归一全等(不剥标签)：'第8期'配'第8期'不配'第8期会员版'；双语电影'粤语'配'粤语'不配'国语'
    let hit = rawNorm && parts.find(x => x.raw === rawNorm);
    if (hit) return hit.e;
    // ①b 剥标签后归一全等：跨写法('第10期(下)'↔'第10期下')、剥标签后同名
    const wn = danmakuNormEp(cleaned);
    hit = wn && parts.find(x => x.n && x.n === wn);
    if (hit) return hit.e;
    const want = danmakuMarkers(epName);
    want._norm = wn;   // 供 danmakuMoviePick 对多影片捆绑做模糊命中
    // 合集(第1-2期/第1-2集):时间轴=多集拼接,①a/①b 全等没配上就到此为止——绝不落入 moviePick,
    // 否则回退候选(同名电影/衍生片)的"正片"/唯一条目会被合集集名直接拿下(对抗审查实锤:两期综艺合集铺电影弹幕)
    if (want.range) return null;
    if (!epName || !cleaned) return danmakuMoviePick(parts, want);
    if (want.num == null && want.date == null) {
        if (want.split && !want.variant && !want.extra && !want.residual) {   // 纯"上集/下集/中集"→ 序数映射到正片
            const mains = parts.filter(x => !x.m.extra), bs = mains.find(x => x.m.split === want.split);
            if (bs) return bs.e;
            if (want.split === '中') return mains.length === 3 ? mains[1].e : null;
            if (mains.length >= 2 && mains.length <= 3) return want.split === '上' ? mains[0].e : mains[mains.length - 1].e;
            return null;
        }
        return danmakuMoviePick(parts, want);   // 电影/无结构
    }
    // 同号/同期候选池里按 变体/拆分/额外 挑
    const pick = (pool) => {
        const nonExtra = pool.filter(x => !x.m.extra), extras = pool.filter(x => x.m.extra);
        if (want.extra) {   // 我方是额外内容：只在额外条目里按子类型(花絮/预告/彩蛋)配
            if (!extras.length) return null;
            const same = extras.find(x => x.m.extraKw && want.extraKw && danmakuSufEq(want.extraKw, x.m.extraKw));
            if (same) return same.e;
            return (extras.length === 1 && !want.extraKw) ? extras[0].e : null;
        }
        if (want.variant) {   // 我方是变体(纯享/特辑…)：须同变体(精确/包含),缺则 null(绝不回落正片,时间轴不同)
            let h = nonExtra.find(x => x.m.variant === want.variant && x.m.split === want.split);
            if (h) return h.e;
            const compat = nonExtra.filter(x => x.m.variant && danmakuSufEq(want.variant, x.m.variant) && x.m.split === want.split);
            if (compat.length) { compat.sort((a, b) => b.m.variant.length - a.m.variant.length); return compat[0].e; }
            return null;
        }
        const bareSrc = nonExtra.find(x => x.m.bare);   // 源里【干净整集】条目(无拆分/变体/副标题) → 回落只认它,不认 上期回顾/下期精选 这种带副标题的异内容
        if (want.split) {   // 我方是 上/中/下 拆分
            const h = nonExtra.find(x => x.m.split === want.split && !x.m.variant);
            if (h) return h.e;
            if (nonExtra.some(x => x.m.split && !x.m.variant)) return null;   // 源本身按上中下拆分,但没我方这半 → 宁可没有
            // 源没拆分只有干净整集:仅"上"(与整集开头对齐)回落整集;"中/下"整集弹幕会整体前移半集偏移 → 宁可没有不错配
            return (want.split === '上' && bareSrc) ? bareSrc.e : null;
        }
        // 我方无标记：优先干净整集 → 同号唯一非拆分条目(可能带看点副标题,同集) → 纯期号(bare)时容忍源的 上/中/下 拆分取上
        if (bareSrc) return bareSrc.e;
        const plainish = nonExtra.filter(x => !x.m.split && !x.m.variant);
        if (plainish.length === 1) return plainish[0].e;
        if (want.bare) { const sp = nonExtra.filter(x => x.m.split && !x.m.variant); if (sp.length) { sp.sort((a, b) => '上中下'.indexOf(a.m.split[0]) - '上中下'.indexOf(b.m.split[0])); return sp[0].e; } }
        return null;
    };
    // ② 日期式期号(综艺)：同月日跨年 → 优先 preferYear、否则取最新一年；日期配不上【不终结】继续走 ③
    if (want.date) {
        let sd = parts.filter(x => danmakuDateEq(want.date, x.m.date));
        // 🚨 我方带明确年份(6/8位,如"第20170624期")：只认同样带年份且【同年同月日】(yymmdd 后缀相等)的集。
        //   纯月日式("0624期")一概不配——dateEq 的 endsWith 会让【任意年份】的同月日撞上;实测事故:
        //   iqiyi 正主瞬时限流返回空 → 候选回退到杂牌同名条目 → 其"0701期"式集名撞月日 → 拿到完全无关
        //   节目(转生史莱姆日记)的弹幕,再被 服务器+CDN+浏览器 三层缓存固化 7 天。宁可没有不错配。
        //   (纯月日 want——源站本来就只写"0624期"——保持原宽松逻辑,preferYear/最新年消歧。)
        if (sd.length && want.date.length >= 6) {
            const w6 = want.date.slice(-6);
            sd = sd.filter(x => x.m.date.length >= 6 && x.m.date.slice(-6) === w6);
        }
        if (sd.length) {
            const py = String(preferYear || ''), yy = py.slice(2);
            const byYear = py ? sd.filter(x => (x.m.date.length >= 8 && x.m.date.startsWith(py)) || (x.m.date.length === 6 && yy && x.m.date.startsWith(yy))) : [];
            if (byYear.length) sd = byYear;
            else { sd.sort((a, b) => (b.m.date.length - a.m.date.length) || b.m.date.localeCompare(a.m.date)); const latest = sd[0].m.date; sd = sd.filter(x => x.m.date === latest); }
            const r = pick(sd);
            if (r) return r;
            if (want.split || want.variant || want.extra) return null;
        }
    }
    // ③ 数字期/集号
    if (want.num != null) {
        const r = pick(parts.filter(x => x.m.num === want.num && !x.m.date));
        if (r) return r;
        if (want.split || want.variant || want.extra) return null;
        // 索引兜底：纯数字/第N集话/EP 且弹幕源集标题全无数字/日期,按序取第 N 个(目标位非额外内容)
        const numericSelf = (/[集话話]/.test(cleaned) || /^\s*(?:ep\.?\s*)?0*\d+\s*$/i.test(cleaned)) && !/期/.test(cleaned);
        if (numericSelf && !parts.some(x => x.m.num != null || x.m.date || x.m.range)) {
            // 按序取第 N 个,但索引到【剔除额外条目后】的数组(修:源开头挂预告片时 parts[n-1] 整体错位一集)
            const mains = parts.filter(x => !x.m.extra);
            if (want.num >= 1 && want.num <= mains.length) return mains[want.num - 1].e;
        }
        return null;
    }
    // 日期式集名(want.date)走到这=②年份门禁/日期匹配全拒——绝不落 moviePick:其"唯一条目/正片"兜底会把
    // 刚被门禁拒掉的异年候选原样捡回(对抗审查回归测试抓出的交互回归)。日期集名不是电影,宁空。
    return want.date ? null : danmakuMoviePick(parts, want);
}
// 电影/无集号兜底：我方额外内容→只配同子类型;否则 认准"正片"→唯一非额外条目→单条目。参数 parts 已含 marker。
function danmakuMoviePick(parts, want) {
    if (want && want.extra) {
        const extras = parts.filter(x => x.m.extra);
        if (!extras.length) return null;
        const same = extras.find(x => x.m.extraKw && want.extraKw && danmakuSufEq(want.extraKw, x.m.extraKw));
        if (same) return same.e;
        return (extras.length === 1 && !want.extraKw) ? extras[0].e : null;
    }
    const mains = parts.filter(x => !x.m.extra);
    const zheng = mains.find(x => /正片/.test(String(x.e.episodeTitle || '')));
    if (zheng) return zheng.e;
    if (mains.length === 1) return mains[0].e;
    if (mains.length > 1) {
        // 多条:先按 epName 模糊命中(不同影片被 danmu_api 捆在一个 anime 时,认准我方那部)
        const wn = want && want._norm;
        if (wn && wn.length >= 2) { const fz = mains.find(x => x.n && (x.n.includes(wn) || wn.includes(x.n))); if (fz) return fz.e; }
        // 剥标签后都为空/彼此相同 → 同片的版本(国语/粤语/画质,时间轴一致)取任一;否则是不同影片 → 宁可没有不错配
        const names = mains.map(x => danmakuCleanEpName(x.e.episodeTitle).trim());
        return names.every(n => !n || n === names[0]) ? mains[0].e : null;
    }
    return null;   // 源全是额外条目(预告/花絮),我方要正片 → 宁可没有(不拿预告弹幕铺正片)
}
// 🏅 弹幕候选排序(纯函数;scripts/danmaku-match-test.mjs 把它从 server.js / api/index.js 抽出来用真实候选回放,两份必须一致)。
//   danmu_api 按剧名搜出的候选 animeTitle 形如 "片名(年份)【类型】from 来源",这里挑出"就是我方这部"的那几个。
//   返回 { pool, bestTier, why }:pool = 最佳档内排好序的候选(调用方依次取集,最多试 3 个);bestTier 决定缓存多久。
//   贴合度分档:
//     0 精确同名(标点/繁体数字/罗马数字/海贼王↔航海王 已归一);
//     1 结构化等价 —— 去年份同名 / 季号写法不同(庆余年2↔第二季、仙剑奇侠传三↔第三部)/ 我方没写季号↔"第一季"、我方"第一季"↔裸名 /
//       年份式↔季号式 / 只差版本标签(未删减版、国语)/ "剧场版"位置不同 / 演员版本名且年份对得上 / 带[卫视版][全季]等标签的同名页;
//     2 只是名字互相包含(低置信:可能是续集/前传/同名别的作品,只短缓存);
//     9 不要:明确是别的季、电影↔非电影、路演/直播/花絮/纯享/小剧场等衍生内容、短剧撞名、年份差太多的翻拍。
//   hints(前端带来的我方信息;旧前端没有):type = 资源站分类(国产剧/大陆综艺/动作片/现代都市…),year = 资源站年份,eps = 我方集数。
//   规则全部用真实候选回放校过(scripts/fixtures/danmaku/real-cases.json:6 组约 200 例,读线上弹幕核对过内容)。原则:宁可没弹幕,不错配。
const DANMAKU_VERSION_ONLY = /^(?:(?:无删减|未删减|删减|完整|普通话|国语|粤语|沪语|闽南语|台语|原声|中字|中文字幕|双语|tv|加长|导演剪辑|会员|独播|4k|高清|蓝光|中配|日配|日语|英语|韩语|电视剧|剧集|hd|dvd)版?)+$/i;
// 衍生内容(不是这部作品本身的时间轴):路演直播、发布会、花絮、纯享/高光剪辑、解说、小剧场……
const DANMAKU_DERIVED = /路演|直播|发布会|特辑|幕后|花絮|预告|片花|采访|专访|访谈|解说|片段|混剪|剪辑|reaction|首映|彩蛋|纯享|精华|精编|高光|速看|浓缩|直拍|加更|plus|探班|看点|二创|赏析|盘点|vlog|回顾|小剧场|番外篇|周边|手办|制作特辑|合集/i;
// 我方自己就是剪辑版(纯享/精编/高光…):只有同样是这种剪辑的候选才对得上时间轴(held-out 实锤:纯享版配到了完整版)
const DANMAKU_EDIT = /纯享|精编|高光|精华|速看|浓缩|解说/;
function danmakuKindOfOurs(type, eps) {
    const t = String(type || '');
    let k = null;
    if (/综艺|真人秀|晚会|脱口秀/.test(t)) k = 'variety';
    else if (/动画片|动画电影|动漫电影|剧场版|电影版/.test(t)) k = 'movie';
    else if (/动漫|番剧|动画/.test(t)) k = 'anime';
    else if (/纪录|记录/.test(t)) k = null;                 // 纪录片既有单部也有系列,不判(弹幕源也常把纪录片标成综艺)
    else if (/片$|电影|影片/.test(t)) k = 'movie';          // 动作片/剧情片/喜剧片…(先于"剧":剧情片不是剧集)。信分类不信集数:有站把一部电影切成十几段
    else if (/短剧|现代都市|古装仙侠|穿越重生|女频|男频|爽剧|爽文|脑洞|战神|赘婿|甜宠|逆袭|萌宝|虐恋|总裁|神医|神豪|穿书/.test(t)) k = 'short';   // 短剧分类:常借名剧的名字(人世间/误杀/父母爱情1999);不放"年代/民国/宫斗"这类普通剧集也会用的词
    else if (/剧/.test(t)) k = 'tv';                        // 国产剧/韩剧/美剧/港剧/台剧/日剧/海外剧…
    if (!k && (Number(eps) || 0) >= 3) k = 'series';
    return k;
}
function danmakuKindOfCand(a) {
    const raw = String((a && a.animeTitle) || '');
    if (/剧场版|电影版|\bmovie\b|\bfilm\b/i.test(raw.replace(/【[^】]*】/g, ''))) return 'movie';   // 弹幕源常把动画电影标成【动漫】,看片名里的"剧场版"
    const m = raw.match(/【([^】]*)】/);
    const s = [a && a.typeDescription, a && a.type, m && m[1]].filter(Boolean).join(' ');
    if (/电影|movie/i.test(s)) return 'movie';
    if (/综艺/.test(s)) return 'variety';
    if (/动漫|动画|番剧|anime/i.test(s)) return 'anime';
    if (/电视剧|剧集|连续剧|\btv\b/i.test(s)) return 'tv';
    return null;
}
function danmakuRankCandidates(animes, title, hints) {
    hints = hints || {};
    const CN_DIGIT = { 壹: '一', 贰: '二', 叁: '三', 肆: '四', 伍: '五', 陆: '六', 柒: '七', 捌: '八', 玖: '九', 拾: '十' };
    const ROMAN = { Ⅰ: '1', Ⅱ: '2', Ⅲ: '3', Ⅳ: '4', Ⅴ: '5', Ⅵ: '6', Ⅶ: '7', Ⅷ: '8', Ⅸ: '9', Ⅹ: '10' };
    // 归一:去空白和标点(后宫·甄嬛传=后宫甄嬛传、神雕侠侣：问世间=神雕侠侣:问世间)、大写数字/罗马数字、海贼王=航海王
    const norm = s => String(s || '').replace(/[壹贰叁肆伍陆柒捌玖拾]/g, c => CN_DIGIT[c]).replace(/[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]/g, c => ROMAN[c])
        .replace(/[\s·•・.。,，、:：;；!！?？'"‘’“”「」『』《》〈〉<>\-—–_~～/\\|]/g, '').toLowerCase().replace(/航海王/g, '海贼王');
    // 🏷️ danmu_api 的 animeTitle 常带 " from 平台" 尾巴——不剥掉的话 core/norm 精确档【永远打不中】,
    //    一切都掉进包含档(对抗审查实锤:韩国版/杂牌因此与正主同档,平台排序反而让错剧排前)。
    const stripFrom = s => String(s || '').replace(/\s+from\s+[a-z0-9_]+\s*$/i, '');
    const core = s => norm(String(stripFrom(s)).split(/[(（【\[]/)[0]);
    const normT = s => norm(stripFrom(s));
    const nt = norm(title), ct = core(title);
    // 片名后紧跟的 [..] / （..） 标签(长相思[全季]、漫长的季节[卫视版]、王牌对王牌（普通话）);年份括号不算
    const tagOf = a => { const m = stripFrom(a && a.animeTitle).match(/^[^(（【\[]*[\[（(]([^\]）)]*)[\]）)]/); return (m && !/^\s*(?:19|20)\d{2}\s*$/.test(m[1]) && !/^\s*0{3}\d\s*$/.test(m[1])) ? norm(m[1]) : ''; };
    // 季号解析成数字：认"第N季/第N部/Season N/SN" + 片名尾部裸数字("庆余年2"/"斗破苍穹4",排除 19xx/20xx 年份)。
    //   尾裸数字要看括号前的片名:候选是"庆余年2(2024)【电视剧】from 360",整串的结尾是"】"(旧版因此认不出候选的季号,
    //   "庆余年第二季"反而配到了"庆余年(2019)"= 第一季,真实数据回放实锤)
    // 片名里的年份:"天龙八部2003/快乐大本营2012"是版本/季的年份;但"请回答1988"(2015 年的剧)里 1988 是名字的一部分 ——
    //   比资源站年份早 2 年以上的当名字(不剥、不当年份用)。之后所有"剧名年份"都用 yearM(已排除名字里的年份)。
    const yearRaw = String(title).match(/(?:19|20)\d{2}/);
    const hintYear = Number(hints.year) > 1900 ? Number(hints.year) : 0;
    const yearInName = !!(yearRaw && hintYear && Number(yearRaw[0]) < hintYear - 1);
    const yearM = yearInName ? null : yearRaw;
    const seasonOf = s => { s = stripFrom(s); const m = s.match(/第\s*([0-9一二两三四五六七八九十]+)\s*[季部]|season\s*0*(\d+)|\bS0*(\d{1,2})\b/i); if (m) return danmakuCn2Num(m[1] || m[2] || m[3]); const t = s.split(/[(（【\[]/)[0].match(/(?<![0-9])([2-9]|1[0-9])\s*$/); return t ? parseInt(t[1], 10) : null; };
    const wantSeason = seasonOf(title);
    // 去掉季号后的名字(与 seasonOf 同口径):"庆余年第二季"/"庆余年2" → "庆余年"
    const SEASON_RE = /第[0-9一二两三四五六七八九十]+[季部]|season0*\d+|\bs0*\d{1,2}\b/gi;
    const unSeason = c => c.replace(SEASON_RE, '').replace(/(?<![0-9])([2-9]|1[0-9])$/, '');
    const baseOf = s => unSeason(core(s));
    const ctSeasonless = unSeason(ct);
    const CN_NUM = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
    // 尾裸数字季号(庆余年2)去掉后用于包含匹配——否则弹幕源的"庆余年 第二季"(核心名不含"2")进不了候选,只剩第一季页 → 整季错配。
    const ctBase = wantSeason != null ? ct.replace(/([2-9]|1\d)$/, '') : ct;
    // 尾缀年份综艺名(王牌对王牌2024):去年份后才可能与"王牌对王牌 第九季"互相包含(否则正主进不了候选、只剩裸基名=第一季 → 整季串台,对抗审查实锤)
    const ctNoYear = yearInName ? ct : ct.replace(/((?:19|20)\d{2})\s*$/, '');
    const unMovie = c => c.replace(/剧场版|电影版/g, '');
    // 我方年份:剧名里的年份(快乐大本营2012 / 天龙八部2003)比资源站 vod_year(常是开播年)更具体
    const ourYear = (yearM ? Number(yearM[0]) : 0) || hintYear;
    // 我方自己是剪辑版(纯享/精编…)时,候选也必须是同一种剪辑
    const ourEdit = (ct.match(DANMAKU_EDIT) || [])[0] || '';
    const ourEps = Number(hints.eps) || 0;
    const epCount = a => (a && Array.isArray(a.episodes)) ? a.episodes.length : null;
    const yearOf = a => { const m = String((a && a.animeTitle) || '').match(/[(（]((?:19|20)\d{2})[)）]/); return m ? Number(m[1]) : null; };
    const junkYear = a => /[(（]0{3}\d[)）]/.test(String((a && a.animeTitle) || ''));   // "海贼王系列(0001)"这类年份为 0 的杂项条目
    const yDist = a => { const y = yearOf(a); return (ourYear && y) ? Math.abs(y - ourYear) : null; };
    const remOf = (c, stem) => {   // 两名互相包含时,多出来的那截;不包含返回 null
        if (!stem || !c || c === stem) return null;
        return c.includes(stem) ? c.replace(stem, '') : (stem.includes(c) ? stem.replace(c, '') : null);
    };
    const derived = r => !!r && DANMAKU_DERIVED.test(r) && !DANMAKU_DERIVED.test(ct);
    // 🏅 名字贴合度分档(见函数头注释)
    const fitTier = a => {
        const c = core(a.animeTitle);
        if (!c) return 9;
        const tag = tagOf(a);
        if (ourEdit && !c.includes(ourEdit) && !tag.includes(ourEdit)) return 9;   // 我方纯享版/精编版 ≠ 完整版
        if (derived(tag)) return 9;
        const tagged = !!tag && !DANMAKU_VERSION_ONLY.test(tag);
        if (c === ct || normT(a.animeTitle) === nt) return tagged ? 1 : 0;
        const s = seasonOf(a.animeTitle), bc = baseOf(a.animeTitle);
        const r1 = remOf(c, ct), r2 = ctNoYear !== ct ? remOf(c, ctNoYear) : null;
        if (derived(r1) || derived(r2)) return 9;   // 路演直播/花絮/纯享/小剧场……不是这部作品的时间轴
        // "XX之YY" 多出来的是"之…"副标题 = 续作/衍生(爸爸去哪儿第三季之听爸爸的话、唐朝诡事录之西行、鬼吹灯之精绝古城)
        if ((r1 && /^之/.test(r1)) || (r2 && /^之/.test(r2))) return 9;
        if (ctNoYear && ctNoYear !== ct && c === ctNoYear) return 1;
        //   候选名自带年份尾巴("误杀 2019(2019)"):去掉后与我方同名、且这个年份就是它自己的年份
        { const cy = c.match(/((?:19|20)\d{2})$/); if (cy && c.slice(0, -4) === ct && yearOf(a) === Number(cy[1])) return 1; }
        //   同一部的不同版本名(知否…网络版 ↔ 知否… DVD版):两边各去掉结尾一个"XX版"后同名、年份对得上 → 结构化等价(再靠集数挑对剪辑)
        { // 逐个长度试"去掉结尾 1~6 字 + 版"(正则贪婪会多剥:知否…绿肥红瘦dvd版 会被剥成"知否知否应是绿")
          const stems = x => { const out = new Set([x]); if (/版$/.test(x)) for (let k = 1; k <= 6 && k < x.length - 1; k++) out.add(x.slice(0, x.length - 1 - k)); return out; };
          const sc = stems(c), dd = yDist(a);
          if (dd != null && dd <= 1 && !/剧场|电影/.test(c + ct) && [...stems(ct)].some(x => x.length >= 3 && sc.has(x) && (x !== c || x !== ct))) return 1; }
        // 明确是别的季:我方没写季号(=第一季/第一部),候选写着第 2 季以上(长相思 第二季、斗罗大陆2绝世唐门 动态漫画 第5季)→ 不同季,不要
        if (wantSeason == null && s != null && s >= 2 && (bc === ct || c.includes(ct))) return 9;
        // ① 季号写法不同:两边季号都认得出且相同、去掉季号后同名(庆余年2 ↔ 庆余年第二季;旧版"第二季→2"方向根本配不上)
        if (wantSeason != null && s === wantSeason && bc && bc === ctSeasonless) return 1;
        //   中文数字结尾 ↔ 第N部/季:仙剑奇侠传三 ↔ 仙剑奇侠传 第三部(两个方向)
        if (s != null && s >= 2 && s <= 10 && bc && (ct === bc + CN_NUM[s] || ct === bc + s)) return 1;
        if (wantSeason != null && wantSeason >= 2 && wantSeason <= 10 && s == null && (c === ctSeasonless + CN_NUM[wantSeason])) return 1;
        //   第一季 ↔ 裸名:我方没写季号 ↔ 候选"第一季";我方"第一季" ↔ 候选裸名
        if (wantSeason == null && s === 1 && bc === ct) return 1;
        if (wantSeason === 1 && s == null && (c === ctSeasonless || c === ctSeasonless + '1')) return 1;   // 爱情公寓第一季 ↔ 爱情公寓1
        // ② 年份式 ↔ 季号式:我方剧名带年份,候选标题带同一年份,去掉季号后同名
        if (yearM && ctNoYear !== ct && String(a.animeTitle).includes(yearM[0]) && bc === unSeason(ctNoYear)) return 1;
        // ③ 只差版本标签(未删减版/国语/粤语/TV版…);"剧场版"位置不同(咒术回战0 剧场版 ↔ 剧场版 咒术回战0)
        if ((r1 && DANMAKU_VERSION_ONLY.test(r1)) || (r2 && DANMAKU_VERSION_ONLY.test(r2) && String(a.animeTitle).includes(yearM[0]))) return 1;
        if (/剧场版|电影版/.test(c + ct) && unMovie(c) === unMovie(ct)) return 1;
        // ④ 演员/版本名("胡军版"/"黄日华版"):同名翻拍的版本标记,只有年份对得上才算这一部
        const d = yDist(a);
        if (((r1 && /^.{1,6}版$/.test(r1)) || (r2 && /^.{1,6}版$/.test(r2))) && d != null && d <= 1) return 1;
        // 名字互相包含(或去季号/去年份后包含)—— 低置信。两个字的名字太容易被包含(死神 ⊂ 死神少爷与黑女仆、狂飙 ⊂ 狂飙兄弟),不认
        const contains = c.includes(ct) || ct.includes(c)
            || (ctBase !== ct && ctBase && c.includes(ctBase))
            || (ctNoYear !== ct && ctNoYear && (c.includes(ctNoYear) || ctNoYear.includes(c)));
        if (contains && Math.min(c.length, (ctNoYear || ct).length) > 2) return 2;
        return 9;
    };
    // 🎬 类型:
    //   硬冲突只有"电影 ↔ 非电影"(综艺"王牌对王牌"绝不能拿 1998 年同名电影的弹幕);
    //   其它先找同类型(剧集≠动漫:苍兰诀/三体/大奉打更人 的电视剧与动画同名同年),没有同类型才放宽到相近类型(剧集~动漫~短剧)
    let ourKind = danmakuHintKind(hints);
    // 片名自带的版本标记比资源站分类可靠:"苍兰诀（动画版）"有站标成内地剧,"凡人修仙传真人版"有站标成动漫(实测)
    if (/动画版|动漫版/.test(String(title)) && ourKind !== 'movie') ourKind = 'anime';
    else if (/真人版|电视剧版/.test(String(title)) && (ourKind === 'anime' || ourKind === 'series' || !ourKind)) ourKind = 'tv';
    if (/剧场版|电影版/.test(String(title)) && ourKind !== 'variety') ourKind = 'movie';   // 我方片名自带"剧场版"(分类常写成国产动漫)
    const isMovie = k => k === 'movie';
    // 综艺 ↔ 非综艺 也是硬冲突(新西游记 第八季 ≠ 西游记(1986)电视剧;天龙八部(2009)【综艺】≠ 天龙八部电视剧)
    const isVariety = k => k === 'variety';
    const near = k => (ourKind === 'series' || ourKind === 'tv' || ourKind === 'anime' || ourKind === 'short') && (k === 'tv' || k === 'anime');
    // 动画电影(动画片/动漫电影/剧场版):弹幕源常把它标成【动漫】(熊出没·重启未来),名字精确/结构化等价时也认
    const animatedMovie = ourKind === 'movie' && (hints.kind === 'amovie' || /动画|动漫/.test(String(hints.type || '')) || /剧场版/.test(String(title)));
    let candidates = (animes || []).filter(a => {
        if (fitTier(a) >= 9) return false;
        const k = danmakuKindOfCand(a);
        if (!ourKind || !k) return true;
        if (ourKind === 'series') return !isMovie(k);   // 只知道是多集:排除电影即可
        if (animatedMovie && k === 'anime') { const n = epCount(a); return fitTier(a) === 0 && (n == null || n <= 3); }   // 鬼灭之刃 无限列车篇【动漫】是 7 集 TV 版,不是剧场版
        return isMovie(ourKind) === isMovie(k) && isVariety(ourKind) === isVariety(k);
    });
    if (ourKind && ourKind !== 'series') {
        const exactKind = ourKind === 'short' ? 'tv' : ourKind;
        if (candidates.some(a => danmakuKindOfCand(a) === exactKind)) candidates = candidates.filter(a => { const k = danmakuKindOfCand(a); return !k || k === exactKind; });
        else if (candidates.some(a => near(danmakuKindOfCand(a)))) candidates = candidates.filter(a => { const k = danmakuKindOfCand(a); return !k || near(k); });
    }
    // 🗓️ 年份偏好(在分档之前——标题带年份时,含该年份的候选是最强信号:"王牌对王牌2024"该选"第九季(2024)"而不是裸基名第一季页)
    if (candidates.length > 1 && yearM) { const withYear = candidates.filter(a => String(a.animeTitle || '').includes(yearM[0])); if (withYear.length) candidates = withYear; }
    // 🗓️ 季号/续集号：先取精确同季(我方"第一季"时裸名也算第一季);没有精确同季时【无论单/多候选】剔除 裸基名(第一部/第一季)和季号明确不同的——
    //    它们是不同作品,宁可没弹幕不错配。(单候选旁路已修:明确异季的唯一候选此前会被原样保留,对抗审查实锤)
    if (wantSeason != null && candidates.length) {
        const exact = candidates.filter(a => { const s = seasonOf(a.animeTitle); return s === wantSeason || (wantSeason === 1 && s == null && core(a.animeTitle) === ctSeasonless) || fitTier(a) <= 1; });
        if (exact.length) candidates = exact;
        // 裸基名(去掉季号后与我方同名、自己不带季号)= 第一季,要第 2 季以上时不要
        else candidates = candidates.filter(a => { const s = seasonOf(a.animeTitle); const c = core(a.animeTitle); return (s == null || s === wantSeason) && c !== ctBase && !(wantSeason >= 2 && s == null && c === ctSeasonless); });
    }
    const platOf = s => { const m = String(s || '').match(/from\s+([a-z0-9]+)/i); return m ? m[1].toLowerCase() : ''; };
    const PLAT_RANK = { iqiyi: 0, qq: 1, tencent: 1, youku: 2, bilibili: 3, mango: 4, imgo: 4, '360': 5, migu: 9 };
    // 排序:贴合档 → 不带标签的 → 年份接近 → 平台弹幕量;回退循环只在【最佳档】内轮换——iqiyi 正主瞬时空 → 同档 qq 接棒(合法多平台回退),
    // 绝不落到包含档杂牌(对抗审查实锤:正主瞬时空时杂牌错弹幕被回退捡走并 LONG_CACHE 固化 7 天)。
    const yKey = a => { const d = yDist(a); return d == null ? 50 : d; };
    const tagKey = a => { const t = tagOf(a); return (t && !DANMAKU_VERSION_ONLY.test(t)) ? 1 : 0; };
    candidates.sort((a, b) => (fitTier(a) - fitTier(b)) || (tagKey(a) - tagKey(b)) || (yKey(a) - yKey(b))
        || ((PLAT_RANK[platOf(a.animeTitle)] ?? 6) - (PLAT_RANK[platOf(b.animeTitle)] ?? 6)));
    // 🗓️ 翻拍/重名:我方有年份时,逐档找"年份对得上"的;某档全是差太多的就看下一档。容差:精确同名 ≤3 年(弹幕源有时写出品年,
    //    神雕侠侣:问世间 差 3 年),结构化/低置信 ≤1 年。综艺(一个页面跨很多年)与类型未知(纪录片常被标成综艺、年份是上架年)只排序不剔。
    //    年份未知的候选不因年份被剔。短剧只认精确/结构化且年份 ≤1(它们常借名剧的名字)。
    const yearStrict = ourYear && ourKind && ourKind !== 'variety';
    const exactKind = ourKind === 'short' ? 'tv' : ourKind;
    const isPlainName = a => { const c = core(a.animeTitle); return !tagKey(a) && (c === ct || c === ctNoYear); };
    let rejected = '';
    const epsOk = a => { const n = epCount(a); return n != null && Math.abs(n - ourEps) <= 1; };
    const epsMatchT1 = ourEps >= 3 && candidates.some(a => fitTier(a) === 1 && epsOk(a));
    for (const tier of [0, 1, 2]) {
        if (ourKind === 'short' && tier >= 2) break;
        let pool = candidates.filter(a => fitTier(a) === tier);
        // 年份为 0 的杂项条目("海贼王系列(0001)")只在名字精确时才认(短剧常就是 0001)
        if (tier >= 1 && ourYear) pool = pool.filter(a => !junkYear(a));
        // 低置信档只认同类型(封神榜2000 电视剧 ≠ 封神榜传奇(2000)动画)
        if (tier >= 2 && ourKind && ourKind !== 'series') pool = pool.filter(a => { const k = danmakuKindOfCand(a); return !k || k === exactKind; });
        // 年份式命名的综艺(花儿与少年2026):低置信档必须同一年(别的季常只差一年)
        if (tier >= 2 && ourKind === 'variety' && yearM) pool = pool.filter(a => yDist(a) === 0);
        if (!pool.length) continue;
        if (tier === 0 && epsMatchT1 && pool.every(a => epCount(a) != null && !epsOk(a))) continue;   // 少年神探狄仁杰 40 集 ↔ DVD版 40 集,不是 36 集播出版
        if (yearStrict) {
            const lim = ourKind === 'short' ? 1 : (tier === 0 ? 3 : 1);
            const ok = pool.filter(a => { const d = yDist(a); return d == null ? (ourKind !== 'short' || tier === 0) : d <= lim; });
            if (!ok.length) { rejected = 'year-mismatch'; continue; }
            pool = ok;
        }
        // 同一部的不同剪辑(少年神探狄仁杰 DVD版 40 集 / 播出版 36 集):集数对得上(±1)的优先,对不上的分集会错位
        const byEps = ourEps >= 3 ? pool.filter(epsOk) : [];
        if (byEps.length) pool = byEps;
        else {
            const plain = pool.filter(a => !tagKey(a));
            if (plain.length) pool = plain;   // 同档里有不带[卫视版][全季]标签的正片页就只用它(标签页常是不同剪辑/合集)
            const exact = pool.filter(isPlainName);
            if (exact.length) pool = exact;   // 有和我方同名的正片页就不要"XX字幕版/XX版"变体(天天向上2019 ↔ 天天向上 越南语字幕版)
        }
        // 只知道是多集(或完全没提示)时,同档里剧集/动漫/综艺/电影混在一起 = 分不出是哪部(苍兰诀 电视剧与动画同名同年)→ 宁可不选
        //   (从历史/离线续看时没有分类提示,旧版会随手挑一个并长缓存 7 天,审查实锤)
        if ((!ourKind && !hints.type && !hints.kind) || ourKind === 'series') {
            const kinds = new Set(pool.map(danmakuKindOfCand).filter(Boolean));
            if (kinds.size > 1) return { pool: [], bestTier: 9, why: 'ambiguous-kind' };
        }
        return { pool, bestTier: tier, why: `tier${tier}${ourKind ? ' kind=' + ourKind : ''}${ourYear ? ' year=' + ourYear : ''}` };
    }
    return { pool: [], bestTier: 9, why: rejected || (candidates.length ? 'filtered' : 'no-candidate') };
}
// 前端提示里的类型:v5 新前端直接送归一后的 k:(tv/anime/movie/amovie=动画电影/variety/short/series),旧的只送资源站分类 t:
function danmakuHintKind(hints) {
    if (hints && hints.kind) return hints.kind === 'amovie' ? 'movie' : hints.kind;
    return danmakuKindOfOurs(hints && hints.type, hints && hints.eps);
}
// 弹幕请求 id 解析(两后端共用,纯函数):剧名|集名|版本[|k:类型|t:资源站分类|y:年份|n:集数|d:我方视频时长秒|c:用户挑的候选]。只认这几个前缀,其它段忽略。
//   缓存键只带真正影响匹配的部分(类型 + 年份):同名的综艺与电影、不同年份的翻拍各自缓存;集数会随更新变,不进键。
//   c:(「弹幕不对?换一个」,见 danmakuCandId / danmakuForcedPool):键末尾单独带上 —— 用户挑的那一份和自动匹配的各存各的,谁也不覆盖谁;
//   不带 c: 的键与以前一字不差。
function danmakuParseId(id) {
    const hints = {};
    let title = '', ep = '';
    try {
        const parts = String(id || '').split('|'); title = (parts[0] || '').trim(); ep = (parts[1] || '').trim();
        for (const p of parts.slice(2)) {
            const m = String(p).match(/^([ktyndc]):(.{1,40})$/);
            if (!m) continue;
            if (m[1] === 't') hints.type = m[2].trim();
            else if (m[1] === 'k' && /^(tv|anime|movie|amovie|variety|short|series)$/.test(m[2])) hints.kind = m[2];
            else if (m[1] === 'y' && /^(19|20)\d{2}$/.test(m[2])) hints.year = Number(m[2]);
            else if (m[1] === 'n' && /^\d{1,5}$/.test(m[2])) hints.eps = Number(m[2]);
            else if (m[1] === 'd' && /^\d{2,5}$/.test(m[2]) && +m[2] >= 30) hints.dur = Number(m[2]);   // 我方视频时长(秒),见 danmakuAirDatePick
            else if (m[1] === 'c' && /^[a-z0-9]{4,12}$/.test(m[2])) hints.cand = m[2];   // 用户挑的候选编号,见 danmakuForcedPool
        }
    } catch (e) { }
    const k = hints.kind || danmakuKindOfOurs(hints.type, hints.eps);
    // 日期式集名 + 时长:结果取决于时长(同名的不同剪辑认到不同条目),缓存键带上时长档(按 4% 分档;不同站同一条片源可能落在相邻两档,只是多抓一次)。
    //   其余(不带时长、非日期式)键与以前完全一样,旧缓存照用。
    const yearM = title.match(/(?:19|20)\d{2}/);
    const py = yearM ? yearM[0] : (hints.year ? String(hints.year) : '');
    const qd = hints.dur && danmakuAirDateTarget(ep, py) ? '|qd' + Math.round(Math.log(hints.dur) / Math.log(1.04)) : '';
    const cacheKey = title + '|' + ep + (k ? '|k:' + k : '') + (hints.year ? '|y:' + hints.year : '') + qd + (hints.cand ? '|c:' + hints.cand : '');
    return { title, ep, hints, cacheKey };
}
// 🏷️ 这一集弹幕的平台来源(两后端共用,纯函数):前端只对芒果(imgo)做按集自动校正 —— 芒果弹幕的时间轴和多数线路过 Worker 后一致,腾讯等不一致
//   (见 index.html <dg-dm-auto-core>)。集条目形如 { episodeTitle:'【imgo】 第1集', url:'https://www.mgtv.com/…' }。
//   取弹幕用的是地址,所以先认地址、再认标签;两边说的不是一个平台(合并源之类)一律当不确定('')。标签要在集名最前面,片名里的 【】 不算。
const DANMAKU_SRC_HOSTS = [[/(^|\.)mgtv\.com$/, 'imgo'], [/(^|\.)qq\.com$/, 'qq'], [/(^|\.)iqiyi\.com$/, 'qiyi'], [/(^|\.)youku\.com$/, 'youku'], [/(^|\.)(bilibili\.com|b23\.tv)$/, 'bilibili'], [/(^|\.)miguvideo\.com$/, 'migu'], [/(^|\.)sohu\.com$/, 'sohu'], [/(^|\.)le\.com$/, 'leshi'], [/(^|\.)ixigua\.com$/, 'xigua']];
function danmakuSourceOf(episode) {
    const e = episode || {};
    const m = String(e.episodeTitle || '').match(/^\s*【([a-z0-9_]{1,16})】/i);
    const tag = m ? m[1].toLowerCase() : '';
    let host = '';
    try { host = new URL(String(e.url || '')).hostname.toLowerCase(); } catch (err) { }
    const hit = host ? DANMAKU_SRC_HOSTS.find(x => x[0].test(host)) : null;
    const byHost = hit ? hit[1] : '';
    if (byHost && tag && !tag.startsWith(byHost)) return '';
    return byHost || tag;
}
// 🔁 「弹幕不对?换一个」(两后端共用,纯函数;回归 scripts/danmaku-pick-test.mjs):自动匹配挑错了(同名不同年、第二季配成第一季、综艺特别篇…),
//   用户在弹幕设置里从候选列表(/api/danmaku/cands,见 danmakuCandList)挑一部,前端把 |c:<编号> 加进弹幕 id,之后这部剧各集都用它。
//   编号 = 去掉" from 来源"后的 animeTitle 的哈希:各个 danmu_api 实例、不同时间搜出来的同一部都是同一个号;
//   同一部在几个来源各有一条(from 360 / from tencent)算一个,取弹幕时按平台依次试(和自动匹配的多平台回退一样)。
function danmakuCandId(a) {
    const s = String((a && a.animeTitle) || '').replace(/\s*from\s+[a-z0-9_]+\s*$/i, '').replace(/\s+/g, ' ').trim().toLowerCase();   // 真实格式"片名(2023)【电视剧】from 360","from"前常没有空格
    if (!s) return '';
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(36).padStart(7, '0');
}
const DANMAKU_PICK_PLAT = { iqiyi: 0, qq: 1, tencent: 1, youku: 2, bilibili: 3, mango: 4, imgo: 4, '360': 5, migu: 9 };
// 用户挑了候选(c:):只用这一部(它在各来源的那几条,按平台弹幕量排),不再按名字 / 类型 / 年份 / 季号排除 —— 用户看过、认定就是它。
//   bestTier 记 1(高贴合):这份弹幕的缓存键只属于这个选择(见 danmakuParseId),长存也碰不到自动匹配那份。搜出来的里面没有这一部 → 空池(这次没有弹幕)
function danmakuForcedPool(animes, cand) {
    const platOf = a => { const m = String((a && a.animeTitle) || '').match(/from\s+([a-z0-9]+)/i); return m ? m[1].toLowerCase() : ''; };
    const pool = (animes || []).filter(a => a && Array.isArray(a.episodes) && a.episodes.length && danmakuCandId(a) === cand)
        .sort((a, b) => (DANMAKU_PICK_PLAT[platOf(a)] ?? 6) - (DANMAKU_PICK_PLAT[platOf(b)] ?? 6));
    return pool.length ? { pool, bestTier: 1, why: 'forced c:' + cand } : { pool, bestTier: 9, why: 'forced c:' + cand + ' 不在搜索结果里' };
}
// 候选列表:先是自动匹配用的那一档(按它的顺序),再是其余搜到的(名字越像、年份越近越靠前);同一部合成一条,最多 20 条。
//   auto = 自动匹配多半用的是哪一部(和 fetchDanmakuFromInstance 同序:日期式综艺按腾讯认集时是带那个腾讯地址的候选,
//   否则池子前 3 个里第一个配得上这一集的)。只是估计(没算瞬时失败、福盈 / danmu_api 取到空),前端拿它标「自动」
function danmakuCandList(animes, title, ep, hints) {
    hints = hints || {};
    const byTitle = new Map();   // 几个实例搜回来的同一条只留一份(集数多的)
    for (const a of animes || []) {
        if (!a || !a.animeTitle || !Array.isArray(a.episodes) || !a.episodes.length) continue;
        const o = byTitle.get(a.animeTitle);
        if (!o || a.episodes.length > o.episodes.length) byTitle.set(a.animeTitle, a);
    }
    const all = [...byTitle.values()];
    const { pool } = danmakuRankCandidates(all, title, hints);
    const yearM = String(title || '').match(/(?:19|20)\d{2}/);
    const preferYear = yearM ? yearM[0] : (Number(hints.year) > 1900 ? String(Number(hints.year)) : null);
    let autoA = null;
    if (Number(hints.dur) > 0 && danmakuAirDateTarget(ep, preferYear)) {
        const cid = danmakuPoolQqCid(pool);
        if (cid) autoA = pool.find(a => a.episodes.some(e => { const v = danmakuQqVid(e && e.url); return !!v && v.cid === cid; })) || null;
        if (!autoA) {
            const iqVid = danmakuPoolIqiyiVid(pool);
            if (iqVid) autoA = pool.find(a => a.episodes.some(e => danmakuIqiyiVid(e && e.url) === iqVid)) || null;
        }
    }
    if (!autoA) autoA = pool.slice(0, 3).find(a => pickDanmakuEpisode(a.episodes, ep, preferYear)) || null;
    const strip = s => String(s || '').replace(/\s*from\s+[a-z0-9_]+\s*$/i, '');
    const nrm = s => String(s || '').replace(/[\s·•・.。,，、:：;；!！?？'"‘’“”「」『』《》〈〉<>\-—–_~～/\\|]/g, '').toLowerCase();
    const coreOf = s => nrm(strip(s).split(/[(（【\[]/)[0]);
    const ct = coreOf(title);
    const ourYear = (yearM ? Number(yearM[0]) : 0) || (Number(hints.year) > 1900 ? Number(hints.year) : 0);
    const yearOf = a => { const m = String(a.animeTitle).match(/[(（]((?:19|20)\d{2})[)）]/); return m ? Number(m[1]) : 0; };
    const near = a => { const c = coreOf(a.animeTitle); return c === ct ? 0 : (c && ct && (c.includes(ct) || ct.includes(c))) ? 1 : 2; };
    const yd = a => { const y = yearOf(a); return (ourYear && y) ? Math.abs(y - ourYear) : 50; };
    const inPool = new Set(pool);
    const rest = all.filter(a => !inPool.has(a)).map((a, i) => ({ a, i }))
        .sort((x, y) => (near(x.a) - near(y.a)) || (yd(x.a) - yd(y.a)) || (x.i - y.i)).map(x => x.a);
    const list = [], at = new Map();
    for (const a of pool.concat(rest)) {
        const id = danmakuCandId(a);
        if (!id) continue;
        const plat = danmakuSourceOf(a.episodes[0]) || (String(a.animeTitle).match(/from\s+([a-z0-9_]+)\s*$/i) || [])[1] || '';
        const had = at.get(id);
        if (had) { if (plat && !had.plats.includes(plat.toLowerCase())) had.plats.push(plat.toLowerCase()); had.eps = Math.max(had.eps, a.episodes.length); continue; }
        if (list.length >= 20) continue;
        const s = strip(a.animeTitle).trim(), y = yearOf(a);
        const cat = (s.match(/【([^】]{1,10})】\s*$/) || [])[1] || '';
        const name = s.replace(/【[^】]*】\s*$/, '').replace(/\s*[(（](?:19|20)\d{2}[)）]\s*/, ' ').trim() || s;
        const e = { id, name: name.slice(0, 60), year: y ? String(y) : '', cat, eps: a.episodes.length, plats: plat ? [plat.toLowerCase()] : [] };
        at.set(id, e);
        list.push(e);
    }
    return { list, auto: autoA ? danmakuCandId(autoA) : '' };
}
// ⏱️ 半截弹幕判定(纯函数):刚开播不到一小时、或福盈/danmu_api 半途超时只拿到开头几分钟的弹幕(实测 喜人奇妙夜3 第3期上 46 条停在 8.2/149 分、
//   第2期下 313 条停在 13.1/113 分),绝不能当成完整高置信结果锁进 7 天长缓存 —— 降为低置信(短缓存 10 分钟),过会儿重抓自然补全。
function danmakuIsTruncated(list, dur) {
    if (!Array.isArray(list) || !list.length) return false;
    const d = Number(dur) || 0;
    if (d < 1200) return false;
    let maxT = 0;
    for (const e of list) { const t = Array.isArray(e) ? Number(e[0]) : 0; if (t > maxT) maxT = t; }
    return maxT < d * 0.45;
}
// ⛔ 以下联网(非纯函数),scripts/danmaku-match-test.mjs 抽取的纯函数区到此为止
// 🎯 福盈弹幕(lib/fy4k/dm,配了 FY4K_DM_KEY 才用):认出这一集的官方视频地址后先问福盈,比 danmu_api 现抓快得多
//   (优酷一集 1 秒 vs 28 秒、B站 danmu_api 取不到)。只换"按地址取"这一步,认剧认集还是 danmu_api + 本站规则;
//   取不到(没配 / 平台不支持 / 出错 / 今天次数用完)返回 null,调用方照旧问 danmu_api
async function danmakuViaFy(url, waitMs) {
    if (!fyDm || !url) return null;
    try { return await fyDm.fetch(url, Math.min(Math.max(waitMs || 0, 3000), 15000)); } catch (e) { return null; }
}
// 福盈这份是不是"可能只给了一部分"(见 lib/fy4k/dm thin):是 → 调用方再问 danmu_api 比一比
function danmakuFyThin(d) { return !!(fyDm && fyDm.thin && fyDm.thin(d)); }
function danmakuLastMin(d) { let m = 0; for (const e of d || []) if (e[0] > m) m = e[0]; return (m / 60).toFixed(1); }
// 腾讯选集接口一页。同一页全站共享:并发只打一次、固定 5s 超时(不随调用方剩余时间缩短,慢页照样落进缓存给后来的人用)。
//   成功缓存 30 分钟;过期或要求更新(maxAge)时重拉,重拉失败继续用旧的(6 小时内;1 分钟内不再重试);没成功过的失败只记 30 秒。
const danmakuQqPageCache = new Map();
const danmakuQqCidMemo = new Map();   // 剧名|年份 -> { cid, expiry }:某个实例的候选里认出过腾讯 cid,别的实例(候选里没有腾讯)也拿来用
const DANMAKU_QQ_TTL = 30 * 60 * 1000, DANMAKU_QQ_FAIL_TTL = 30 * 1000, DANMAKU_QQ_STALE_MAX = 6 * 3600e3;
function danmakuQqFetch(cid, ctx) {
    return axios.post('https://pbaccess.video.qq.com/trpc.universal_backend_service.page_server_rpc.PageServer/GetPageData?video_appid=3000010&vplatform=2&vversion_name=8.2.96',
        { page_params: { req_from: 'web_vsite', page_id: 'vsite_episode_list', page_type: 'detail_operation', id_type: '1', page_size: '', cid, vid: '', lid: '', page_num: '', page_context: ctx || '', detail_page_type: '1' }, has_cache: 1 },
        { timeout: 5000, headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', Referer: 'https://v.qq.com/', Origin: 'https://v.qq.com' } })
        .then(r => { const v = danmakuQqParseList(r.data); return (v.items.length || v.tabs.length) ? v : null; })
        .catch(e => { console.warn(`[弹幕诊断] 腾讯选集 ${cid} 失败: ${e.code || ''} ${e.response ? 'HTTP' + e.response.status : e.message}`); return null; });
}
// 这一页现在去拿会不会直接命中缓存(不发请求)——页数上限只算真发出去的请求
function danmakuQqPeek(cid, ctx, maxAge) {
    const c = danmakuQqPageCache.get(cid + '|' + (ctx || '')), now = Date.now();
    return !!c && c.expiry > now && !(maxAge && c.ok && now - c.at > maxAge);
}
function danmakuQqPage(cid, ctx, maxAge) {
    const key = cid + '|' + (ctx || ''), now = Date.now(), c = danmakuQqPageCache.get(key);
    if (c) {
        if (c.expiry > now && !(maxAge && c.ok && now - c.at > maxAge)) return c.p;
        if (c.ok && now - c.at < DANMAKU_QQ_STALE_MAX) {
            if (c.refreshing) return c.refreshing;
            if (c.retryAt && now < c.retryAt) return c.p;
            c.refreshing = danmakuQqFetch(cid, ctx).then(v => {
                c.refreshing = null;
                if (v) { danmakuQqPageCache.set(key, { p: Promise.resolve(v), ok: true, at: Date.now(), expiry: Date.now() + DANMAKU_QQ_TTL }); return v; }
                c.retryAt = Date.now() + 60000;
                return c.p;
            });
            return c.refreshing;
        }
        if (c.expiry > now) return c.p;
    }
    const ent = { p: null, ok: false, at: now, expiry: now + DANMAKU_QQ_TTL };
    ent.p = danmakuQqFetch(cid, ctx).then(v => { if (v) ent.ok = true; else ent.expiry = Date.now() + DANMAKU_QQ_FAIL_TTL; return v; });
    if (danmakuQqPageCache.size >= 400) { const k = danmakuQqPageCache.keys().next().value; if (k !== undefined) danmakuQqPageCache.delete(k); }
    danmakuQqPageCache.set(key, ent);
    return ent.p;
}
// 腾讯某一天的全部条目(各标签合起来)。status:complete = 各标签都翻过了这一天;partial = 没翻全(超时/页数/某页失败/找不到那一季);
//   failed = 首页就拿不到。只有 complete 才拿来认集(没翻全时"唯一对得上"不可信,对抗审查实锤)。
//   单季节目:默认链(正片)与其余各标签并行翻;长寿综艺(标签是"2026秋"这种):找包含这一天的那一季(标题含目标年份的、再加它前一个——
//   冬季跨年;都不含就试最新一季),这一天落在某季正片最后一期之后两周内也算那一季(这周的花絮/特辑挂在它的子标签里),再翻那一季的各子标签。
//   每个标签沿分页翻到越过目标日期为止(升序降序都认)。真发出去的请求最多 16 个,deadline 为止。
//   目标比已知最新的正片还晚、又在两周内 → 多半是刚上线的新一期而缓存是旧页,比 3 分钟旧的重拉一遍。
async function danmakuQqDay(cid, target, deadline) {
    const day = new Map();
    let pages = 0, newestReal = '';
    const get = async (ctx, maxAge) => {
        const left = deadline - Date.now();
        if (left < 300) return undefined;
        if (!danmakuQqPeek(cid, ctx, maxAge)) { if (pages >= 16) return undefined; pages++; }
        let timer = null;
        const late = new Promise(res => { timer = setTimeout(() => res(undefined), left); });
        const r = await Promise.race([danmakuQqPage(cid, ctx, maxAge), late]);
        clearTimeout(timer);
        return r;   // null = 失败;undefined = 没时间/没额度
    };
    const take = r => { for (const it of r.items) { if (it.date === target) day.set(it.vid, it); if (!it.trailer && it.date > newestReal) newestReal = it.date; } };
    const walk = async (r, maxAge) => {
        for (;;) {
            if (!r) return false;
            take(r);
            if (!r.next || !r.items.length) return true;
            const a = r.items[0].date, b = r.items[r.items.length - 1].date;
            if (a <= b ? b > target : b < target) return true;
            r = await get(r.next, maxAge);
        }
    };
    const days = (a, b) => (Date.UTC(+b.slice(0, 4), +b.slice(4, 6) - 1, +b.slice(6, 8)) - Date.UTC(+a.slice(0, 4), +a.slice(4, 6) - 1, +a.slice(6, 8))) / 864e5;
    const crawl = async maxAge => {
        const d0 = await get('', maxAge);
        if (d0 === null) return 'failed';
        if (!d0) return 'partial';
        take(d0);
        const tabs = d0.tabs.filter(t => !t.sub);
        const seasons = tabs.filter(t => /(?:19|20)\d{2}/.test(t.title));
        if (seasons.length) {
            const y = target.slice(0, 4), pick = [];
            seasons.forEach((t, i) => { if (t.title.includes(y)) pick.push(i); });
            if (pick.length && pick[0] > 0) pick.unshift(pick[0] - 1);
            if (!pick.length) pick.push(seasons.length - 1);
            // 每一季:首页的最后一期还早于目标、又有下一页 → 先沿分页翻到越过目标,这一季的日期范围按翻到的全部算
            const rs = await Promise.all(pick.map(async i => {
                const r = await get(seasons[i].ctx, maxAge);
                if (!r) return { r };
                const all = r.items.slice();
                let cur = r, okS = true;
                while (cur && cur.next && cur.items.length && cur.items[cur.items.length - 1].date < target) {
                    cur = await get(cur.next, maxAge);
                    if (!cur) { okS = false; break; }
                    take(cur);
                    all.push(...cur.items);
                }
                return { r, all, okS };
            }));
            let ok = true, hit = null, before = null;
            for (const { r, all, okS } of rs) {
                if (!r) { ok = false; continue; }
                if (!okS) ok = false;
                take(r);
                const ds = all.map(x => x.date).filter(Boolean).sort();
                if (!ds.length) continue;
                const lo = ds[0], hi = ds[ds.length - 1];
                if (lo <= target && target <= hi) hit = r;
                else if (hi < target && days(hi, target) <= 14 && (!before || hi > before.hi)) before = { r, hi };
            }
            if (!hit && before) hit = before.r;
            if (!hit) return 'partial';
            const subs = hit.tabs.filter(t => t.sub && t.sub !== '正片');
            const done = await Promise.all([walk(hit, maxAge), ...subs.map(async t => walk(await get(t.ctx, maxAge), maxAge))]);
            return ok && done.every(Boolean) ? 'complete' : 'partial';
        }
        const others = tabs.filter(t => t.name !== '正片');
        const done = await Promise.all([walk(d0, maxAge), ...others.map(async t => walk(await get(t.ctx, maxAge), maxAge))]);
        return done.every(Boolean) ? 'complete' : 'partial';
    };
    let status = await crawl(0);
    if (status !== 'failed' && ![...day.values()].some(it => !it.trailer) && newestReal && target > newestReal && days(newestReal, target) <= 14) status = await crawl(180000);
    return { status, items: [...day.values()], pages };
}
// 爱奇艺综艺官方选集(m.iqiyi.com 拿 sourceId → pcw-api.iqiyi.com/album/source/svlistinfo 一次拉回全年精准播出日期 + 秒级时长 + 分段):
//   非综艺(电视剧/电影)的 sourceId=0,缓存后立刻跳过;全站共享缓存 + 并发合并(同一剧多集只打一次)。
const danmakuIqiyiSidCache = new Map();
const danmakuIqiyiListCache = new Map();
const danmakuIqiyiSidMemo = new Map();
async function danmakuIqiyiSid(vid) {
    if (!vid) return null;
    const now = Date.now(), c = danmakuIqiyiSidCache.get(vid);
    if (c && c.p) return c.p;
    if (c && c.expiry > now) return c.sid ? { sid: c.sid, yr: c.yr } : null;
    const p = axios.get(`https://m.iqiyi.com/${vid}.html`, {
        timeout: process.env.VERCEL ? 4000 : 10000, responseType: 'text',
        headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
    }).then(r => {
        const h = String(r.data || '');
        const sm = h.match(/"sourceId"\s*:\s*(\d+)/);
        const sid = (sm && sm[1] !== '0' && sm[1].length >= 6) ? sm[1] : '';
        const pm = h.match(/"period"\s*:\s*"(\d{4})/);
        const yr = pm ? pm[1] : '';
        if (danmakuIqiyiSidCache.size >= 300) { const k = danmakuIqiyiSidCache.keys().next().value; if (k !== undefined) danmakuIqiyiSidCache.delete(k); }
        danmakuIqiyiSidCache.set(vid, { sid, yr, expiry: Date.now() + (sid ? 24 * 3600e3 : 6 * 3600e3) });
        return sid ? { sid, yr } : null;
    }).catch(e => {
        danmakuIqiyiSidCache.set(vid, { sid: '', yr: '', expiry: Date.now() + 10 * 1000 });
        console.warn(`[弹幕诊断] 爱奇艺选集 sourceId(${vid}) 失败: ${e.code || ''} ${e.response ? 'HTTP' + e.response.status : e.message}`);
        return null;
    });
    danmakuIqiyiSidCache.set(vid, { p });
    return p;
}
async function danmakuIqiyiList(vid, year) {
    const info = await danmakuIqiyiSid(vid);
    if (!info || !info.sid) return { status: 'none', items: [] };
    const yrSet = new Set();
    if (year && /^(?:19|20)\d{2}$/.test(String(year))) yrSet.add(String(year));
    if (info.yr && /^(?:19|20)\d{2}$/.test(info.yr)) yrSet.add(info.yr);
    if (!yrSet.size) yrSet.add(String(new Date().getFullYear()));
    const years = [...yrSet].sort().join(',');
    const key = info.sid + '|' + years;
    const now = Date.now(), c = danmakuIqiyiListCache.get(key);
    if (c && c.p) return c.p;
    if (c && c.expiry > now) return { status: c.ok ? 'complete' : 'failed', items: c.items || [] };
    const curYr = new Date().getFullYear();
    const isPast = [...yrSet].every(y => Number(y) < curYr);
    const p = axios.get('https://pcw-api.iqiyi.com/album/source/svlistinfo', {
        params: { sourceid: info.sid, timelist: years },
        timeout: process.env.VERCEL ? 4000 : 10000,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Referer: 'https://www.iqiyi.com/' },
    }).then(r => {
        const items = danmakuIqiyiParseList(r.data);
        const ok = !!(r.data && r.data.code === 'A00000' && items.length);
        if (danmakuIqiyiListCache.size >= 200) { const k = danmakuIqiyiListCache.keys().next().value; if (k !== undefined) danmakuIqiyiListCache.delete(k); }
        danmakuIqiyiListCache.set(key, { items, ok, expiry: Date.now() + (ok ? (isPast ? 24 * 3600e3 : 30 * 60e3) : 15 * 1000) });
        return { status: ok ? 'complete' : 'failed', items };
    }).catch(e => {
        danmakuIqiyiListCache.set(key, { items: [], ok: false, expiry: Date.now() + 15 * 1000 });
        console.warn(`[弹幕诊断] 爱奇艺选集 svlistinfo(${info.sid},${years}) 失败: ${e.code || ''} ${e.response ? 'HTTP' + e.response.status : e.message}`);
        return { status: 'failed', items: [] };
    });
    danmakuIqiyiListCache.set(key, { p });
    return p;
}
// 在【一个 danmu_api 实例】上按剧名搜候选(取弹幕和「弹幕不对?换一个」的候选列表共用):首个搜索出错照旧抛出,搜不到换季号写法再搜
async function danmakuSearch(base, token, title) {
    base = String(base).replace(/\/$/, '');
    const prefix = token ? `/${encodeURIComponent(token)}` : '';
    const nt = String(title || '').replace(/\s+/g, '').toLowerCase();
    // 搜索结果按【实例+剧名】缓存：不同实例的 episodeId 体系不同，key 必须带 base，否则串实例取到失效 id
    let animes;
    const skey = base + '||' + nt;
    const sc = danmakuSearchCache.get(skey);
    if (sc && sc.expiry > Date.now()) { animes = sc.animes; }
    else {
        const _s0 = Date.now();
        const alt0 = danmakuAltTitle.get(skey);
        const useAlt = alt0 && alt0.alt && alt0.expiry > Date.now();
        try {
            const sr = await axios.get(`${base}${prefix}/api/v2/search/episodes`, { params: { anime: useAlt ? alt0.alt : title }, timeout: 20000 });
            animes = (sr.data && sr.data.animes) || [];
            console.log(`[弹幕诊断] search "${useAlt ? alt0.alt : title}" @${base} → ${animes.length} animes (${Date.now() - _s0}ms)`);
        } catch (e) {
            // ECONNABORTED=超时, ECONNREFUSED=拒连, ETIMEDOUT=连不上, ENOTFOUND=DNS, 或 HTTP 4xx/5xx(被WAF/限流拦)
            console.warn(`[弹幕诊断] search "${title}" @${base} 失败: ${e.code || ''} ${e.response ? 'HTTP' + e.response.status : e.message} (${Date.now() - _s0}ms)`);
            throw e;
        }
        // 搜不到 → 换季号写法再搜(见 danmakuTitleVariants)。换写法的搜索出错只当没搜到;全都是正常返回的空 → 15 分钟内不再换写法
        if (!animes.length && !(alt0 && alt0.none && alt0.expiry > Date.now())) {
            const alts = useAlt ? [title] : danmakuTitleVariants(title);
            let clean = true;
            for (const alt of alts) {
                const _a0 = Date.now();
                try {
                    const sr = await axios.get(`${base}${prefix}/api/v2/search/episodes`, { params: { anime: alt }, timeout: 20000 });
                    animes = (sr.data && sr.data.animes) || [];
                    console.log(`[弹幕诊断] search "${alt}"(换写法) @${base} → ${animes.length} animes (${Date.now() - _a0}ms)`);
                } catch (e) { clean = false; console.warn(`[弹幕诊断] search "${alt}"(换写法) @${base} 失败: ${e.code || ''} ${e.response ? 'HTTP' + e.response.status : e.message}`); }
                if (animes.length) { if (alt !== title) danmakuAltTitle.set(skey, { alt, expiry: Date.now() + 3600e3 }); else danmakuAltTitle.delete(skey); break; }
            }
            if (!animes.length && clean && alts.length && !useAlt) danmakuAltTitle.set(skey, { none: true, expiry: Date.now() + 15 * 60e3 });
            if (danmakuAltTitle.size > 500) { const k = danmakuAltTitle.keys().next().value; if (k !== undefined) danmakuAltTitle.delete(k); }
        }
        // ⚠️ 空 animes 不写缓存:上游限流的瞬时空若被缓存(旧 TTL 3min),外层 3s 重试和后续请求全被空快照挡住,
        //    实测全丢窗口超 3 分钟(对抗审查实锤)。不缓存空,重试才是真重试。
        if (animes.length) {
            if (danmakuSearchCache.size >= 500) { const k = danmakuSearchCache.keys().next().value; if (k !== undefined) danmakuSearchCache.delete(k); }
            danmakuSearchCache.set(skey, { animes, expiry: Date.now() + DANMAKU_SEARCH_TTL });
        }
    }
    return animes;
}
// 从【一个 danmu_api 实例】取某剧某集弹幕：搜索 → 同剧多平台(iqiyi/360/...)回退 → 返回 DPlayer 数组(空=该实例没取到)
async function fetchDanmakuFromInstance(base, token, title, ep, hints) {
    base = String(base).replace(/\/$/, '');
    const prefix = token ? `/${encodeURIComponent(token)}` : '';
    const nt = String(title || '').replace(/\s+/g, '').toLowerCase();
    const animes = await danmakuSearch(base, token, title);
    const singleInstance = /^(1|true|yes|on)$/i.test(String(process.env.DANMU_API_SINGLE_INSTANCE || '').trim());
    if (!singleInstance && animes.some(a => (a.episodes || []).length) && !animes.some(a => (a.episodes || []).some(e => e && e.url !== undefined))) danmakuWarnNoUrl(base);
    // 🏅 候选排序见 danmakuRankCandidates(分档 + 类型 + 年份 + 季号 + 平台);用户挑了候选(c:)就只用那一部(见 danmakuForcedPool)
    const forced = !!(hints && hints.cand);
    let { pool, bestTier, why } = forced ? danmakuForcedPool(animes, hints.cand) : danmakuRankCandidates(animes, title, hints);
    const platOf = s => { const m = String(s || '').match(/from\s+([a-z0-9]+)/i); return m ? m[1].toLowerCase() : ''; };
    const yearM = String(title).match(/(?:19|20)\d{2}/);
    // 跨年同月日消歧(回看旧季不误取新季):剧名里的年份优先,没有就用资源站年份
    const preferYear = yearM ? yearM[0] : ((hints && Number(hints.year) > 1900) ? String(Number(hints.year)) : null);
    const wantDate = !!danmakuMarkers(ep).date;
    // 日期式集名靠精确播出日期配集,不同平台拆分集数(如 iqiyi 50 集 vs 360 34 集)天然差很多,兜底排档不按集数 ±1 误剔 360
    const fbHints = wantDate ? Object.assign({}, hints, { kind: (hints && hints.kind) || danmakuHintKind(hints) || undefined, eps: 0 }) : hints;
    let baseSearched = false;
    const searchBaseTier1 = async (seenTitles) => {
        if (forced || baseSearched) return null;
        const baseTitle = danmakuBaseSeasonTitle(title);
        if (!baseTitle) return null;
        baseSearched = true;
        let more = [];
        try { more = await danmakuSearch(base, token, baseTitle); } catch (e) { return null; }
        const fresh = more.filter(a => !seenTitles.has(String(a && a.animeTitle || '')));
        if (!fresh.length) return null;
        const r = danmakuRankCandidates(fresh, title, fbHints);
        return (r.pool.length && r.bestTier <= 1) ? r : null;
    };
    if (!pool.length) {
        const fb0 = await searchBaseTier1(new Set());
        if (fb0) { pool = fb0.pool; bestTier = fb0.bestTier; why = fb0.why; }
        else { console.log(`[弹幕诊断] "${title}" @${base}: ${animes.length} 个候选里没有可用的(${why})`); return []; }
    }
    // 📅 腾讯综艺 + 日期式集名 + 前端给了时长:以腾讯为准(见 danmakuAirDatePick)。腾讯说不清(没有/不止一条对得上/没抓全/连不上)就没有,
    //   并告诉赛跑别的实例别按旧规则猜(_veto,见 danmakuRaceVerdict;对抗审查:aiyifan/360 这样猜,同一天几条里常挑错)。
    //   这个实例的候选里没有腾讯地址时,用别的实例认出过的 cid(danmakuQqCidMemo)。
    //   用户挑的候选(forced):只认它自己的腾讯地址;别的实例记下的 cid 是自动匹配认的那部,不读也不写(否则用户的选择会被换回去 / 带偏自动匹配)
    const ourDur = (hints && Number(hints.dur)) || 0;
    const airTarget = ourDur > 0 ? danmakuAirDateTarget(ep, preferYear) : '';
    const urlUnsupported = () => { const t = danmakuUrlMode.get(base); return !!t && Date.now() - t < 3600e3; };
    const resolveQqCid = (p) => {
        if (!airTarget || urlUnsupported()) return '';
        let c = danmakuPoolQqCid(p);
        const mk = nt + '|' + (preferYear || '');
        if (forced) { /* 只用候选自己的 cid */ }
        else if (c) {
            if (danmakuQqCidMemo.size >= 500) { const k = danmakuQqCidMemo.keys().next().value; if (k !== undefined) danmakuQqCidMemo.delete(k); }
            danmakuQqCidMemo.set(mk, { cid: c, expiry: Date.now() + 24 * 3600e3 });
        } else { const m = danmakuQqCidMemo.get(mk); if (m && m.expiry > Date.now()) c = m.cid; }
        return c;
    };
    const fetchQqByCid = async (cid, tier) => {
        const day = await danmakuQqDay(cid, airTarget, Date.now() + (process.env.VERCEL ? 2500 : 8000));
        const it = day.status === 'complete' ? danmakuAirDatePick(day.items, ep, preferYear, ourDur) : null;
        console.log(`[弹幕诊断] 腾讯 ${cid} ${airTarget} 时长${ourDur}s: ${day.status}(${day.pages} 页) 当天 ${day.items.length} 条 → ${it ? it.title.slice(0, 24) + '(' + it.dur + 's)' : '认不出,不给'}`);
        if (!it) return danmakuVetoed();
        const url = `https://v.qq.com/x/cover/${cid}/${it.vid}.html`;
        const _q0 = Date.now();
        try {
            let d = await danmakuViaFy(url, 15000), how = 'fy', transient = false;
            if (!d || !d.length || danmakuFyThin(d)) {
                // 只这一条可取(不会退回别的候选),给足时间:danmu_api 冷抓几万条的腾讯弹幕要十几秒(实测 4 万条 >12s);Vercel 函数 10 秒封顶
                //   福盈只给了开头几分钟的(danmakuFyThin):再问 danmu_api,取条数多的;danmu_api 这次失败就先用福盈那几条(标 transient,不锁进 7 天长缓存)
                try {
                    const cr = await axios.get(`${base}${prefix}/api/v2/comment`, { params: { url, chConvert: '0', format: 'json' }, timeout: process.env.VERCEL ? 7000 : 25000 });
                    if (!cr.data || !Array.isArray(cr.data.comments)) throw new Error('bad body');
                    const dd = dandanToDplayer(cr.data.comments);
                    if (!d || dd.length > d.length) { d = dd; how = 'url'; }
                } catch (e) { if (!d || !d.length) throw e; transient = true; }
            }
            console.log(`[弹幕诊断] comment(${how}) ${url} (腾讯发布日期) → ${d.length} 条 (${Date.now() - _q0}ms)`);
            if (!d.length) return danmakuVetoed();
            const trunc = danmakuIsTruncated(d, ourDur || it.dur);
            if (trunc) console.log(`[弹幕诊断] 半截弹幕(${d.length} 条,止于 ${danmakuLastMin(d)}/${Math.round((ourDur || it.dur) / 60)} 分),降为短期缓存待补全`);
            d._tier = (transient || trunc) ? Math.max(tier, 2) : Math.min(tier, 1);
            if (!transient && !trunc) d._oracle = true;
            d._src = danmakuSourceOf({ url });
            return d;
        } catch (e) {
            const st = e.response && e.response.status;
            if (st === 429) danmakuWarnRateLimited(base);
            console.warn(`[弹幕诊断] comment?url(腾讯发布日期) 失败: ${e.code || ''} ${st ? 'HTTP' + st : e.message} (${Date.now() - _q0}ms)`);
            return danmakuVetoed();
        }
    };
    const cid0 = resolveQqCid(pool);
    if (cid0) return await fetchQqByCid(cid0, bestTier);
    // 🎬 爱奇艺综艺官方选集(svlistinfo):日期式集名按官方发布日期 + 秒级时长匹配(含 第10期上(一)+(二)+(三) 整集拼接);
    //   非日期式集名(如 西瓜资源 第10期上 / 第11期.)若爱奇艺列表是连续分段(一)(二)(三),同样按官方时长顺延拼接
    const resolveIqVid = (p) => {
        if (!airTarget || urlUnsupported()) return '';
        let v = danmakuPoolIqiyiVid(p);
        const mk = nt + '|' + (preferYear || '');
        if (forced) { /* 只用候选自己的 vid */ }
        else if (v) {
            if (danmakuIqiyiSidMemo.size >= 500) { const k = danmakuIqiyiSidMemo.keys().next().value; if (k !== undefined) danmakuIqiyiSidMemo.delete(k); }
            danmakuIqiyiSidMemo.set(mk, { vid: v, expiry: Date.now() + 24 * 3600e3 });
        } else { const m = danmakuIqiyiSidMemo.get(mk); if (m && m.expiry > Date.now()) v = m.vid; }
        return v;
    };
    const fetchIqiyiParts = async (parts, tier, label, expectedDur) => {
        const _i0 = Date.now();
        let anyTransient = false;
        const perTimeout = process.env.VERCEL ? 7000 : 25000;
        const res = await Promise.all(parts.map(async (pt) => {
            const url = pt.url;
            try {
                let d = await danmakuViaFy(url, 15000), how = 'fy';
                if (!d || !d.length || danmakuFyThin(d)) {
                    try {
                        const cr = await axios.get(`${base}${prefix}/api/v2/comment`, { params: { url, chConvert: '0', format: 'json' }, timeout: perTimeout });
                        if (!cr.data || !Array.isArray(cr.data.comments)) throw new Error('bad body');
                        const dd = dandanToDplayer(cr.data.comments);
                        if (!d || dd.length > d.length) { d = dd; how = 'url'; }
                    } catch (e) {
                        const st = e.response && e.response.status;
                        if (st === 429) danmakuWarnRateLimited(base);
                        anyTransient = true;
                        if (!d || !d.length) return { dur: pt.dur, data: [], how: 'fail' };
                    }
                }
                return { dur: pt.dur, data: d || [], how };
            } catch (e) { anyTransient = true; return { dur: pt.dur, data: [], how: 'fail' }; }
        }));
        const d = parts.length > 1 ? danmakuStitchParts(res) : (res[0] && res[0].data ? res[0].data.slice() : []);
        const hows = res.map(x => `${x.how}:${x.data.length}`).join('+');
        console.log(`[弹幕诊断] comment(${hows}) ${parts[0].url} (${label}, ${parts.length}段) → ${d.length} 条 (${Date.now() - _i0}ms)`);
        if (!d.length) return null;
        if (parts.length > 1 && res.some(x => !x.data.length)) anyTransient = true;
        const trunc = danmakuIsTruncated(d, expectedDur || 0);
        if (trunc) console.log(`[弹幕诊断] 半截弹幕(${d.length} 条,止于 ${danmakuLastMin(d)}/${Math.round((expectedDur || 0) / 60)} 分),降为短期缓存待补全`);
        d._tier = (anyTransient || trunc) ? Math.max(tier, 2) : Math.min(tier, 1);
        if (!anyTransient && !trunc) d._oracle = true;
        d._src = 'qiyi';
        return d;
    };
    const fetchIqiyiByAirDate = async (vid, tier) => {
        const list = await danmakuIqiyiList(vid, airTarget.slice(0, 4));
        if (list.status !== 'complete') return null;
        const dayCount = list.items.filter(it => !it.trailer && it.date === airTarget).length;
        const it = danmakuIqiyiPick(list.items, ep, preferYear, ourDur);
        console.log(`[弹幕诊断] 爱奇艺 ${vid} ${airTarget} 时长${ourDur}s: 当天 ${dayCount} 条 → ${it ? it.title.slice(0, 24) + '(' + it.dur + 's,' + it.parts.length + '段)' : '认不出'}`);
        if (!it) return dayCount ? danmakuVetoed() : null;
        const d = await fetchIqiyiParts(it.parts, tier, '爱奇艺发布日期', ourDur || it.dur);
        return d || danmakuVetoed();
    };
    const iq0 = resolveIqVid(pool);
    if (iq0) {
        const iqd = await fetchIqiyiByAirDate(iq0, bestTier);
        if (iqd) return iqd;
    }
    if (!airTarget && !urlUnsupported()) {
        for (let i = 0; i < pool.length && i < 2; i++) {
            const subs = danmakuIqiyiSubParts(pool[i].episodes, ep);
            if (!subs) continue;
            const iqV = danmakuIqiyiVid(subs[0].url);
            const durMap = new Map();
            if (iqV) {
                const list = await danmakuIqiyiList(iqV, preferYear);
                for (const x of (list.items || [])) if (x.vid && x.dur > 0) durMap.set(x.vid, x.dur);
            }
            const parts = subs.map(e => {
                const v = danmakuIqiyiVid(e.url);
                return { url: e.url, dur: (v && durMap.get(v)) || 0, title: e.episodeTitle || '' };
            });
            const sd = await fetchIqiyiParts(parts, bestTier, '爱奇艺分段拼接', parts.reduce((s, p) => s + p.dur, 0));
            if (sd) return sd;
            break;
        }
    }
    // 前面的候选取弹幕【瞬时失败】(超时/限流/5xx)后由后面的候选顶上:多半是弹幕少得多的别的平台(实测腾讯 4 万条超时 → aiyifan 309 条),
    //   照常长缓存 7 天就一直是那几百条 → 这种结果降为低置信(只短缓存),过会儿重抓能拿到正主的
    let transient = false;
    // ⏱️ 取弹幕的超时:优酷弹幕是 danmu_api 现抓的(一集分好几段翻页,它自己不缓存),实测《嫁金钗》一集 1.8 万条单抓 19~23 秒、
    //    两个实例同时抓同一集 32~33 秒、同时抓几集 21~38 秒。旧的一律 12 秒 → 每次都超时拿到空,空的又不进缓存,这部剧哪一集都没弹幕(2026-11 用户反馈)。
    //    VPS 一次最多等 55 秒,这个实例的几个候选合起来 60 秒封顶;前端不干等:端点到点先回"还在加载",抓完存进缓存,前端过两秒再要。
    //    Vercel 函数 10 秒封顶,照旧 12 秒。
    const cEnd = Date.now() + 60000;
    const cWait = () => process.env.VERCEL ? 12000 : Math.min(55000, cEnd - Date.now());
    const tryPool = async (p, tier, w) => {
        let matched = false;
        const maxScan = tier <= 1 ? 6 : 3;
        for (let tries = 0, fetched = 0; tries < p.length && tries < maxScan && fetched < 3; tries++) {
            if (cWait() < 5000) { transient = true; break; }
            const episode = pickDanmakuEpisode(p[tries].episodes, ep, preferYear);
            if (!episode || (!episode.episodeId && !episode.url)) continue;
            matched = true;
            fetched++;
            const _c0 = Date.now();
            // 🔑 优先按【视频地址】取弹幕(comment?url=,无状态)。comment/<episodeId> 的 id 是 danmu_api【单个实例内存里】的自增号
            //    (globals.episodeNum):部署在 CF Workers 等多实例上、或重启后,搜索落在实例 A、取弹幕落在实例 B,同一个号在 B 上
            //    指向 B 最近搜过的别的剧 —— 真实回放实锤:三国演义拿到鬼灭之刃、庆余年第二季拿到刑侦剧、红楼梦拿到海贼王……
            //    再被我们长缓存 7 天。按地址取没有这个问题;老版本 danmu_api 不认 ?url= 时才退回按 id,且按 id 的结果一律当低置信(只短缓存)。
            //    按地址取只交给 danmu_api 的 getCommentByUrl 能处理的地址:http(s)(番组计划 bgm.tv / 巴哈 ani.gamer 的集地址它只在按 id 时特殊处理)
            //    与 local:。合并源("tencent:…<分隔>iqiyi:…")、renren:123 这类非 http 地址只能按 id。
            const rawUrl = String(episode.url || '');
            const url = (/^local:/.test(rawUrl) || (/^https?:\/\//i.test(rawUrl) && !/bgm\.tv|bangumi\.tv|ani\.gamer\.com\.tw/i.test(rawUrl))) ? rawUrl : '';
            let d = null, via = '';
            // 先问福盈(见 danmakuViaFy);取到够多的就不再问 danmu_api。福盈有时只给这一集开头几分钟的(见 danmakuFyThin)→ 再问 danmu_api,两份取条数多的
            if (url) { const fd = await danmakuViaFy(url, cWait()); if (fd && fd.length) { d = fd; via = 'fy'; } }
            // "这个 danmu_api 不认 ?url="的时间见上面 urlUnsupported;1 小时后再试一次(站长升级了 danmu_api 不用重启本站)
            if ((d === null || danmakuFyThin(d)) && url && !urlUnsupported()) {
                try {
                    const cr = await axios.get(`${base}${prefix}/api/v2/comment`, { params: { url, chConvert: '0', format: 'json' }, timeout: cWait() });
                    if (!cr.data || !Array.isArray(cr.data.comments)) throw new Error('bad body');
                    const dd = dandanToDplayer(cr.data.comments);
                    if (d !== null) console.log(`[弹幕诊断] 福盈只给了 ${d.length} 条(最后一条 ${danmakuLastMin(d)} 分),danmu_api ${dd.length} 条(最后一条 ${danmakuLastMin(dd)} 分)→ 用${dd.length > d.length ? ' danmu_api' : '福盈'}的`);
                    if (d === null || dd.length > d.length) { d = dd; via = 'url'; }
                    danmakuUrlMode.delete(base);
                } catch (e) {
                    const st = e.response && e.response.status;
                    // 只有"这个 danmu_api 根本不认 ?url="(老版本:404,或 400 缺参数)才记下、以后对它改走按 id;
                    //   429/5xx/超时/网络错 是这一次失败 —— 跳过这个候选,绝不退回按 id(按 id 正是多实例串剧的那条路,审查实锤)
                    const body = e.response && e.response.data;
                    if (st === 404 || (st === 400 && /missing|commentid|url/i.test(JSON.stringify(body || '')))) danmakuUrlMode.set(base, Date.now());
                    if (st === 429) danmakuWarnRateLimited(base);
                    console.warn(`[弹幕诊断] comment?url(${platOf(p[tries].animeTitle) || '?'}) 失败: ${e.code || ''} ${st ? 'HTTP' + st : e.message} (${Date.now() - _c0}ms)`);
                    // 福盈那份少但有:danmu_api 这次失败就先用福盈的,只是不长存(transient → 低置信,过会儿重抓)
                    if (d !== null) transient = true;
                    else if (!urlUnsupported()) { transient = true; continue; }
                }
            }
            // 按 id:只在 ①这个 danmu_api 不支持按地址取,或 ②这一集没有可按地址取的地址 且 站长声明 danmu_api 是单实例(DANMU_API_SINGLE_INSTANCE=1)时才用。
            //   多实例上按 id 会串到别的剧,所以按 id 的结果一律低置信、不缓存(见端点 viaId)。
            const idAllowed = urlUnsupported() || (!url && singleInstance);
            if (d === null && episode.episodeId && idAllowed) {
                try {
                    const cr = await axios.get(`${base}${prefix}/api/v2/comment/${episode.episodeId}`, { params: { withRelated: 'true', chConvert: '0' }, timeout: cWait() });
                    d = dandanToDplayer((cr.data && cr.data.comments) || []);
                    via = 'id';
                } catch (e) {
                    transient = true;
                    if (e.response && e.response.status === 429) danmakuWarnRateLimited(base);
                    console.warn(`[弹幕诊断] comment/${episode.episodeId} 失败: ${e.code || ''} ${e.response ? 'HTTP' + e.response.status : e.message} (${Date.now() - _c0}ms)`);
                }
            }
            if (d === null) continue;
            console.log(`[弹幕诊断] comment(${via}) ${via !== 'id' ? url : episode.episodeId} (${platOf(p[tries].animeTitle) || '?'}) 《${p[tries].animeTitle}》 ${w} → ${d.length} 条 (${Date.now() - _c0}ms)`);
            // _tier 供端点分级缓存:包含档、以及按 id 取到的(可能串到别的剧)都不给长缓存、不进持久层
            // _src:实际取到这份弹幕的候选的平台(前面的候选失败、后面顶上时也跟着变);按 id 取的可能串到别的剧,不算数
            if (d.length) { const trunc = danmakuIsTruncated(d, ourDur); d._tier = ((via === 'url' || via === 'fy') && !transient && !trunc) ? tier : Math.max(tier, 2); if (via === 'id') d._viaId = true; else d._src = danmakuSourceOf(episode); return { data: d, matched }; }
        }
        return { data: null, matched };
    };
    const r1 = await tryPool(pool, bestTier, why);
    if (r1.data) return r1.data;
    // 主档候选全部连集名都配不上(如 iqiyi 集名无播出日期 vs 资源站"第20220923期上") → 试本次同批的 tier≤1 候选 + 基础片名补搜(只认高贴合 tier≤1)
    if (!r1.matched && !transient && !forced) {
        const tried = new Set(pool);
        const rest = (animes || []).filter(a => !tried.has(a));
        if (rest.length) {
            const fb1 = danmakuRankCandidates(rest, title, fbHints);
            if (fb1.pool.length && fb1.bestTier <= 1) {
                fb1.pool.forEach(a => tried.add(a));
                const cid1 = resolveQqCid(fb1.pool);
                if (cid1) return await fetchQqByCid(cid1, fb1.bestTier);
                const iq1 = resolveIqVid(fb1.pool);
                if (iq1) { const iqd1 = await fetchIqiyiByAirDate(iq1, fb1.bestTier); if (iqd1) return iqd1; }
                const r2 = await tryPool(fb1.pool, fb1.bestTier, fb1.why);
                if (r2.data) return r2.data;
                if (r2.matched || transient) return transient ? danmakuFailed() : [];
            }
        }
        const fb2 = await searchBaseTier1(new Set([...tried].map(a => String(a && a.animeTitle || ''))));
        if (fb2) {
            const cid2 = resolveQqCid(fb2.pool);
            if (cid2) return await fetchQqByCid(cid2, fb2.bestTier);
            const iq2 = resolveIqVid(fb2.pool);
            if (iq2) { const iqd2 = await fetchIqiyiByAirDate(iq2, fb2.bestTier); if (iqd2) return iqd2; }
            const r3 = await tryPool(fb2.pool, fb2.bestTier, fb2.why);
            if (r3.data) return r3.data;
        }
    }
    return transient ? danmakuFailed() : [];
}
// 🔓 开放访问:弹幕是登录后的功能(同去广告、自动跳过片头)。站上有账号可登(accountsExist)时,没带令牌 / 令牌无效(只认
//    PASSWORD_HASH_MAP 自有键,见 ownToken)/ 被封的,回 DPlayer 认的空列表 + needLogin:true(no-store):不读缓存、不回源。
//    前端没登录根本不发(弹幕入口换成「登录后看弹幕」),登录的人每次请求带 ?token=(见 index.html _dmBackend.read)。
//    开放访问关着:一律放行(老行为;整站登录墙那边另管,分享试看照常有弹幕)。开关可能改成运行时读(openAccessOn),有就用它
function dmOpenGate() { return !!openAccessOn(); }   // 开放访问开关(运行时可在后台改)
function danmakuLoginOk(req) {
    try {
        if (!(dmOpenGate() && accountsExist())) return true;
        const token = typeof req.query.token === 'string' ? req.query.token : '';
        return ownToken(token) && !isBanned(token);
    } catch (e) { return true; }   // 判不了(不该发生)就照老样子放行:弹幕不能因为这道门整站没了
}
app.get('/api/danmaku/v3/', async (req, res) => {
    const empty = { code: 0, version: 3, data: [], msg: '' };
    // 缓存策略：空/出错一律 no-store——绝不让 CDN/浏览器缓存"暂时为空"的弹幕。
    //   (事故：CF 的"浏览器缓存TTL=1年"会把空响应在每个用户浏览器冻结一年 → 某集偶发一次取空就永久没弹幕。
    //    服务器侧另有 90s miss 缓存护住上游，所以 no-store 不会反复打 danmu_api。)
    // 取到非空弹幕才长缓存：弹幕近乎静态 → 7 天新鲜 + 30 天 stale-while-revalidate(过期先回旧缓存秒开、后台重抓)。
    //   服务器自己也按同样的口径长存(danmakuStore:SQLite 持久,DANMAKU_CACHE_DAYS 天新鲜,默认 7)。
    // 注意：缓存键 = ?id=剧名|集名(稳定)；不要去缓存 danmu_api 的 comment/{id}(id 会过期、键永远变)。
    const LONG_CACHE = 'public, max-age=604800, s-maxage=604800, stale-while-revalidate=2592000';
    res.set('Cache-Control', 'no-store');
    const DANMU_API_URL = process.env.DANMU_API_URL;
    if (!DANMU_API_URL) return res.json(empty);
    // 🔓 开放访问没登录(或令牌无效 / 被封):不给弹幕,也不碰缓存、不回源(见 danmakuLoginOk)
    if (!danmakuLoginOk(req)) return res.json(Object.assign({}, empty, { needLogin: true }));

    // id = 剧名|集名|版本[|k:类型|t:资源站分类|y:年份|n:集数](解析与缓存键见 danmakuParseId,两后端共用)
    const { title, ep, hints, cacheKey } = danmakuParseId(req.query.id);
    if (!title) return res.json(empty);

    const storeKey = DANMAKU_STORE_VER + '|' + cacheKey;
    // ① 服务器长缓存(高贴合非空):新鲜期内直接回;过期了也先回旧的(秒开),同时后台重抓一次——
    //    重抓拿到空/低置信不覆盖旧的(上游瞬时空不能冲掉好弹幕),一小时内不再重试这一集。
    const hit = danmakuStore.get(storeKey);
    if (hit) {
        // 🏷️ 老条目(加来源字段之前存的,没有 src):弹幕照常回,前端按未知来源、不校正。不作废,只是把下一次后台重抓提前,抓到才替换,抓不到还用旧的;
        //    这期间只给 10 分钟缓存头,免得 CDN / 浏览器把"没来源"的版本再钉 7 天。提前重抓限速,不挤占前台回源配额(见 danmakuUpgradeOk)
        const upgrade = hit.fresh && !hit.hasSrc;
        if ((!hit.fresh || upgrade) && danmakuStore.refreshAllowed(storeKey) && (!upgrade || danmakuUpgradeOk()) && danmakuBudgetOk(req)) {
            danmakuStore.once('bg|' + storeKey, async () => {
                const r = await fetchDanmakuFresh(title, ep, hints);
                if (r.data.length && !r.lowConf && !r.viaId) danmakuStore.put(storeKey, r.data, r.src);
                else danmakuStore.refreshFailed(storeKey);
            }).catch(() => danmakuStore.refreshFailed(storeKey));
        }
        res.set('Cache-Control', hit.hasSrc ? LONG_CACHE : 'public, max-age=600, s-maxage=600');
        return res.type('application/json').send(hit.json);
    }
    // ② 空 / 低置信结果的短期内存缓存(不落盘):低置信只给 CDN 10 分钟,空的 no-store
    //    空结果带上原因(why),前端据此提示:fail = 弹幕源出错 / 超时,busy = 本站回源配额用完;没有 why = 真没有(没配上 / 平台没弹幕)
    const cached = danmakuCache.get(cacheKey);
    if (cached && cached.expiry > Date.now()) {
        if (cached.data.length && !cached.viaId) res.set('Cache-Control', 'public, max-age=600, s-maxage=600');
        return res.json(Object.assign({ code: 0, version: 3, src: cached.src || '', data: cached.data, msg: '' }, cached.fail && !cached.data.length ? { why: 'fail' } : {}));
    }
    if (!danmakuBudgetOk(req)) return res.json(Object.assign({}, empty, { why: 'busy' }));

    try {
        // ③ 回源:同一集同时只打一次 danmu_api(热剧新集刚出,几十人同时点开也只抓一次)
        const job = danmakuStore.once(storeKey, async () => {
            const r = await fetchDanmakuFresh(title, ep, hints);
            if (r.data.length && !r.lowConf && !r.viaId) return { json: danmakuStore.put(storeKey, r.data, r.src), long: true };
            if (danmakuCache.size >= DANMAKU_CACHE_MAX) { const k = danmakuCache.keys().next().value; if (k !== undefined) danmakuCache.delete(k); }
            danmakuCache.set(cacheKey, { data: r.data, lowConf: r.lowConf, viaId: r.viaId, src: r.src, fail: r.fail, expiry: Date.now() + (r.data.length && !r.viaId ? DANMAKU_LOWCONF_TTL : DANMAKU_MISS_TTL) });
            return { json: r.fail ? JSON.stringify(Object.assign({}, empty, { src: '', why: 'fail' })) : danmakuStore.toJson(r.data, r.src), long: false, n: r.viaId ? 0 : r.data.length };
        });
        // ⏳ 慢平台(优酷一集现抓 20~40 秒)前台最多等 DANMAKU_FG_WAIT:到点先回"还在加载"(pending,no-store),抓取在后台照常跑完、存进缓存;
        //    前端见 pending 两秒后再要 —— 同一集正在抓的会合并进这一次(danmakuStore.once),不重复回源
        let fgTimer = null;
        const out = await Promise.race([job, new Promise(r => { fgTimer = setTimeout(() => r(null), DANMAKU_FG_WAIT); })]);
        clearTimeout(fgTimer);
        if (!out) return res.json(Object.assign({}, empty, { pending: 1 }));
        if (out.long) res.set('Cache-Control', LONG_CACHE);
        else if (out.n) res.set('Cache-Control', 'public, max-age=600, s-maxage=600');
        return res.type('application/json').send(out.json);
    } catch (e) {
        console.error('[弹幕] 获取失败:', e.message);
        return res.json(empty);
    }
});
// 回源抓一集弹幕(多实例赛跑 + 全空重试 + 排序 + 采样)。返回 { data, lowConf }。
async function fetchDanmakuFresh(title, ep, hints) {
    // 多源回退：DANMU_API_URL 支持逗号分隔多个实例(不同主机/区域=不同出口IP,绕开单实例被上游限流)；
    //   DANMU_API_TOKEN 逗号分隔则按序与各实例配对，单个则全部实例共用。
    const bases = String(process.env.DANMU_API_URL || '').split(',').map(s => s.trim()).filter(Boolean);
    const tokens = String(process.env.DANMU_API_TOKEN || '').split(',').map(s => s.trim());
    const instances = bases.map((b, i) => ({ base: b, token: tokens.length > 1 ? (tokens[i] || '') : (tokens[0] || '') }));
    // 🏁 并行赛跑：所有实例同时查，第一个返回【高贴合(_tier≤1)非空】的立即采用——一个实例卡死/401 不再拖累其它。
    //    包含档(_tier≥2)结果不立即定音:压 1.5s 等高贴合结果到来——防"降级实例的杂牌错弹幕抢跑赢过健康实例的
    //    正主弹幕"(对抗审查实锤:多实例冗余反成投毒面)。1.5s 内没有更好的才用它。
    const dated = danmakuAirDated(title, ep, hints);
    const raceInstances = () => new Promise(resolve => {
        if (!instances.length) return resolve([]);
        let pending = instances.length, held = null, timer = null, done = false, veto = false, fail = false;
        const finish = v => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(v); };
        for (const inst of instances) {
            fetchDanmakuFromInstance(inst.base, inst.token, title, ep, hints)
                .then(d => {
                    if (d && d._fail) fail = true;
                    const v = danmakuRaceVerdict(d, dated);
                    if (v === 'veto') veto = true;
                    else if (v === 'finish') finish(d);
                    else if (v === 'holdAll') {
                        if (!held || (d._tier ?? 9) < (held._tier ?? 9)) held = d;
                        // 腾讯认集的实例可能还在路上(它的结论能否掉这条):最多再等 15s(Vercel 2.5s);等到点了这条只当低置信用
                        if (!timer) timer = setTimeout(() => { if (held) held._tier = Math.max(held._tier ?? 9, 2); finish(veto ? danmakuVetoed() : held); }, process.env.VERCEL ? 2500 : 15000);
                    }
                    else if (v === 'hold' && !held) { held = d; timer = setTimeout(() => finish(held), 1500); }
                })
                .catch(() => { fail = true; })
                .finally(() => { if (--pending === 0) finish(veto ? danmakuVetoed() : (held || (fail ? danmakuFailed() : []))); });
        }
    });
    // ⏱️ 总时限:单轮最多 85s(搜索 20s + 每个实例取弹幕合计 60s),超时按"这次没取到(出错)"处理。前台不等这么久(见端点 DANMAKU_FG_WAIT),
    //    这里只给后台抓取兜底
    const deadline = (p, ms) => new Promise(resolve => { const t = setTimeout(() => resolve(danmakuFailed()), ms); p.then(v => { clearTimeout(t); resolve(v); }); });
    const t0 = Date.now();
    let data = await deadline(raceInstances(), 85000);
    // 全空 → 多为上游(iqiyi)限流的瞬时空(实测同集隔几秒重试即满)：等 3s 再赛一轮。
    //   (搜索级空快照已不再缓存,这轮重试会真正重新搜索。)
    //   超出集数时 pickDanmakuEpisode 返回 null → 各实例本就返回空、这里也取不到，保持空。
    //   只在第一轮【很快】就空了时重试:第一轮是超时 / 慢平台没抓完的,马上再抓一遍一样慢,白占上游(旧版《嫁金钗》两轮各超时一次)
    if (!data.length && !data._veto && instances.length && Date.now() - t0 < 15000) {
        await new Promise(r => setTimeout(r, 3000));
        data = await deadline(raceInstances(), 85000);
    }
    const fail = !data.length && !!data._fail;
    // 包含档(杂牌名字沾边)结果置信低:服务器只缓存 10 分钟、CDN/浏览器只给 10 分钟——错了也只错一阵,
    // 不再被 7 天 LONG_CACHE 固化(对抗审查实锤:史莱姆事故的错弹幕曾三层缓存一周)。
    const lowConf = !!(data && data.length && (data._tier ?? 9) >= 2);
    const viaId = !!(data && data._viaId);   // 按 id 取的(多实例上可能是别的剧):端点一律 no-store、只在内存放 90 秒
    // 🏷️ 平台来源:要在下面采样(换数组)之前读;低置信 / 按 id 的可能根本不是这部剧,来源不作数
    const src = (data && data.length && !lowConf && !viaId) ? String(data._src || '') : '';
    // 上游不保证按时间排序：先按时间[0]升序，确保下面"按索引均匀采样"=="按时间均匀采样"(后半段不丢)
    data.sort((a, b) => a[0] - b[0]);
    // 热门剧单集可达 1.5w+ 条(payload~1.5MB)：按时间均匀采样到上限，控制体积与前端渲染压力
    if (data.length > DANMAKU_MAX) { const step = data.length / DANMAKU_MAX, s = []; for (let i = 0; i < DANMAKU_MAX; i++) s.push(data[Math.floor(i * step)]); data = s; }
    return { data, lowConf, viaId, src, fail };
}
// 🏷️ 老条目补来源的提前重抓:每分钟最多 30 集。全站回源配额(danmakuBudgetOk,300 次/分钟)用完前台新集会直接拿到空弹幕,发版后第一波不能把它吃光
let danmakuUpgWinStart = 0, danmakuUpgWinCount = 0;
function danmakuUpgradeOk() {
    const now = Date.now();
    if (now - danmakuUpgWinStart > 60000) { danmakuUpgWinStart = now; danmakuUpgWinCount = 0; }
    if (danmakuUpgWinCount >= 30) return false;
    danmakuUpgWinCount++;
    return true;
}
// 借来的弹幕只读：DPlayer 发送弹幕会 POST 到此，直接成功返回不持久化(避免报错)
app.post('/api/danmaku/v3/', (req, res) => res.json({ code: 0, msg: '' }));
// 🔁 「弹幕不对?换一个」的候选列表:GET /api/danmaku/cands?id=<和弹幕请求同一个 id,不带 c:>
//   → { code:0, list:[{ id, name, year, cat, eps, plats }], auto:'<自动匹配多半用的那部>' }(见 danmakuCandList)。
//   前端挑中后把 |c:<id> 加进弹幕 id(见 danmakuParseId / danmakuForcedPool):地址和缓存键都换一个,不碰自动匹配的那份。
//   和弹幕一样登录后才有(danmakuLoginOk)、占回源配额;搜索结果各实例缓存 3 分钟(同剧各集、取弹幕共用)。no-store(在 /api/danmaku/ 下,Service Worker 也不碰)
app.get('/api/danmaku/cands', async (req, res) => {
    const none = { code: 0, list: [], auto: '' };
    res.set('Cache-Control', 'no-store');
    if (!process.env.DANMU_API_URL) return res.json(none);
    if (!danmakuLoginOk(req)) return res.json(Object.assign({}, none, { needLogin: true }));
    const { title, ep, hints } = danmakuParseId(req.query.id);
    if (!title) return res.json(none);
    if (!danmakuBudgetOk(req)) return res.json(Object.assign({}, none, { why: 'busy' }));
    try {
        const bases = String(process.env.DANMU_API_URL || '').split(',').map(s => s.trim()).filter(Boolean);
        const tokens = String(process.env.DANMU_API_TOKEN || '').split(',').map(s => s.trim());
        const cap = p => Promise.race([p, new Promise(r => setTimeout(() => r(null), process.env.VERCEL ? 8000 : 25000))]);
        const lists = await Promise.all(bases.map((b, i) => cap(danmakuSearch(b, tokens.length > 1 ? (tokens[i] || '') : (tokens[0] || ''), title).catch(() => null))));
        const animes = [].concat(...lists.filter(Boolean));
        if (!animes.length && lists.some(l => !l)) return res.json(Object.assign({}, none, { why: 'fail' }));
        return res.json(Object.assign({ code: 0 }, danmakuCandList(animes, title, ep, hints)));
    } catch (e) {
        console.error('[弹幕] 候选列表失败:', e.message);
        return res.json(Object.assign({}, none, { why: 'fail' }));
    }
});

// 🗨️ 弹幕按片段对齐(见 lib/dm-cut;前端见 index.html <dg-dm-cut-core>):平台的剪辑和线路的不是同一个时,弹幕越往后错得越多。
//   GET  /api/danmaku/cut?id=<和弹幕请求同一个 id>&src=<弹幕来源>&len=<线路这一集多少秒>
//        → { code:0, dur:平台这一集的官方时长(0 = 不知道), alt:{ n, dur } 相邻一集, ref:上次好用的参考线路, pts:有人量过的结果或 null, bad:量不出来的位置,
//             ad:1 = 这份是「片头后面录进了广告」、不用再量, none:1 有人找过没有参考线路 / 2 这个剪辑怎么都对不上 }
//        &op=1 再带 n(平台第几集)和 eps:[{ n, dur, op }] 这一集和前后各一集的片头结束点
//   POST /api/danmaku/cut { id, src, len, ref, pts, bad, ad, token } 交量好的结果(校验见 lib/dm-cut cleanPts);{ …, none:1 | 2 } 含义同上
//   和弹幕一样登录后才有;只记数字,服务器不碰视频
const dmCut = process.env.VERCEL ? null : require('./lib/dm-cut').createDmCut({
    get: async (url) => (await axios.get(url, { timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', Referer: 'https://www.iqiyi.com/' } })).data,
    kv: { get: (k) => cacheManager.get('dmcut', k), set: (k, v, ttl) => cacheManager.set('dmcut', k, v, ttl) },
    log: (...a) => console.log('[弹幕对齐]', ...a)
});
const DM_CUT_SRC = new Set(['qiyi']);   // 查得到官方时长的平台;前端 DM_CUT.SRC 同一份
const dmCutLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, keyGenerator: ipKey, message: { error: '请求过于频繁' } });
const dmCutEps = new Map();   // 剧|类型|年份|候选|来源 -> { lists:[选集…], exp }:一部剧的选集记一天,换集不用再搜
// 这一集的弹幕用的是平台哪个视频:和取弹幕同一套搜索 + 认集,只看来源对得上的候选。'' = 没有;几个实例都搜失败 → 抛错(这次不算数)。
//   日期式综艺、几段拼成一集的不管:那边的弹幕本来就是按时长认、按段拼的
async function danmakuEpUrl(title, ep, hints, src) {
    if (danmakuMarkers(ep).date) return '';
    const yearM = String(title).match(/(?:19|20)\d{2}/);
    const preferYear = yearM ? yearM[0] : (Number(hints.year) > 1900 ? String(Number(hints.year)) : null);
    const key = [title, danmakuHintKind(hints) || '', preferYear || '', hints.cand || '', src].join('|');
    let c = dmCutEps.get(key);
    if (!c || c.exp < Date.now()) {
        const tokens = String(process.env.DANMU_API_TOKEN || '').split(',').map(s => s.trim()), nt = String(title).replace(/\s+/g, '').toLowerCase();
        // 刚取过弹幕的那个实例搜索结果还在,先用它(见 danmakuSearch 的缓存键)
        const bases = String(process.env.DANMU_API_URL || '').split(',').map(s => s.trim()).filter(Boolean)
            .map((b, i) => ({ b, t: tokens.length > 1 ? (tokens[i] || '') : (tokens[0] || ''), hot: danmakuSearchCache.has(b.replace(/\/$/, '') + '||' + nt) ? 0 : 1 })).sort((x, y) => x.hot - y.hot);
        let lists = [], err = null;
        for (let i = 0; i < bases.length && !lists.length; i++) {
            try {
                const animes = await danmakuSearch(bases[i].b, bases[i].t, title);
                const { pool } = hints.cand ? danmakuForcedPool(animes, hints.cand) : danmakuRankCandidates(animes, title, hints);
                lists = pool.map(a => a.episodes.map(e => ({ episodeTitle: e.episodeTitle, url: e.url }))).filter(l => l.some(e => danmakuSourceOf(e) === src)).slice(0, 2);
            } catch (e) { err = e; }
        }
        if (!lists.length && err) throw err;
        if (dmCutEps.size >= 200) dmCutEps.delete(dmCutEps.keys().next().value);
        dmCutEps.set(key, c = { lists, exp: Date.now() + (lists.length ? 24 * 3600e3 : 10 * 60e3) });
    }
    for (const l of c.lists) {
        if (danmakuIqiyiSubParts(l, ep)) return '';
        const e = pickDanmakuEpisode(l, ep, preferYear);
        if (e && e.url && danmakuSourceOf(e) === src) return String(e.url);
    }
    return '';
}
app.get('/api/danmaku/cut', dmCutLimiter, async (req, res) => {
    const none = { code: 0, dur: 0 }, src = String(req.query.src || ''), len = Number(req.query.len);
    res.set('Cache-Control', 'no-store');
    if (!dmCut || !process.env.DANMU_API_URL || !DM_CUT_SRC.has(src) || !danmakuLoginOk(req)) return res.json(none);
    const { title, ep, hints, cacheKey } = danmakuParseId(req.query.id);
    if (!title || !ep) return res.json(none);
    const key = cacheKey + '|' + src;
    try {
        let rec = dmCut.known(key);
        if (!rec) {
            if (!danmakuBudgetOk(req)) return res.json(none);
            rec = await danmakuStore.once('cut|' + key, async () => {
                const url = await danmakuEpUrl(title, ep, hints, src);
                return dmCut.note(key, url ? await dmCut.official(url) : null);
            });
        }
        if (req.query.op === '1' && rec.dur && !rec.eps && danmakuBudgetOk(req)) {
            rec = await danmakuStore.once('cutop|' + key, async () => {
                const url = await danmakuEpUrl(title, ep, hints, src);
                return dmCut.setEps(key, url ? await dmCut.openings(url) : []) || rec;
            });
        }
        const had = rec.dur && len > 0 ? dmCut.read(key, len) : null;
        res.json({ code: 0, dur: rec.dur, alt: rec.alt || null, ref: (had && had.ref) || dmCut.hint(title), pts: had ? had.pts : null, bad: had ? had.bad : [], ad: had && had.ad ? 1 : 0, none: had ? 0 : dmCut.noRef(rec, len), n: rec.n || 0, eps: rec.eps || null });
    } catch (e) {
        console.warn(`[弹幕对齐] 查平台时长失败 ${title}|${ep}: ${e.code || ''} ${e.response ? 'HTTP' + e.response.status : e.message}`);
        res.json(Object.assign({ why: 'fail' }, none));
    }
});
app.post('/api/danmaku/cut', dmCutLimiter, (req, res) => {
    try {
        const b = req.body || {}, src = String(b.src || '');
        // 同 /api/intro/mark:站上有账号可登就要有效 token
        if (accountsExist()) {
            if (!ownToken(b.token)) return res.status(401).json({ error: 'Invalid token' });
            if (isBanned(b.token)) return res.status(403).json({ error: 'banned' });
        }
        const { title, ep, cacheKey } = danmakuParseId(b.id);
        if (!dmCut || !DM_CUT_SRC.has(src) || !title || !ep) return res.status(400).json({ error: 'bad params' });
        const r = dmCut.save(cacheKey + '|' + src, b, title);
        res.status(r.error ? 400 : 200).json(r);
    } catch (e) {
        console.error('[弹幕对齐] 存结果失败:', e.message);
        res.status(500).json({ error: 'server error' });
    }
});

// 2. 搜索 API - SSE 流式版本 (GET, 用于实时搜索)
// 支持智能多关键词搜索：自动生成关键词变体提高搜索命中率
app.get('/api/search', async (req, res) => {
    // 只认字符串:?wd[]=x / ?original[]=x 会被解析成数组,下面 .trim() 一抛就是没人接的 rejection(整个进程退出)
    const rawKeyword = typeof req.query.wd === 'string' ? req.query.wd : '';
    const originalTitle = typeof req.query.original === 'string' ? req.query.original : '';  // 可选：原始标题（如英文名）
    const stream = req.query.stream === 'true';
    const smartSearch = req.query.smart !== 'false';  // 默认启用智能搜索
    const showAdult = req.query.nsfw === '1';  // 🔞 用户关掉了「过滤成人内容」
    // 🈶 繁体词(慶餘年)换成简体(庆余年)去搜,登录没登录、网页电视都一样;词里没有简体不用的繁体字就原样。
    //    指定了一个站的(refreshEpisodes 按存下来的片名找 vod_id)不换:那个站的片名可能本来就是繁体
    const keyword = req.query.site_key ? rawKeyword : toHans(rawKeyword);

    if (!keyword) {
        return res.status(400).json({ error: 'Missing keyword' });
    }

    const sitesAll = sitesSafe();
    if (!sitesAll) return res.status(503).json({ error: 'Sites unavailable' });
    // 🔍 没登录的和会员搜得一样,只是有的线路点不了(见 searchSitesFor)
    const { sites, lite, total: siteTotal, open: openKeys } = searchSitesFor(req, sitesAll);

    if (!stream) {
        // 非流式模式：返回聚合的 JSON 结果（用于 refreshEpisodes 查找 vod_id）
        const siteKey = req.query.site_key;  // 可选：只搜索指定站点
        const targetSites = siteKey ? sites.filter(s => s.key === siteKey) : sites;

        const allResults = [], adultOf = new Map();
        const relK = relevance ? relevance.keywords(keyword, smartSearch ? generateSearchKeywords(keyword, originalTitle) : originalTitle) : [];
        // 🐢 该等的都回来了就给,最多 15 秒(前端「刷新线路」只等 20 秒);指定了一个站的不限
        const watch = patience.watch(targetSites, siteKey ? {} : searchPatience.JSON_ALL);
        targetSites.forEach((site) => watch.ask(site, async (tell) => {
            const is18 = adultBook && !siteKey ? adultBook.ready(site) : false;   // 🔞 没看过的站:搜它的同时去看是不是成人站
            const site_profile = profOf(site);   // 🏷️ 发出时才附加:不进搜索缓存,改 db.json 覆盖/档案表立即生效
            if (kazumi && kazumi.isKzSite(site)) {   // 🎌 规则站:模块自带关键词策略与缓存
                try {
                    const r = await kazumi.search(site.key, keyword, originalTitle);
                    tell(true);
                    ((r && r.list) || []).forEach(item => allResults.push({ ...item, site_key: site.key, site_name: site.name, site_profile }));
                } catch (err) { tell(false); if (!patience.isBad(site.key)) console.error(`[Search JSON] ${site.name}:`, err.message); }
                return;
            }
            try {
                // 与流式共用一份缓存(完整字段,含刷新线路要的 vod_year / type_name / vod_play_url)和同一次回源;关了搜索的站走本地片名索引
                const { list, cached } = await siteSearchSmart(site, keyword, relK);
                if (!cached) tell(true);
                list.forEach(item => {
                    allResults.push({ ...item, site_key: site.key, site_name: site.name, site_profile });   // 缓存里的 list 保持不带档案
                });
            } catch (err) {
                tell(false);
                if (!patience.isBad(site.key)) console.error(`[Search JSON] ${site.name}:`, err.message);
            }
            adultOf.set(site.key, await is18);
        }));
        await watch.most;
        const shown = takedown.items(adultFilter && !siteKey ? adultFilter.filter(allResults, { show: showAdult, isAdult: (k) => adultOf.get(k) }) : allResults);
        if (!relevance) return res.json({ list: shown });
        // 指定了一个站 = 按 vod_id 找这一部(refreshEpisodes),原样给;搜全部站的才去掉不相干的
        return res.json({ list: siteKey ? shown.map(relevance.strip) : relevance.filter(shown, relK) });
    }

    // SSE 流式模式
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // 禁用 Nginx 缓冲

    // 生成搜索关键词变体
    let searchKeywords = smartSearch
        ? generateSearchKeywords(keyword, originalTitle)
        : [keyword];

    // 智能翻译：如果关键词是英文，尝试通过 TMDB 获取中文名
    if (smartSearch && isMainlyEnglish(keyword)) {
        console.log(`[Smart Search] 检测到英文关键词，尝试获取中文翻译: ${keyword}`);
        const chineseTitles = await chineseTitlesCached(keyword);   // 同一个英文词 6 小时内不再重复问 TMDB
        if (chineseTitles.length > 0) {
            // 将中文标题加入搜索列表，并对中文标题也生成变体
            for (const cn of chineseTitles) {
                const cnVariants = generateSearchKeywords(cn);
                for (const v of cnVariants) {
                    if (!searchKeywords.includes(v)) {
                        searchKeywords.push(v);
                    }
                }
            }
        }
    }

    // 🈶 繁体换成了简体:原词也搜一遍(少数站片名就是繁体)
    if (keyword !== rawKeyword && smartSearch) searchKeywords.push(rawKeyword);

    // 回源词归一(去首尾 / 多余空白、最多 40 字)后相同的变体只搜一次;只剩空白的不搜
    searchKeywords = [...new Set(searchKeywords.map(searchKwUpstream).filter(Boolean))];

    // 🔤 名字对不上:原词在资源站里(几乎)搜不到 → 片库里又名是它的、打错字的、相近的那几部,插在原词后面一起搜(原词照搜:片库外的站可能有)。
    //    不看「搜不搜得到」:每个词都找读音 / 字形相近的另一部(后会有期 → 正在播的《后会友期》、毛血旺 → 毛雪汪),首字母也认(hhyq);
    //    quiet = 只是一起搜了排在后面,不提示;found = 原词自己也搜得出东西(页面写「也搜了…」)。
    //    ?fix=alias 只按又名找、不猜:电视版点首页卡片直接打开,打错字 / 相近的可能是另一部
    let fix = null, fixExact = null, fixNames = [];
    if (titleFix && smartSearch && (req.query.fix === '1' || req.query.fix === 'alias')) {
        let f = null;
        try { f = await titleFix.find(keyword, searchKeywords.slice(1), { full: req.query.fix === '1' }); } catch (e) { f = null; }
        if (f && f.list && f.list.some((x) => takedown.hit(x.name))) f = { ...f, title: '', list: f.list.filter((x) => !takedown.hit(x.name)) };
        const names = f && f.list ? f.list.map((x) => x.name).slice(0, 3) : [];
        if (names.length) {
            fixNames = names;
            const add = new Set();
            for (const n of names) {
                add.add(n);
                // 只有一个名字:和用户自己搜它一样扩词;好几个:只多搜去掉季数的(每多一个词,每个站都多一次请求)
                (names.length === 1 ? generateSearchKeywords(n) : [n.replace(/\s*第[一二三四五六七八九十\d]+[季部]$/, '')]).forEach((v) => add.add(v));
            }
            searchKeywords.splice(1, 0, ...new Set([...add].map(searchKwUpstream).filter((v) => v && !searchKeywords.includes(v)).slice(0, 6)));
            if (!f.quiet) fix = { to: names[0], title: f.title || names[0], how: f.how, names, aka: f.list.slice(0, 3).map((x) => x.via || ''), found: f.found ? 1 : 0 };
            if (f.quiet || /^(?:alias|similar|initials)$/.test(f.how) || (f.how === 'sound' && names[0].length <= 2)) fixExact = names;
            console.log(`[Search Fix] ${keyword} → ${names.join(' | ')} (${f.how}${f.quiet ? ',只一起搜' : ''})`);
        }
    }

    if (searchKeywords.length > 1) {
        console.log(`[Smart Search] 生成关键词变体: ${searchKeywords.join(' | ')}`);
    }

    // 不相干的结果拦下来(见 lib/search-relevance):对得上的马上发,像的 / 只有简介提到的等没有更好的才发
    const relK = relevance ? relevance.keywords(keyword, originalTitle, searchKeywords) : [];
    // 又名 / 相近 / 首字母找来的名字很短的(《亲密》《执爱》《冒险王》)、两个字的同音(狂标 → 狂飙)、只是一起搜的:片名得就是它,不然「亲密」会带出一大堆「亲密XX」
    if (fixExact && relevance) relevance.exactOnly(relK, fixExact);
    let sentAny = false;
    const sseSend = (items) => { sentAny = true; if (!res.writableEnded) res.write(`data: ${JSON.stringify(items)}\n\n`); };
    const gate = relevance ? relevance.createGate({ K: relK, send: sseSend }) : { push: (k, items) => sseSend(items), most() { }, end() { } };
    // 🔞 先过成人内容,🚫 再去掉下架的,最后过相关度
    const push = (k, items) => { const l = takedown.items(items); if (l.length) gate.push(k, l); };
    const ag = adultFilter ? adultFilter.createGate({ show: showAdult, send: push, match: relevance ? (it) => relevance.levels([it], relK)[0] === 3 : null }) : { push, count: () => 0, end: () => 0 };
    let adultSites = 0;
    // 🈶 繁体换成简体搜的:告诉前端实际搜的词(结果排序按它认「片名就是搜的词」那部),界面不提示
    if (keyword !== rawKeyword) res.write(`event: hans\ndata: ${JSON.stringify({ from: rawKeyword, to: keyword })}\n\n`);
    if (fix) res.write(`event: fix\ndata: ${JSON.stringify({ from: rawKeyword, to: fix.to, title: fix.title, how: fix.how, names: fix.names, aka: fix.aka, found: fix.found })}\n\n`);
    // 没登录降级了:告诉前端能点哪几个站(open,别的线路挂「会员」锁);sites = 这次搜了几个站(全搜 = total)
    if (lite) res.write(`event: lite\ndata: ${JSON.stringify({ sites: sites.length, total: siteTotal, open: openKeys })}\n\n`);

    // 用于跟踪已发送的结果，避免重复
    const sentVodIds = new Map(); // key: site_key_vod_id, value: true

    // 并行搜索所有站点
    // 🍚 点了才连接的站(稀饭)查的是自己存的片名表,永远第一个回来 → 先搜好放着,等别的站差不多都回来了再给:
    //    不然分享链接 / 手快点开的卡上只有它一条,就成了自动放它、白白去问它
    const lazySites = sites.filter((s) => s.lazy);
    let lazyHits = [];
    const lazyDone = Promise.all(lazySites.map(async (site) => {
        try {
            // 打错字 / 搜别名时,纠正后的几个片名也都查一遍(不花请求)
            const hit = new Map();
            for (const w of [keyword, ...fixNames]) (((await kazumi.search(site.key, w, originalTitle)) || {}).list || []).forEach((it) => hit.set(it.vod_id, it));
            if (hit.size) lazyHits.push([site.key, [...hit.values()].map((item) => ({ ...item, site_key: site.key, site_name: site.name, site_profile: profOf(site) }))]);
        } catch (error) { console.error(`[SSE Search Error] ${site.name}:`, error.message); }
    }));
    const watch = patience.watch(sites.filter((s) => !s.lazy), { ...searchPatience.STREAM, ready: () => sentAny || lazyHits.length > 0 });
    const lazyPush = watch.most.then(() => lazyDone).then(() => { lazyHits.forEach(([k, items]) => ag.push(k, items)); });
    const searchPromises = sites.filter((s) => !s.lazy).map((site) => watch.ask(site, async (tell) => {
        const site_profile = profOf(site);   // 🏷️ 发出时才附加,不写进搜索缓存
        if (adultBook && !showAdult && adultBook.isAdult(site)) { adultSites++; return []; }   // 🔞 成人站:整站不搜
        const is18 = adultBook ? adultBook.ready(site) : false;                                // 没看过的站:搜它的同时去看是不是
        // 🎌 规则站(HTML 刮削的小站):对空格敏感、七色番 wd 只取前 10 字,智能变体对它们全是无效请求还徒增被封风险
        //    → 交给模块:一个"核心关键词",0 结果才回退一次;结果带 _gk 等归一化键供前端并组
        if (kazumi && kazumi.isKzSite(site)) {
            let list = [];
            try { list = ((await kazumi.search(site.key, keyword, originalTitle)) || {}).list || []; tell(true); }
            catch (error) { tell(false); if (!patience.isBad(site.key)) console.error(`[SSE Search Error] ${site.name}:`, error.message); }
            const items = list.map(item => ({ ...item, site_key: site.key, site_name: site.name, site_profile })).filter(item => {
                const globalKey = `${item.site_key}_${item.vod_id}`;
                if (sentVodIds.has(globalKey)) return false;
                sentVodIds.set(globalKey, true);
                return true;
            });
            if (items.length > 0) ag.push(site.key, items);
            return items;
        }
        // 对每个站点，尝试所有关键词变体
        const allResults = [];

        for (const kw of searchKeywords) {
            const first = kw === searchKeywords[0];   // 只在第一个关键词时打印日志，避免日志刷屏
            try {
                // 先读缓存,没有才回源(带代理回退;关了搜索的站走本地片名索引;同站同词并发合并;有结果 3 小时、空 30 分钟)
                const { list, usedProxy, cached } = await (first && relevance ? (s, k, m) => siteSearchSmart(s, k, relK, m) : siteSearchCached)(site, kw, first ? () => {
                    console.log(`[SSE Search] ${site.name} -> ${searchKeywords.length > 1 ? searchKeywords.join(' | ') : kw}`);
                } : null);

                if (!cached) tell(true);
                if (usedProxy && first) {
                    console.log(`[SSE Search] ${site.name} 通过代理获取结果`);
                }

                allResults.push(...list);
            } catch (error) {
                // 单个关键词失败不影响其他
                tell(false);
                if (first && !patience.isBad(site.key)) {
                    console.error(`[SSE Search Error] ${site.name}:`, error.message);
                }
            }
        }

        // 对该站点的结果去重（基于 vod_id）
        const uniqueResults = [];
        const seenIds = new Set();

        for (const item of allResults) {
            if (!seenIds.has(item.vod_id)) {
                seenIds.add(item.vod_id);
                uniqueResults.push({
                    ...item,
                    site_key: site.key,
                    site_name: site.name,
                    site_profile
                });
            }
        }

        // 发送结果到客户端（检查全局去重）
        const newItems = uniqueResults.filter(item => {
            const globalKey = `${item.site_key}_${item.vod_id}`;
            if (!sentVodIds.has(globalKey)) {
                sentVodIds.set(globalKey, true);
                return true;
            }
            return false;
        });

        if (newItems.length > 0) ag.push(site.key, newItems, await is18);

        return newItems;
    }));

    const sayHidden = (n) => { if (!showAdult && (n || adultSites)) res.write(`event: filtered\ndata: ${JSON.stringify({ n, sites: adultSites })}\n\n`); };   // 🔞 一条都没搜到时,前端说一声是被过滤了
    // 🐢 大部分站都回来了,只剩个别慢的:页面不用再转圈(连接还开着,晚到的线路照样发)
    lazyPush.then(() => {
        if (res.writableEnded) return;
        gate.most();
        sayHidden(ag.count());
        res.write('event: most\ndata: {}\n\n');
    });

    // 等待所有搜索完成
    await Promise.all(searchPromises);
    await lazyPush;
    const hidden = ag.end();
    gate.end();
    sayHidden(hidden);

    // 发送完成事件
    res.write('event: done\ndata: {}\n\n');
    res.end();
});


// 2b. 搜索 API - POST 版本 (用于单站点搜索)
app.post('/api/search', async (req, res) => {
    const { keyword, siteKey } = req.body;
    const sitesAll = sitesSafe();
    if (!sitesAll) return res.status(503).json({ error: 'Sites unavailable' });
    const sites = searchSitesFor(req, sitesAll).sites;   // 🔍 没登录只能搜降级后的那几个站
    const site = sites.find(s => s.key === siteKey);

    if (!site) return res.status(404).json({ error: 'Site not found' });
    if (kazumi && kazumi.isKzSite(site)) {
        try { const r = await kazumi.search(site.key, keyword, ''); return res.json(r && r.list ? { ...r, list: takedown.items(r.list) } : r); }
        catch (error) { console.error(`[Search Error] ${site.name}:`, error.message); return res.status(500).json({ error: 'Search failed' }); }
    }

    try {
        // 与 GET 共用一份缓存和同一次回源(缓存里是完整字段,这里只发简要字段);关了搜索的站走本地片名索引
        const kw = typeof keyword === 'string' ? keyword : '';
        const r = await siteSearchCached(site, kw, () => console.log(`[Search] ${site.name} -> ${kw}`));
        if (r.cached) console.log(`[Cache] Hit search: ${siteKey}_${kw}`);

        // 简单的数据清洗
        res.json({
            list: takedown.items(r.list).map(item => ({
                vod_id: item.vod_id,
                vod_name: item.vod_name,
                vod_pic: item.vod_pic,
                vod_remarks: item.vod_remarks,
                vod_year: item.vod_year,
                type_name: item.type_name
            }))
        });
    } catch (error) {
        console.error(`[Search Error] ${site.name}:`, error.message);
        res.status(500).json({ error: 'Search failed' });
    }
});

// 详情 id:maccms 是数字,规则站(kz)也是数字;放宽到字母数字和 _ . -(最多 64 个),挡掉逗号(一次拉多部)、空白和乱七八糟的东西
const DETAIL_ID_RE = /^[0-9A-Za-z_.-]{1,64}$/;
function detailIdOk(id) {
    return (typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))) && DETAIL_ID_RE.test(String(id));
}
// 详情回源:同一个站同一个 id 同时只回源一次(GET / POST、刷新与普通请求都合并),拿到就写 1 小时缓存。没有这部 → null;失败抛错、不缓存
const detailInflight = new Map();   // 站 + id → Promise<detail | null>
function siteDetailFetch(site, id) {
    const fk = site.key + '|' + id;
    let p = detailInflight.get(fk);
    if (!p) {
        p = fetchWithProxyFallback(`${site.api}?ac=detail&ids=${encodeURIComponent(id)}`, { timeout: 8000 }, site.key).then(({ data }) => {
            const detail = (data.list && data.list.length > 0) ? data.list[0] : null;
            if (detail) cacheManager.set('detail', `${site.key}_detail_${id}`, detail, 3600); // 缓存1小时
            return detail;
        }).finally(() => detailInflight.delete(fk));
        detailInflight.set(fk, p);
    }
    return p;
}

// 🚫 下架的片子:手里有旧编号的(观看历史、收藏)也打不开
const sendDetail = (res, d, body) => (takedown.hit(d.vod_name, d.vod_year) ? res.status(410).json(takedown.GONE) : res.json(body));

// 3. 详情 API (带缓存) - GET 版本
app.get('/api/detail', async (req, res) => {
    const id = req.query.id;
    const siteKey = req.query.site_key;
    const sites = sitesSafe();
    if (!sites) return res.status(503).json({ error: 'Sites unavailable', list: [] });
    const site = sites.find(s => s.key === siteKey);

    if (!site) return res.status(404).json({ error: 'Site not found' });
    if (!detailIdOk(id)) return res.status(400).json({ error: 'Bad id', list: [] });
    // 🔄 nocache=1(刷新选集 / 刷新线路):登录用户照办;没登录的每 IP 每分钟 10 次,超了当普通请求(照样读缓存,不报错)
    const nocache = req.query.nocache === '1' && nocacheAllowed(req, 'detail');
    if (kazumi && kazumi.isKzSite(site)) {   // 🎌 规则站:模块抓详情页、拼 maccms 形状的 vod_play_url(选集=/api/kz/ep/…)
        try {
            const r = await kazumi.detail(site.key, id, { fresh: nocache });
            if (r && r.list && r.list.length) return sendDetail(res, r.list[0], { list: [r.list[0]] });
            return res.status(404).json({ error: 'Not found', list: [] });
        } catch (error) {
            if (error.code === 'EXFBUSY') return res.status(503).json({ error: `${site.name}现在问的人多，请过一会儿再试`, busy: true, list: [] });   // 🍚 稀饭限流中
            console.error(`[Detail Error] ${site.name}:`, error.message);
            return res.status(500).json({ error: 'Detail fetch failed', list: [] });
        }
    }

    const cacheKey = `${siteKey}_detail_${id}`;
    if (!nocache) {
        const cached = cacheManager.get('detail', cacheKey);
        if (cached) {
            console.log(`[Cache] Hit detail: ${cacheKey}`);
            // 返回格式：{ list: [detail] }，与前端期望一致
            return sendDetail(res, cached, { list: [cached] });
        }
    } else {
        console.log(`[Detail] nocache=1, 跳过缓存: ${cacheKey}`);
    }

    try {
        console.log(`[Detail] ${site.name} -> ID: ${id}`);

        // 回源(同站同 id 并发合并),拿到就写 1 小时缓存
        const detail = await siteDetailFetch(site, id);

        if (detail) {
            // 返回格式：{ list: [detail] }，与前端期望一致
            sendDetail(res, detail, { list: [detail] });
        } else {
            res.status(404).json({ error: 'Not found', list: [] });
        }
    } catch (error) {
        console.error(`[Detail Error] ${site.name}:`, error.message);
        res.status(500).json({ error: 'Detail fetch failed', list: [] });
    }
});

// 3b. 详情 API (带缓存) - POST 版本
app.post('/api/detail', async (req, res) => {
    const { id, siteKey } = req.body;
    const sites = sitesSafe();
    if (!sites) return res.status(503).json({ error: 'Sites unavailable' });
    const site = sites.find(s => s.key === siteKey);

    if (!site) return res.status(404).json({ error: 'Site not found' });
    if (!detailIdOk(id)) return res.status(400).json({ error: 'Bad id' });
    if (kazumi && kazumi.isKzSite(site)) {
        try {
            const r = await kazumi.detail(site.key, id);
            if (r && r.list && r.list.length) return sendDetail(res, r.list[0], r.list[0]);
            return res.status(404).json({ error: 'Not found' });
        } catch (error) { console.error(`[Detail Error] ${site.name}:`, error.message); return res.status(500).json({ error: 'Detail fetch failed' }); }
    }

    const cacheKey = `${siteKey}_detail_${id}`;
    const cached = cacheManager.get('detail', cacheKey);
    if (cached) {
        console.log(`[Cache] Hit detail: ${cacheKey}`);
        return sendDetail(res, cached, cached);
    }

    try {
        console.log(`[Detail] ${site.name} -> ID: ${id}`);

        // 回源(与 GET 同站同 id 并发合并),拿到就写 1 小时缓存
        const detail = await siteDetailFetch(site, id);

        if (detail) {
            sendDetail(res, detail, detail);
        } else {
            res.status(404).json({ error: 'Not found' });
        }
    } catch (error) {
        console.error(`[Detail Error] ${site.name}:`, error.message);
        res.status(500).json({ error: 'Detail fetch failed' });
    }
});

// 4. 图片代理与缓存 API (Server-Side Image Caching)
app.get('/api/tmdb-image/:size/:filename', async (req, res) => {
    const { size, filename } = req.params;
    const allowSizes = ['w185', 'w300', 'w342', 'w500', 'w780', 'w1280', 'original'];

    // 🏠 首页用豆瓣时,海报的文件名是 dbp<数字>.jpg → 去豆瓣图床拿(见 lib/home-douban),其余照旧是 TMDB 的
    const fetchImage = homeDouban.isImage(filename) ? homeDouban.image : tmdbHost.image;

    // 安全检查：size 走白名单；filename 只允许 TMDB 实际格式 <字母数字>.<jpg/png/webp>，
    // 收紧后不再放过 '..' 或多段点，杜绝任何路径穿越尝试
    if (!allowSizes.includes(size) || !/^[A-Za-z0-9]+\.(jpg|jpeg|png|webp)$/i.test(filename)) {
        return res.status(400).set('Cache-Control', 'no-store').send('Invalid parameters');
    }

    // Vercel环境或Serverless环境：不可写文件系统，直接转发流
    if (process.env.VERCEL) {
        try {
            const response = await fetchImage(size, filename);
            // 缓存控制：公共缓存，有效期1天
            res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
            response.data.pipe(res);
        } catch (error) {
            console.error(`[Vercel Image Error] ${size}/${filename}:`, error.message);
            res.status(404).set('Cache-Control', 'no-store').send('Image not found');
        }
        return;
    }

    // --- 本地/VPS 环境下启用磁盘缓存 ---
    const localPath = path.join(IMAGE_CACHE_DIR, size, filename);
    const localDir = path.dirname(localPath);

    // 1. 如果本地存在且文件大小 > 0，更新访问时间并返回。
    //    地址里有尺寸、文件名是 TMDB 的内容哈希,同一个地址的图永远不变 → 缓存一年 + immutable(以前 sendFile 默认 max-age=0,
    //    Cloudflare 每次都回源到 VPS)。缓存头交给 sendFile 的 maxAge/immutable:只在真把文件发出去时才写,发送出错的错误页不带长缓存
    let st = null;
    try { st = await fs.promises.stat(localPath); } catch (e) { }
    if (st && st.isFile() && st.size > 0) {
        // 更新文件的访问时间 (atime) 和修改时间 (mtime)，用于 LRU 清理(异步,不卡请求;忽略权限错误)
        const now = new Date();
        fs.utimes(localPath, now, now, () => { });
        return res.sendFile(localPath, TMDB_IMG_SEND_OPTS);
    }

    // 2. 下载并缓存（配了 TMDB_PROXY_URL 先走反代,不通再直连,见 lib/tmdb-host）
    if (!fs.existsSync(localDir)) {
        try {
            fs.mkdirSync(localDir, { recursive: true });
        } catch (e) {
            console.error('[Cache Mkdir Error]', e.message);
            // 如果创建目录失败，降级为直接流式转发
            try {
                const response = await fetchImage(size, filename);
                return response.data.pipe(res);
            } catch (err) { return res.status(404).set('Cache-Control', 'no-store').send('Image not found'); }
        }
    }

    try {
        // 同一张图同时只下一次;先写临时文件、下完整再改名(见 tmdbImageToDisk)
        await tmdbImageToDisk(() => fetchImage(size, filename), localPath, `${size}/${filename}`);

        // 发送文件
        res.sendFile(localPath, TMDB_IMG_SEND_OPTS);
    } catch (error) {
        console.error(`[Image Proxy Error] ${size}/${filename}:`, error.message);
        // 出错不缓存(Cloudflare 对 .jpg 默认连没写缓存头的 404 也会存几分钟)
        res.status(404).set('Cache-Control', 'no-store').send('Image not found');
    }
});

// 🖼️ 图片落盘:同一张图同时只下一次(后来的跟着等);先写临时文件、下完整(且不是空文件)再改名成正式文件名 ——
//   别的请求只可能看到完整的图。现在图片缓存一年,半截文件一旦发出去 Cloudflare / 浏览器会存一年。
//   整次下载最多 30 秒(axios 的 timeout 是空闲超时:一直慢慢往外滴数据的下载不会超时,后来的请求会一直跟着等)
const TMDB_IMG_SEND_OPTS = { maxAge: 365 * 24 * 3600 * 1000, immutable: true };   // → Cache-Control: public, max-age=31536000, immutable
const _tmdbImgInflight = new Map();
function tmdbImageToDisk(fetchImage, localPath, label) {
    let job = _tmdbImgInflight.get(localPath);
    if (job) return job;
    job = (async () => {
        const tmp = `${localPath}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
        let killer = null;
        try {
            console.log(`[Image Proxy] Fetching: ${label}`);
            const response = await fetchImage();
            killer = setTimeout(() => { try { response.data.destroy(new Error('image download timeout')); } catch (e) { } }, 30000);
            // 使用 pipeline 处理流
            await pipeline(response.data, fs.createWriteStream(tmp));
            const st = await fs.promises.stat(tmp);
            if (!(st.size > 0)) throw new Error('empty image');
            await fs.promises.rename(tmp, localPath);
        } catch (e) {
            fs.promises.unlink(tmp).catch(() => { });
            throw e;
        } finally {
            if (killer) clearTimeout(killer);
        }
        // 下载完成后，检查缓存总大小并清理
        cleanCacheIfNeeded();
    })();
    _tmdbImgInflight.set(localPath, job);
    const done = () => { if (_tmdbImgInflight.get(localPath) === job) _tmdbImgInflight.delete(localPath); };
    job.then(done, done);
    return job;
}

// ========== 缓存清理逻辑 ==========
const MAX_CACHE_SIZE_MB = 1024; // 1GB 缓存上限
const CLEAN_TRIGGER_THRESHOLD = 50; // 每添加50张新图检查一次 (减少IO压力)
const CLEAN_MIN_INTERVAL_MS = 3 * 60 * 1000; // 两轮清理至少隔 3 分钟
let newItemCount = 0, cleanRunning = false, lastCleanAt = 0;

// 以前是 readdirSync/statSync 把整个缓存目录(上万张图)一口气同步走完 —— 套了 setTimeout 也还是在主线程上跑,期间所有请求都卡住。
//   现在全走 fs.promises、一个文件一个文件 await(不占满 libuv 线程池),同一时间只跑一轮,两轮至少隔 CLEAN_MIN_INTERVAL_MS
function cleanCacheIfNeeded() {
    newItemCount++;
    if (newItemCount < CLEAN_TRIGGER_THRESHOLD || cleanRunning || Date.now() - lastCleanAt < CLEAN_MIN_INTERVAL_MS) return;
    newItemCount = 0;
    cleanRunning = true;
    lastCleanAt = Date.now();
    trimImageCache()
        .catch(err => console.error('[Cache Trim Error]', err))
        .then(() => { cleanRunning = false; });
}

async function trimImageCache() {
    const fsp = fs.promises, files = [], now = Date.now();
    let totalSize = 0;

    // 递归遍历缓存目录
    async function traverseDir(dir) {
        let items;
        try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const item of items) {
            const fullPath = path.join(dir, item.name);
            if (item.isDirectory()) { await traverseDir(fullPath); continue; }
            if (!item.isFile()) continue;
            let stats;
            try { stats = await fsp.stat(fullPath); } catch (e) { continue; }
            // 下载到一半进程就退出了留下的临时文件:一小时以前的直接删
            if (item.name.endsWith('.tmp') && now - stats.mtimeMs > 3600 * 1000) {
                try { await fsp.unlink(fullPath); } catch (e) { }
                continue;
            }
            totalSize += stats.size;
            files.push({ path: fullPath, size: stats.size, time: stats.mtimeMs });
        }
    }

    await traverseDir(IMAGE_CACHE_DIR);

    const maxBytes = MAX_CACHE_SIZE_MB * 1024 * 1024;
    console.log(`[Cache Trim] Current size: ${(totalSize / 1024 / 1024).toFixed(2)} MB`);

    if (totalSize > maxBytes) {
        // 按时间排序，最旧的在前
        files.sort((a, b) => a.time - b.time);

        let deletedSize = 0;
        const targetDelete = totalSize - (maxBytes * 0.9); // 清理到 90%

        for (const file of files) {
            if (deletedSize >= targetDelete) break;
            try {
                await fsp.unlink(file.path);
                deletedSize += file.size;
            } catch (e) { console.error('Delete failed:', e.message); }
        }
        console.log(`[Cache Trim] Cleaned ${(deletedSize / 1024 / 1024).toFixed(2)} MB`);
    }
}

// ========== V2Board 机场登录集成 ==========

// V2Board API 域名缓存
let v2boardDomainsCache = null;
let v2boardDomainsLastFetch = 0;
const V2BOARD_DOMAINS_CACHE_TTL = 5 * 60 * 1000; // 5分钟缓存

// 硬编码的备用域名列表（当 domains.json 无法访问时使用）
const V2BOARD_FALLBACK_DOMAINS = [
    "https://new.ednovas.org",
    "https://cdn.nmsl.sb",
    "https://new.nmsl.sb",
    "https://new.ednovas.world",
    "https://new.ednovas.blog",
    "https://se.av.com.se",
    "https://se.av.bingo",
    "https://1.ednovas.org",
    "https://cdn.ednovas.world",
    "https://cdn.ednovas.org",
    "https://ednovas.world",
    "https://cdn.ednovas.me",
    "https://ednovas.org"
];

/**
 * 获取可用的 V2Board API 域名列表
 * @returns {Promise<string[]>} 域名数组
 */
async function getV2BoardDomains() {
    const now = Date.now();
    if (v2boardDomainsCache && (now - v2boardDomainsLastFetch < V2BOARD_DOMAINS_CACHE_TTL)) {
        return v2boardDomainsCache;
    }

    try {
        const response = await axios.get('https://aaa.ednovas.xyz/domains.json', { timeout: 8000 });
        let domains = response.data;
        // 过滤有效的 URL
        if (Array.isArray(domains)) {
            domains = domains.filter(d => typeof d === 'string' && d.startsWith('https://'));
            if (domains.length > 0) {
                v2boardDomainsCache = domains;
                v2boardDomainsLastFetch = now;
                console.log(`[V2Board] 已获取 ${domains.length} 个可用域名`);
                return domains;
            }
        }
    } catch (e) {
        console.error('[V2Board] 获取域名列表失败:', e.message, '- 使用备用域名列表');
    }

    // 返回缓存（即使过期）或硬编码的备用列表
    return v2boardDomainsCache || V2BOARD_FALLBACK_DOMAINS;
}

/**
 * V2Board 登录验证 API
 * POST /api/auth/v2board
 * Body: { email, password }
 * 
 * 验证逻辑:
 * 1. 通过 v2board API 登录获取 auth token
 * 2. 获取用户订阅信息，检查套餐有效性
 * 3. 检查流量是否用尽
 * 4. 处理无限时长套餐 (expired_at === 0 或 null)
 */
// V2Board API 请求限流 (每 IP 每分钟最多 5 次)
const v2boardRateLimitMap = new Map();
const V2B_RATE_LIMIT = 5;
const V2B_RATE_WINDOW = 60 * 1000; // 1分钟

// 定期清理过期限流记录 (每10分钟)
setInterval(() => {
    const now = Date.now();
    for (const [ip, record] of v2boardRateLimitMap) {
        if (now > record.resetAt) v2boardRateLimitMap.delete(ip);
    }
}, 10 * 60 * 1000);

// 🎁 注册送会员(lib/signup-member,SIGNUP_MEMBER_DAYS 默认 7 天):新注册的 VPN 账号这几天里没买套餐也是影视会员。
//    只在开放访问的站送 —— 要登录才能进的站,进门就看有没有套餐,不能注册个号就进来
const signupMember = require('./lib/signup-member').createSignupMember({ db: () => REQ_DB_OK() ? cacheManager.db : null, days: process.env.SIGNUP_MEMBER_DAYS });
const signupDays = () => openAccessOn() ? signupMember.days : 0;
// 面板说套餐用不了(没买 / 过期 / 流量用完)→ 还在送的期限里就照登录成功回,不在就回 body(原来的话)。注册时间要多问面板一次,所以只在这时候问。
//   o: { domain, auth, body, noPlan 从没买过套餐, check 是续期(/check)来的, revoke 确定不是会员时撤掉登记过的令牌 }
async function v2bDeny(res, o) {
    const days = signupDays();
    let body = o.body;
    if (days) {
        let info = null;
        try {
            const r = await axios.get(`${o.domain}/api/v1/user/info`, { timeout: 10000, headers: { 'Authorization': o.auth } });
            if (r.data && r.data.data && typeof r.data.data === 'object') info = r.data.data;
        } catch (e) { console.log(`[V2Board] 问注册时间失败: ${e.message}`); }
        // 没问到:续期来的说「暂时连不上」,别把还在送的期限里的人登出去;登录来的让他再点一次,别跟刚注册的人说「没有套餐」
        if (!info && o.check) return res.json({ success: false, unreachable: true, message: 'VPN 服务暂时连不上，请稍后再试' });
        if (!info && o.noPlan) return res.json({ success: false, message: '暂时没查到账号信息，请再点一次登录' });
        const email = String((info && info.email) || '').trim();
        const gift = email ? signupMember.giftOf(info.created_at) : null;
        if (gift && gift.until) {
            const userToken = 'v2board_' + crypto.createHash('sha256').update(email.toLowerCase()).digest('hex');
            registerV2boardToken(userToken, v2bTokenInfo(gift.until));
            touchUser(userToken, { label: email, login: true });
            signupMember.used(userToken, gift.at);
            if (!o.check && trafficStats) trafficStats.login('v2b');
            console.log(`[V2Board] 用户 ${email} 登录成功, 注册送的 ${days} 天会员, 到 ${new Date(gift.until).toISOString()}`);
            return res.json({
                success: true, email, userToken, v2boardToken: o.auth, syncEnabled: true,
                plan: { id: 0, name: `影视会员体验（注册送 ${days} 天）`, type: 'limited', expiresAt: gift.until, traffic: null, trial: true }
            });
        }
        if (gift && gift.ended && o.noPlan) body = { success: false, message: `注册送的 ${days} 天影视会员到期了，开通任意 VPN 套餐就能接着用`, expired: true, trialEnded: true };
    }
    if (o.revoke) o.revoke();
    return res.json(body);
}

app.post('/api/auth/v2board', async (req, res) => {
    // 用真实客户端 IP 限流（CF-Connecting-IP/X-Real-IP，并归一化 IPv6 子网），裸 req.ip 在反代后是反代 IP
    const clientIP = ipKey(req);

    // 限流检查
    const now = Date.now();
    const record = v2boardRateLimitMap.get(clientIP) || { count: 0, resetAt: now + V2B_RATE_WINDOW };
    if (now > record.resetAt) {
        record.count = 0;
        record.resetAt = now + V2B_RATE_WINDOW;
    }
    record.count++;
    v2boardRateLimitMap.set(clientIP, record);

    if (record.count > V2B_RATE_LIMIT) {
        return res.status(429).json({ success: false, message: '请求过于频繁，请1分钟后再试' });
    }

    const { email, password } = req.body;

    if (!email || !password) {
        return res.json({ success: false, message: '请输入邮箱和密码' });
    }

    const domains = await getV2BoardDomains();
    if (domains.length === 0) {
        return res.json({ success: false, message: '服务暂时不可用，请稍后再试' });
    }

    let lastError = '';

    // 依次尝试每个域名
    for (const domain of domains) {
        try {
            // Step 1: 登录
            const loginUrl = `${domain}/api/v1/passport/auth/login`;
            const loginRes = await axios.post(loginUrl, { email, password }, {
                timeout: 10000,
                headers: { 'Content-Type': 'application/json' }
            });

            const loginData = loginRes.data;

            // V2Board 返回格式: { data: { token, auth_data } } 或 { data: "token_string" }
            if (!loginData || !loginData.data) {
                // 密码错误：立即返回，不再尝试其他域名（避免触发 v2board 限流）
                return res.json({ success: false, message: '邮箱或密码错误' });
            }

            // 提取 auth token
            let authToken;
            if (typeof loginData.data === 'string') {
                authToken = loginData.data;
            } else if (loginData.data.auth_data) {
                authToken = loginData.data.auth_data;
            } else if (loginData.data.token) {
                authToken = loginData.data.token;
            } else {
                // 登录已达 v2board 服务器，但响应格式异常，不继续尝试其他域名
                return res.json({ success: false, message: '邮箱或密码错误' });
            }

            // Step 2: 获取订阅信息
            const subUrl = `${domain}/api/v1/user/getSubscribe`;
            const subRes = await axios.get(subUrl, {
                timeout: 10000,
                headers: { 'Authorization': authToken }
            });

            const subData = subRes.data;

            if (!subData || !subData.data) {
                lastError = '无法获取订阅信息';
                continue;
            }

            const subscription = subData.data;

            const deny = (body, noPlan) => v2bDeny(res, { domain, auth: authToken, body, noPlan });   // 刚注册的照样是会员,见 v2bDeny

            // Step 3: 检查套餐有效性
            if (!subscription.plan_id && subscription.plan_id !== 0) {
                return await deny({ success: false, message: '您还没有订阅任何套餐，请先购买套餐' }, true);
            }

            // Step 4: 检查过期时间
            // expired_at === 0 或 null 表示无限时长套餐
            const expiredAt = subscription.expired_at;
            if (expiredAt && expiredAt > 0) {
                // 有明确过期时间，检查是否已过期
                const expireTimestamp = expiredAt * 1000; // V2Board 使用秒级时间戳
                if (Date.now() > expireTimestamp) {
                    return await deny({
                        success: false,
                        message: '您的套餐已过期，请续费后再使用',
                        expired: true
                    });
                }
            }

            // Step 5: 检查流量是否用尽
            // V2Board 流量字段: u (上行已用, bytes), d (下行已用, bytes), transfer_enable (总流量, bytes)
            const usedTraffic = (subscription.u || 0) + (subscription.d || 0);
            const totalTraffic = subscription.transfer_enable || 0;

            // totalTraffic === 0 可能表示无限流量，不做限制
            if (totalTraffic > 0 && usedTraffic >= totalTraffic) {
                const usedGB = (usedTraffic / (1024 * 1024 * 1024)).toFixed(2);
                const totalGB = (totalTraffic / (1024 * 1024 * 1024)).toFixed(2);
                return await deny({
                    success: false,
                    message: `流量已用尽 (${usedGB}GB / ${totalGB}GB)，请购买更多流量或等待重置`,
                    trafficExhausted: true
                });
            }

            // Step 6: 登录成功！
            // 生成 v2board user token (用于历史同步)
            const v2boardUserToken = 'v2board_' + crypto.createHash('sha256').update(email.toLowerCase()).digest('hex');

            // 将 v2board 用户加入同步白名单（动态，带容量上限防无限增长）;带上套餐到期时间和核实时间(会员判断 memberOk 看它们)
            registerV2boardToken(v2boardUserToken, v2bTokenInfo(expiredAt > 0 ? expiredAt * 1000 : 0));
            // 统计：记录登录时间 + email 身份（站长后台用）
            touchUser(v2boardUserToken, { label: email, login: true });
            if (trafficStats) trafficStats.login('v2b');   // 📈 后台「开放 / SEO」页的登录数(只计数)
            signupMember.paid(v2boardUserToken);

            // 计算过期信息
            let expiresAt = null;
            let planType = 'limited';
            if (!expiredAt || expiredAt === 0) {
                planType = 'unlimited';
            } else {
                expiresAt = expiredAt * 1000; // 转为毫秒时间戳
            }

            // 流量信息
            const trafficInfo = {
                used: usedTraffic,
                total: totalTraffic,
                unlimited: totalTraffic === 0
            };

            // 日志：流量 + 剩余时间
            const usedGB = (usedTraffic / (1024 * 1024 * 1024)).toFixed(2);
            const totalGB = totalTraffic > 0 ? (totalTraffic / (1024 * 1024 * 1024)).toFixed(2) : '∞';
            let remainingStr = '永久';
            if (expiresAt) {
                const remainDays = Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000));
                remainingStr = remainDays > 0 ? `${remainDays}天` : '已过期';
            }
            console.log(`[V2Board] 用户 ${email} 登录成功, 套餐: ${subscription.plan?.name || subscription.plan_id}, 流量: ${usedGB}/${totalGB}GB, 剩余: ${remainingStr}`);

            return res.json({
                success: true,
                email: email,
                userToken: v2boardUserToken,
                v2boardToken: authToken, // v2board auth_data token (用于免密续期)
                plan: {
                    id: subscription.plan_id,
                    name: subscription.plan?.name || `套餐 #${subscription.plan_id}`,
                    type: planType,
                    expiresAt: expiresAt,
                    traffic: trafficInfo
                },
                syncEnabled: true
            });

        } catch (err) {
            // 区分不同错误类型
            if (err.response) {
                const status = err.response.status;
                const msg = err.response.data?.message || err.response.data?.errors?.email?.[0] || '';

                if (status === 500 && msg.includes('suspended')) {
                    return res.json({ success: false, message: '您的账号已被禁用' });
                }
                if (status === 429) {
                    // v2board 自身的限流（通常密码错误后触发）
                    // 提取剩余时间，翻译为中文
                    let waitMsg = '请求过于频繁，请稍后再试';
                    const minuteMatch = msg.match(/(\d+)\s*(minutes?|分钟)/i);
                    if (minuteMatch) {
                        waitMsg = `请求过于频繁，请${minuteMatch[1]}分钟后再试`;
                    } else if (msg.match(/(\d+)\s*(seconds?|秒)/i)) {
                        const secMatch = msg.match(/(\d+)\s*(seconds?|秒)/i);
                        waitMsg = `请求过于频繁，请${secMatch[1]}秒后再试`;
                    }
                    console.log(`[V2Board] 被面板限流: ${msg}`);
                    return res.json({ success: false, message: waitMsg });
                }
                if (status === 422 || status === 403) {
                    // 422 = 面板的表单校验没过(比如「密码必须大于 8 个字符」「邮箱格式不正确」),面板 errors 里有中文原因 → 原样告诉用户;
                    //   以前一律翻成「邮箱或密码错误」,密码只有 6 位的用户怎么输都以为是密码记错了
                    const errs = err.response.data && err.response.data.errors;
                    let detail = '';
                    if (errs && typeof errs === 'object') {
                        for (const k of Object.keys(errs)) {
                            const v = Array.isArray(errs[k]) ? errs[k][0] : errs[k];
                            if (typeof v === 'string' && v.trim()) { detail = v.trim().slice(0, 80); break; }
                        }
                    }
                    // 面板给的是英文就翻一下常见的,其余照旧当作邮箱或密码错误
                    if (detail && !/[\u4e00-\u9fa5]/.test(detail)) {
                        detail = /password/i.test(detail) ? (/(\d+)/.test(detail) ? `密码至少要 ${detail.match(/(\d+)/)[1]} 位` : '密码格式不对')
                            : /email/i.test(detail) ? '邮箱格式不正确' : '';
                    }
                    let translated = detail || msg;
                    if (!detail && (msg.includes('The given data was invalid') || msg.includes('invalid'))) {
                        translated = '邮箱或密码错误';
                    } else if (!detail && msg.includes('email')) {
                        translated = '邮箱格式不正确';
                    }
                    if (detail) console.log(`[V2Board] 面板拒绝登录表单: ${detail}`);
                    return res.json({ success: false, message: translated || '邮箱或密码错误' });
                }
                // 请求已达 v2board 服务器但返回未知错误，不继续尝试其他域名（避免累加失败计数）
                return res.json({ success: false, message: msg || `服务器错误 (${status})` });
            } else if (err.code === 'ECONNABORTED') {
                lastError = '连接超时';
            } else {
                lastError = err.message || '网络错误';
            }
            // 仅网络错误才继续尝试下一个域名
            console.log(`[V2Board] 域名 ${domain} 网络不可达: ${lastError}`);
        }
    }

    // 所有域名都失败
    res.json({ success: false, message: lastError || '登录失败，请稍后再试' });
});

/**
 * V2Board Token 验证 API（免密续期）
 * POST /api/auth/v2board/check
 * Body: { v2boardToken, email }
 * 用 v2board auth_data token 直接查订阅状态，无需密码
 */
// 这次失败是"面板没答上来"(网络错误/超时/网关或 CDN 的 5xx/限流/崩溃页)还是"面板给了确定答复"?
//   /check 全部域名都没答上来时回包带 unreachable:true,前端据此让本地仍有效的会话继续用,而不是把人踢下线
//   (以前面板宕机/被墙/机房到面板的线路抖一下,所有回访用户都被登出,推送订阅也跟着被清)。
//   · 没有响应(DNS/连接/超时)→ 没答上来
//   · 408/429 → 没答上来:429 多半是面板按"我们服务器的 IP"限流,所有用户的复查共用这个 IP,不能当成某个人的账号结论
//   · 403 只有回包是 v2board 自己的 JSON({message:'未登录或登陆已过期'} 这种带字符串 message 的对象)才是"令牌失效"
//     (v2boardTokenRejected,调用处先判);HTML/字符串回包、或带 cf-mitigated 头 = Cloudflare 质询/1020 封了我们 VPS 的 IP
//     (面板被打时常开 Under Attack),不是账号结论 → 没答上来、接着试下一个域名(以前任何 403 都当过期,面板一被墙所有人被登出)
//   · 404/405 → 没答上来:v2board 的 getSubscribe 从不回 404,多半是 domains.json/内置列表里某个旧域名已不再指向面板
//     (以前算"答复了",一个旧域名就让整次复查丢掉 unreachable)
//   · 其它 4xx → 面板答复了
//   · 500 要分开看:v2board 的业务错误就是 abort(500, '具体原因')(如 The user does not exist,账号被删)→ 答复了;
//     Laravel 崩溃页是 {"message":"Server Error"}(调试模式还带 exception/trace)或一页 HTML → 没答上来
//   · 其它 5xx(502/503/504/52x,网关/CDN)→ 没答上来
const v2boardJsonMessage = (d) => !!d && typeof d === 'object' && !Array.isArray(d) && typeof d.message === 'string';
const v2boardCfMitigated = (r) => { const h = (r && r.headers) || {}; return !!(h['cf-mitigated'] || (typeof h.get === 'function' && h.get('cf-mitigated'))); };
function v2boardTokenRejected(err) {
    const r = err && err.response;
    return !!r && Number(r.status) === 403 && !v2boardCfMitigated(r) && v2boardJsonMessage(r.data);
}
function v2boardNoAnswer(err) {
    const r = err && err.response;
    if (!r) return true;
    const st = Number(r.status) || 0;
    if (st === 408 || st === 429 || st === 404 || st === 405) return true;
    if (st === 403) return !v2boardTokenRejected(err);
    if (st < 500) return false;
    if (st !== 500) return true;
    const d = r.data;
    if (!d || typeof d !== 'object' || d.exception || d.trace) return true;
    const m = typeof d.message === 'string' ? d.message.trim() : '';
    return !m || /^server error$/i.test(m);
}
// /check 每 IP 每分钟最多 20 次(正常用户只在启动/每 2 小时/每 5 天各调一次;以前不限流,可被拿来批量探测)
const v2boardCheckRate = new Map();
setInterval(() => { const now = Date.now(); for (const [ip, r] of v2boardCheckRate) if (now > r.resetAt) v2boardCheckRate.delete(ip); }, 10 * 60 * 1000);
app.post('/api/auth/v2board/check', async (req, res) => {
    const { v2boardToken, email } = req.body;

    {
        const ip = ipKey(req), now = Date.now();
        const r = v2boardCheckRate.get(ip) || { count: 0, resetAt: now + 60 * 1000 };
        if (now > r.resetAt) { r.count = 0; r.resetAt = now + 60 * 1000; }
        r.count++;
        v2boardCheckRate.set(ip, r);
        // 限流时不说"过期":客户端会把 tokenExpired/expired 当登出处理
        if (r.count > 20) return res.status(429).json({ success: false, message: '请求过于频繁，请稍后再试' });
    }

    if (!v2boardToken) {
        return res.json({ success: false, message: '缺少验证凭证' });
    }

    const domains = await getV2BoardDomains();
    let lastError = '服务不可用';
    // 有没有哪个域名给出了确定答复(见 v2boardNoAnswer);一个都没有 → 回包带 unreachable:true
    let answered = false;

    for (const domain of domains) {
        try {
            // 用 token 直接获取订阅信息
            const subUrl = `${domain}/api/v1/user/getSubscribe`;
            const subRes = await axios.get(subUrl, {
                timeout: 10000,
                headers: { 'Authorization': v2boardToken }
            });

            const subData = subRes.data;
            if (!subData || !subData.data) {
                // 2xx 却不是订阅数据(停放页/CDN 维护页/HTML):不是 v2board 的答复,算没答上来
                lastError = '获取订阅信息失败';
                continue;
            }

            const subscription = subData.data;
            const expiredAt = subscription.expired_at;
            // 面板说这个号现在不是会员(没套餐 / 过期 / 流量用完)→ 它在本站登记过的令牌当场撤销(邮箱能拿到的话),不等定时扫描
            const revoke = () => {
                const em = String(subscription.email || '').trim().toLowerCase();
                if (em) delete PASSWORD_HASH_MAP['v2board_' + crypto.createHash('sha256').update(em).digest('hex')];
            };
            const deny = (body, noPlan) => v2bDeny(res, { domain, auth: v2boardToken, body, noPlan, check: true, revoke });   // 刚注册的照样是会员,见 v2bDeny

            // 没套餐(以前续期不看这个,只有登录看:退订 / 套餐被收回的号续期照样成功)
            if (!subscription.plan_id && subscription.plan_id !== 0) {
                return await deny({ success: false, message: '您还没有订阅任何套餐，请先购买套餐', expired: true }, true);
            }

            // 检查是否过期
            if (expiredAt && expiredAt !== 0) {
                const expiredMs = expiredAt * 1000;
                if (Date.now() > expiredMs) {
                    return await deny({
                        success: false,
                        message: '您的套餐已过期，请续费后再使用',
                        expired: true
                    });
                }
            }

            // 检查流量
            const usedTraffic = (subscription.u || 0) + (subscription.d || 0);
            const totalTraffic = subscription.transfer_enable || 0;
            if (totalTraffic > 0 && usedTraffic >= totalTraffic) {
                const usedGB = (usedTraffic / (1024 * 1024 * 1024)).toFixed(2);
                const totalGB = (totalTraffic / (1024 * 1024 * 1024)).toFixed(2);
                return await deny({
                    success: false,
                    message: `流量已用尽 (${usedGB}GB / ${totalGB}GB)`,
                    trafficExhausted: true
                });
            }

            // 计算信息
            let expiresAt = null;
            let planType = 'limited';
            if (!expiredAt || expiredAt === 0) {
                planType = 'unlimited';
            } else {
                expiresAt = expiredAt * 1000;
            }

            // 🔐 同步身份只认 v2board 自己返回的邮箱,绝不认请求体里的 email:
            //   旧版用 body.email 生成同步 token —— 任何有效订阅用户 POST {自己的 v2boardToken, 别人的 email}
            //   就能拿到并注册别人的同步 token,读写/清空别人的历史、设置、求片(缓存审计 P0-1,已核实)。
            //   getSubscribe 一般带 email;没有就用同一个授权查 /api/v1/user/info;都拿不到 → 让客户端走密码重新登录。
            let realEmail = String(subscription.email || '').trim();
            if (!realEmail) {
                try {
                    const infoRes = await axios.get(`${domain}/api/v1/user/info`, { timeout: 10000, headers: { 'Authorization': v2boardToken } });
                    realEmail = String((infoRes.data && infoRes.data.data && infoRes.data.data.email) || '').trim();
                } catch (e) { /* 拿不到就当无法确认 */ }
            }
            if (!realEmail) {
                return res.json({ success: false, message: '无法确认账号，请重新登录', tokenExpired: true });
            }
            if (email && String(email).trim().toLowerCase() !== realEmail.toLowerCase()) {
                console.warn(`[V2Board] /check 请求体邮箱与令牌所属账号不符(已按令牌所属账号处理): ${String(email).slice(0, 80)}`);
            }

            // 生成 userToken
            const v2boardUserToken = 'v2board_' + crypto.createHash('sha256').update(realEmail.toLowerCase()).digest('hex');
            registerV2boardToken(v2boardUserToken, v2bTokenInfo(expiresAt));
            // 统计：免密续期(回访用户主要走这条)也记登录时间 + email，否则"上次登录"对老用户永远缺失
            touchUser(v2boardUserToken, { label: realEmail, login: true });
            signupMember.paid(v2boardUserToken);

            console.log(`[V2Board] Token 验证成功: ${realEmail}`);

            return res.json({
                success: true,
                userToken: v2boardUserToken,
                plan: {
                    id: subscription.plan_id,
                    name: subscription.plan?.name || `套餐 #${subscription.plan_id}`,
                    type: planType,
                    expiresAt: expiresAt,
                    traffic: {
                        used: usedTraffic,
                        total: totalTraffic,
                        unlimited: totalTraffic === 0
                    }
                }
            });

        } catch (err) {
            if (v2boardTokenRejected(err)) {
                // 面板自己(JSON)说令牌过期/无效;CDN 质询/封 IP 的 403 不算,见 v2boardNoAnswer
                return res.json({ success: false, message: 'Token 已过期，请重新登录', tokenExpired: true });
            }
            if (!v2boardNoAnswer(err)) answered = true;
            lastError = err.message || '网络错误';
            console.log(`[V2Board] Token 验证域名 ${domain} 失败: ${lastError}`);
        }
    }

    // 面板给过确定答复(如账号已删的 500、404 等):形状不变,前端照旧按失败处理;
    //   所有域名都没答上来:加 unreachable:true —— 这不是"账号失效",前端可让本地仍有效的会话继续用
    if (answered) return res.json({ success: false, message: lastError });
    console.log(`[V2Board] Token 验证:${domains.length} 个面板域名都没答上来(${lastError}),回 unreachable`);
    res.json({ success: false, unreachable: true, message: 'VPN 服务暂时连不上，请稍后再试' });
});

// 📱 扫码登录(见 lib/qr-login):电视出二维码,已登录的手机扫码确认后把本机登录凭据交给电视(取走即删,5 分钟过期)。
//    站上有账号可登时开(accountsExist:配了访问密码;或开了开放访问,VPN 账号也能扫)。交过来的凭据只收两种,其余不收:
//    独立密码:必须是配置里的密码(v2board 动态登记的令牌不算)且没被封禁;
//    VPN 账户:面板令牌 + 邮箱(电视拿到后走 /api/auth/v2board/check 跟面板核实,核实不过登不上;身份以面板返回的邮箱为准)
function qrLoginAuth(a) {
    if (!a || typeof a !== 'object') return null;
    if (a.type === 'password') {
        const h = typeof a.hash === 'string' ? a.hash : '';
        const info = /^[a-f0-9]{64}$/.test(h) ? PASSWORD_HASH_MAP[h] : undefined;
        if (!info || !(info.index >= 0) || isBanned(h)) return null;
        return { type: 'password', hash: h };
    }
    if (a.type === 'v2board') {
        const t = typeof a.v2boardToken === 'string' ? a.v2boardToken.trim() : '';
        if (t.length < 8 || t.length > 2048) return null;
        return { type: 'v2board', v2boardToken: t, email: typeof a.email === 'string' ? a.email.trim().slice(0, 254) : '' };
    }
    return null;
}
let qrLogin = null;
try {
    qrLogin = require('./lib/qr-login').createQrLogin({
        enabled: () => accountsExist(),
        checkAuth: qrLoginAuth,
        limiter: (max) => rateLimit({ windowMs: 60 * 1000, max, keyGenerator: ipKey, message: { ok: false, message: '请求过于频繁，请稍后再试' } })
    });
    // 📈 手机确认扫码登录成功(凭据交给电视)= 一次扫码登录(后台「开放 / SEO」页的登录数):挂在模块的 /approve 前面,只看它回的 ok
    app.post('/api/auth/qr/approve', (req, res, next) => {
        const json = res.json;
        res.json = function (o) {
            if (o && o.ok === true && trafficStats) trafficStats.login('qr');
            return json.apply(this, arguments);
        };
        next();
    });
    qrLogin.registerRoutes(app);
} catch (e) { console.warn('[QrLogin] 模块加载失败,扫码登录已禁用:', e.message); qrLogin = null; }

// ========== 认证 API ==========

// 5. 认证检查 API
app.get('/api/auth/check', (req, res) => {
    // 📈 访客数(后台「开放 / SEO」页):首页 / 电视版每次加载调一次 → 按天去重计数(lib/traffic-stats 只记 HMAC(当天随机盐, IP|UA) 的一小段,不存 IP / UA)
    if (trafficStats) trafficStats.visit(getClientIP(req), req.headers['user-agent']);
    // 🔓 开放访问(OPEN_ACCESS=1 或后台打开,且站上有账号可登):不登录也能搜、看全站,登录变成可选。
    //    requirePassword:false 让老前端直接进站;openAccess / loginAvailable 告诉新前端照样给登录入口;不试看(shareTrial:0,全站本来就能看);
    //    passwordLogin = 有没有独立密码可登(没有就只出 VPN 账号登录)。没开开放访问:下面的老回包一个字节都不变
    if (openAccessOn() && accountsExist()) {
        return res.json({
            requirePassword: false,
            multiUserMode: ACCESS_PASSWORDS.length > 1,
            v2boardEnabled: true,  // 支持 v2board 机场登录
            shareTrial: 0,
            qrLogin: !!qrLogin,
            openAccess: true,
            loginAvailable: true,
            passwordLogin: ACCESS_PASSWORDS.length > 0,
            signupDays: signupDays()   // 🎁 注册 VPN 账号送几天影视会员(0 = 不送),登录框的文案看它
        });
    }
    // 检查是否需要密码
    res.json({
        requirePassword: ACCESS_PASSWORDS.length > 0,
        multiUserMode: ACCESS_PASSWORDS.length > 1,
        v2boardEnabled: true,  // 支持 v2board 机场登录
        shareTrial: SHARE_TRIAL_SEC,
        qrLogin: !!qrLogin && ACCESS_PASSWORDS.length > 0
    });
});

// 👑 这个令牌现在是不是会员(见 memberOk):前端启动时问一句,本机记着已登录、服务器却不认(服务器重启后 VPN 令牌还没重新登记 /
//    套餐到期被撤 / 改 localStorage 伪造的)→ 前端拿面板令牌重新核实一次,核实不过就当没登录。
//    known = 令牌在表里(同步这些还能用);member = 会员功能能用。open = 本站没账号可登、谁都算
app.get('/api/auth/member', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const t = typeof req.query.token === 'string' ? req.query.token : '';
    res.json({ member: memberOrOpen(t), known: ownToken(t), open: !accountsExist() });
});

// 6. 验证密码 API（支持多密码 + v2board token）
app.post('/api/auth/verify', (req, res) => {
    const { password, passwordHash } = req.body;

    // 没配访问密码:没有密码可验,回失败。以前这里直接回 success:true 却不带 passwordHash ——
    //   前端 / 电视版拿 d.passwordHash 当本机令牌存(扫码登录那条路就是),存进去的是 undefined,之后每个接口都带着 "undefined" 去请求。
    //   没配密码的站前端本来不调这个接口(/api/auth/check 报 requirePassword:false 就直接进站);VPN 账号走 /api/auth/v2board(/check),不走这里
    if (ACCESS_PASSWORDS.length === 0) {
        return res.json({ success: false, message: '本站没有设置访问密码' });
    }

    // 计算输入的哈希值
    let inputHash;
    if (passwordHash) {
        inputHash = passwordHash;
    } else if (password) {
        inputHash = crypto.createHash('sha256').update(password).digest('hex');
    } else {
        return res.json({ success: false });
    }

    // 检查是否匹配任一密码（包括 v2board 动态注册的 token）
    const userInfo = PASSWORD_HASH_MAP[inputHash];
    if (userInfo !== undefined) {
        // 📊 独立密码登录也记进用户统计:真登录(password)记 last_login;会话恢复(passwordHash)只算一次活跃(模块内 5 分钟节流)。
        //    touchVisit 顺带记最近设备;它自己校验 token 是否真是已配置的密码,统计失败绝不影响登录。
        try {
            if (password && !passwordHash) {
                touchUser(inputHash, { login: true });
                if (trafficStats) trafficStats.login('pwd');   // 📈 只算真登录(输了密码);带 passwordHash 的是会话恢复 / 扫码登录的电视,不算
            }
            if (userStats) userStats.touchVisit(inputHash, req);
        } catch (e) { }
        // 密码有效
        res.json({
            success: true,
            passwordHash: inputHash,
            // 同步功能状态
            syncEnabled: userInfo.syncEnabled,
            userIndex: userInfo.index
        });
    } else {
        res.json({ success: false });
    }
});

// ==================== 🔎 SEO:落地页 / sitemap / 今日更新 / 分类(见 lib/seo) ====================
//   每部片一个服务器直出的落地页(/movie/:id、/tv/:id,TMDB 有分集简介的还有 /tv/:id/:season/:ep);
//   sitemap(/sitemap.xml + /sitemaps/*.xml)只收站里真能播的片;/today、/category/:slug 是可抓取的汇总页。
//   搜索引擎和真人拿到同一份页面(不按 UA 分);canonical / sitemap 一律用 getSiteUrl(设了 SITE_URL 就全是它)。
//   注册位置和以前的 /movie/:id、/tv/:id 一样在静态文件后面:/tv/ 下电视版的页面和脚本先被上面的 /tv 路由 / 静态文件接走
try {
    const createSeo = require('./lib/seo');
    seo = (typeof createSeo === 'function' ? createSeo : createSeo.createSeo)({
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        tmdbGet: process.env.TMDB_API_KEY ? tmdbGetServer : null,
        getSiteUrl,
        escapeHtml,
        updateCalendar,
        titleIndex,
        // 同名分不清时取一次资源站单部详情看年份(直连、一次一个,lib/seo 自己限速)
        resGet: async (url, timeout) => (await axios.get(url, { timeout, responseType: 'text', transformResponse: [(x) => x], maxContentLength: 2 * 1024 * 1024 })).data,
        log: (...a) => console.log('[SEO]', ...a)
    });
    seo.install(app);
    if (!process.env.VERCEL) seo.start();
} catch (e) { console.warn('[SEO] 模块加载失败,落地页 / sitemap 已停用:', e.message); seo = null; }
takedown.syncSeo(seo);   // 🚫 按版权方要求下架的:落地页 /movie/123 也回 410、站点地图里拿掉

// ==================== 🔔 IndexNow(见 lib/seo-indexnow):落地页新出 / 变了几分钟内告诉必应、Yandex 等(Google 不参加,靠站点地图) ====================
//   lib/seo 的 onUrls 推来的地址排队(存 cache.db,重启不丢),最多每 5 分钟 POST 一次到 api.indexnow.org;列表页每天交一次。
//   只在 SITE_URL 是公网域名时提交;INDEXNOW_DISABLE=1 或 Vercel 上不交(/<key>.txt 照回)。密钥:INDEXNOW_KEY,没设就自动生成存 site_settings
// 每天交一次的列表页:首页、今日更新、有片子的分类(lib/seo 的 status() 读不到就四个都交)+ 最近一天半有片子更新的榜单 / 地区 / 类型 / 年份页
//   (必应来的人近一半落在这些页上,以前只在「新冒出来」那次交过)。刚重启、入口页还没整理完 → 回 null 让它下一分钟再问;半小时还没好就先交前面那几个
function _indexNowHubs() {
    let lists = [];
    if (seo && typeof seo.hubPaths === 'function') { try { lists = seo.hubPaths(36 * 3600e3); } catch (e) { lists = []; } }
    if (!lists && process.uptime() < 1800) return null;
    let st = null;
    if (seo) { try { st = seo.status(); } catch (e) { st = null; } }
    const has = st && Array.isArray(st.titles) ? st.titles.filter((r) => r && +r.n > 0).map((r) => String(r.cat)) : null;
    return ['/', '/today'].concat(['tv', 'movie', 'anime', 'variety'].filter((c) => !has || has.indexOf(c) >= 0).map((c) => '/category/' + c), lists || []);
}
try {
    indexNow = require('./lib/seo-indexnow').createIndexNow({
        settings: siteSettings,
        db: () => REQ_DB_OK() ? cacheManager.db : null,
        envKey: process.env.INDEXNOW_KEY || '',
        siteUrl: () => String(process.env.SITE_URL || ''),
        disabled: envFlag('INDEXNOW_DISABLE') ? 'env' : process.env.VERCEL ? 'vercel' : '',
        // HTTP 错误也回 status(validateStatus 全放行),不跟跳转
        post: (url, body, o) => axios.post(url, body, { timeout: o.timeout, maxRedirects: 0, validateStatus: () => true, headers: { 'Content-Type': 'application/json; charset=utf-8' } }).then((r) => ({ status: r.status })),
        hubs: _indexNowHubs,
        log: (...a) => console.log('[IndexNow]', ...a)
    });
    if (seo && typeof seo.onUrls === 'function') seo.onUrls((urls) => { if (indexNow) indexNow.add(urls); });
    if (!process.env.VERCEL) indexNow.start();
    const ins = indexNow.status();
    const why = { env: 'INDEXNOW_DISABLE=1', vercel: 'Vercel', nosite: '没设 SITE_URL', host: 'SITE_URL 不是公网域名' }[ins.reason] || ins.reason;
    console.log('[IndexNow] ' + (ins.enabled ? '开着:替 ' + ins.host + ' 提交' : '不提交(' + why + ')') + ',密钥文件 ' + ins.keyFile);
} catch (e) { console.warn('[IndexNow] 模块加载失败,不提交:', e.message); indexNow = null; }

// Helper: Get DB data (Local or Remote)
// ⚠️ 必须剥 UTF-8 BOM:db.json 若由 PowerShell/记事本保存会带 BOM(EF BB BF),
//    JSON.parse 直接吃带 BOM 的字符串会抛 "Unexpected token" → getDB 全线抛错被上层 catch 吞掉,
//    表现为 /api/check 对所有源恒返回 9999(健康检查形同虚设)、POST 搜索拿不到源。剥掉即可。
function getDB() {
    if (remoteDbCache) return remoteDbCache;
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8').replace(/^\uFEFF/, ''));
}

// 本地/Docker 环境：启动服务器监听
// Vercel 环境下不需要调用 listen()，它会自动处理
if (!process.env.VERCEL) {
    const srv = app.listen(PORT, () => {
        console.log(`Server running on http://localhost:${PORT}`);
        console.log(`Image Cache Directory: ${IMAGE_CACHE_DIR}`);
    });
    // 反代 Nginx 长连接复用时,Node 侧 keepAliveTimeout 必须大于 Nginx upstream keepalive_timeout(避免 5s 默认超时引发 104 Connection reset)
    srv.keepAliveTimeout = 65000;
    srv.headersTimeout = 66000;
    // 退出前把数据库收好:最近的写入还在 cache.db-wal 里,容器只挂了 cache.db 一个文件时,不收就重建 = 刚存的设置 / 历史没了。
    //   docker 里 node 是 1 号进程,没人接信号就一直等到被强杀 → 自己接。放在 exit 里、最后才登记:别的模块退出时还要写库
    //   先 flush 再 close:后台落盘线程还开着一个连接时,close() 自己不会把 -wal 搬进主文件
    process.on('exit', () => { try { if (cacheManager.db) { if (dbCheckpoint) dbCheckpoint.flush(cacheManager.db); cacheManager.db.close(); } } catch (e) { } });
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => process.exit(0));
}

// 始终导出 app 模块 (Vercel Serverless 需要)
module.exports = app;
