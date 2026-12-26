#!/usr/bin/env node
// SEO 接线回归(离线 + 本机端到端):
//  ① public/robots.txt:放行 /libs/、不写 Crawl-delay、挡 /api/ /admin /clear-cache.html、不挡 /tv/、Sitemap 指规范域名
//  ② server.js 的 isSocialCrawler:搜索引擎(Googlebot/必应/百度/搜狗/360/神马/头条/Yandex/DuckDuckGo/Applebot/泛 bot)一律 false,
//     社交平台抓卡片的 UA + 微信/QQ/微博内置浏览器 true —— 搜索引擎拿到的必须和真人同一份页面
//  ③ 首页整页缓存的纯函数(从 server.js 抽出来跑):换站点地址、验证 meta 转义、WebSite / Organization 结构化数据、页底链接占位、canonical 改写、
//     noindex 改写、真首页的判定、首页片单(homeHtml,没有就退回 footerHtml)、冷缓存多等一轮的 canonical、Accept-Encoding 解析
//  ④ 端到端:临时目录起真正的 server.js(lib/seo 换成只管接线的假模块):搜索引擎拿 SPA、社交爬虫拿卡片页、canonical、Vary、
//     真首页页底是 homeHtml(带状态参数的是 footerHtml)、首页 JSON-LD、?play= 没落地页 noindex(冷缓存也拿得到落地页)、/index.html 301、
//     IndexNow 密钥文件 /<key>.txt、预压 br / gzip + ETag 304、改 index.html 不重启就生效、robots / sitemap 路由;
//     lib/seo 加载失败 / 老版本 lib/seo(没有 homeHtml)时首页照常
//  ⑤ index.html 页头:标题 / 简介没有「免费」、og:image 是 /icon.png、两个占位注释各一处、robots meta 一处(服务器换 noindex 靠它);
//     模板里没有 <h1>(H1 由首页片单给,SPA 的 {{ }} 模板标题 / 杂志刊头改成同 class 的 div)、alt 没有写成字面字符串的表达式
// 改 robots.txt / isSocialCrawler / 首页路由 / index.html 页头 / lib/seo 接线后必跑:node scripts/seo-wire-test.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';
import zlib from 'zlib';
import http from 'http';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 400))); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// 页面里所有 <script type="application/ld+json"> 解析出来(解析不了的记成 null)
const ldOf = (html) => [...String(html).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => { try { return JSON.parse(m[1]); } catch (e) { return null; } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LF = s => s.split('\r\n').join('\n');
const SERVER = LF(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'));
const HTML = LF(fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8'));
const ROBOTS = LF(fs.readFileSync(path.join(ROOT, 'public/robots.txt'), 'utf8'));

// 顶层函数原文:从「\nfunction 名字(」到第一处行首的「}」
function fnSrc(name) {
    const i = SERVER.indexOf('\nfunction ' + name + '(');
    if (i < 0) return '';
    const j = SERVER.indexOf('\n}', i + 1);
    return j < 0 ? '' : SERVER.slice(i + 1, j + 2);
}

const UA = {
    googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    googleSmart: 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.204 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    googleInspect: 'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)',
    bingbot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36',
    baidu: 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
    baiduMobile: 'Mozilla/5.0 (Linux;u;Android 4.2.2;zh-cn;) AppleWebKit/534.46 (KHTML,like Gecko) Version/5.1 Mobile Safari/10600.6.3 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
    yandex: 'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)',
    duck: 'DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)',
    sogou: 'Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)',
    s360: 'Mozilla/5.0 (Windows NT 6.1; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/50.0.2661.102 Safari/537.36; 360Spider',
    shenma: 'Mozilla/5.0 (Linux; U; Android 4.0.2; en-us; Galaxy Nexus Build/ICL53F) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30; YisouSpider',
    bytespider: 'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
    applebot: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
    genericBot: 'SomeCrawler/1.0 (+https://example.com/bot.html)',
    sogouBrowser: 'Mozilla/5.0 (Linux; Android 12; V2134A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.114 Mobile Safari/537.36 SogouMSE,SogouMobileBrowser/12.3.0',
    chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    twitter: 'Twitterbot/1.0',
    facebook: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    imessage: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
    telegram: 'TelegramBot (like TwitterBot)',
    slack: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    discord: 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    whatsapp: 'WhatsApp/2.23.20.0 A',
    linkedin: 'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
    line: 'facebookexternalhit/1.1;line-poker/1.0',
    pinterest: 'Pinterest/0.2 (+https://www.pinterest.com/bot.html)',
    embedly: 'Mozilla/5.0 (compatible; Embedly/0.2; +http://support.embed.ly/)',
    skype: 'Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5',
    vk: 'Mozilla/5.0 (compatible; vkShare; +http://vk.com/dev/Share)',
    reddit: 'Mozilla/5.0 (compatible; redditbot/1.0; +http://www.reddit.com/feedback)',
    wechat: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.42(0x18002a2d) NetType/WIFI Language/zh_CN',
    qq: 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 QQ/8.4.10.608 V1_IPH_SQ_8.4.10_1_APP_A Pixel/1125 Core/WKWebView NetType/WIFI QBWebViewType/1',
    weibo: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Weibo (iPhone14,5__weibo__13.9.0__iphone__os16.0)',
    oldAndroid: 'Mozilla/5.0 (Linux; Android 7.1.2; T1 Build/NHG47L; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/52.0.2743.100 Safari/537.36',
};
const ENGINES = ['googlebot', 'googleSmart', 'googleInspect', 'bingbot', 'baidu', 'baiduMobile', 'yandex', 'duck', 'sogou', 's360', 'shenma', 'bytespider', 'applebot', 'genericBot'];
const HUMANS = ['chrome', 'iphone', 'sogouBrowser'];
const SOCIAL = ['twitter', 'facebook', 'imessage', 'telegram', 'slack', 'discord', 'whatsapp', 'linkedin', 'line', 'pinterest', 'embedly', 'skype', 'vk', 'reddit', 'wechat', 'qq', 'weibo'];

console.log('① robots.txt');
{
    const rules = ROBOTS.split('\n').map(l => l.replace(/#.*/, '').trim()).filter(Boolean);
    ok(rules.includes('User-agent: *') && rules.includes('Allow: /'), '所有爬虫默认放行');
    ok(rules.includes('Disallow: /api/') && rules.includes('Disallow: /admin') && rules.includes('Disallow: /clear-cache.html'), '挡 /api/、/admin、/clear-cache.html', rules);
    ok(!rules.some(r => /^Disallow:\s*\/libs/i.test(r)), '/libs/ 放行(Google 渲染页面要读脚本样式)');
    ok(rules.includes('Allow: /api/tmdb-image/') && rules.indexOf('Allow: /api/tmdb-image/') < rules.indexOf('Disallow: /api/'), '落地页海报 /api/tmdb-image/ 放行,写在 Disallow: /api/ 前面(按最长规则 / 按先匹配的爬虫都放行)');
    ok(!rules.some(r => /^Crawl-delay/i.test(r)), '不写 Crawl-delay');
    ok(!rules.some(r => /^Disallow:\s*\/tv/i.test(r)) && !rules.some(r => /^Disallow:\s*\/(movie|sitemap|today|category)/i.test(r)), '不挡 /tv/(数字的是落地页)、/movie/、/today、/category/、sitemap');
    ok(rules.filter(r => /^Sitemap:/i.test(r)).length === 1 && rules.includes('Sitemap: https://ednovas.video/sitemap.xml'), 'Sitemap 指规范域名的 /sitemap.xml(服务器按 SITE_URL 换)');
    // 按组解析:每个 User-agent 拿到的规则(连续的 User-agent 行同一组)
    const groups = []; let cur = null, inUa = false;
    for (const r of rules) {
        const m = /^([A-Za-z-]+):\s*(.*)$/.exec(r); if (!m) continue;
        const k = m[1].toLowerCase(), v = m[2];
        if (k === 'user-agent') { if (!inUa) { cur = { uas: [], rules: [] }; groups.push(cur); } cur.uas.push(v.toLowerCase()); inUa = true; }
        else { inUa = false; if (cur && (k === 'allow' || k === 'disallow')) cur.rules.push(k + ':' + v); }
    }
    const groupOf = (ua) => groups.find(g => g.uas.includes(ua.toLowerCase())) || groups.find(g => g.uas.includes('*'));
    const blocked = ['GPTBot', 'ClaudeBot', 'CCBot', 'meta-externalagent', 'AhrefsBot', 'SemrushBot', 'DotBot'];
    ok(blocked.every(u => { const g = groupOf(u); return g && g.uas[0] !== '*' && g.rules.includes('disallow:/'); }), 'AI 训练爬虫 / SEO 工具爬虫整站不让抓', blocked.filter(u => !(groupOf(u) || {}).rules?.includes('disallow:/')));
    const free = ['Googlebot', 'bingbot', 'YandexBot', 'Baiduspider', 'Bytespider', 'Applebot', 'OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User'];
    ok(free.every(u => groupOf(u).uas.includes('*')), '搜索引擎 / 头条 / AI 搜索的实时抓取照常走 * 组', free.filter(u => !groupOf(u).uas.includes('*')));
}

console.log('② isSocialCrawler');
const ctx = vm.createContext({ process: { env: {} }, DEFAULT_SITE_URL: 'https://ednovas.video', SPA_CANON: '<link rel="canonical" href="', seo: null, URL, setImmediate });
{
    const names = ['escapeHtml', 'isSocialCrawler', '_seoPlayCanonical', '_seoPlayCanonicalWait', '_spaSwap', '_spaVerifyMeta', '_spaFoot', '_spaHome', '_spaIsHome', '_spaJsonLd', '_spaNoindex', '_spaBuild', '_spaWithCanonical', '_spaPlayName', '_spaAccepts'];
    const srcs = names.map(fnSrc);
    ok(srcs.every(Boolean), 'server.js 里找得到这些函数', names.filter((n, i) => !srcs[i]));
    ok(/const SPA_CANON = '<link rel="canonical" href="';/.test(SERVER) && /const DEFAULT_SITE_URL = 'https:\/\/ednovas\.video';/.test(SERVER), '常量 SPA_CANON / DEFAULT_SITE_URL 没变');
    // 常量原文一起放进沙箱(和 server.js 同步)
    const consts = ['SPA_ROBOTS', 'SPA_STATE_RE'].map(n => (new RegExp('\\nconst ' + n + ' = [^\\n]*;\\n').exec(SERVER) || [''])[0].trim());
    ok(consts.every(Boolean) && consts[0] === `const SPA_ROBOTS = '<meta name="robots" content="index, follow">';`, '常量 SPA_ROBOTS / SPA_STATE_RE 在', consts);
    vm.runInContext(consts.join('\n') + '\n' + srcs.join('\n'), ctx);
    const is = ua => ctx.isSocialCrawler({ headers: ua == null ? {} : { 'user-agent': ua } });
    const bad = k => ENGINES.concat(HUMANS).filter(n => is(UA[n]) !== false).concat(SOCIAL.filter(n => is(UA[n]) !== true));
    ok(!bad().length, '搜索引擎 / 真人浏览器 = false,社交卡片爬虫 + 微信/QQ/微博 = true', bad());
    ok(is(undefined) === false && is('') === false, '没有 UA = false');
}

console.log('③ 首页整页缓存的纯函数');
{
    const TPL = '<html><head><link rel="canonical" href="https://ednovas.video/">\n    <!--DG_SEO_VERIFY-->\n<meta property="og:image" content="https://ednovas.video/icon.png"></head>'
        + '<body><div id="app"></div>\n    <!--DG_SEO_FOOT-->\n<script>var u="https://ednovas.video/x";</script></body></html>';
    ctx.process.env = {};
    const h0 = ctx._spaBuild(TPL, 'https://ednovas.video', '');
    ok(h0 === TPL.replace('<!--DG_SEO_VERIFY-->', () => ctx._spaJsonLd('https://ednovas.video')) && ldOf(h0).length === 1, '默认站点、没验证 meta、没页底链接 → 只把占位换成 JSON-LD', h0.slice(0, 300));
    {
        const g = ldOf(h0)[0], web = g && g['@graph'] && g['@graph'].find(x => x['@type'] === 'WebSite'), org = g && g['@graph'] && g['@graph'].find(x => x['@type'] === 'Organization');
        ok(g && g['@context'] === 'https://schema.org' && web && web.name === 'E视界' && web.url === 'https://ednovas.video/' && web.inLanguage === 'zh-CN' && same(web.alternateName, ['ednovas.video'])
            && web.potentialAction && web.potentialAction['@type'] === 'SearchAction' && web.potentialAction.target.urlTemplate === 'https://ednovas.video/?search={search_term_string}'
            && web.potentialAction['query-input'] === 'required name=search_term_string', 'WebSite:站名 E视界、网址、搜索框 → /?search=(SPA 自己处理)', web);
        ok(org && org.name === 'E视界' && org.url === 'https://ednovas.video/' && org.logo && org.logo.url === 'https://ednovas.video/icon.png' && web.publisher['@id'] === org['@id'], 'Organization:logo /icon.png、WebSite 的 publisher 指向它', org);
        ok(h0.indexOf('application/ld+json') < h0.indexOf('</head>'), 'JSON-LD 在 <head> 里');
        const ip = ldOf(ctx._spaBuild(TPL, 'http://127.0.0.1:3000', ''))[0]['@graph'][0];
        ok(ip.url === 'http://127.0.0.1:3000/' && !('alternateName' in ip), '站点地址是 IP:不写 alternateName');
        ok(ctx._spaJsonLd('https://a"b') === '' && ctx._spaJsonLd('javascript:x') === '' && ctx._spaJsonLd('') === '', '站点地址不像网址 → 不出 JSON-LD');
        const lt = ctx._spaJsonLd('https://x.y/<script>');
        ok(lt === '', '…带尖括号的同样不出');
    }
    const h1 = ctx._spaBuild(TPL, 'https://my.site', '');
    ok(!h1.includes('ednovas.video') && h1.includes('href="https://my.site/"') && h1.includes('content="https://my.site/icon.png"') && h1.includes('"https://my.site/x"'), '换站点地址:所有 https://ednovas.video 都换掉', h1);
    ctx.process.env = { GOOGLE_SITE_VERIFICATION: ' g1"<x> , g2 ', BING_SITE_VERIFICATION: 'b$&1', BAIDU_SITE_VERIFICATION: 'codeva-abc' };
    const h2 = ctx._spaBuild(TPL, 'https://ednovas.video', '<nav class="dg-seo-foot"><a href="/today">今日更新 $& $\' $`</a></nav>');
    ok(h2.includes('<meta name="google-site-verification" content="g1&quot;&lt;x&gt;">') && h2.includes('<meta name="google-site-verification" content="g2">'), 'Google 验证:逗号分隔多个、去空白、转义', h2);
    ok(h2.includes('<meta name="msvalidate.01" content="b$&amp;1">') && h2.includes('<meta name="baidu-site-verification" content="codeva-abc">'), '必应 / 百度验证 meta,值里的 $& 原样(不当替换模式)', h2);
    ok(!h2.includes('DG_SEO_VERIFY') && !h2.includes('DG_SEO_FOOT') && h2.includes('<div id="app"></div>\n    <nav class="dg-seo-foot"><a href="/today">今日更新 $& $\' $`</a></nav>\n<script>'), '页底链接换进 #app 后面的占位(原样,$& $\' 不被吃)', h2);
    ok(h2.indexOf('google-site-verification') < h2.indexOf('</head>'), '验证 meta 在 <head> 里');
    ctx.process.env = {};

    const c1 = ctx._spaWithCanonical(h1, 'https://my.site/?play=%E5%BA%86');
    ok(c1.includes('<link rel="canonical" href="https://my.site/?play=%E5%BA%86">') && c1.length === h1.length + '?play=%E5%BA%86'.length, '换 canonical:只动 href', c1.slice(0, 120));
    const c2 = ctx._spaWithCanonical(h1, 'https://x/a"b<c>&d');
    ok(c2.includes('href="https://x/a&quot;b&lt;c&gt;&amp;d">') && !c2.includes('a"b<c>'), 'canonical 地址转义', c2.slice(0, 120));
    ok(ctx._spaWithCanonical('<html>no canon</html>', 'https://x/') === '<html>no canon</html>', '没有 canonical 标签就原样');

    // noindex:换掉模板里那一个 robots meta;模板里没有就插在 canonical 前面
    const RB = '<meta name="robots" content="index, follow">', NI = '<meta name="robots" content="noindex, follow">';
    const withRb = '<head>' + RB + '<link rel="canonical" href="https://x/"></head><body>' + RB + '</body>';
    ok(ctx._spaNoindex(withRb) === '<head>' + NI + '<link rel="canonical" href="https://x/"></head><body>' + RB + '</body>', 'noindex:只换第一处 robots meta');
    ok(ctx._spaNoindex('<head><link rel="canonical" href="https://x/"></head>') === '<head>' + NI + '\n    <link rel="canonical" href="https://x/"></head>' && ctx._spaNoindex('<p>x</p>') === '<p>x</p>', '…没有 robots meta 就插在 canonical 前面;都没有原样');

    // 真首页:没带状态参数(?s= 分享码 / ?tv=0 / 跟踪参数不算)
    const home = (q) => ctx._spaIsHome(q);
    ok(home({}) && home(undefined) && home({ s: 'AbCdEf1234' }) && home({ tv: '0' }) && home({ utm_source: 'x', gclid: 'y', fbclid: 'z' }) && home({ _spa: '1' }), '没参数 / 分享码 / ?tv= / 跟踪参数 → 真首页');
    ok(['play', 'ep', 't', 'w', 'list', 'live', 'search', 'tvlogin', 'requests'].every(k => !home({ [k]: 'x' })) && !home({ s: 'x', search: '庆余年' }), '打开某部剧 / 片单 / 直播 / 搜索 / 扫码登录 / 求片 → 不是');

    // 首页片单:homeHtml;没有这个函数 / 回空 / 抛错 → 退回 footerHtml;没有模块 → ''
    const seen2 = [];
    ctx.seo = { homeHtml: (s) => { seen2.push(s); return '<section class="dg-seo-home">H</section>'; }, footerHtml: () => '<nav>F</nav>' };
    ok(ctx._spaHome('https://my.site') === '<section class="dg-seo-home">H</section>' && same(seen2, ['https://my.site']), '首页片单 = seo.homeHtml(站点地址)');
    ctx.seo = { homeHtml: () => '', footerHtml: () => '<nav>F</nav>' };
    const fb1 = ctx._spaHome('x');
    ctx.seo = { homeHtml: () => { throw new Error('boom'); }, footerHtml: () => '<nav>F</nav>' };
    const fb2 = ctx._spaHome('x');
    ctx.seo = { homeHtml: 42, footerHtml: () => '<nav>F</nav>' };
    const fb3 = ctx._spaHome('x');
    ctx.seo = { homeHtml: () => ({ html: 1 }), footerHtml: () => { throw new Error('x'); } };
    const fb4 = ctx._spaHome('x');
    ok(fb1 === '<nav>F</nav>' && fb2 === '<nav>F</nav>' && fb3 === '<nav>F</nav>' && fb4 === '', 'homeHtml 回空 / 抛错 / 不是函数(老版本 lib/seo)→ 退回 footerHtml;都不行 → 空', [fb1, fb2, fb3, fb4]);
    ctx.seo = null;
    ok(ctx._spaHome('x') === '', '没有 SEO 模块 → 首页也不加东西');

    // 冷缓存:lib/seo 第一次回 null、把查库排到下一轮(setImmediate)→ 多等一轮再问一次就有
    const memo = Object.create(null);
    let asked = 0;
    ctx.seo = { canonicalForPlaySync: (n, s) => { asked++; if (n in memo) return memo[n]; setImmediate(() => { memo[n] = n === '冷剧' ? s + '/tv/7' : null; }); return null; } };
    const w1 = await ctx._seoPlayCanonicalWait('冷剧', 'https://my.site');
    const w2 = await ctx._seoPlayCanonicalWait('冷剧', 'https://my.site');
    const askedHot = asked;
    const w3 = await ctx._seoPlayCanonicalWait('没有的剧', 'https://my.site');
    ok(w1 === 'https://my.site/tv/7' && w2 === 'https://my.site/tv/7' && askedHot === 3 && w3 === null && asked === 5, '冷缓存:等一轮再问就拿到落地页;热的直接回(只问一次);真没有 → null', [w1, w2, w3, askedHot, asked]);
    ctx.seo = null;
    ok(await ctx._seoPlayCanonicalWait('冷剧', 'x') === null && await ctx._seoPlayCanonicalWait('', 'x') === null, '没有 SEO 模块 / 没剧名 → null');

    const pn = ctx._spaPlayName;
    ok(pn('  庆余年 ') === '庆余年' && pn(['甲', '乙']) === '甲' && pn({ a: 1 }) === '' && pn(undefined) === '' && pn('') === '' && pn('x'.repeat(300)).length === 100, '?play= 剧名:去空白、数组取第一个、对象 / 空 = 没有、最长 100 字');

    const acc = (h, e) => ctx._spaAccepts({ headers: h == null ? {} : { 'accept-encoding': h } }, e);
    ok(acc('gzip, deflate, br', 'br') && acc('gzip, deflate, br, zstd', 'gzip') && acc('BR', 'br') && acc('gzip;q=0.5', 'gzip'), 'Accept-Encoding:列出来的都收(大小写、q>0)');
    ok(!acc('br;q=0, gzip', 'br') && acc('br;q=0, gzip', 'gzip') && !acc('', 'br') && !acc(null, 'gzip') && !acc('gzip', 'br') && !acc('*', 'br'), 'q=0 / 没写 / 只有 * 算不收');

    ctx.seo = null;
    ok(ctx._seoPlayCanonical('庆余年') === null, '没有 SEO 模块 → null');
    ctx.seo = { canonicalForPlaySync: n => ({ 甲: 'https://ednovas.video/tv/1', 乙: 'javascript:alert(1)', 丙: 42 })[n] || (n === '丁' ? (() => { throw new Error('x'); })() : null) };
    ok(ctx._seoPlayCanonical('甲') === 'https://ednovas.video/tv/1' && ctx._seoPlayCanonical('乙') === null && ctx._seoPlayCanonical('丙') === null
        && ctx._seoPlayCanonical('丁') === null && ctx._seoPlayCanonical('戊') === null && ctx._seoPlayCanonical('') === null, '落地页地址只认 http(s)、模块抛错 / 没有 → null');
    const seen = [];
    ctx.seo = { canonicalForPlaySync: (n, s) => { seen.push([n, s]); return s + '/tv/9'; } };
    ok(ctx._seoPlayCanonical('甲', 'http://my.site:8443') === 'http://my.site:8443/tv/9' && JSON.stringify(seen) === JSON.stringify([['甲', 'http://my.site:8443']]), '站点地址传给 lib/seo(没设 SITE_URL 的自建站落地页不会指到 ednovas.video)', seen);
    ctx.seo = null;
    ctx.process.env = {};
    ok(ctx._spaFoot('https://x') === '', '没有 SEO 模块 → 页底不加东西');
}

console.log('④ server.js 接线 + 端到端');
{
    ok(!/renderMediaPage/.test(SERVER) && !/app\.get\('\/sitemap\.xml'/.test(SERVER) && !/app\.get\('\/movie\/:id'/.test(SERVER), '旧的 renderMediaPage / sitemap 路由已删(由 lib/seo 注册)');
    ok(/try \{\n    const createSeo = require\('\.\/lib\/seo'\);/.test(SERVER) && /seo\.install\(app\);\n    if \(!process\.env\.VERCEL\) seo\.start\(\);\n\} catch \(e\) \{[^\n]*seo = null; \}/.test(SERVER), 'lib/seo 加载 / 安装包在 try 里,Vercel 不 start');
    const iSeo = SERVER.indexOf("require('./lib/seo')"), iStatic = SERVER.indexOf("app.use(express.static('public', {"), iTv = SERVER.indexOf("app.get(['/tv', '/tv/', '/tv/index.html']");
    ok(iSeo > iStatic && iStatic > iTv && iTv > 0, 'SEO 路由注册在静态文件和电视版 /tv/ 路由后面', [iTv, iStatic, iSeo]);
    ok(SERVER.indexOf('let seo = null;') > 0 && SERVER.indexOf('let seo = null;') < SERVER.indexOf("app.get(['/', '/index.html']"), 'seo 变量在首页路由前声明(请求进来时已经有值)');
    const homeRoute = SERVER.slice(SERVER.indexOf("app.get(['/', '/index.html'], async (req, res) => {"), SERVER.indexOf('\n});', SERVER.indexOf("app.get(['/', '/index.html'], async (req, res) => {")));
    ok(homeRoute.indexOf("res.vary('User-Agent');") > 0 && homeRoute.indexOf("res.vary('User-Agent');") < homeRoute.indexOf('isSocialCrawler(req)') && homeRoute.indexOf("res.redirect(301, '/'") < homeRoute.indexOf("res.vary('User-Agent');"),
        '首页:/index.html 先 301;别的一进来先加 Vary: User-Agent(在按 UA 分岔之前)');
    ok(!/googlebot|bingbot|baiduspider|isSearchBot|isBot\(/i.test(homeRoute), '首页路由不按搜索引擎 UA 分岔(同一份 HTML)');
    ok(/res\.set\('Cache-Control', 'no-cache, must-revalidate'\);/.test(SERVER.slice(SERVER.indexOf("app.get(['/', '/index.html']"))), '首页改 no-cache(解锁 BFCache 且仍强制校验 ETag)');
}

// 找装好依赖的 node_modules(仓库自己的,或者 worktree 往上几层的)
let NM = '';
for (let d = ROOT; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'node_modules', 'express'))) { NM = path.join(d, 'node_modules'); break; }
    if (path.dirname(d) === d) break;
}
ok(!!NM, '找到 node_modules(端到端要用)');

const STUB_SEO = `// 测试用假 lib/seo:只管接线
module.exports = function createSeo(deps) {
    let started = 0, cold = false, listeners = 0;
    const land = Object.create(null);
    land['庆余年'] = '/tv/12345';
    land['坏地址'] = 'javascript:alert(1)';
    return {
        install(app) {
            app.get('/sitemap.xml', (req, res) => res.type('application/xml').send('<urlset><!-- stub started=' + started + ' db=' + typeof deps.db + ' tmdb=' + (deps.tmdbGet ? 1 : 0)
                + ' cal=' + (deps.updateCalendar ? 1 : 0) + ' ti=' + (deps.titleIndex ? 1 : 0) + ' site=' + deps.getSiteUrl(req) + ' esc=' + deps.escapeHtml('<') + ' log=' + typeof deps.log + ' listeners=' + listeners + ' --></urlset>'));
            app.get('/tv/:id(\\\\d+)', (req, res) => res.type('html').send('landing tv ' + req.params.id));
        },
        // 和真模块一样:第二个参数是站点地址,落地页地址拼在它上面;「冷剧」模拟冷缓存:第一次回 null、下一轮事件循环才查到
        canonicalForPlaySync(name, siteUrl) {
            if (name === '冷剧') { if (cold) return (siteUrl || 'https://ednovas.video') + '/tv/777'; setImmediate(() => { cold = true; }); return null; }
            const p = land[name]; return !p ? null : p.charAt(0) === '/' ? (siteUrl || 'https://ednovas.video') + p : p;
        },
        footerHtml(siteUrl) { return '<nav class="dg-seo-foot"><a href="' + siteUrl + '/today">今日更新</a> $& $\\' $\`</nav>'; },
        homeHtml(siteUrl) { return '<section class="dg-seo-home"><h1>E视界 - 电视剧、电影、动漫、综艺在线观看</h1><a href="' + siteUrl + '/today">今日更新</a><a href="/tv/12345">庆余年(2019)</a> $& $\\'</section>'; },
        onUrls(fn) { listeners++; },
        start() { started++; }
    };
};
`;
// 老版本 lib/seo(没有 homeHtml / onUrls / block):真首页退回 footerHtml,下架接口 503
const STUB_SEO_OLD = STUB_SEO.replace(/\n        homeHtml\(siteUrl\)[^\n]*\n        onUrls\(fn\)[^\n]*/, '');

function mkTmp(seoSrc) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seo-wire-'));
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.rmSync(path.join(tmp, 'lib', 'seo'), { recursive: true, force: true });
    fs.mkdirSync(path.join(tmp, 'lib', 'seo'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'lib', 'seo', 'index.js'), seoSrc);
    for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
    fs.mkdirSync(path.join(tmp, 'public', 'tv'), { recursive: true });
    for (const f of ['index.html', 'robots.txt', 'tv/index.html']) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(tmp, 'public', f));
    return tmp;
}

let srv = null, port = 0, log = '';
async function startServer(tmp, extraEnv) {
    port = 20000 + Math.floor(Math.random() * 20000);
    srv = spawn(process.execPath, ['server.js'], {
        cwd: tmp,
        env: Object.assign({}, process.env, {
            NODE_PATH: [NM, process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter), PORT: String(port), CACHE_TYPE: 'memory',
            SITE_URL: '', ACCESS_PASSWORD: '', ADMIN_TOKEN: '', TMDB_API_KEY: '', REMOTE_DB_URL: '', CORS_PROXY_URL: '', DANMU_API_URL: '',
            LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', TITLE_INDEX_DISABLE: '1', CALENDAR_DISABLE: '1',
            GOOGLE_SITE_VERIFICATION: '', BING_SITE_VERIFICATION: '', BAIDU_SITE_VERIFICATION: '',
        }, extraEnv || {}),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    log = '';
    srv.stdout.on('data', d => { log += d; });
    srv.stderr.on('data', d => { log += d; });
    for (let i = 0; i < 150; i++) {
        await sleep(100);
        try { const r = await get('/robots.txt'); if (r.status === 200) return; } catch (e) { }
    }
    throw new Error('server did not start:\n' + log.slice(-2000));
}
async function stopServer() {
    if (!srv) return;
    const p = new Promise(r => srv.once('exit', r));
    srv.kill(); await p; srv = null;
}
function get(p, headers, method) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path: p, method: method || 'GET', headers: headers || {} }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') });
            });
        });
        r.on('error', reject);
        r.end();
    });
}
const canonOf = t => { const m = /<link rel="canonical" href="([^"]*)">/.exec(t); return m ? m[1] : null; };
const robotsOf = t => { const m = /<meta name="robots" content="([^"]*)">/.exec(t); return m ? m[1] : null; };
const CANON_HOST = { Host: 'ednovas.video', 'X-Forwarded-Proto': 'https' };
const q = s => encodeURIComponent(s);

