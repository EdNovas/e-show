/**
 * MEI.NU 静态介绍与防失联导航落地页 — Cloudflare Worker (零依赖单文件 · SEO + GEO 完整版)
 *
 * 视觉风格：暗黑影院杂志编辑风（非对称首屏 + 实景播放器缩略预览 + 编号分区目录 + 黑白高反差权益对照）
 * SEO + GEO 能力：
 *   - 12 个干净可收录页面：/（主导航）、/guide（防失联与使用指南）、/c/<slug>（10 大成人分区专题页）
 *   - 完整关联 @graph JSON-LD（Organization + WebSite + WebApplication + ItemList + FAQPage + BreadcrumbList）
 *   - GEO AI 搜索引擎协议：/llms.txt 与 /llms-full.txt + <link rel="alternate" type="text/markdown"> + Link 响应头
 *   - Bing / Yandex IndexNow 秒收验证（配置 INDEXNOW_KEY 自动托管 /<KEY>.txt）
 *   - 明确放行 Googlebot / Bingbot / Yandex / OAI-SearchBot / PerplexityBot / ClaudeBot / Applebot
 *   - 规范化 301 重定向（/index.html 与尾斜杠去重）、RTA 18+ 标签、1200×630 品牌 OG 图、零片库/番号/流地址泄露
 *
 * 路由：
 *   GET /                 -> 主介绍与防失联导航页
 *   GET /c/<slug>         -> 10 大成人分区专题页（cn/jp/west/anime/softcore/lesbian/trans/short/commentary/tg-4k）
 *   GET /guide            -> 防失联收藏、多端访问、免费试看与会员说明指南页
 *   GET /llms.txt         -> GEO 精简结构化站点说明书（供 Perplexity / ChatGPT / Claude / Gemini 等 AI 检索引用）
 *   GET /llms-full.txt    -> GEO 完整版站点说明书（含全部分区、权益规格与常见问题）
 *   GET /robots.txt       -> 搜索引擎 + AI 搜索爬虫规则与 Sitemap 声明
 *   GET /sitemap.xml      -> 自动列出全部 12 个专题/导航 URL 的标准 XML 站点地图
 *   GET /favicon.svg      -> MEI.NU 线条 M 图标
 *   GET /og.svg           -> 1200×630 品牌 OpenGraph 分享卡片图
 *   GET /<INDEXNOW_KEY>.txt -> Bing / Yandex IndexNow 密钥验证文件（配置 INDEXNOW_KEY 时启用）
 *   其余路径               -> 404（X-Robots-Tag: noindex, nofollow，防软 404 污染收录）
 *
 * 可选环境变量（均有默认值）：
 *   SITE_URL                 主站地址，默认 https://mei.nu
 *   BACKUP_URLS              备用地址（逗号分隔，可选）
 *   BRAND_NAME               站点品牌名，默认 MEI.NU
 *   BUY_URL                  VPN 注册/购买地址，默认 https://domain.ednovas.me/#/register
 *   PROMO_CODE               优惠码，默认 mei.nu（设为 off 隐藏）
 *   PROMO_OFF                折扣文案，默认 8 折
 *   PROMO_PRICE              价格文案，默认 折后 ¥8/月起
 *   DAILY_MIN                每日免费试看分钟数，默认 30
 *   INVITE_MIN               邀请好友额外赠送分钟数/天，默认 30（0 关闭）
 *   SIGNUP_DAYS              免费注册赠送全站会员天数，默认 7（0 关闭）
 *   FEED_MAX                 每日刷短片免费条数，默认 5
 *   TG_CHANNEL               防失联通知频道（可选，如 https://t.me/your_channel）
 *   OG_IMAGE_URL             自定义 PNG/JPG 分享大图 URL（可选，不填则用内置 /og.svg）
 *   INDEXNOW_KEY             Bing & Yandex IndexNow 密钥（8-128 位字母数字横线，可选）
 *   GOOGLE_SITE_VERIFICATION Google Search Console 验证码（可选）
 *   BING_SITE_VERIFICATION   Bing Webmaster Tools 验证码（可选）
 *   YANDEX_SITE_VERIFICATION Yandex Webmaster 验证码（可选）
 */

const DEFAULTS = Object.freeze({
    SITE_URL: 'https://mei.nu',
    BACKUP_URLS: '',
    BRAND_NAME: 'MEI.NU',
    BUY_URL: 'https://domain.ednovas.me/#/register',
    PROMO_CODE: 'mei.nu',
    PROMO_OFF: '8 折',
    PROMO_PRICE: '折后 ¥8/月起',
    DAILY_MIN: '30',
    INVITE_MIN: '30',
    SIGNUP_DAYS: '7',
    FEED_MAX: '5',
    TG_CHANNEL: '',
    OG_IMAGE_URL: '',
    INDEXNOW_KEY: '',
    GOOGLE_SITE_VERIFICATION: '',
    BING_SITE_VERIFICATION: '',
    YANDEX_SITE_VERIFICATION: '',
});

const CATEGORY_DEFS = Object.freeze([
    {
        slug: 'cn', no: '01', name: '国产成人', shortSub: '自拍 · 传媒 · 探花 · 网红主播', hash: '#/c/cn',
        kw: '国产成人,国产自拍,国产传媒,探花视频,网红福利姬,主播录像,中文成人在线',
        desc: '聚合国产自拍、国产传媒、探花、网红福利姬与主播录像五大细分板块，支持按标签、时长、线路数与更新时间组合筛选，多源自动测速择优播放。',
        highlights: ['国产自拍、国产传媒、探花、网红、主播细分筛选', '自动聚合同一作品的多站线路，断流一键切换', '支持封面悬停预览与高能进度热度条'],
    },
    {
        slug: 'jp', no: '02', name: '日本 AV', shortSub: '有码 · 无码 · 中文字幕 · 番号女优', hash: '#/c/jp',
        kw: '日本AV,日本有码,日本无码,中文字幕AV,番号搜索,女优索引,无码流出',
        desc: '覆盖日本有码、日本无码与中文字幕 AV 作品，支持直接输入番号检索、按女优与厂牌浏览，以及中字/无码流出版本快捷切换。',
        highlights: ['番号直搜与智能联想，自动匹配同一作品多站片源', '独立女优索引与片商厂牌筛选，支持中字/无码版本切换', '自动记录发行日期、时长与多源分辨率'],
    },
    {
        slug: 'west', no: '03', name: '欧美成人', shortSub: '大厂高清 · 无码直连', hash: '#/c/west',
        kw: '欧美成人,欧美AV,欧美高清,欧美无码,欧美4K成人',
        desc: '收录主流欧美成人大厂与高清无码长片资源，多路海外高速线路并发测速，会员可解锁 4K 原画与去插播广告加速通道。',
        highlights: ['多源高清长片聚合，支持按时长与上架时间排序', '自动测速优先分配本机低延迟直连线路', '会员支持 4K 高码率线路与去广告代理'],
    },
    {
        slug: 'anime', no: '04', name: '动漫里番', shortSub: '2D / 3D 同人 · 无修中字', hash: '#/c/anime',
        kw: '动漫里番,成人动漫,3D同人,无修里番,中字里番,H漫在线',
        desc: '集中收录 2D 里番、3D 同人动画与无修中文字幕成人动漫，支持按更新日期、时长与标签快速查找。',
        highlights: ['2D 里番与 3D 同人动画集中归类', '支持中文字幕与无修版本标签筛选', '全端浏览器即开即看，免装播放器'],
    },
    {
        slug: 'softcore', no: '05', name: '三级伦理', shortSub: '港台日韩经典修复', hash: '#/c/softcore',
        kw: '三级片,伦理片,港台三级,日韩伦理,经典情色电影',
        desc: '整理港台、日本、韩国经典三级与高清修复伦理剧情电影，多源在线直连，支持跨设备观看进度记忆。',
        highlights: ['港台、日韩经典三级与伦理剧情片归档', '支持片名联想搜索与多线路备选', '会员支持云端进度同步与收藏夹'],
    },
    {
        slug: 'lesbian', no: '06', name: '女同专区', shortSub: '独立百合 · 精准区分不混杂', hash: '#/c/lesbian',
        kw: '女同成人,百合AV,女同视频,Lesbian成人',
        desc: '独立设立的女同百合成人专区，严格区分题材边界不与其他分类混杂，覆盖国产、日韩与欧美高质量女同作品。',
        highlights: ['独立女同分类，严格与跨性别等品类区分不混杂', '覆盖亚洲与欧美多地区女同片源', '支持按中文字幕、时长与标签二次过滤'],
    },
    {
        slug: 'trans', no: '07', name: '伪娘 · TS', shortSub: '跨性别专属 · TG 同步更新', hash: '#/c/trans',
        kw: '伪娘视频,TS成人,跨性别成人,人妖AV,伪娘TG频道',
        desc: '专为伪娘与跨性别 TS 题材设立的独立分区，结合多资源站与 Telegram 精选频道持续同步更新。',
        highlights: ['独立伪娘 / TS 专区，分类精准纯净', '整合精选 TG 频道直传资源与常规资源站', '支持按时长、标签与最新上架浏览'],
    },
    {
        slug: 'short', no: '08', name: '成人短视频', shortSub: '手机竖屏上下滑刷看', hash: '#/c/short',
        kw: '成人短视频,竖屏成人短片,手机刷短片,18+短视频',
        desc: '专为移动端打造的竖屏成人短视频沉浸流，支持单手上下滑动切换与「只看竖屏」模式；免注册每日可免费刷看体验，会员无限畅刷。',
        highlights: ['类抖音单手上下滑竖屏播放体验', '智能识别画面方向，支持「只看竖屏」过滤', '免费访客每日可试看，会员无限刷看与倍速'],
    },
    {
        slug: 'commentary', no: '09', name: '解说与 AI 短剧', shortSub: 'AV 剧情解说 · AI 短剧', hash: '#/c/commentary',
        kw: 'AV解说,成人剧情解说,AI成人短剧,热门AV推荐',
        desc: '收录热门作品精华剧情解说、快速导览与 AI 生成成人短剧，方便先看解说再直达原片正片。',
        highlights: ['热门 AV 剧情解说与精选片段导览', '同番号关联正片直达，一键跳转看完整版', '独立 AI 短剧板块持续更新'],
    },
    {
        slug: 'tg-4k', no: '10', name: 'TG 独家 & 4K/VR', shortSub: 'Telegram 频道直传 · 会员原画', hash: '#/c/all', vip: true,
        kw: 'Telegram成人频道,TG成人资源,4K成人视频,VR成人视频,去广告高清AV',
        desc: '持续同步多个精选 Telegram 公开成人频道直传长片，并提供 4K 超清、VR 沉浸视角与全站智能去广告高速线路，会员专享且支持申请抓取新 TG 频道。',
        highlights: ['实时同步精选 Telegram 公开频道直传片源', '会员可在反馈中心提交想抓取的新公开 TG 频道', '解锁 4K / VR 原画、全高速线路与全站智能去广告'],
    },
]);

function escHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escXml(s) { return escHtml(s); }

function safeHttpUrl(raw, fallback) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s || /^off$/i.test(s)) return '';
    if (/^https?:\/\/[^\s"'<>]+$/i.test(s)) return s.replace(/\/+$/, '');
    return fallback || '';
}

function clampInt(raw, def, min, max) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.floor(n)));
}

function readConfig(env) {
    const e = env || {};
    const get = (k) => (e[k] != null && String(e[k]).trim() !== '' ? String(e[k]).trim() : DEFAULTS[k]);
    const brand = get('BRAND_NAME').replace(/[\u0000-\u001f<>]/g, '').slice(0, 40) || DEFAULTS.BRAND_NAME;
    const siteUrl = safeHttpUrl(get('SITE_URL'), DEFAULTS.SITE_URL) || DEFAULTS.SITE_URL;
    const buyUrl = /^off$/i.test(String(e.BUY_URL || '').trim()) ? '' : safeHttpUrl(get('BUY_URL'), DEFAULTS.BUY_URL);
    const promoRaw = String(e.PROMO_CODE != null ? e.PROMO_CODE : DEFAULTS.PROMO_CODE).trim();
    const promoCode = (!promoRaw || /^off$/i.test(promoRaw)) ? '' : promoRaw.slice(0, 32);
    const promoOff = get('PROMO_OFF').slice(0, 20);
    const promoPrice = get('PROMO_PRICE').slice(0, 32);
    const dailyMin = clampInt(get('DAILY_MIN'), 30, 0, 480);
    const inviteMin = clampInt(get('INVITE_MIN'), 30, 0, 360);
    const signupDays = clampInt(get('SIGNUP_DAYS'), 7, 0, 30);
    const feedMax = clampInt(get('FEED_MAX'), 5, 0, 200);
    const backupUrls = String(get('BACKUP_URLS') || '')
        .split(/[,;\s]+/)
        .map((u) => safeHttpUrl(u, ''))
        .filter((u) => u && u !== siteUrl)
        .slice(0, 6);
    const tgChannel = safeHttpUrl(get('TG_CHANNEL'), '');
    const ogImageUrl = safeHttpUrl(get('OG_IMAGE_URL'), '');
    const rawInKey = get('INDEXNOW_KEY');
    const indexNowKey = /^[A-Za-z0-9-]{8,128}$/.test(rawInKey) ? rawInKey : '';
    const googleVer = get('GOOGLE_SITE_VERIFICATION').replace(/[^\w.-]/g, '').slice(0, 128);
    const bingVer = get('BING_SITE_VERIFICATION').replace(/[^\w.-]/g, '').slice(0, 128);
    const yandexVer = get('YANDEX_SITE_VERIFICATION').replace(/[^\w.-]/g, '').slice(0, 128);
    return {
        brand, siteUrl, backupUrls, buyUrl, promoCode, promoOff, promoPrice,
        dailyMin, inviteMin, signupDays, feedMax, tgChannel, ogImageUrl, indexNowKey, googleVer, bingVer, yandexVer,
    };
}

