/**
 * MEI.NU 静态介绍与防失联导航落地页 — Cloudflare Worker (零依赖单文件)
 *
 * 视觉风格：暗黑影院杂志编辑风（非对称首屏 + 实景播放器缩略预览 + 编号分区目录 + 黑白高反差权益对照）
 * 路由：
 *   GET /            -> 响应式介绍与导航页（含 SEO / RTA 成人标签 / OpenGraph / JSON-LD）
 *   GET /robots.txt  -> 允许搜索引擎抓取落地页并指向 /sitemap.xml
 *   GET /sitemap.xml -> 标准 XML 站点地图
 *   GET /favicon.svg -> MEI.NU 线条 M 图标
 *   其余路径          -> 404（noindex，防软 404 污染收录）
 *
 * 部署方式：
 *   1) Cloudflare Dashboard -> Workers & Pages -> Create Worker -> 粘贴本文件 -> Deploy，绑定独立域名。
 *   2) Wrangler CLI -> wrangler.toml 指向本文件 -> `wrangler deploy`。
 *
 * 可选环境变量（均有默认值）：
 *   SITE_URL                 主站地址，默认 https://mei.nu
 *   BACKUP_URLS              备用地址（逗号分隔，可选）
 *   BRAND_NAME               站点品牌名，默认 MEI.NU
 *   BUY_URL                  VPN 注册/购买地址，默认 https://domain.ednovas.me/#/register
 *   PROMO_CODE               优惠码，默认 e.show（设为 off 隐藏）
 *   PROMO_OFF                折扣文案，默认 8 折
 *   PROMO_PRICE              价格文案，默认 折后 ¥8/月起
 *   DAILY_MIN                每日免费试看分钟数，默认 10
 *   FEED_MAX                 每日刷短片免费条数，默认 5
 *   TG_CHANNEL               防失联通知频道（可选，如 https://t.me/your_channel）
 *   GOOGLE_SITE_VERIFICATION Google Search Console 验证码（可选）
 *   BING_SITE_VERIFICATION   Bing Webmaster Tools 验证码（可选）
 *   YANDEX_SITE_VERIFICATION Yandex Webmaster 验证码（可选）
 */