if (NM) {
    const tmp = mkTmp(STUB_SEO);
    try {
        await startServer(tmp, { GOOGLE_SITE_VERIFICATION: 'g-tok"<1>', BING_SITE_VERIFICATION: 'b-tok', INDEXNOW_KEY: 'seo-wire-key-1234' });

        const rb = await get('/robots.txt', { Host: 'my.site:8443' });
        const rbRules = LF(rb.text).split('\n').map(l => l.replace(/#.*/, '').trim()).filter(Boolean);
        ok(rb.status === 200 && rbRules.includes('Sitemap: http://my.site:8443/sitemap.xml') && !rbRules.some(r => /^(Crawl-delay|Disallow:\s*\/libs)/i.test(r)),'robots.txt:Sitemap 按站点地址、没有 Crawl-delay、/libs/ 放行', rb.text);
        const sm = await get('/sitemap.xml');
        ok(sm.status === 200 && sm.text.includes('stub started=1 db=function tmdb=0 cal=0 ti=1 site=http://127.0.0.1:' + port + ' esc=&lt; log=function listeners=1'), 'sitemap 由 lib/seo 注册,依赖都传进去了、start 过;服务器订阅了 seo.onUrls(IndexNow)', sm.text);
        // 🔔 IndexNow 密钥文件:INDEXNOW_KEY 设了就回它(纯文本);别的 .txt 照常交给静态文件;没设 SITE_URL → 不提交(日志写原因)
        const kf = await get('/seo-wire-key-1234.txt'), kf2 = await get('/seo-wire-key-9999.txt'), kf3 = await get('/robots.txt');
        ok(kf.status === 200 && kf.text === 'seo-wire-key-1234' && /^text\/plain; charset=utf-8/i.test(kf.headers['content-type'] || '') && kf2.status === 404 && kf3.status === 200,
            '/<key>.txt 回密钥本身(text/plain; utf-8),别的 .txt 不受影响', [kf.status, kf.text, kf.headers['content-type'], kf2.status, kf3.status]);
        ok(/\[IndexNow\] 不提交\(没设 SITE_URL\),密钥文件 \/seo-wire-key-1234\.txt/.test(log), '…没设 SITE_URL 不提交,启动日志写明', log.slice(-800));
        const tvPage = await get('/tv/');
        ok(tvPage.status === 200 && !tvPage.text.startsWith('landing'), '/tv/ 还是电视版页面');
        const land = await get('/tv/123');
        ok(land.status === 200 && land.text === 'landing tv 123', '/tv/123 交给 lib/seo 的落地页');

        // 搜索引擎拿的是 SPA(和真人一样),不是卡片页
        for (const n of ['googlebot', 'googleSmart', 'bingbot', 'baidu', 'sogou', 's360', 'bytespider', 'chrome']) {
            const r = await get('/?play=' + q('庆余年'), Object.assign({ 'User-Agent': UA[n] }, CANON_HOST));
            ok(r.status === 200 && r.text.includes('<div id="app" v-cloak>') && !r.text.includes('http-equiv="refresh"') && canonOf(r.text) === 'https://ednovas.video/tv/12345',
                n + ':拿 SPA,canonical 指落地页', [r.status, canonOf(r.text)]);
            ok(robotsOf(r.text) === 'index, follow', n + ':有落地页的 ?play= 不加 noindex(canonical 指过去就够)', robotsOf(r.text));
            ok(/user-agent/i.test(r.headers.vary || '') && /no-cache/.test(r.headers['cache-control'] || '') && !/no-store/.test(r.headers['cache-control'] || ''), n + ':Vary 带 User-Agent、no-cache(无 no-store 解锁 BFCache)', [r.headers.vary, r.headers['cache-control']]);
        }
        for (const n of ['twitter', 'wechat', 'qq', 'telegram']) {
            const r = await get('/?play=' + q('庆余年') + '&s=AbCdEf1234', Object.assign({ 'User-Agent': UA[n] }, CANON_HOST));
            ok(r.status === 200 && r.text.includes('http-equiv="refresh"') && r.text.includes('<meta property="og:title" content="庆余年 - 在线观看">')
                && canonOf(r.text) === 'https://ednovas.video/tv/12345' && r.text.includes('<meta property="og:url" content="https://ednovas.video/?play=' + q('庆余年') + '">')
                && r.text.includes('&amp;_spa=1&amp;s=AbCdEf1234') && !r.text.includes('免费') && /user-agent/i.test(r.headers.vary || ''),
                n + ':卡片页,canonical 指落地页、og:url 仍是播放链接、不写「免费」', [canonOf(r.text), r.text.slice(0, 300)]);
        }
        const sNo = await get('/?play=' + q('没有落地页的剧'), Object.assign({ 'User-Agent': UA.twitter }, CANON_HOST));
        ok(canonOf(sNo.text) === 'https://ednovas.video/?play=' + q('没有落地页的剧') && robotsOf(sNo.text) === 'noindex, follow', '卡片页:没有落地页 → canonical 是 /?play=剧名 + noindex', [canonOf(sNo.text), robotsOf(sNo.text)]);
        const sYes = await get('/?play=' + q('庆余年'), Object.assign({ 'User-Agent': UA.twitter }, CANON_HOST));
        ok(robotsOf(sYes.text) === null, '卡片页:有落地页 → 不加 robots', robotsOf(sYes.text));

        const p1 = await get('/?play=' + q('没有落地页的剧') + '&ep=2&_spa=1&s=AbCdEf1234', Object.assign({ 'User-Agent': UA.chrome }, CANON_HOST));
        ok(canonOf(p1.text) === 'https://ednovas.video/?play=' + q('没有落地页的剧'), '?play= 没落地页 → 规范域名上的 /?play=剧名(不带 ep / _spa / s)', canonOf(p1.text));
        ok(robotsOf(p1.text) === 'noindex, follow' && p1.text.split('<meta name="robots"').length === 2 && /no-cache/.test(p1.headers['cache-control'] || ''), '…再加 noindex, follow(只有一个 robots meta)', robotsOf(p1.text));
        for (const n of ['googlebot', 'bingbot', 'chrome']) {
            const r = await get('/?play=' + q('没有落地页的剧'), Object.assign({ 'User-Agent': UA[n] }, CANON_HOST));
            ok(robotsOf(r.text) === 'noindex, follow' && canonOf(r.text) === canonOf(p1.text), n + ':没落地页的 ?play= 一样 noindex(搜索引擎和真人同一份)');
        }
        const cold = await get('/?play=' + q('冷剧'), Object.assign({ 'User-Agent': UA.googlebot }, CANON_HOST));
        ok(canonOf(cold.text) === 'https://ednovas.video/tv/777' && robotsOf(cold.text) === 'index, follow', '冷缓存(lib/seo 第一次只排队查库):第一次抓就拿到落地页 canonical、不误加 noindex', [canonOf(cold.text), robotsOf(cold.text)]);
        const p2 = await get('/?play=' + q('坏地址'), Object.assign({ 'User-Agent': UA.chrome }, CANON_HOST));
        ok(canonOf(p2.text) === 'https://ednovas.video/?play=' + q('坏地址'), '落地页地址不是 http(s) → 不用', canonOf(p2.text));
        const p3 = await get('/?play=' + q('a"b<c>'), Object.assign({ 'User-Agent': UA.chrome }, CANON_HOST));
        ok(canonOf(p3.text) === 'https://ednovas.video/?play=a%22b%3Cc%3E', '剧名里的引号尖括号编码掉', canonOf(p3.text));
        const homeSec = '<section class="dg-seo-home"><h1>E视界 - 电视剧、电影、动漫、综艺在线观看</h1><a href="https://ednovas.video/today">今日更新</a><a href="/tv/12345">庆余年(2019)</a> $& $\'</section>';
        const foot = '<nav class="dg-seo-foot"><a href="https://ednovas.video/today">今日更新</a> $& $\' $`</nav>';
        for (const qs of ['?list=abc', '?live=1', '?search=' + q('庆余年'), '?tv=0', '?s=AbCdEf1234', '?utm_source=x', '?play=', '?play[x]=1', '']) {
            const r = await get('/' + qs, Object.assign({ 'User-Agent': UA.chrome }, CANON_HOST));
            const isHome = ['?tv=0', '?s=AbCdEf1234', '?utm_source=x', ''].includes(qs);
            ok(r.status === 200 && canonOf(r.text) === 'https://ednovas.video/' && robotsOf(r.text) === 'index, follow', (qs || '无参数') + ' → canonical 首页、照常收录', [r.status, canonOf(r.text), robotsOf(r.text)]);
            ok(isHome ? r.text.includes(homeSec) && !r.text.includes('dg-seo-foot') : r.text.includes(foot) && !r.text.includes('dg-seo-home'),
                (qs || '无参数') + (isHome ? ' 是真首页:页底是首页片单(homeHtml)' : ' 是 SPA 的某个状态:页底是 footerHtml'));
        }
        // /index.html → 301 到 /(参数原样);SW 预缓存 / 脚本取的(Sec-Fetch-Dest: empty)照旧 200
        for (const [p, loc] of [['/index.html', '/'], ['/index.html?play=' + q('庆余年') + '&ep=2', '/?play=' + q('庆余年') + '&ep=2'], ['/index.html?s=AbCdEf1234', '/?s=AbCdEf1234']]) {
            for (const n of ['googlebot', 'chrome']) {
                const r = await get(p, Object.assign({ 'User-Agent': UA[n] }, CANON_HOST));
                ok(r.status === 301 && r.headers.location === loc && /sec-fetch-dest/i.test(r.headers.vary || ''), n + ':' + p + ' → 301 ' + loc, [r.status, r.headers.location, r.headers.vary]);
            }
        }
        const ihDoc = await get('/index.html', Object.assign({ 'User-Agent': UA.chrome, 'Sec-Fetch-Dest': 'document' }, CANON_HOST));
        const ihSw = await get('/index.html', Object.assign({ 'User-Agent': UA.chrome, 'Sec-Fetch-Dest': 'empty' }, CANON_HOST));
        ok(ihDoc.status === 301 && ihSw.status === 200 && canonOf(ihSw.text) === 'https://ednovas.video/' && /sec-fetch-dest/i.test(ihSw.headers.vary || '') && /no-cache/.test(ihSw.headers['cache-control'] || ''),
            '浏览器打开(document)301;SW 预缓存 / 脚本取(empty)照旧 200 页面(断网时 PWA 的 start_url 还能开)', [ihDoc.status, ihSw.status, ihSw.headers.vary]);

        const home = (await get('/', Object.assign({ 'User-Agent': UA.chrome }, CANON_HOST))).text;
        const headPart = home.slice(0, home.indexOf('</head>'));
        ok(headPart.includes('<meta name="google-site-verification" content="g-tok&quot;&lt;1&gt;">') && headPart.includes('<meta name="msvalidate.01" content="b-tok">')
            && !headPart.includes('baidu-site-verification') && !home.includes('<!--DG_SEO_VERIFY-->'), '验证 meta 换进页头(转义)、没设的不出', headPart.slice(-800));
        const appEnd = home.indexOf('<!-- 💬 <dg-comments>');
        ok(home.includes(homeSec) && home.indexOf(homeSec) < appEnd && home.indexOf(homeSec) > home.indexOf('<div id="app" v-cloak>') && !home.includes('<!--DG_SEO_FOOT-->'), '首页片单换进 #app 后面的占位(原样,$& $\' 不被吃)', home.slice(appEnd - 400, appEnd));
        ok((home.match(/<h1[\s>]/g) || []).length === 1 && home.indexOf('<h1>') > home.indexOf('<div id="app" v-cloak>'), '首页只有一个 <h1>(首页片单那个)', (home.match(/<h1[^>]*>[^<]{0,40}/g) || []));
        const lds = ldOf(headPart);
        ok(lds.length === 1 && lds[0] && lds[0]['@graph'][0]['@type'] === 'WebSite' && lds[0]['@graph'][0].url === 'https://ednovas.video/' && lds[0]['@graph'][0].potentialAction.target.urlTemplate === 'https://ednovas.video/?search={search_term_string}'
            && lds[0]['@graph'][1]['@type'] === 'Organization' && headPart.indexOf('application/ld+json') > headPart.indexOf('msvalidate.01'), '页头有 WebSite + Organization 结构化数据(规范域名,在验证 meta 后面)', lds);
        ok(home.includes('<meta property="og:image" content="https://ednovas.video/icon.png">'), 'og:image = /icon.png');

        // 站点地址跟着 Host 换;乱填的不拼进页面
        const other = await get('/', { 'User-Agent': UA.chrome, Host: 'my.site:8443' });
        ok(canonOf(other.text) === 'http://my.site:8443/' && other.text.includes('content="http://my.site:8443/icon.png"') && !other.text.includes('https://ednovas.video/')
            && other.text.includes('<a href="http://my.site:8443/today">'), '没设 SITE_URL:按 Host 换站点地址(页底链接也用它)', canonOf(other.text));
        const otherPlay = await get('/?play=' + q('庆余年'), { 'User-Agent': UA.googlebot, Host: 'my.site:8443' });
        const otherCard = await get('/?play=' + q('庆余年'), { 'User-Agent': UA.wechat, Host: 'my.site:8443' });
        ok(canonOf(otherPlay.text) === 'http://my.site:8443/tv/12345' && canonOf(otherCard.text) === 'http://my.site:8443/tv/12345', '…落地页 canonical 也在这个站点上(SPA 和卡片页)', [canonOf(otherPlay.text), canonOf(otherCard.text)]);
        const evil = await get('/', { 'User-Agent': UA.chrome, Host: 'ednovas.video', 'X-Forwarded-Host': 'bad"<x>' });
        ok(evil.status === 200 && canonOf(evil.text) === 'https://ednovas.video/' && !evil.text.includes('bad"<x>'), '请求头里带引号 / 尖括号的站点地址 → 当默认站点', canonOf(evil.text));

        // 老内核安卓 → 电视版(原样)
        const old = await get('/?play=' + q('庆余年'), { 'User-Agent': UA.oldAndroid });
        ok(old.status === 302 && old.headers.location === '/tv/?play=' + q('庆余年') && /user-agent/i.test(old.headers.vary || ''), '老内核安卓照旧跳电视版', [old.status, old.headers.location]);

        // 预压 br / gzip + ETag
        const H = Object.assign({ 'User-Agent': UA.chrome }, CANON_HOST);
        // 📦 服务器启动后在后台把大段 CSS / JS 抽成 /assets/ 外部文件(lib/spa-assets),抽好之前发的是整段内联的页面:先等它换好,下面比较的才是同一份
        for (let i = 0; i < 150; i++) {
            if ((await get('/', Object.assign({ 'Accept-Encoding': 'identity' }, H))).text.includes(' src="/assets/main.')) break;
            await sleep(100);
        }
        const plain = await get('/', Object.assign({ 'Accept-Encoding': 'identity' }, H));
        ok(plain.text.includes(' src="/assets/main.') && plain.text.includes('<link rel="stylesheet" href="/assets/main.'), '首页的大段 CSS / JS 已抽成 /assets/ 外部文件');
        ok(plain.status === 200 && !plain.headers['content-encoding'] && plain.text.includes('<div id="app" v-cloak>'), '不收压缩 → 原文');
        let br = null;
        for (let i = 0; i < 100 && !br; i++) {
            const r = await get('/', Object.assign({ 'Accept-Encoding': 'gzip, deflate, br' }, H));
            if (r.headers['content-encoding'] === 'br' && /-br"$/.test(r.headers.etag || '')) br = r; else await sleep(100);
        }
        ok(!!br, '第二次请求以后后台压好 br,直接发(ETag 带 -br)');
        if (br) {
            ok(zlib.brotliDecompressSync(br.buf).toString('utf8') === plain.text, 'br 解出来和原文一样');
            ok(/accept-encoding/i.test(br.headers.vary || '') && /user-agent/i.test(br.headers.vary || '') && /no-cache/.test(br.headers['cache-control'] || '') && !/no-store/.test(br.headers['cache-control'] || '') && +br.headers['content-length'] === br.buf.length,
                'br:Vary 两项都有、no-cache、Content-Length 对', [br.headers.vary, br.headers['content-length'], br.buf.length]);
            const nm = await get('/', Object.assign({ 'Accept-Encoding': 'br', 'If-None-Match': br.headers.etag }, H));
            ok(nm.status === 304 && nm.buf.length === 0, 'If-None-Match 对上 → 304', nm.status);
            const gz = await get('/', Object.assign({ 'Accept-Encoding': 'gzip' }, H));
            ok(gz.headers['content-encoding'] === 'gzip' && /-gz"$/.test(gz.headers.etag || '') && zlib.gunzipSync(gz.buf).toString('utf8') === plain.text, '只收 gzip → 预压的 gzip', [gz.headers['content-encoding'], gz.headers.etag]);
            const brq0 = await get('/', Object.assign({ 'Accept-Encoding': 'br;q=0, gzip' }, H));
            ok(brq0.headers['content-encoding'] === 'gzip', 'br;q=0 → 不发 br');
            const playBr = await get('/?play=' + q('庆余年'), Object.assign({ 'Accept-Encoding': 'br' }, H));
            const playTxt = playBr.headers['content-encoding'] === 'br' ? zlib.brotliDecompressSync(playBr.buf).toString('utf8') : playBr.text;
            const appPlain = await get('/?search=x', Object.assign({ 'Accept-Encoding': 'identity' }, H));
            ok(canonOf(playTxt) === 'https://ednovas.video/tv/12345' && playTxt.length === appPlain.text.length + 'tv/12345'.length && playTxt.includes(foot), '?play= 现压(compression),内容 = SPA 状态页(页底 footerHtml)换掉 canonical', [playBr.headers['content-encoding'], canonOf(playTxt)]);
            const head = await get('/', Object.assign({ 'Accept-Encoding': 'br' }, H), 'HEAD');
            ok(head.status === 200 && head.buf.length === 0 && head.headers['content-encoding'] === 'br', 'HEAD 只回头');
        }

        // 改了 index.html 不用重启
        await sleep(20);
        fs.appendFileSync(path.join(tmp, 'public', 'index.html'), '\n<!-- changed-by-seo-wire-test -->\n');
        const after = await get('/', Object.assign({ 'Accept-Encoding': 'identity' }, H));
        ok(after.text.includes('changed-by-seo-wire-test') && after.text.includes(homeSec), '改了 index.html 下一次请求就是新的(不用重启)');
        const afterApp = await get('/?list=abc', Object.assign({ 'Accept-Encoding': 'identity' }, H));
        ok(afterApp.text.includes('changed-by-seo-wire-test') && afterApp.text.includes(foot), '…SPA 状态页那一份也是新的');
        const afterBr = await get('/', Object.assign({ 'Accept-Encoding': 'br' }, H));
        ok(!(afterBr.headers['content-encoding'] === 'br' && /-br"$/.test(afterBr.headers.etag || '') && afterBr.headers.etag === br?.headers.etag), '旧的预压版本作废');
    } catch (e) {
        ok(false, '端到端出错:' + e.message, log.slice(-1500));
    } finally {
        await stopServer();
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    // lib/seo 加载失败:首页照常、只告警
    const tmp2 = mkTmp("throw new Error('boom from test');\n");
    try {
        await startServer(tmp2);
        const r = await get('/', { 'User-Agent': UA.googlebot, 'Accept-Encoding': 'identity' });
        ok(r.status === 200 && r.text.includes('<div id="app" v-cloak>') && r.text.includes('<!--DG_SEO_FOOT-->'), 'lib/seo 加载失败:首页照常(占位注释留着)');
        ok(ldOf(r.text).length === 1 && ldOf(r.text)[0]['@graph'][0].name === 'E视界', '…WebSite 结构化数据照样有(不靠 lib/seo)');
        const r2 = await get('/?play=' + q('庆余年'), { 'User-Agent': UA.chrome, Host: 'ednovas.video', 'X-Forwarded-Proto': 'https' });
        ok(canonOf(r2.text) === 'https://ednovas.video/?play=' + q('庆余年') && robotsOf(r2.text) === 'noindex, follow', '…?play= 的 canonical 退回 /?play=剧名 + noindex', [canonOf(r2.text), robotsOf(r2.text)]);
        const sm = await get('/sitemap.xml');
        ok(sm.status === 404, '…sitemap 没有(404)', sm.status);
        ok(/\[SEO\] 模块加载失败/.test(log) && /boom from test/.test(log), '…日志里有告警', log.slice(-600));
    } catch (e) {
        ok(false, 'lib/seo 失败场景出错:' + e.message, log.slice(-1500));
    } finally {
        await stopServer();
        fs.rmSync(tmp2, { recursive: true, force: true });
    }

    // 老版本 lib/seo(没有 homeHtml / onUrls):真首页退回 footerHtml,别的照常
    const tmp3 = mkTmp(STUB_SEO_OLD);
    try {
        await startServer(tmp3);
        ok(!STUB_SEO_OLD.includes('homeHtml(') && !STUB_SEO_OLD.includes('onUrls('), '(测试自查)老版本假模块确实没有 homeHtml / onUrls');
        const r = await get('/', Object.assign({ 'User-Agent': UA.chrome, 'Accept-Encoding': 'identity' }, CANON_HOST));
        ok(r.status === 200 && r.text.includes('<nav class="dg-seo-foot"><a href="https://ednovas.video/today">今日更新</a>') && !r.text.includes('dg-seo-home') && !r.text.includes('<!--DG_SEO_FOOT-->'), '老版本 lib/seo:真首页页底退回 footerHtml');
        const sm = await get('/sitemap.xml');
        ok(sm.status === 200 && sm.text.includes('listeners=0') && !/IndexNow\] 模块加载失败/.test(log), '…没有 onUrls 也不报错(IndexNow 照样加载)', sm.text);
        const p = await get('/?play=' + q('庆余年'), Object.assign({ 'User-Agent': UA.googlebot }, CANON_HOST));
        ok(canonOf(p.text) === 'https://ednovas.video/tv/12345' && robotsOf(p.text) === 'index, follow', '…?play= canonical 照旧');
    } catch (e) {
        ok(false, '老版本 lib/seo 场景出错:' + e.message, log.slice(-1500));
    } finally {
        await stopServer();
        fs.rmSync(tmp3, { recursive: true, force: true });
    }
}

console.log('⑤ index.html 页头');
{
    const head = HTML.slice(0, HTML.indexOf('</head>'));
    const title = (/<title>([^<]*)<\/title>/.exec(head) || [])[1] || '';
    const metas = [...head.matchAll(/<meta (?:name|property)="(description|keywords|og:title|og:description|twitter:title|twitter:description)" content="([^"]*)">/g)].map(m => [m[1], m[2]]);
    ok(title === 'E视界 - 电视剧、电影、动漫、综艺在线观看 | 高清影视聚合', '标题', title);
    ok(metas.length === 6 && metas.every(([, v]) => !/免费|无广告|零广告/.test(v)) && !/免费|无广告/.test(title), '标题 / 简介 / 关键词 / og / twitter 都没有「免费」「无广告」', metas);
    const desc = (/<meta name="description" content="([^"]*)">/.exec(head) || [])[1] || '';
    ok(desc.startsWith('E视界聚合全网影视资源，在线观看电视剧、电影、动漫和综艺') && [...desc].length >= 100 && [...desc].length <= 155, 'meta description:100~155 字(必应嫌原来 42 字太短)', [[...desc].length, desc]);
    ok(/<meta property="og:image" content="https:\/\/ednovas\.video\/icon\.png">/.test(head) && /<meta name="twitter:image" content="https:\/\/ednovas\.video\/icon\.png">/.test(head) && !head.includes('icons/icon-512.png'), 'og:image / twitter:image = /icon.png(原来的 /icons/icon-512.png 是 404)');
    ok(fs.existsSync(path.join(ROOT, 'public/icon.png')), 'public/icon.png 存在');
    ok(head.split('<!--DG_SEO_VERIFY-->').length === 2 && HTML.split('<!--DG_SEO_VERIFY-->').length === 2, '验证占位在页头,只有一处');
    ok(HTML.split('<!--DG_SEO_FOOT-->').length === 2, '页底占位只有一处');
    const appStart = HTML.indexOf('<div id="app" v-cloak>'), mark = HTML.indexOf('<!--DG_SEO_FOOT-->');
    // #app 的结束位置:从开头数 div 开合
    let depth = 0, appEnd = -1;
    const re = /<div(?=[\s>])|<\/div>/g;
    re.lastIndex = appStart;
    for (let m; (m = re.exec(HTML));) { depth += m[0] === '</div>' ? -1 : 1; if (depth === 0) { appEnd = m.index; break; } }
    ok(appEnd > appStart && mark > appEnd && !HTML.slice(appEnd, mark).includes('<script') && !HTML.slice(appEnd, mark).includes('<div'), '页底占位紧跟在 #app 结束之后(Vue 挂载不碰它)', [appStart, appEnd, mark]);
    const canon = [...head.matchAll(/<link rel="canonical" href="([^"]*)">/g)].map(m => m[1]);
    ok(canon.length === 1 && canon[0] === 'https://ednovas.video/' && HTML.indexOf('<link rel="canonical" href="') === head.indexOf('<link rel="canonical" href="'), '只有一个 canonical,在页头(服务器换的就是它)');
    ok(HTML.split('<meta name="robots" content="index, follow">').length === 2 && HTML.indexOf('<meta name="robots" content="index, follow">') < HTML.indexOf('<link rel="canonical"') && !/<meta name="robots"(?! content="index, follow">)/.test(HTML),
        'robots meta 只有一个、在 canonical 前面(?play= 没落地页时服务器把它换成 noindex)');
    ok(!/application\/ld\+json/.test(HTML), '模板里不写 JSON-LD(服务器按站点地址注入;写死在模板里 page-syntax-test 会当脚本解析)');
    // 模板里不放 <h1>:SPA 的标题是 Vue 模板,原始 HTML 里会是「{{ item.title }}」这种字;页面的 H1 由服务器注入的首页片单给
    ok(!/<h1[\s>]/i.test(HTML), 'index.html 模板里没有 <h1>', (HTML.match(/<h1[^>]*>[^\n]{0,60}/g) || []));
    ok(/<div class="hero-title" v-text="item\.title"><\/div>/.test(HTML) && /<div class="video-title" role="heading" aria-level="1" v-text="currentGroup\.name"><\/div>/.test(HTML)
        && /<div class="mag-logo" @click="goHome">[^\n]*影像周刊<\/span><\/div>/.test(HTML), '轮播标题 / 播放页标题 / 杂志刊头:同 class 的 div(播放页标题保留 heading 语义),原始 HTML 里没有 {{ }} 标题');
    ok(!/(?:^|[^:\w-])alt="[^"]*(?:\|\||&&|\b[a-z_]\w*\.[a-z_]\w*)[^"]*"/i.test(HTML), 'alt 没有写成字面字符串的表达式(要用 :alt 绑定)', (HTML.match(/[^:]alt="[^"]*\.[^"]*"/g) || []).slice(0, 5));
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