function brandWordmarkSvg(brand) {
    const mPath = '<path d="M22 94 L22 72 C22 65 10 67 10 55 C10 44 22 39 22 29 L22 20 C22 10 28 6 33 13 L50 56 L67 13 C72 6 78 10 78 20 L78 29 C78 39 90 44 90 55 C90 67 78 65 78 72 L78 94" stroke="#e50914" stroke-width="8" fill="none" stroke-linecap="round" stroke-linejoin="round"/>';
    if (brand.toUpperCase() === 'MEI.NU') {
        return '<svg class="wm" viewBox="5 4 300 96" aria-hidden="true" focusable="false">' +
            mPath +
            '<g stroke="currentColor" stroke-width="8" fill="none" stroke-linecap="round" stroke-linejoin="round">' +
            '<path transform="translate(106 0)" d="M6 68 H48 C48 51 38 40 26 40 C13 40 4 52 4 67 C4 83 14 94 27 94 C36 94 43 90 47 83"/>' +
            '<path transform="translate(163 0)" d="M4 42 V94 M4 20 h0"/>' +
            '<path transform="translate(200 0)" d="M4 40 V94 M4 64 C4 49 13 40 23 40 C34 40 42 49 42 62 V94"/>' +
            '<path transform="translate(258 0)" d="M4 40 V70 C4 85 13 94 23 94 C34 94 42 85 42 72 M42 40 V94"/>' +
            '</g>' +
            '<path d="M186 94 h0" stroke="#e50914" stroke-width="11.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    return '<span class="wm-text">' + escHtml(brand) + '</span>';
}

export function renderFaviconSvg() {
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
        '<rect width="100" height="100" rx="20" fill="#0a0a0a"/>' +
        '<path d="M22 86 L22 68 C22 62 12 64 12 53 C12 43 22 39 22 30 L22 22 C22 13 28 10 33 16 L50 54 L67 16 C72 10 78 13 78 22 L78 30 C78 39 88 43 88 53 C88 64 78 62 78 68 L78 86" stroke="#e50914" stroke-width="9" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' +
        '</svg>';
}

export function renderOgSvg(env) {
    const cfg = readConfig(env);
    const siteHost = cfg.siteUrl.replace(/^https?:\/\//i, '');
    const trialLine = cfg.dailyMin > 0 ? '每日免费试看 ' + cfg.dailyMin + ' 分钟 · 免注册即播' : '全端免下载即点即看';
    return '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">' +
        '<defs><radialGradient id="g" cx="78%" cy="22%" r="60%"><stop offset="0%" stop-color="#e50914" stop-opacity="0.28"/><stop offset="100%" stop-color="#0a0a0a" stop-opacity="0"/></radialGradient></defs>' +
        '<rect width="1200" height="630" fill="#0a0a0a"/>' +
        '<rect width="1200" height="630" fill="url(#g)"/>' +
        '<rect x="52" y="52" width="1096" height="526" rx="12" fill="none" stroke="#f2efe9" stroke-opacity="0.14"/>' +
        '<text x="96" y="138" fill="#e50914" font-family="ui-monospace,Consolas,monospace" font-size="22" font-weight="700" letter-spacing="4">18+ · ' + escXml(siteHost.toUpperCase()) + ' · OFFICIAL GUIDE</text>' +
        '<text x="96" y="255" fill="#f2efe9" font-family="-apple-system,PingFang SC,Microsoft YaHei,sans-serif" font-size="74" font-weight="800">' + escXml(cfg.brand) + ' 高清成人视频聚合</text>' +
        '<text x="96" y="330" fill="#a8a49c" font-family="-apple-system,PingFang SC,Microsoft YaHei,sans-serif" font-size="34">' + escXml(trialLine) + '</text>' +
        '<text x="96" y="418" fill="#94918a" font-family="-apple-system,PingFang SC,Microsoft YaHei,sans-serif" font-size="26">国产自拍传媒 · 日本无码中字 AV · 欧美 · 动漫里番 · 女同 · 伪娘 TS · 4K/VR · TG 独家</text>' +
        '<rect x="96" y="476" width="290" height="58" rx="6" fill="#e50914"/>' +
        '<text x="241" y="514" text-anchor="middle" fill="#ffffff" font-family="-apple-system,PingFang SC,Microsoft YaHei,sans-serif" font-size="24" font-weight="700">进入 ' + escXml(siteHost) + ' →</text>' +
        '</svg>';
}

export function renderRobots(origin) {
    const base = String(origin || '').replace(/\/+$/, '');
    return [
        '# Standard search engines & AI answer engines (GEO) allowed on static navigation pages',
        'User-agent: *',
        'Allow: /',
        '',
        'User-agent: Googlebot',
        'Allow: /',
        '',
        'User-agent: Bingbot',
        'Allow: /',
        '',
        'User-agent: Yandex',
        'Allow: /',
        '',
        'User-agent: OAI-SearchBot',
        'Allow: /',
        '',
        'User-agent: ChatGPT-User',
        'Allow: /',
        '',
        'User-agent: PerplexityBot',
        'Allow: /',
        '',
        'User-agent: ClaudeBot',
        'Allow: /',
        '',
        'User-agent: Applebot',
        'Allow: /',
        '',
        'Sitemap: ' + base + '/sitemap.xml',
        '',
    ].join('\n');
}

export function renderSitemap(origin, lastmod) {
    const base = String(origin || '').replace(/\/+$/, '');
    const d = lastmod || new Date().toISOString().slice(0, 10);
    const urls = [
        { loc: base + '/', freq: 'weekly', prio: '1.0' },
        { loc: base + '/guide', freq: 'monthly', prio: '0.8' },
    ].concat(CATEGORY_DEFS.map((c) => ({ loc: base + '/c/' + c.slug, freq: 'weekly', prio: '0.8' })));
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        urls.map((u) =>
            '  <url>\n' +
            '    <loc>' + escXml(u.loc) + '</loc>\n' +
            '    <lastmod>' + escXml(d) + '</lastmod>\n' +
            '    <changefreq>' + u.freq + '</changefreq>\n' +
            '    <priority>' + u.prio + '</priority>\n' +
            '  </url>'
        ).join('\n') + '\n</urlset>\n';
}

// GEO: llms.txt & llms-full.txt（面向 Perplexity / ChatGPT Search / Claude / Gemini / Yandex Neuro 的高密度事实说明）
export function renderLlmsTxt(env, origin, full) {
    const cfg = readConfig(env);
    const base = String(origin || cfg.siteUrl).replace(/\/+$/, '');
    const siteHost = cfg.siteUrl.replace(/^https?:\/\//i, '');
    const lines = [
        '# ' + cfg.brand + ' (' + siteHost + ')',
        '',
        '> ' + cfg.brand + ' 是一个面向年满 18 周岁成年人的多源高清成人视频聚合与浏览器直连播放平台（免下载 App，支持手机竖屏、折叠屏、iPad、桌面浏览器与电视大屏）。主站地址：' + cfg.siteUrl,
        '',
        '## 核心事实（Quick Facts）',
        '- 官方网站：' + cfg.siteUrl,
        '- 永久导航页：' + base + '/',
        '- 访问门槛：仅限年满 18 周岁（18+）成年人；免注册即可开始免费试看',
        '- 免费试看额度：每日 ' + cfg.dailyMin + ' 分钟总观看时长，含手机竖屏成人短片每日 ' + cfg.feedMax + ' 条（每日零点自动重置）' + (cfg.inviteMin > 0 ? '；邀请新朋友看满 5 分钟，双方接下来 7 天每天各再加 +' + cfg.inviteMin + ' 分钟（最多叠加 3 份）' : ''),
        ...(cfg.signupDays > 0 ? ['- 注册福利：免费注册合作账号即送 ' + cfg.signupDays + ' 天全站会员体验（无需先购套餐）'] : []),
        '- 免费开放能力：全站 10 大成人分类浏览、番号与女优检索、高能进度热度条、封面悬停预览、链接分享、本地观看记录',
        '- 全站会员获取方式：开通合作 VPN 后使用同一账号登录即免费附赠全站会员' + (cfg.buyUrl ? '（' + cfg.buyUrl + '）' : '') + (cfg.promoCode ? '，结账使用优惠码 `' + cfg.promoCode + '` 享 ' + cfg.promoOff + '（' + cfg.promoPrice + '）' : ''),
        '- 会员专属权益：不限时畅看、竖屏成人短片无限刷、Telegram 独家成人频道（并可提交想抓取的新公开频道）、4K/VR 原画与全部高速线路、全站智能去插播广告、自定义倍速、一键投屏、画中画、离线缓存、截帧分享卡、云端跨设备同步历史与收藏夹',
        '',
        '## 全站十大成人分类（Categories）',
    ];
    for (const c of CATEGORY_DEFS) {
        lines.push('- [' + c.name + '](' + base + '/c/' + c.slug + '): ' + c.shortSub + '（直达主站：' + cfg.siteUrl + '/' + c.hash + '）');
    }
    lines.push('', '## 指南与页面（Pages）');
    lines.push('- [防失联访问与使用指南](' + base + '/guide): 书签收藏、添加到主屏幕、换线测速、免费试看与会员开通说明');
    lines.push('- [完整版站点说明书](' + base + '/llms-full.txt): 包含各分区详细介绍、免费与会员完整对照及常见问题');
    if (cfg.backupUrls.length) lines.push('- 备用入口：' + cfg.backupUrls.join(' , '));
    if (cfg.tgChannel) lines.push('- 官方防失联通知频道：' + cfg.tgChannel);

    if (full) {
        lines.push('', '## 各分区详细介绍');
        for (const c of CATEGORY_DEFS) {
            lines.push('### ' + c.no + '. ' + c.name + '（' + base + '/c/' + c.slug + '）');
            lines.push(c.desc);
            for (const h of c.highlights) lines.push('- ' + h);
            lines.push('');
        }
        lines.push('## 免费访客 vs 全站会员对照');
        lines.push('| 项目 | 免费访客（免注册） | 全站会员（买 VPN 即送） |');
        lines.push('| --- | --- | --- |');
        lines.push('| 每日观看时长 | ' + cfg.dailyMin + ' 分钟/天' + (cfg.inviteMin > 0 ? '（邀请好友可再 +' + cfg.inviteMin + ' 分钟/天）' : '') + ' | 不限时畅看' + (cfg.signupDays > 0 ? '（注册即送 ' + cfg.signupDays + ' 天）' : '') + ' |');
        lines.push('| 竖屏成人短片 | ' + cfg.feedMax + ' 条/天 | 无限刷看 |');
        lines.push('| TG 独家成人频道 | 仅会员 | 全部解锁 + 可申请新抓取频道 |');
        lines.push('| 4K / VR & 高速线路 | 标准清晰度线路 | 4K/VR 原画与全部多源高速线 |');
        lines.push('| 智能去插播广告 | 仅会员 | 全站自动过滤片头与插播 |');
        lines.push('| 倍速 / 投屏 / 画中画 / 离线 | 仅会员（1.0x 标速） | 全功能解锁 |');
        lines.push('| 观看记录与收藏 | 仅本地保存 | 云端多设备实时同步 + 收藏夹 |');
        lines.push('| 热度条 / 封面预览 / 分享 | 免费开放 | 免费开放 |');
        lines.push('', '## 常见问题（FAQ）');
        lines.push('**Q: ' + cfg.brand + ' 需要下载 App 或注册账号吗？**');
        lines.push('A: 不需要。打开浏览器访问 ' + cfg.siteUrl + ' 并确认年满 18 周岁即可免费试看，每日 ' + cfg.dailyMin + ' 分钟。');
        lines.push('', '**Q: 如何解锁 TG 频道、4K/VR、去广告和无限时长？**');
        lines.push('A: 开通合作 VPN 即自动附赠 ' + cfg.brand + ' 全站会员，使用同一账号登录即可。' + (cfg.promoCode ? '优惠码 `' + cfg.promoCode + '` 可享 ' + cfg.promoOff + '（' + cfg.promoPrice + '）。' : ''));
        lines.push('', '**Q: 本导航站是否托管视频文件？**');
        lines.push('A: 不托管。本导航页仅提供纯静态介绍、分区说明与防失联入口，不存储亦不分发任何视频流。');
    }
    return lines.join('\n') + '\n';
}

const SHARED_CSS = `
        :root {
            --ink: #0a0a0a;
            --ink-2: #111113;
            --paper: #f2efe9;
            --paper-sub: #54524e;
            --paper-line: rgba(17, 17, 19, .12);
            --text: #f2efe9;
            --sub: #94918a;
            --muted: #62605b;
            --line: rgba(242, 239, 233, .10);
            --line-2: rgba(242, 239, 233, .22);
            --red: #e50914;
            --red-h: #f51b26;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        html { scroll-behavior: smooth; }
        body {
            background: var(--ink);
            color: var(--text);
            font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
            line-height: 1.55;
            min-height: 100vh;
            -webkit-font-smoothing: antialiased;
        }
        a { color: inherit; text-decoration: none; }
        .wrap { max-width: 1120px; margin: 0 auto; padding: 0 28px; }
        .hdr {
            position: sticky; top: 0; z-index: 20;
            background: rgba(10, 10, 10, .86);
            backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
            border-bottom: 1px solid var(--line);
        }
        .hdr-in { display: flex; align-items: center; justify-content: space-between; height: 64px; gap: 16px; }
        .brand { display: inline-flex; align-items: center; gap: 10px; color: var(--text); }
        .wm { height: 24px; width: auto; display: block; }
        .wm-text { font-size: 19px; font-weight: 800; letter-spacing: .04em; }
        .age {
            font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
            font-size: 11px; font-weight: 700; color: var(--sub);
            padding-left: 10px; border-left: 1px solid var(--line-2);
        }
        .nav { display: flex; align-items: center; gap: 24px; }
        .nlink { font-size: 13px; color: var(--sub); transition: color .15s; }
        .nlink:hover { color: var(--text); }
        .ngo {
            font-size: 13px; font-weight: 600; color: #fff;
            padding: 8px 16px; border-radius: 4px; background: var(--red);
            transition: background .15s;
        }
        .ngo:hover { background: var(--red-h); }
        .kicker {
            font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
            font-size: 11.5px; letter-spacing: .12em; text-transform: uppercase;
            color: var(--sub); margin-bottom: 18px;
        }
        .kicker b { color: var(--red); font-weight: 700; }
        .btn-red {
            display: inline-flex; align-items: center; gap: 10px;
            padding: 14px 26px; border-radius: 5px;
            background: var(--red); color: #fff; font-size: 15px; font-weight: 600;
            transition: background .15s, transform .15s;
        }
        .btn-red:hover { background: var(--red-h); }
        .btn-red:active { transform: translateY(1px); }
        .btn-link {
            font-size: 14px; font-weight: 500; color: var(--text);
            padding-bottom: 3px; border-bottom: 1px solid var(--line-2);
            transition: border-color .15s, color .15s;
        }
        .btn-link:hover { border-color: var(--text); color: #fff; }
        .hero {
            padding: 72px 0 64px;
            display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr);
            gap: 48px; align-items: center;
            border-bottom: 1px solid var(--line);
        }
        .hero h1 {
            font-size: clamp(34px, 4.4vw, 54px); font-weight: 700;
            line-height: 1.12; letter-spacing: -.03em; color: var(--text); margin-bottom: 20px;
        }
        .hero h1 span { color: var(--sub); font-weight: 400; display: block; margin-top: 6px; font-size: clamp(24px, 3vw, 36px); }
        .lead { font-size: 15.5px; color: var(--sub); max-width: 480px; line-height: 1.7; margin-bottom: 32px; }
        .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 16px 22px; margin-bottom: 28px; }
        .footnote { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; font-size: 12.5px; color: var(--muted); }
        .footnote strong { color: var(--text); font-family: ui-monospace, Consolas, monospace; font-weight: 600; }
        .copy-inline {
            background: none; border: 0; padding: 0; font: inherit; color: var(--sub);
            cursor: pointer; display: inline-flex; align-items: center; gap: 5px;
        }
        .copy-inline code {
            font-family: ui-monospace, Consolas, monospace; color: var(--text);
            padding: 1px 6px; border-radius: 3px; background: rgba(242, 239, 233, .08);
        }
        .copy-inline .cp-t { color: var(--red); font-weight: 600; }
        .copy-inline:hover .cp-t { text-decoration: underline; }
        .bk-bar { margin-top: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 12px; color: var(--muted); }
        .bk-bar a { color: var(--sub); border-bottom: 1px solid var(--line); }
        .bk-bar a:hover { color: var(--text); border-color: var(--text); }
        .stage {
            border: 1px solid var(--line-2); border-radius: 8px;
            background: #101012; overflow: hidden; box-shadow: 0 32px 70px rgba(0, 0, 0, .65);
        }
        .st-bar {
            display: flex; align-items: center; justify-content: space-between;
            padding: 11px 14px; border-bottom: 1px solid var(--line);
            font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: var(--muted);
        }
        .st-dots { display: flex; gap: 6px; }
        .st-dots i { width: 7px; height: 7px; border-radius: 50%; background: rgba(242, 239, 233, .16); display: block; }
        .st-screen {
            position: relative; aspect-ratio: 16 / 10;
            background:
                linear-gradient(180deg, rgba(10, 10, 10, .1) 0%, rgba(10, 10, 10, .86) 100%),
                repeating-linear-gradient(90deg, rgba(255, 255, 255, .018) 0 1px, transparent 1px 44px),
                radial-gradient(circle at 72% 28%, rgba(229, 9, 20, .24), transparent 56%),
                #151417;
            padding: 16px; display: flex; flex-direction: column; justify-content: space-between;
        }
        .st-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .st-badge {
            font-size: 11px; font-weight: 600; color: var(--paper);
            padding: 3px 8px; border-radius: 3px; background: rgba(10, 10, 10, .72); border: 1px solid var(--line-2);
        }
        .st-timer { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: var(--paper); opacity: .88; }
        .st-mid { text-align: center; }
        .st-play {
            width: 46px; height: 46px; border-radius: 50%;
            border: 1px solid rgba(242, 239, 233, .36); background: rgba(10, 10, 10, .55);
            display: inline-flex; align-items: center; justify-content: center; color: var(--paper);
            transition: transform .2s, background .2s, border-color .2s;
        }
        .stage:hover .st-play { background: var(--red); border-color: var(--red); transform: scale(1.06); }
        .st-bot { display: flex; flex-direction: column; gap: 8px; }
        .st-heat { width: 100%; height: 22px; display: block; opacity: .9; }
        .st-prog { height: 2px; background: rgba(242, 239, 233, .18); position: relative; }
        .st-prog i { position: absolute; left: 0; top: 0; bottom: 0; width: 42%; background: var(--red); }
        .st-lines { display: flex; flex-wrap: wrap; gap: 6px; padding: 12px 14px; border-top: 1px solid var(--line); background: #0d0d0f; }
        .st-chip { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: var(--sub); padding: 4px 8px; border-radius: 3px; border: 1px solid var(--line); }
        .st-chip.on { color: var(--paper); border-color: rgba(229, 9, 20, .6); background: rgba(229, 9, 20, .12); }
        .sec { padding: 68px 0; border-bottom: 1px solid var(--line); }
        .sec:last-of-type { border-bottom: 0; }
        .sec-head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; margin-bottom: 32px; flex-wrap: wrap; }
        .sec-head h2 { font-size: clamp(22px, 2.6vw, 28px); font-weight: 700; letter-spacing: -.02em; }
        .sec-head p { font-size: 13.5px; color: var(--sub); }
        .idx-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 44px; }
        .idx-row {
            display: grid; grid-template-columns: 32px auto 1fr auto; align-items: baseline;
            gap: 12px; padding: 16px 0; border-top: 1px solid var(--line); transition: border-color .15s;
        }
        .idx-row:nth-last-child(-n+2) { border-bottom: 1px solid var(--line); }
        .idx-row:hover { border-top-color: var(--line-2); }
        .idx-no { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; color: var(--muted); }
        .idx-name { font-size: 15.5px; font-weight: 600; color: var(--text); white-space: nowrap; }
        .idx-row.is-vip .idx-name { color: #f5d380; }
        .idx-sub { font-size: 13px; color: var(--sub); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .idx-arr { color: var(--muted); font-size: 14px; transition: transform .15s, color .15s; }
        .idx-row:hover .idx-arr { color: var(--red); transform: translateX(3px); }
        .split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border: 1px solid var(--line-2); border-radius: 8px; overflow: hidden; }
        .pane { padding: 38px 34px 34px; display: flex; flex-direction: column; }
        .pane-free { background: var(--ink-2); }
        .pane-vip { background: var(--paper); color: var(--ink); }
        .p-kicker { font-family: ui-monospace, Consolas, monospace; font-size: 11px; letter-spacing: .1em; text-transform: uppercase; color: var(--muted); margin-bottom: 12px; }
        .pane-vip .p-kicker { color: var(--red); font-weight: 700; }
        .p-title { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; flex-wrap: wrap; }
        .p-title h3 { font-size: 26px; font-weight: 700; letter-spacing: -.02em; }
        .p-price { font-family: ui-monospace, Consolas, monospace; font-size: 14px; font-weight: 700; color: var(--sub); }
        .pane-vip .p-price { color: var(--ink); }
        .p-note { font-size: 13.5px; color: var(--sub); margin-bottom: 24px; }
        .pane-vip .p-note { color: var(--paper-sub); }
        .specs { list-style: none; border-top: 1px solid var(--line); margin-bottom: 28px; flex: 1; }
        .pane-vip .specs { border-top-color: var(--paper-line); }
        .specs li { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; padding: 12px 0; border-bottom: 1px solid var(--line); font-size: 13.5px; }
        .pane-vip .specs li { border-bottom-color: var(--paper-line); }
        .specs span { color: var(--sub); flex: none; }
        .pane-vip .specs span { color: var(--paper-sub); }
        .specs b { font-weight: 600; text-align: right; color: var(--text); }
        .pane-vip .specs b { color: var(--ink); }
        .specs li.dim b { color: var(--muted); font-weight: 400; }
        .btn-dark { display: block; width: 100%; text-align: center; padding: 13px 18px; border-radius: 5px; font-size: 14.5px; font-weight: 600; border: 1px solid var(--line-2); color: var(--text); transition: .15s; }
        .btn-dark:hover { border-color: var(--text); background: rgba(242, 239, 233, .05); }
        .btn-paper { display: block; width: 100%; text-align: center; padding: 13px 18px; border-radius: 5px; font-size: 14.5px; font-weight: 600; background: var(--ink); color: var(--paper); transition: background .15s; }
        .btn-paper:hover { background: var(--red); color: #fff; }
        .copy-paper { margin-top: 12px; background: none; border: 0; padding: 0; width: 100%; font: inherit; font-size: 12.5px; color: var(--paper-sub); cursor: pointer; text-align: center; }
        .copy-paper code { font-family: ui-monospace, Consolas, monospace; font-weight: 700; color: var(--ink); padding: 1px 6px; border-radius: 3px; background: rgba(17, 17, 19, .08); }
        .copy-paper .cp-t { color: var(--red); font-weight: 600; }
        .qa-grid { display: grid; grid-template-columns: minmax(0, .34fr) minmax(0, .66fr); gap: 40px; align-items: start; }
        .qa-side h2 { font-size: 24px; font-weight: 700; letter-spacing: -.02em; margin-bottom: 10px; }
        .qa-side p { font-size: 13.5px; color: var(--sub); line-height: 1.65; }
        .qa-list { border-top: 1px solid var(--line); }
        .qa { border-bottom: 1px solid var(--line); }
        .qa summary { cursor: pointer; list-style: none; padding: 18px 0; font-size: 15px; font-weight: 600; color: var(--text); display: flex; align-items: center; justify-content: space-between; gap: 16px; }
        .qa summary::-webkit-details-marker { display: none; }
        .qa summary::after { content: "+"; color: var(--muted); font-size: 18px; font-weight: 300; }
        .qa[open] summary::after { content: "−"; color: var(--red); }
        .qa p { padding: 0 0 18px; font-size: 13.8px; color: var(--sub); line-height: 1.7; }
        /* Subpage (category / guide) */
        .crumb { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--muted); padding: 28px 0 0; }
        .crumb a:hover { color: var(--text); }
        .sub-hero { padding: 26px 0 44px; border-bottom: 1px solid var(--line); }
        .sub-hero h1 { font-size: clamp(28px, 4vw, 42px); font-weight: 700; letter-spacing: -.025em; margin-bottom: 14px; }
        .sub-hero p { font-size: 15.5px; color: var(--sub); max-width: 680px; line-height: 1.7; margin-bottom: 26px; }
        .hl-list { list-style: none; border-top: 1px solid var(--line); max-width: 720px; }
        .hl-list li { padding: 14px 0; border-bottom: 1px solid var(--line); font-size: 14.5px; color: var(--text); display: flex; gap: 14px; }
        .hl-list span { font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: var(--red); padding-top: 2px; }
        .step-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px; }
        .step { border-top: 1px solid var(--line-2); padding-top: 18px; }
        .step .n { font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: var(--red); margin-bottom: 8px; }
        .step h3 { font-size: 16px; font-weight: 600; margin-bottom: 8px; }
        .step p { font-size: 13.5px; color: var(--sub); line-height: 1.65; }
        footer { border-top: 1px solid var(--line); padding: 28px 0 42px; font-size: 12px; color: var(--muted); }
        .ft-in { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 12px 24px; }
        .ft-links { display: flex; flex-wrap: wrap; gap: 16px; color: var(--sub); }
        .ft-links a:hover { color: var(--text); }
        .ft-cats { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line); display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; color: var(--muted); }
        .ft-cats a:hover { color: var(--text); }
        .ft-legal { margin-top: 14px; line-height: 1.65; }
        @media (max-width: 900px) {
            .hero { grid-template-columns: 1fr; padding: 48px 0 44px; gap: 36px; }
            .idx-grid, .split, .qa-grid, .step-grid { grid-template-columns: 1fr; }
            .idx-row:nth-last-child(2) { border-bottom: 0; }
            .qa-grid { gap: 22px; }
        }
        @media (max-width: 600px) {
            .wrap { padding: 0 18px; }
            .nlink { display: none; }
            .hero { padding: 38px 0 36px; }
            .hero h1 { font-size: 32px; }
            .hero h1 span { font-size: 22px; }
            .btn-red { width: 100%; justify-content: center; }
            .sec { padding: 48px 0; }
            .pane { padding: 26px 20px 24px; }
            .idx-row { grid-template-columns: 26px auto 1fr auto; gap: 8px; }
            .idx-name { font-size: 14.5px; }
            .idx-sub { font-size: 12px; }
        }
`;

function renderShell(cfg, origin, opts) {
    const base = String(origin || cfg.siteUrl).replace(/\/+$/, '');
    const siteHost = cfg.siteUrl.replace(/^https?:\/\//i, '');
    const canonical = base + (opts.path || '/');
    const ogImg = cfg.ogImageUrl || (base + '/og.svg');
    const verMeta = [
        cfg.googleVer ? '<meta name="google-site-verification" content="' + escHtml(cfg.googleVer) + '">' : '',
        cfg.bingVer ? '<meta name="msvalidate.01" content="' + escHtml(cfg.bingVer) + '">' : '',
        cfg.yandexVer ? '<meta name="yandex-verification" content="' + escHtml(cfg.yandexVer) + '">' : '',
    ].filter(Boolean).join('\n    ');
    const tgNav = cfg.tgChannel
        ? '<a class="nlink" href="' + escHtml(cfg.tgChannel) + '" target="_blank" rel="noopener noreferrer">通知频道</a>'
        : '';
    const jsonLdStr = JSON.stringify(opts.jsonLd).replace(/</g, '\\u003c');
    const catLinks = CATEGORY_DEFS.map((c) => '<a href="/c/' + c.slug + '">' + escHtml(c.name) + '</a>').join('');

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escHtml(opts.title)}</title>
    <meta name="description" content="${escHtml(opts.desc)}">
    <meta name="keywords" content="${escHtml(opts.keywords)}">
    <meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">
    <meta name="rating" content="adult">
    <meta name="RATING" content="RTA-5042-1996-1400-1577-RTA">
    <meta name="theme-color" content="#0a0a0a">
    ${verMeta}
    <link rel="canonical" href="${escHtml(canonical)}">
    <link rel="alternate" hreflang="zh-Hans" href="${escHtml(canonical)}">
    <link rel="alternate" hreflang="x-default" href="${escHtml(canonical)}">
    <link rel="alternate" type="text/markdown" href="${escHtml(base + '/llms.txt')}" title="${escHtml(cfg.brand)} LLMs Guide">
    <link rel="icon" type="image/svg+xml" href="/favicon.svg">
    <meta property="og:type" content="website">
    <meta property="og:locale" content="zh_CN">
    <meta property="og:site_name" content="${escHtml(cfg.brand)}">
    <meta property="og:title" content="${escHtml(opts.title)}">
    <meta property="og:description" content="${escHtml(opts.desc)}">
    <meta property="og:url" content="${escHtml(canonical)}">
    <meta property="og:image" content="${escHtml(ogImg)}">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta property="og:image:alt" content="${escHtml(cfg.brand)} 18+ 成人视频聚合导航">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escHtml(opts.title)}">
    <meta name="twitter:description" content="${escHtml(opts.desc)}">
    <meta name="twitter:image" content="${escHtml(ogImg)}">
    <script type="application/ld+json">${jsonLdStr}</script>
    <style>${SHARED_CSS}</style>
</head>
<body>
    <header class="hdr">
        <div class="wrap hdr-in">
            <a class="brand" href="/" aria-label="${escHtml(cfg.brand)} 官方导航">
                ${brandWordmarkSvg(cfg.brand)}
                <span class="age">18+</span>
            </a>
            <nav class="nav" aria-label="导航">
                ${tgNav}
                <a class="nlink" href="/#directory">分类目录</a>
                <a class="nlink" href="/#access">免费与会员</a>
                <a class="nlink" href="/guide">访问指南</a>
                <a class="ngo" href="${escHtml(cfg.siteUrl)}" rel="noopener">进入主站</a>
            </nav>
        </div>
    </header>

    <main class="wrap">
        ${opts.body}
    </main>

    <footer>
        <div class="wrap">
            <div class="ft-in">
                <div class="ft-links">
                    <a href="${escHtml(cfg.siteUrl)}" rel="noopener">${escHtml(siteHost)}</a>
                    ${cfg.buyUrl ? '<a href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">开通 VPN / 会员</a>' : ''}
                    ${cfg.tgChannel ? '<a href="' + escHtml(cfg.tgChannel) + '" target="_blank" rel="noopener noreferrer">防失联频道</a>' : ''}
                    <a href="/guide">访问指南</a>
                    <a href="/llms.txt">LLMs.txt</a>
                </div>
                <span>18+ ADULTS ONLY</span>
            </div>
            <div class="ft-cats" aria-label="专题索引"><span>专题索引：</span>${catLinks}</div>
            <p class="ft-legal">本站及导航入口仅面向年满 18 周岁（或当地法定成年年龄）的成年人开放，未成年人请立即离开。本页为静态介绍与防失联导航页，不存储、不托管亦不分发任何视频文件。</p>
        </div>
    </footer>

    <script>
        (function () {
            var btns = document.querySelectorAll('[data-code]');
            if (!btns.length) return;
            btns.forEach(function (btn) {
                var timer = null;
                btn.addEventListener('click', function () {
                    var code = btn.getAttribute('data-code') || '';
                    var lbl = btn.querySelector('.cp-t');
                    if (!code) return;
                    var orig = lbl ? lbl.textContent : '';
                    function done() {
                        if (lbl) lbl.textContent = '已复制';
                        clearTimeout(timer);
                        timer = setTimeout(function () { if (lbl) lbl.textContent = orig; }, 1600);
                    }
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        navigator.clipboard.writeText(code).then(done).catch(fallback);
                    } else { fallback(); }
                    function fallback() {
                        try {
                            var ta = document.createElement('textarea');
                            ta.value = code; ta.setAttribute('readonly', '');
                            ta.style.cssText = 'position:fixed;top:-999px;opacity:0';
                            document.body.appendChild(ta); ta.select();
                            document.execCommand('copy'); ta.remove();
                            done();
                        } catch (e) { }
                    }
                });
            });
        })();
    </script>
</body>
</html>`;
}

export function renderHtml(env, origin) {
    const cfg = readConfig(env);
    const base = String(origin || cfg.siteUrl).replace(/\/+$/, '');
    const siteHost = cfg.siteUrl.replace(/^https?:\/\//i, '');
    const trialText = cfg.dailyMin > 0 ? '每日免费试看 ' + cfg.dailyMin + ' 分钟' : '全端免下载即看';
    const title = cfg.brand + ' — 18+ 高清成人视频聚合 · 国产 · 日本 AV · 无码中字 · 欧美 · 里番 · 4K/VR';
    const desc = cfg.brand + '（' + siteHost + '）18+ 成人视频多源聚合与永久防失联导航。汇集国产自拍传媒、网红福利姬、日本有码/无码 AV、中文字幕、欧美成人、动漫里番、三级伦理、女同、伪娘 TS、竖屏成人短视频及 Telegram 独家频道，支持番号与女优检索及多线自动测速；' +
        (cfg.dailyMin > 0 ? '免注册每天免费试看 ' + cfg.dailyMin + ' 分钟，' : '') +
        '买合作 VPN 即送全站会员，解锁 4K/VR、TG 独家频道、去插播广告与云端同步。仅限成年人访问。';
    const keywords = cfg.brand + ',' + siteHost + ',成人视频,成人网站,AV在线观看,国产自拍,国产传媒,日本AV,日本无码,中文字幕,欧美成人,动漫里番,三级伦理,女同,伪娘TS,4K高清,VR成人,Telegram成人频道,防失联导航';

    const faqs = [
        {
            q: cfg.brand + ' 有哪些成人视频分类？',
            a: 'MEI.NU 覆盖 10 大成人分区：国产自拍传媒、日本有码/无码/中字 AV（支持番号与女优检索）、欧美成人、动漫里番、三级伦理、女同、伪娘 TS、手机竖屏成人短视频、AV 解说与 AI 短剧，并同步精选 Telegram 独家成人频道及 4K/VR 高清线路。',
        },
        {
            q: '不注册能免费看吗？',
            a: cfg.dailyMin > 0
                ? '可以。进入主站 ' + siteHost + ' 并通过 18+ 确认后，免注册即可每天免费试看 ' + cfg.dailyMin + ' 分钟（含竖屏成人短片 ' + cfg.feedMax + ' 条/天）' + (cfg.inviteMin > 0 ? '；把分享链接发给新朋友看满 5 分钟，双方接下来 7 天每天各再多 ' + cfg.inviteMin + ' 分钟（最多叠加 3 份）' : '') + '。分类筛选、搜索、高能进度热度条、封面预览与链接分享均免费开放。'
                : '进入主站并通过 18+ 确认即可体验。',
        },
        {
            q: '会员怎么开通？',
            a: (cfg.signupDays > 0 ? '免费注册合作账号即可先领 ' + cfg.signupDays + ' 天全站会员体验；' : '') + '开通合作 VPN 后直接用同一账号登录即赠 ' + cfg.brand + ' 全站会员：不限时长、竖屏无限刷，解锁 TG 独家频道（支持提交想抓取的公开频道）、4K/VR、去插播广告、倍速、投屏、画中画、离线缓存与云端同步。' +
                (cfg.promoCode ? '结账填写优惠码 ' + cfg.promoCode + ' 享 ' + cfg.promoOff + '（' + cfg.promoPrice + '）。' : ''),
        },
        {
            q: '怎么收藏防止失联？',
            a: '电脑按 Ctrl+D / Cmd+D 收藏本导航页，手机浏览器点「添加到主屏幕」，即可随时一键直达最新可用主站地址。',
        },
    ];

    const orgId = base + '/#org';
    const wsId = base + '/#website';
    const appId = base + '/#app';
    const sameAs = [cfg.siteUrl].concat(cfg.tgChannel ? [cfg.tgChannel] : []);
    const jsonLd = {
        '@context': 'https://schema.org',
        '@graph': [
            {
                '@type': 'Organization',
                '@id': orgId,
                name: cfg.brand,
                url: base + '/',
                logo: base + '/favicon.svg',
                sameAs,
            },
            {
                '@type': 'WebSite',
                '@id': wsId,
                name: cfg.brand + ' 导航',
                url: base + '/',
                inLanguage: 'zh-CN',
                description: desc,
                publisher: { '@id': orgId },
            },
            {
                '@type': 'WebApplication',
                '@id': appId,
                name: cfg.brand,
                url: cfg.siteUrl,
                applicationCategory: 'MultimediaApplication',
                operatingSystem: 'Web, iOS, Android, Windows, macOS',
                inLanguage: 'zh-CN',
                description: desc,
                featureList: [
                    '10 大成人视频分类与番号/女优组合检索',
                    '多资源站自动聚合与并发测速择优',
                    '免注册每日 ' + cfg.dailyMin + ' 分钟免费试看与竖屏短片流',
                    '会员解锁 Telegram 独家频道、4K/VR、智能去广告、倍速与云同步',
                ],
                offers: [
                    { '@type': 'Offer', name: '免费试看（每日 ' + cfg.dailyMin + ' 分钟）', price: '0', priceCurrency: 'CNY', availability: 'https://schema.org/InStock' },
                    { '@type': 'Offer', name: '全站会员（买合作 VPN 即送）', price: '8', priceCurrency: 'CNY', availability: 'https://schema.org/InStock', url: cfg.buyUrl || cfg.siteUrl },
                ],
            },
            {
                '@type': 'ItemList',
                '@id': base + '/#categories',
                name: cfg.brand + ' 全站成人分类目录',
                numberOfItems: CATEGORY_DEFS.length,
                itemListElement: CATEGORY_DEFS.map((c, idx) => ({
                    '@type': 'ListItem',
                    position: idx + 1,
                    name: c.name,
                    description: c.shortSub,
                    url: base + '/c/' + c.slug,
                })),
            },
            {
                '@type': 'FAQPage',
                '@id': base + '/#faq',
                mainEntity: faqs.map((f) => ({
                    '@type': 'Question',
                    name: f.q,
                    acceptedAnswer: { '@type': 'Answer', text: f.a },
                })),
            },
        ],
    };

    const backupHtml = cfg.backupUrls.length
        ? '<div class="bk-bar"><span>备用入口</span>' +
          cfg.backupUrls.map((u, i) => '<a href="' + escHtml(u) + '" rel="noopener noreferrer" target="_blank">备用 ' + (i + 1) + ' ↗</a>').join('') +
          '</div>'
        : '';
    const promoCopyBtn = cfg.promoCode
        ? '<button type="button" class="copy-inline" data-code="' + escHtml(cfg.promoCode) + '">' +
          escHtml(cfg.promoOff) + '优惠码 <code>' + escHtml(cfg.promoCode) + '</code> <span class="cp-t">复制</span></button>'
        : '';
    const promoDarkBtn = cfg.promoCode
        ? '<button type="button" class="copy-paper" data-code="' + escHtml(cfg.promoCode) + '">' +
          '结账填 ' + escHtml(cfg.promoOff) + '码 <code>' + escHtml(cfg.promoCode) + '</code> · <span class="cp-t">点击复制</span></button>'
        : '';
    const buyHero = cfg.buyUrl
        ? '<a class="btn-link" href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">' + (cfg.signupDays > 0 ? ('免费注册送 ' + cfg.signupDays + ' 天会员') : ('买 VPN 送会员 · ' + (cfg.promoPrice || '立即开通'))) + ' →</a>'
        : '';
    const buyPanelBtn = cfg.buyUrl
        ? '<a class="btn-paper" href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">' + (cfg.signupDays > 0 ? ('免费注册 · 送 ' + cfg.signupDays + ' 天会员 →') : '开通 VPN · 送全站会员 →') + '</a>'
        : '<a class="btn-paper" href="' + escHtml(cfg.siteUrl) + '" rel="noopener">登录开通会员 →</a>';

    const catHtml = CATEGORY_DEFS.map((c) =>
        '<a class="idx-row' + (c.vip ? ' is-vip' : '') + '" href="' + escHtml(cfg.siteUrl + '/' + c.hash) + '" rel="noopener">' +
        '<span class="idx-no">' + c.no + '</span>' +
        '<span class="idx-name">' + escHtml(c.name) + '</span>' +
        '<span class="idx-sub">' + escHtml(c.shortSub) + '</span>' +
        '<span class="idx-arr" aria-hidden="true">→</span></a>'
    ).join('\n                ');

    const faqHtml = faqs.map((f, i) =>
        '<details class="qa"' + (i === 0 ? ' open' : '') + '><summary>' + escHtml(f.q) + '</summary><p>' + escHtml(f.a) + '</p></details>'
    ).join('\n                ');

    const body = `
        <section class="hero">
            <div>
                <div class="kicker"><b>18+</b> · ${escHtml(siteHost)} · 永久防失联入口</div>
                <h1>高清成人视频聚合<span>${escHtml(trialText)}。</span></h1>
                <p class="lead">汇集国产自拍传媒、日本有码无码中字 AV、欧美、动漫里番与 Telegram 独家频道。打开浏览器即播，多线路自动测速择优，无需注册。</p>
                <div class="acts">
                    <a class="btn-red" href="${escHtml(cfg.siteUrl)}" rel="noopener">
                        <span>立即进入 ${escHtml(cfg.brand)}</span>
                        <span aria-hidden="true">→</span>
                    </a>
                    ${buyHero}
                </div>
                <div class="footnote">
                    <span>主站 <strong>${escHtml(siteHost)}</strong></span>
                    ${promoCopyBtn ? '<span>·</span>' + promoCopyBtn : ''}
                    <span>·</span>
                    <span>Ctrl+D 收藏本页防失联</span>
                </div>
                ${backupHtml}
            </div>

            <a class="stage" href="${escHtml(cfg.siteUrl)}" rel="noopener" aria-label="进入 ${escHtml(cfg.brand)} 体验播放器">
                <div class="st-bar">
                    <span class="st-dots" aria-hidden="true"><i></i><i></i><i></i></span>
                    <span>${escHtml(siteHost)} · 多源播放器</span>
                    <span>18+</span>
                </div>
                <div class="st-screen">
                    <div class="st-top">
                        <span class="st-badge">多线路自动测速</span>
                        <span class="st-timer">${cfg.dailyMin > 0 ? '试看 ' + cfg.dailyMin + ':00' : '在线播放'}</span>
                    </div>
                    <div class="st-mid">
                        <span class="st-play" aria-hidden="true">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                        </span>
                    </div>
                    <div class="st-bot">
                        <svg class="st-heat" viewBox="0 0 300 24" preserveAspectRatio="none" aria-hidden="true">
                            <path d="M0 24 L0 20 Q28 19 52 16 T105 14 Q138 11 162 4 Q182 0 198 8 T244 13 Q272 15 300 19 L300 24 Z" fill="rgba(229,9,20,0.22)"/>
                            <path d="M0 20 Q28 19 52 16 T105 14 Q138 11 162 4 Q182 0 198 8 T244 13 Q272 15 300 19" fill="none" stroke="rgba(242,239,233,0.65)" stroke-width="1.3"/>
                        </svg>
                        <div class="st-prog"><i></i></div>
                    </div>
                </div>
                <div class="st-lines">
                    <span class="st-chip on">直连 · 38ms</span>
                    <span class="st-chip">4K · VR</span>
                    <span class="st-chip">TG 独家</span>
                    <span class="st-chip">去插播广告</span>
                </div>
            </a>
        </section>

        <section id="directory" class="sec" aria-label="全站成人分类目录">
            <div class="sec-head">
                <h2>全站分类目录</h2>
                <p>支持分类 · 版本 · 时长 · 标签 · 番号 · 女优组合检索</p>
            </div>
            <div class="idx-grid">
                ${catHtml}
            </div>
        </section>

        <section id="access" class="sec" aria-label="免费试看与会员对比">
            <div class="sec-head">
                <h2>免费试看与全站会员</h2>
                <p>免注册先看，满意再开；买合作 VPN 即自动附赠会员</p>
            </div>
            <div class="split">
                <div class="pane pane-free">
                    <div class="p-kicker">GUEST · 免注册</div>
                    <div class="p-title">
                        <h3>免费访客</h3>
                        <span class="p-price">¥0 / 天</span>
                    </div>
                    <p class="p-note">通过 18+ 确认即可浏览与播放，每日零点重置额度。</p>
                    <ul class="specs">
                        <li><span>每日观看时长</span><b>${cfg.dailyMin > 0 ? (cfg.dailyMin + ' 分钟' + (cfg.inviteMin > 0 ? '（邀请 +' + cfg.inviteMin + ' 分）' : '')) : '基础体验'}</b></li>
                        <li><span>竖屏成人短片</span><b>${cfg.feedMax > 0 ? '每日 ' + cfg.feedMax + ' 条' : '限量'}</b></li>
                        <li><span>全站搜索与筛选</span><b>完整开放</b></li>
                        <li><span>热度条 · 预览 · 分享</span><b>免费开放</b></li>
                        <li><span>观看历史</span><b>仅本机保存</b></li>
                        <li class="dim"><span>TG / 4K·VR / 去广告 / 倍速</span><b>仅限会员</b></li>
                    </ul>
                    <a class="btn-dark" href="${escHtml(cfg.siteUrl)}" rel="noopener">免费进入 ${escHtml(cfg.brand)} →</a>
                </div>

                <div class="pane pane-vip">
                    <div class="p-kicker">${cfg.signupDays > 0 ? ('MEMBER · 注册送 ' + cfg.signupDays + ' 天') : 'MEMBER · 买 VPN 即送'}</div>
                    <div class="p-title">
                        <h3>全站会员</h3>
                        <span class="p-price">${escHtml(cfg.promoPrice || '不限时畅看')}</span>
                    </div>
                    <p class="p-note">${cfg.signupDays > 0 ? ('免费注册先领 ' + cfg.signupDays + ' 天全站会员体验；开通合作 VPN 即长期畅享全部高级权益。') : ('高速翻墙 + ' + escHtml(cfg.brand) + ' 全部高级权益，同一账号直登。')}</p>
                    <ul class="specs">
                        <li><span>观看与刷短片</span><b>不限时长 · 无限刷</b></li>
                        <li><span>TG 独家成人频道</span><b>全解锁 + 可申请新频道</b></li>
                        <li><span>画质与线路</span><b>4K / VR 原画 · 全高速线</b></li>
                        <li><span>去广告</span><b>智能过滤片头与插播</b></li>
                        <li><span>播放器进阶</span><b>倍速 · 投屏 · 画中画 · 缓存</b></li>
                        <li><span>多端同步</span><b>云端观看历史与收藏夹</b></li>
                    </ul>
                    ${buyPanelBtn}
                    ${promoDarkBtn}
                </div>
            </div>
        </section>

        <section id="faq" class="sec" aria-label="常见问答">
            <div class="qa-grid">
                <div class="qa-side">
                    <h2>常见问答</h2>
                    <p>全平台免装 App，支持手机竖屏、折叠屏、iPad、桌面浏览器与电视大屏。遇到线路卡顿可在播放页一键切换或点右下角反馈。</p>
                </div>
                <div class="qa-list">
                    ${faqHtml}
                </div>
            </div>
        </section>`;

    return renderShell(cfg, origin, { path: '/', title, desc, keywords, jsonLd, body });
}

export function renderCategoryHtml(env, origin, cat) {
    const cfg = readConfig(env);
    const base = String(origin || cfg.siteUrl).replace(/\/+$/, '');
    const directUrl = cfg.siteUrl + '/' + cat.hash;
    const title = cat.name + '专区导航 — ' + cat.shortSub + ' | ' + cfg.brand;
    const desc = cfg.brand + ' ' + cat.name + '专区（' + cat.shortSub + '）：' + cat.desc + ' 仅限年满 18 周岁成年人访问。';
    const jsonLd = {
        '@context': 'https://schema.org',
        '@graph': [
            {
                '@type': 'BreadcrumbList',
                itemListElement: [
                    { '@type': 'ListItem', position: 1, name: cfg.brand + ' 首页', item: base + '/' },
                    { '@type': 'ListItem', position: 2, name: cat.name, item: base + '/c/' + cat.slug },
                ],
            },
            {
                '@type': 'CollectionPage',
                name: cat.name + '专区',
                url: base + '/c/' + cat.slug,
                description: desc,
                inLanguage: 'zh-CN',
            },
        ],
    };
    const others = CATEGORY_DEFS.filter((x) => x.slug !== cat.slug).slice(0, 6).map((c) =>
        '<a class="idx-row' + (c.vip ? ' is-vip' : '') + '" href="/c/' + c.slug + '">' +
        '<span class="idx-no">' + c.no + '</span><span class="idx-name">' + escHtml(c.name) + '</span>' +
        '<span class="idx-sub">' + escHtml(c.shortSub) + '</span><span class="idx-arr" aria-hidden="true">→</span></a>'
    ).join('\n                ');

    const body = `
        <nav class="crumb" aria-label="面包屑"><a href="/">首页</a><span>/</span><span>${escHtml(cat.name)}</span></nav>
        <section class="sub-hero">
            <div class="kicker"><b>${cat.no}</b> · ${escHtml(cfg.brand)} · 18+ 分类专题</div>
            <h1>${escHtml(cat.name)}专区</h1>
            <p>${escHtml(cat.desc)}</p>
            <div class="acts">
                <a class="btn-red" href="${escHtml(directUrl)}" rel="noopener"><span>直达主站「${escHtml(cat.name)}」</span><span aria-hidden="true">→</span></a>
                ${cfg.buyUrl ? '<a class="btn-link" href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">开通 VPN 送全站会员 →</a>' : ''}
            </div>
        </section>
        <section class="sec" aria-label="专区特点">
            <div class="sec-head"><h2>本专区亮点</h2><p>${escHtml(cat.shortSub)}</p></div>
            <ul class="hl-list">
                ${cat.highlights.map((h, i) => '<li><span>0' + (i + 1) + '</span><div>' + escHtml(h) + '</div></li>').join('')}
            </ul>
        </section>
        <section class="sec" aria-label="其他分类">
            <div class="sec-head"><h2>浏览其他分类</h2><a class="btn-link" href="/#directory">全部 10 大分区 →</a></div>
            <div class="idx-grid">${others}</div>
        </section>`;

    return renderShell(cfg, origin, { path: '/c/' + cat.slug, title, desc, keywords: cat.kw + ',' + cfg.brand, jsonLd, body });
}

export function renderGuideHtml(env, origin) {
    const cfg = readConfig(env);
    const base = String(origin || cfg.siteUrl).replace(/\/+$/, '');
    const siteHost = cfg.siteUrl.replace(/^https?:\/\//i, '');
    const title = cfg.brand + ' 防失联访问与使用指南 — 免费试看 · 换线测速 · 会员开通';
    const desc = cfg.brand + '（' + siteHost + '）官方防失联收藏方法、手机与桌面浏览器直连使用指南、每日 ' + cfg.dailyMin + ' 分钟免费试看说明与会员开通教程。';
    const jsonLd = {
        '@context': 'https://schema.org',
        '@graph': [
            {
                '@type': 'BreadcrumbList',
                itemListElement: [
                    { '@type': 'ListItem', position: 1, name: cfg.brand + ' 首页', item: base + '/' },
                    { '@type': 'ListItem', position: 2, name: '访问指南', item: base + '/guide' },
                ],
            },
            {
                '@type': 'HowTo',
                name: '如何收藏并访问 ' + cfg.brand,
                description: desc,
                step: [
                    { '@type': 'HowToStep', name: '收藏永久导航页', text: '电脑按 Ctrl+D / Cmd+D，手机浏览器点击「添加到主屏幕」。' },
                    { '@type': 'HowToStep', name: '进入主站并确认 18+', text: '点击进入 ' + cfg.siteUrl + '，确认年满 18 周岁后即可免注册每日免费试看 ' + cfg.dailyMin + ' 分钟。' },
                    { '@type': 'HowToStep', name: '按需开通全站会员', text: '开通合作 VPN 后直接用同一账号登录，解锁不限时、TG 独家频道、4K/VR 与智能去广告。' },
                ],
            },
        ],
    };

    const body = `
        <nav class="crumb" aria-label="面包屑"><a href="/">首页</a><span>/</span><span>访问指南</span></nav>
        <section class="sub-hero">
            <div class="kicker"><b>GUIDE</b> · ${escHtml(siteHost)} · 防失联与使用说明</div>
            <h1>防失联访问与使用指南</h1>
            <p>无需安装任何 App，手机、折叠屏、iPad、桌面浏览器与电视大屏直接打开即可使用。按以下三步即可稳定访问并获得最佳播放体验。</p>
            <div class="acts">
                <a class="btn-red" href="${escHtml(cfg.siteUrl)}" rel="noopener"><span>立即前往 ${escHtml(siteHost)}</span><span aria-hidden="true">→</span></a>
                ${cfg.promoCode ? '<button type="button" class="copy-inline" data-code="' + escHtml(cfg.promoCode) + '">' + escHtml(cfg.promoOff) + '优惠码 <code>' + escHtml(cfg.promoCode) + '</code> <span class="cp-t">复制</span></button>' : ''}
            </div>
        </section>
        <section class="sec" aria-label="使用步骤">
            <div class="step-grid">
                <div class="step"><div class="n">STEP 01</div><h3>收藏导航防失联</h3><p>桌面端按 Ctrl+D（Mac 为 Cmd+D）收藏本页；iOS Safari 点底部「分享 → 添加到主屏幕」，Android Chrome 点菜单「添加到主屏幕」。</p></div>
                <div class="step"><div class="n">STEP 02</div><h3>多线自动测速切线</h3><p>打开任意作品后播放器会自动并发测速并选择最快线路；如遇个别线路卡顿，点击播放器下方线路标签即可毫秒切换，或点右下角「反馈」。</p></div>
                <div class="step"><div class="n">STEP 03</div><h3>解锁 TG 与 4K/VR</h3><p>免注册每天可免费试看 ${cfg.dailyMin} 分钟（含竖屏短片 ${cfg.feedMax} 条）；开通合作 VPN 即自动附赠全站会员，还可在反馈中心提交想抓取的新 TG 频道。</p></div>
            </div>
        </section>`;

    return renderShell(cfg, origin, { path: '/guide', title, desc, keywords: cfg.brand + ',防失联,最新地址,使用指南,免费试看,会员开通', jsonLd, body });
}

export async function handleRequest(request, env) {
    const method = (request.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const url = new URL(request.url);
    const path = url.pathname;
    const cfg = readConfig(env);
    const baseHeaders = {
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer-when-downgrade',
    };

    // 规范化 301 重定向：/index.html -> /，/guide/ -> /guide，/c/jp/ -> /c/jp（避免搜索引擎重复收录）
    if (path === '/index.html' || (path.length > 1 && path.endsWith('/'))) {
        const clean = path === '/index.html' ? '/' : path.replace(/\/+$/, '');
        return new Response(null, { status: 301, headers: Object.assign({ Location: url.origin + clean }, baseHeaders) });
    }

    // Bing & Yandex IndexNow 密钥验证文件
    if (cfg.indexNowKey && path === '/' + cfg.indexNowKey + '.txt') {
        return new Response(method === 'HEAD' ? null : cfg.indexNowKey, {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }, baseHeaders),
        });
    }

    if (path === '/robots.txt') {
        const body = renderRobots(url.origin);
        return new Response(method === 'HEAD' ? null : body, {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }, baseHeaders),
        });
    }
    if (path === '/sitemap.xml') {
        const body = renderSitemap(url.origin);
        return new Response(method === 'HEAD' ? null : body, {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }, baseHeaders),
        });
    }
    if (path === '/llms.txt' || path === '/llms-full.txt') {
        const body = renderLlmsTxt(env, url.origin, path === '/llms-full.txt');
        return new Response(method === 'HEAD' ? null : body, {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }, baseHeaders),
        });
    }
    if (path === '/favicon.svg') {
        const body = renderFaviconSvg();
        return new Response(method === 'HEAD' ? null : body, {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=604800' }, baseHeaders),
        });
    }
    if (path === '/og.svg') {
        const body = renderOgSvg(env);
        return new Response(method === 'HEAD' ? null : body, {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }, baseHeaders),
        });
    }

    const htmlHeaders = Object.assign({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
        'Link': '<' + url.origin + '/llms.txt>; rel="alternate"; type="text/markdown"',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' https: data:; base-uri 'none'; frame-ancestors 'none'",
    }, baseHeaders);

    if (path === '/') {
        const html = renderHtml(env, url.origin);
        return new Response(method === 'HEAD' ? null : html, { status: 200, headers: htmlHeaders });
    }
    if (path === '/guide') {
        const html = renderGuideHtml(env, url.origin);
        return new Response(method === 'HEAD' ? null : html, { status: 200, headers: htmlHeaders });
    }
    if (path.indexOf('/c/') === 0) {
        const slug = path.slice(3);
        const cat = CATEGORY_DEFS.find((c) => c.slug === slug);
        if (cat) {
            const html = renderCategoryHtml(env, url.origin, cat);
            return new Response(method === 'HEAD' ? null : html, { status: 200, headers: htmlHeaders });
        }
    }

    return new Response(method === 'HEAD' ? null : 'Not Found', {
        status: 404,
        headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow' }, baseHeaders),
    });
}

export default {
    fetch(request, env) {
        return handleRequest(request, env);
    },
};