const DEFAULTS = Object.freeze({
    SITE_URL: 'https://mei.nu',
    BACKUP_URLS: '',
    BRAND_NAME: 'MEI.NU',
    BUY_URL: 'https://domain.ednovas.me/#/register',
    PROMO_CODE: 'e.show',
    PROMO_OFF: '8 折',
    PROMO_PRICE: '折后 ¥8/月起',
    DAILY_MIN: '10',
    FEED_MAX: '5',
    TG_CHANNEL: '',
    GOOGLE_SITE_VERIFICATION: '',
    BING_SITE_VERIFICATION: '',
    YANDEX_SITE_VERIFICATION: '',
});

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
    const dailyMin = clampInt(get('DAILY_MIN'), 10, 0, 480);
    const feedMax = clampInt(get('FEED_MAX'), 5, 0, 200);
    const backupUrls = String(get('BACKUP_URLS') || '')
        .split(/[,;\s]+/)
        .map((u) => safeHttpUrl(u, ''))
        .filter((u) => u && u !== siteUrl)
        .slice(0, 6);
    const tgChannel = safeHttpUrl(get('TG_CHANNEL'), '');
    const googleVer = get('GOOGLE_SITE_VERIFICATION').replace(/[^\w.-]/g, '').slice(0, 128);
    const bingVer = get('BING_SITE_VERIFICATION').replace(/[^\w.-]/g, '').slice(0, 128);
    const yandexVer = get('YANDEX_SITE_VERIFICATION').replace(/[^\w.-]/g, '').slice(0, 128);
    return {
        brand, siteUrl, backupUrls, buyUrl, promoCode, promoOff, promoPrice,
        dailyMin, feedMax, tgChannel, googleVer, bingVer, yandexVer,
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

export function renderRobots(origin) {
    const base = String(origin || '').replace(/\/+$/, '');
    return [
        'User-agent: *',
        'Allow: /',
        'Sitemap: ' + base + '/sitemap.xml',
        '',
    ].join('\n');
}

export function renderSitemap(origin, lastmod) {
    const base = String(origin || '').replace(/\/+$/, '');
    const d = lastmod || new Date().toISOString().slice(0, 10);
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        '  <url>\n' +
        '    <loc>' + escXml(base + '/') + '</loc>\n' +
        '    <lastmod>' + escXml(d) + '</lastmod>\n' +
        '    <changefreq>weekly</changefreq>\n' +
        '    <priority>1.0</priority>\n' +
        '  </url>\n' +
        '</urlset>\n';
}

export function renderHtml(env, origin) {
    const cfg = readConfig(env);
    const base = String(origin || cfg.siteUrl).replace(/\/+$/, '');
    const canonical = base + '/';
    const siteHost = cfg.siteUrl.replace(/^https?:\/\//i, '');
    const trialText = cfg.dailyMin > 0 ? '每日免费试看 ' + cfg.dailyMin + ' 分钟' : '全端免下载即看';
    const title = cfg.brand + ' — 18+ 高清成人视频聚合 · 国产 · 日本 AV · 无码中字 · 欧美 · 里番 · 4K/VR';
    const desc = cfg.brand + '（' + siteHost + '）18+ 成人视频多源聚合与永久防失联导航。汇集国产自拍传媒、网红福利姬、日本有码/无码 AV、中文字幕、欧美成人、动漫里番、三级伦理、女同、伪娘 TS、竖屏成人短视频及 Telegram 独家频道，支持番号与女优检索及多线自动测速；' +
        (cfg.dailyMin > 0 ? '免注册每天免费试看 ' + cfg.dailyMin + ' 分钟，' : '') +
        '买合作 VPN 即送全站会员，解锁 4K/VR、TG 独家频道、去插播广告与云端同步。仅限成年人访问。';

    const categories = [
        { no: '01', name: '国产成人', sub: '自拍 · 传媒 · 探花 · 网红主播', href: cfg.siteUrl + '/#/c/cn' },
        { no: '02', name: '日本 AV', sub: '有码 · 无码 · 中文字幕 · 番号女优', href: cfg.siteUrl + '/#/c/jp' },
        { no: '03', name: '欧美成人', sub: '大厂高清 · 无码直连', href: cfg.siteUrl + '/#/c/west' },
        { no: '04', name: '动漫里番', sub: '2D / 3D 同人 · 无修中字', href: cfg.siteUrl + '/#/c/anime' },
        { no: '05', name: '三级伦理', sub: '港台日韩经典修复', href: cfg.siteUrl + '/#/c/softcore' },
        { no: '06', name: '女同专区', sub: '独立百合 · 精准区分不混杂', href: cfg.siteUrl + '/#/c/lesbian' },
        { no: '07', name: '伪娘 · TS', sub: '跨性别专属 · TG 同步更新', href: cfg.siteUrl + '/#/c/trans' },
        { no: '08', name: '成人短视频', sub: '手机竖屏上下滑刷看', href: cfg.siteUrl + '/#/c/short' },
        { no: '09', name: '解说与 AI 短剧', sub: 'AV 剧情解说 · AI 短剧', href: cfg.siteUrl + '/#/c/commentary' },
        { no: '10', name: 'TG 独家 & 4K/VR', sub: 'Telegram 频道直传 · 会员原画', href: cfg.siteUrl + '/#/c/all', vip: true },
    ];

    const faqs = [
        {
            q: cfg.brand + ' 有哪些成人视频分类？',
            a: '覆盖国产自拍传媒、日本有码/无码/中字 AV（支持番号与女优检索）、欧美成人、动漫里番、三级伦理、女同、伪娘 TS、手机竖屏成人短视频、AV 解说与 AI 短剧，并同步精选 Telegram 独家成人频道及 4K/VR 高清线路。',
        },
        {
            q: '不注册能免费看吗？',
            a: cfg.dailyMin > 0
                ? '可以。进入主站并通过 18+ 确认后，每天免费试看 ' + cfg.dailyMin + ' 分钟（含竖屏成人短片 ' + cfg.feedMax + ' 条/天），分类筛选、搜索、高能进度热度条、封面预览与链接分享均免费开放。'
                : '进入主站并通过 18+ 确认即可体验。',
        },
        {
            q: '会员怎么开通？',
            a: '开通合作 VPN 后直接用同一账号登录即赠全站会员：不限时长、竖屏无限刷，解锁 TG 独家频道（支持提交想抓取的公开频道）、4K/VR、去插播广告、倍速、投屏、画中画、离线缓存与云端同步。' +
                (cfg.promoCode ? '结账填写优惠码 ' + cfg.promoCode + ' 享 ' + cfg.promoOff + '（' + cfg.promoPrice + '）。' : ''),
        },
        {
            q: '怎么收藏防止失联？',
            a: '电脑按 Ctrl+D / Cmd+D 收藏本导航页，手机浏览器点「添加到主屏幕」，即可随时一键直达最新主站地址。',
        },
    ];

    const jsonLd = JSON.stringify([
        {
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            name: cfg.brand,
            url: canonical,
            inLanguage: 'zh-CN',
            description: desc,
        },
        {
            '@context': 'https://schema.org',
            '@type': 'FAQPage',
            mainEntity: faqs.map((f) => ({
                '@type': 'Question',
                name: f.q,
                acceptedAnswer: { '@type': 'Answer', text: f.a },
            })),
        },
    ]).replace(/</g, '\\u003c');

    const verMeta = [
        cfg.googleVer ? '<meta name="google-site-verification" content="' + escHtml(cfg.googleVer) + '">' : '',
        cfg.bingVer ? '<meta name="msvalidate.01" content="' + escHtml(cfg.bingVer) + '">' : '',
        cfg.yandexVer ? '<meta name="yandex-verification" content="' + escHtml(cfg.yandexVer) + '">' : '',
    ].filter(Boolean).join('\n    ');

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

    const catHtml = categories.map((c) =>
        '<a class="idx-row' + (c.vip ? ' is-vip' : '') + '" href="' + escHtml(c.href) + '" rel="noopener">' +
        '<span class="idx-no">' + c.no + '</span>' +
        '<span class="idx-name">' + escHtml(c.name) + '</span>' +
        '<span class="idx-sub">' + escHtml(c.sub) + '</span>' +
        '<span class="idx-arr" aria-hidden="true">→</span></a>'
    ).join('\n                ');

    const faqHtml = faqs.map((f, i) =>
        '<details class="qa"' + (i === 0 ? ' open' : '') + '><summary>' + escHtml(f.q) + '</summary><p>' + escHtml(f.a) + '</p></details>'
    ).join('\n                ');

    const buyHero = cfg.buyUrl
        ? '<a class="btn-link" href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">买 VPN 送会员 · ' + escHtml(cfg.promoPrice || '立即开通') + ' →</a>'
        : '';

    const buyPanelBtn = cfg.buyUrl
        ? '<a class="btn-paper" href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">开通 VPN · 送全站会员 →</a>'
        : '<a class="btn-paper" href="' + escHtml(cfg.siteUrl) + '" rel="noopener">登录开通会员 →</a>';

    const tgNav = cfg.tgChannel
        ? '<a class="nlink" href="' + escHtml(cfg.tgChannel) + '" target="_blank" rel="noopener noreferrer">通知频道</a>'
        : '';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escHtml(title)}</title>
    <meta name="description" content="${escHtml(desc)}">
    <meta name="keywords" content="${escHtml(cfg.brand)},${escHtml(siteHost)},成人视频,成人网站,AV在线观看,国产自拍,国产传媒,日本AV,日本无码,中文字幕,欧美成人,动漫里番,三级伦理,女同,伪娘TS,4K高清,VR成人,Telegram成人频道,防失联导航">
    <meta name="robots" content="index, follow">
    <meta name="rating" content="adult">
    <meta name="RATING" content="RTA-5042-1996-1400-1577-RTA">
    <meta name="theme-color" content="#0a0a0a">
    ${verMeta}
    <link rel="canonical" href="${escHtml(canonical)}">
    <link rel="alternate" hreflang="zh-Hans" href="${escHtml(canonical)}">
    <link rel="icon" type="image/svg+xml" href="/favicon.svg">
    <meta property="og:type" content="website">
    <meta property="og:site_name" content="${escHtml(cfg.brand)}">
    <meta property="og:title" content="${escHtml(title)}">
    <meta property="og:description" content="${escHtml(desc)}">
    <meta property="og:url" content="${escHtml(canonical)}">
    <meta name="twitter:card" content="summary">
    <meta name="twitter:title" content="${escHtml(title)}">
    <meta name="twitter:description" content="${escHtml(desc)}">
    <script type="application/ld+json">${jsonLd}</script>
    <style>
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

        /* Header: Swiss hairline bar */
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
        .nav { display: flex; align-items: center; gap: 26px; }
        .nlink { font-size: 13px; color: var(--sub); transition: color .15s; }
        .nlink:hover { color: var(--text); }
        .ngo {
            font-size: 13px; font-weight: 600; color: #fff;
            padding: 8px 16px; border-radius: 4px; background: var(--red);
            transition: background .15s;
        }
        .ngo:hover { background: var(--red-h); }

        /* Asymmetric Editorial Hero */
        .hero {
            padding: 72px 0 64px;
            display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr);
            gap: 48px; align-items: center;
            border-bottom: 1px solid var(--line);
        }
        .kicker {
            font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
            font-size: 11.5px; letter-spacing: .12em; text-transform: uppercase;
            color: var(--sub); margin-bottom: 20px;
        }
        .kicker b { color: var(--red); font-weight: 700; }
        .hero h1 {
            font-size: clamp(34px, 4.4vw, 54px); font-weight: 700;
            line-height: 1.12; letter-spacing: -.03em; color: var(--text);
            margin-bottom: 20px;
        }
        .hero h1 span { color: var(--sub); font-weight: 400; display: block; margin-top: 6px; font-size: clamp(24px, 3vw, 36px); }
        .lead {
            font-size: 15.5px; color: var(--sub); max-width: 480px;
            line-height: 1.7; margin-bottom: 32px;
        }
        .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 16px 22px; margin-bottom: 28px; }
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

        .footnote {
            display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px;
            font-size: 12.5px; color: var(--muted);
        }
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
        .bk-bar {
            margin-top: 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
            font-size: 12px; color: var(--muted);
        }
        .bk-bar a { color: var(--sub); border-bottom: 1px solid var(--line); }
        .bk-bar a:hover { color: var(--text); border-color: var(--text); }

        /* Right Stage: Bespoke MEI.NU Player Preview Frame (editorial graphic, zero generic AI blobs) */
        .stage {
            border: 1px solid var(--line-2); border-radius: 8px;
            background: #101012; overflow: hidden;
            box-shadow: 0 32px 70px rgba(0, 0, 0, .65);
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
            padding: 3px 8px; border-radius: 3px; background: rgba(10, 10, 10, .72);
            border: 1px solid var(--line-2);
        }
        .st-timer {
            font-family: ui-monospace, Consolas, monospace; font-size: 11px;
            color: var(--paper); opacity: .88;
        }
        .st-mid { text-align: center; }
        .st-play {
            width: 46px; height: 46px; border-radius: 50%;
            border: 1px solid rgba(242, 239, 233, .36);
            background: rgba(10, 10, 10, .55);
            display: inline-flex; align-items: center; justify-content: center;
            color: var(--paper); transition: transform .2s, background .2s, border-color .2s;
        }
        .stage:hover .st-play { background: var(--red); border-color: var(--red); transform: scale(1.06); }
        .st-bot { display: flex; flex-direction: column; gap: 8px; }
        .st-heat { width: 100%; height: 22px; display: block; opacity: .9; }
        .st-prog { height: 2px; background: rgba(242, 239, 233, .18); position: relative; }
        .st-prog i { position: absolute; left: 0; top: 0; bottom: 0; width: 42%; background: var(--red); }
        .st-lines {
            display: flex; flex-wrap: wrap; gap: 6px; padding: 12px 14px;
            border-top: 1px solid var(--line); background: #0d0d0f;
        }
        .st-chip {
            font-family: ui-monospace, Consolas, monospace; font-size: 11px;
            color: var(--sub); padding: 4px 8px; border-radius: 3px;
            border: 1px solid var(--line);
        }
        .st-chip.on { color: var(--paper); border-color: rgba(229, 9, 20, .6); background: rgba(229, 9, 20, .12); }

        /* Editorial Section Header */
        .sec { padding: 68px 0; border-bottom: 1px solid var(--line); }
        .sec:last-of-type { border-bottom: 0; }
        .sec-head {
            display: flex; align-items: baseline; justify-content: space-between;
            gap: 16px; margin-bottom: 32px; flex-wrap: wrap;
        }
        .sec-head h2 { font-size: clamp(22px, 2.6vw, 28px); font-weight: 700; letter-spacing: -.02em; }
        .sec-head p { font-size: 13.5px; color: var(--sub); }

        /* Swiss Numbered 2-Column Category Directory */
        .idx-grid {
            display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
            column-gap: 44px;
        }
        .idx-row {
            display: grid; grid-template-columns: 32px auto 1fr auto; align-items: baseline;
            gap: 12px; padding: 16px 0; border-top: 1px solid var(--line);
            transition: border-color .15s;
        }
        .idx-row:nth-last-child(-n+2) { border-bottom: 1px solid var(--line); }
        .idx-row:hover { border-top-color: var(--line-2); }
        .idx-no {
            font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; color: var(--muted);
        }
        .idx-name { font-size: 15.5px; font-weight: 600; color: var(--text); white-space: nowrap; }
        .idx-row.is-vip .idx-name { color: #f5d380; }
        .idx-sub { font-size: 13px; color: var(--sub); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .idx-arr { color: var(--muted); font-size: 14px; transition: transform .15s, color .15s; }
        .idx-row:hover .idx-arr { color: var(--red); transform: translateX(3px); }

        /* High-Contrast Architectural Split: Matte Ink (Free) vs Warm Ivory Paper (Member) */
        .split {
            display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
            border: 1px solid var(--line-2); border-radius: 8px; overflow: hidden;
        }
        .pane { padding: 38px 34px 34px; display: flex; flex-direction: column; }
        .pane-free { background: var(--ink-2); }
        .pane-vip { background: var(--paper); color: var(--ink); }
        .p-kicker {
            font-family: ui-monospace, Consolas, monospace; font-size: 11px;
            letter-spacing: .1em; text-transform: uppercase;
            color: var(--muted); margin-bottom: 12px;
        }
        .pane-vip .p-kicker { color: var(--red); font-weight: 700; }
        .p-title {
            display: flex; align-items: baseline; justify-content: space-between;
            gap: 12px; margin-bottom: 8px; flex-wrap: wrap;
        }
        .p-title h3 { font-size: 26px; font-weight: 700; letter-spacing: -.02em; }
        .p-price { font-family: ui-monospace, Consolas, monospace; font-size: 14px; font-weight: 700; color: var(--sub); }
        .pane-vip .p-price { color: var(--ink); }
        .p-note { font-size: 13.5px; color: var(--sub); margin-bottom: 24px; }
        .pane-vip .p-note { color: var(--paper-sub); }

        .specs { list-style: none; border-top: 1px solid var(--line); margin-bottom: 28px; flex: 1; }
        .pane-vip .specs { border-top-color: var(--paper-line); }
        .specs li {
            display: flex; align-items: baseline; justify-content: space-between; gap: 16px;
            padding: 12px 0; border-bottom: 1px solid var(--line); font-size: 13.5px;
        }
        .pane-vip .specs li { border-bottom-color: var(--paper-line); }
        .specs span { color: var(--sub); flex: none; }
        .pane-vip .specs span { color: var(--paper-sub); }
        .specs b { font-weight: 600; text-align: right; color: var(--text); }
        .pane-vip .specs b { color: var(--ink); }
        .specs li.dim b { color: var(--muted); font-weight: 400; }

        .btn-dark {
            display: block; width: 100%; text-align: center;
            padding: 13px 18px; border-radius: 5px; font-size: 14.5px; font-weight: 600;
            border: 1px solid var(--line-2); color: var(--text); transition: .15s;
        }
        .btn-dark:hover { border-color: var(--text); background: rgba(242, 239, 233, .05); }
        .btn-paper {
            display: block; width: 100%; text-align: center;
            padding: 13px 18px; border-radius: 5px; font-size: 14.5px; font-weight: 600;
            background: var(--ink); color: var(--paper); transition: background .15s;
        }
        .btn-paper:hover { background: var(--red); color: #fff; }
        .copy-paper {
            margin-top: 12px; background: none; border: 0; padding: 0; width: 100%;
            font: inherit; font-size: 12.5px; color: var(--paper-sub); cursor: pointer;
            text-align: center;
        }
        .copy-paper code {
            font-family: ui-monospace, Consolas, monospace; font-weight: 700; color: var(--ink);
            padding: 1px 6px; border-radius: 3px; background: rgba(17, 17, 19, .08);
        }
        .copy-paper .cp-t { color: var(--red); font-weight: 600; }

        /* Asymmetric Q&A */
        .qa-grid { display: grid; grid-template-columns: minmax(0, .34fr) minmax(0, .66fr); gap: 40px; align-items: start; }
        .qa-side h2 { font-size: 24px; font-weight: 700; letter-spacing: -.02em; margin-bottom: 10px; }
        .qa-side p { font-size: 13.5px; color: var(--sub); line-height: 1.65; }
        .qa-list { border-top: 1px solid var(--line); }
        .qa { border-bottom: 1px solid var(--line); }
        .qa summary {
            cursor: pointer; list-style: none; padding: 18px 0;
            font-size: 15px; font-weight: 600; color: var(--text);
            display: flex; align-items: center; justify-content: space-between; gap: 16px;
        }
        .qa summary::-webkit-details-marker { display: none; }
        .qa summary::after { content: "+"; color: var(--muted); font-size: 18px; font-weight: 300; }
        .qa[open] summary::after { content: "−"; color: var(--red); }
        .qa p { padding: 0 0 18px; font-size: 13.8px; color: var(--sub); line-height: 1.7; }

        /* Colophon Footer */
        footer {
            border-top: 1px solid var(--line);
            padding: 28px 0 42px; font-size: 12px; color: var(--muted);
        }
        .ft-in { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 12px 24px; }
        .ft-links { display: flex; flex-wrap: wrap; gap: 18px; color: var(--sub); }
        .ft-links a:hover { color: var(--text); }
        .ft-legal { margin-top: 14px; line-height: 1.65; }

        @media (max-width: 900px) {
            .hero { grid-template-columns: 1fr; padding: 48px 0 44px; gap: 36px; }
            .idx-grid { grid-template-columns: 1fr; }
            .idx-row:nth-last-child(2) { border-bottom: 0; }
            .split { grid-template-columns: 1fr; }
            .qa-grid { grid-template-columns: 1fr; gap: 22px; }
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
    </style>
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
                <a class="nlink" href="#directory">分类目录</a>
                <a class="nlink" href="#access">免费与会员</a>
                <a class="nlink" href="#faq">常见问答</a>
                <a class="ngo" href="${escHtml(cfg.siteUrl)}" rel="noopener">进入主站</a>
            </nav>
        </div>
    </header>

    <main class="wrap">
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
                        <li><span>每日观看时长</span><b>${cfg.dailyMin > 0 ? cfg.dailyMin + ' 分钟' : '基础体验'}</b></li>
                        <li><span>竖屏成人短片</span><b>${cfg.feedMax > 0 ? '每日 ' + cfg.feedMax + ' 条' : '限量'}</b></li>
                        <li><span>全站搜索与筛选</span><b>完整开放</b></li>
                        <li><span>热度条 · 预览 · 分享</span><b>免费开放</b></li>
                        <li><span>观看历史</span><b>仅本机保存</b></li>
                        <li class="dim"><span>TG / 4K·VR / 去广告 / 倍速</span><b>仅限会员</b></li>
                    </ul>
                    <a class="btn-dark" href="${escHtml(cfg.siteUrl)}" rel="noopener">免费进入 ${escHtml(cfg.brand)} →</a>
                </div>

                <div class="pane pane-vip">
                    <div class="p-kicker">MEMBER · 买 VPN 即送</div>
                    <div class="p-title">
                        <h3>全站会员</h3>
                        <span class="p-price">${escHtml(cfg.promoPrice || '不限时畅看')}</span>
                    </div>
                    <p class="p-note">高速翻墙 + ${escHtml(cfg.brand)} 全部高级权益，同一账号直登。</p>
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
        </section>
    </main>

    <footer>
        <div class="wrap">
            <div class="ft-in">
                <div class="ft-links">
                    <a href="${escHtml(cfg.siteUrl)}" rel="noopener">${escHtml(siteHost)}</a>
                    ${cfg.buyUrl ? '<a href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">开通 VPN / 会员</a>' : ''}
                    ${cfg.tgChannel ? '<a href="' + escHtml(cfg.tgChannel) + '" target="_blank" rel="noopener noreferrer">防失联频道</a>' : ''}
                    <a href="#directory">分类目录</a>
                    <a href="#access">免费与会员</a>
                </div>
                <span>18+ ADULTS ONLY</span>
            </div>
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

export async function handleRequest(request, env) {
    const method = (request.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const url = new URL(request.url);
    const path = url.pathname;
    const baseHeaders = {
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer-when-downgrade',
    };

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
    if (path === '/favicon.svg') {
        const body = renderFaviconSvg();
        return new Response(method === 'HEAD' ? null : body, {
            status: 200,
            headers: Object.assign({ 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=604800' }, baseHeaders),
        });
    }
    if (path === '/' || path === '/index.html') {
        const html = renderHtml(env, url.origin);
        return new Response(method === 'HEAD' ? null : html, {
            status: 200,
            headers: Object.assign({
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'public, max-age=3600',
                'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
            }, baseHeaders),
        });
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
