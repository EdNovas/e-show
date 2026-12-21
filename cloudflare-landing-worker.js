/**
 * MEI.NU 静态导航与产品介绍落地页 — Cloudflare Worker (零依赖单文件)
 *
 * 用途：
 *   主站 mei.nu 保持 noindex, nofollow，避免片库页面被搜索引擎收录或触发风控；
 *   本 Worker 绑定一个独立干净域名（如 nav.example.com / intro.example.com），
 *   专门承接 Google / Bing / Yandex 搜索流量，提供站点简介、防失联入口、每日免费试看引导、
 *   以及「买 VPN 送全站会员」优惠转化页（不含任何具体视频标题、封面、番号或播放流）。
 *
 * 路由：
 *   GET /            -> 响应式暗黑风格介绍 / 导航页（含 SEO / OpenGraph / JSON-LD / FAQ）
 *   GET /robots.txt  -> 允许搜索引擎抓取落地页并指向 /sitemap.xml
 *   GET /sitemap.xml -> 标准 XML 站点地图
 *   GET /favicon.svg -> 站标 M 矢量图标
 *   其余路径          -> 404（noindex，防止软 404 污染收录）
 *
 * 部署方式（二选一）：
 *   1) Cloudflare Dashboard：
 *      Workers & Pages -> Create Worker -> 粘贴本文件全部代码 -> Deploy
 *      在 Settings -> Variables and Secrets 里按需配置下方环境变量，
 *      在 Settings -> Domains & Routes 绑定独立自定义域名。
 *   2) Wrangler CLI：
 *      新建 wrangler.toml（name / main = "cloudflare-landing-worker.js" / compatibility_date），
 *      运行 `wrangler deploy`。
 *
 * 可选环境变量（全部有默认值，可按需覆盖）：
 *   SITE_URL                 主站地址，默认 https://mei.nu
 *   BACKUP_URLS              备用地址（逗号分隔，可选，如 https://b1.example.com,https://b2.example.com）
 *   BRAND_NAME               站点品牌名，默认 MEI.NU
 *   BUY_URL                  VPN 注册/购买地址，默认 https://domain.ednovas.me/#/register
 *   PROMO_CODE               优惠码，默认 e.show（设为 off 隐藏优惠码）
 *   PROMO_OFF                折扣文案，默认 8 折
 *   PROMO_PRICE              价格文案，默认 折后 ¥8/月起
 *   DAILY_MIN                每日免费试看分钟数，默认 10
 *   FEED_MAX                 每日刷短片免费条数，默认 5
 *   TG_CHANNEL               防失联通知频道（可选，如 https://t.me/your_channel）
 *   GOOGLE_SITE_VERIFICATION Google Search Console 验证码（可选）
 *   BING_SITE_VERIFICATION   Bing Webmaster Tools 验证码（可选）
 *   YANDEX_SITE_VERIFICATION Yandex Webmaster 验证码（可选）
 *
 * 搜索引擎提交步骤：
 *   1. Google Search Console：添加域/URL 前缀 -> 将 verification token 填入 GOOGLE_SITE_VERIFICATION -> 提交 /sitemap.xml
 *   2. Bing Webmaster Tools：填入 BING_SITE_VERIFICATION -> 提交 /sitemap.xml
 *   3. Yandex Webmaster：填入 YANDEX_SITE_VERIFICATION -> 提交 /sitemap.xml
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

function escXml(s) {
    return escHtml(s);
}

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

// 与主站 public/adult/adult.js 完全一致的 MEI.NU 线条字标 SVG（不加载外部字体）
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
        '<rect width="100" height="100" rx="22" fill="#0d0d10"/>' +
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
    const trialText = cfg.dailyMin > 0 ? '每日免费试看 ' + cfg.dailyMin + ' 分钟' : '极速免下载在线观看';
    const title = cfg.brand + ' 官方入口与防失联导航 — 多源高清聚合 · ' + trialText;
    const desc = cfg.brand + '（' + siteHost + '）官方介绍与永久防失联导航页。支持手机、平板、电脑多端在线播放，智能测速自动切换极速线路，' +
        (cfg.dailyMin > 0 ? '无需注册即可每天免费试看 ' + cfg.dailyMin + ' 分钟；' : '') +
        '开通合作 VPN 账号即赠全站不限时会员，解锁 4K/VR 高清、TG 独家频道同步、智能去广告、倍速与云端跨设备同步。仅限年满 18 周岁成年人访问。';

    const faqs = [
        {
            q: '怎么免费体验 ' + cfg.brand + '？需要注册吗？',
            a: cfg.dailyMin > 0
                ? '不需要注册。点击上方「立即进入 ' + cfg.brand + '」按钮并通过 18+ 年龄确认后，即可每天免费试看 ' + cfg.dailyMin + ' 分钟（含手机竖屏刷短片体验 ' + cfg.feedMax + ' 条/天），并免费支持高能进度热度条、封面悬停预览、本地观看记录与一键分享链接。'
                : '点击上方入口并通过 18+ 年龄确认即可开始体验。',
        },
        {
            q: '会员有哪些专属权益？如何开通？',
            a: '会员无每日时长限制，可无限畅看全站与竖屏短片，并解锁 TG 独家频道资源、4K/VR 高画质与多路优质线路、全站智能去广告、自定义倍速、投屏/画中画/离线缓存、云端收藏与观看历史多端同步，还可在反馈中心提交想抓取的公开 TG 频道。' +
                (cfg.buyUrl ? '开通合作 VPN 即可直接用同一账号登录，免费附赠全站会员' + (cfg.promoCode ? '（使用优惠码 ' + cfg.promoCode + ' 享 ' + cfg.promoOff + '，' + cfg.promoPrice + '）' : '') + '。' : ''),
        },
        {
            q: '如何防止下次找不到网址？',
            a: '建议把当前导航页加入浏览器书签（电脑按 Ctrl+D / Cmd+D，手机 Safari/Chrome 可添加到主屏幕），每次从导航页即可一键进入最新可用主站地址。',
        },
        {
            q: '支持哪些设备与浏览器？',
            a: '全平台免安装 App，打开浏览器即可使用：支持 iOS Safari、Android Chrome、iPad/折叠屏平板自适应多列布局、Windows / macOS 桌面浏览器以及电视大屏遥控器模式。',
        },
        {
            q: '播放卡顿或遇到打不开怎么办？',
            a: '播放页内置多路片源与自动测速优选，点击播放区下方线路标签即可一键切换；若遇到加载慢、画面或链接异常，也可直接点击页面右下角「反馈」提交问题。',
        },
    ];

    const jsonLd = JSON.stringify([
        {
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            name: cfg.brand + ' 导航',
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
        ? '<div class="bk-list"><span class="bk-lbl">备用入口：</span>' +
          cfg.backupUrls.map((u, i) => '<a class="bk-link" href="' + escHtml(u) + '" rel="noopener noreferrer" target="_blank">备用线路 ' + (i + 1) + ' (' + escHtml(u.replace(/^https?:\/\//i, '')) + ') ↗</a>').join('') +
          '</div>'
        : '';

    const promoBtnHtml = cfg.promoCode
        ? '<button type="button" class="promo-pill" id="copy-promo" data-code="' + escHtml(cfg.promoCode) + '" title="点击复制优惠码">' +
          '<span class="p-tag">' + escHtml(cfg.promoOff) + '优惠码</span>' +
          '<code class="p-code">' + escHtml(cfg.promoCode) + '</code>' +
          '<span class="p-act" id="copy-promo-lbl">复制</span></button>'
        : '';

    const buyCtaHtml = cfg.buyUrl
        ? '<a class="btn btn-gold" href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5 16L3 5l5.5 5L12 4l3.5 6L21 5l-2 11H5zm14 3c0 .6-.4 1-1 1H6c-.6 0-1-.4-1-1v-1h14v1z"/></svg>' +
          '<span>开通 VPN · 送全站会员</span>' +
          (cfg.promoPrice ? '<small>' + escHtml(cfg.promoPrice) + '</small>' : '') +
          '</a>'
        : '';

    const tgLinkHtml = cfg.tgChannel
        ? '<a class="nav-pill" href="' + escHtml(cfg.tgChannel) + '" target="_blank" rel="noopener noreferrer">官方防失联通知频道 ↗</a>'
        : '';

    const faqHtml = faqs.map((f, i) =>
        '<details class="faq"' + (i === 0 ? ' open' : '') + '><summary>' + escHtml(f.q) + '</summary><p>' + escHtml(f.a) + '</p></details>'
    ).join('\n                ');

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escHtml(title)}</title>
    <meta name="description" content="${escHtml(desc)}">
    <meta name="keywords" content="${escHtml(cfg.brand)},${escHtml(siteHost)},视频聚合,在线观看,多源切换,4K高清,VR视频,防失联导航,永久发布页">
    <meta name="robots" content="index, follow">
    <meta name="rating" content="adult">
    <meta name="RATING" content="RTA-5042-1996-1400-1577-RTA">
    <meta name="theme-color" content="#0d0d10">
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
            --bg: #0b0b0e;
            --card: #14141a;
            --card-2: #1a1a22;
            --line: rgba(255, 255, 255, .09);
            --line-2: rgba(255, 255, 255, .16);
            --text: #f3f3f6;
            --sub: #a3a3b0;
            --muted: #767686;
            --red: #e50914;
            --red-h: #f41824;
            --gold: #f5c648;
            --good: #4ade80;
            --radius: 16px;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        html { scroll-behavior: smooth; }
        body {
            background:
                radial-gradient(900px 460px at 18% -10%, rgba(229, 9, 20, .18), transparent 62%),
                radial-gradient(760px 420px at 88% 8%, rgba(245, 198, 72, .10), transparent 60%),
                var(--bg);
            color: var(--text);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
            line-height: 1.6;
            min-height: 100vh;
            -webkit-font-smoothing: antialiased;
        }
        a { color: inherit; text-decoration: none; }
        .wrap { max-width: 1040px; margin: 0 auto; padding: 0 20px; }

        /* Top bar */
        .top {
            position: sticky; top: 0; z-index: 20;
            backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
            background: rgba(11, 11, 14, .78);
            border-bottom: 1px solid var(--line);
        }
        .top-in {
            display: flex; align-items: center; justify-content: space-between;
            gap: 12px; height: 62px;
        }
        .brand { display: inline-flex; align-items: center; gap: 10px; color: #fff; }
        .wm { height: 28px; width: auto; display: block; }
        .wm-text { font-size: 22px; font-weight: 800; letter-spacing: .5px; color: #fff; }
        .age-pill {
            font-size: 11px; font-weight: 700; letter-spacing: .4px;
            padding: 2px 7px; border-radius: 6px;
            border: 1px solid rgba(229, 9, 20, .5); color: #ff8c92;
            background: rgba(229, 9, 20, .12);
        }
        .top-acts { display: flex; align-items: center; gap: 8px; }
        .nav-pill {
            font-size: 13px; color: var(--sub); padding: 7px 12px;
            border-radius: 999px; border: 1px solid var(--line);
            background: rgba(255, 255, 255, .03); transition: .15s;
        }
        .nav-pill:hover { color: #fff; border-color: var(--line-2); }
        .nav-go {
            font-size: 13px; font-weight: 700; color: #fff;
            padding: 7px 14px; border-radius: 999px;
            background: var(--red); transition: .15s;
        }
        .nav-go:hover { background: var(--red-h); }

        /* Hero */
        .hero { padding: 56px 0 38px; text-align: center; }
        .eyebrow {
            display: inline-flex; align-items: center; gap: 8px;
            padding: 5px 13px; border-radius: 999px; font-size: 12.5px;
            color: #f6d57a; background: rgba(245, 198, 72, .10);
            border: 1px solid rgba(245, 198, 72, .28); margin-bottom: 18px;
        }
        .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--good); box-shadow: 0 0 0 4px rgba(74, 222, 128, .18); }
        .hero h1 {
            font-size: clamp(28px, 4.6vw, 44px); font-weight: 800;
            line-height: 1.22; letter-spacing: -.01em; max-width: 780px; margin: 0 auto 14px;
        }
        .hero h1 em { font-style: normal; color: #ff454f; }
        .hero-sub {
            font-size: clamp(14.5px, 1.8vw, 16.5px); color: var(--sub);
            max-width: 660px; margin: 0 auto 28px;
        }
        .cta-row {
            display: flex; flex-wrap: wrap; justify-content: center; gap: 12px;
            margin-bottom: 18px;
        }
        .btn {
            display: inline-flex; align-items: center; justify-content: center; gap: 8px;
            padding: 13px 24px; border-radius: 12px; font-size: 15.5px; font-weight: 700;
            border: 1px solid transparent; cursor: pointer; transition: transform .15s, background .15s, border-color .15s;
        }
        .btn:active { transform: translateY(1px); }
        .btn-primary {
            background: linear-gradient(135deg, #e50914, #c50712);
            color: #fff; box-shadow: 0 10px 28px rgba(229, 9, 20, .32);
        }
        .btn-primary:hover { background: linear-gradient(135deg, #f41824, #d50b16); }
        .btn-gold {
            background: rgba(245, 198, 72, .12); color: #fde189;
            border-color: rgba(245, 198, 72, .4);
        }
        .btn-gold:hover { background: rgba(245, 198, 72, .18); border-color: rgba(245, 198, 72, .65); }
        .btn-gold small {
            font-size: 12px; font-weight: 600; padding: 2px 7px; border-radius: 6px;
            background: rgba(245, 198, 72, .2); color: #fff3c4;
        }

        .meta-bar {
            display: flex; flex-wrap: wrap; align-items: center; justify-content: center;
            gap: 10px 14px; font-size: 13px; color: var(--sub);
        }
        .url-chip {
            display: inline-flex; align-items: center; gap: 6px;
            padding: 5px 12px; border-radius: 999px;
            background: var(--card); border: 1px solid var(--line);
        }
        .url-chip strong { color: #fff; font-family: ui-monospace, Consolas, monospace; }
        .promo-pill {
            display: inline-flex; align-items: center; gap: 7px;
            padding: 5px 8px 5px 12px; border-radius: 999px;
            border: 1px dashed rgba(245, 198, 72, .45);
            background: rgba(245, 198, 72, .08); color: #fde189;
            font-size: 12.5px; cursor: pointer; font-family: inherit;
        }
        .promo-pill:hover { background: rgba(245, 198, 72, .15); }
        .p-code { font-family: ui-monospace, Consolas, monospace; font-weight: 800; color: #fff; font-size: 13px; }
        .p-act {
            padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 700;
            background: rgba(245, 198, 72, .22); color: #fff3c4;
        }
        .bk-list {
            margin-top: 14px; display: flex; flex-wrap: wrap; justify-content: center; gap: 8px;
            font-size: 12.5px; color: var(--muted);
        }
        .bk-link {
            padding: 4px 10px; border-radius: 8px; background: var(--card);
            border: 1px solid var(--line); color: var(--sub);
        }
        .bk-link:hover { color: #fff; border-color: var(--line-2); }

        /* Sections */
        section { padding: 28px 0; }
        .sec-h { text-align: center; margin-bottom: 22px; }
        .sec-h h2 { font-size: clamp(20px, 2.8vw, 26px); font-weight: 800; margin-bottom: 6px; }
        .sec-h p { font-size: 14px; color: var(--sub); }

        .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
        .card {
            background: var(--card); border: 1px solid var(--line); border-radius: var(--radius);
            padding: 20px; display: flex; flex-direction: column; gap: 8px;
        }
        .card.vip { border-color: rgba(245, 198, 72, .24); background: linear-gradient(180deg, rgba(245, 198, 72, .05), var(--card) 55%); }
        .c-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .c-ic {
            width: 36px; height: 36px; border-radius: 10px;
            display: inline-flex; align-items: center; justify-content: center;
            background: rgba(229, 9, 20, .14); color: #ff6b73; font-size: 17px;
        }
        .card.vip .c-ic { background: rgba(245, 198, 72, .16); color: var(--gold); }
        .c-badge {
            font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px;
            background: rgba(74, 222, 128, .12); color: #86efac;
        }
        .card.vip .c-badge { background: rgba(245, 198, 72, .16); color: #fde189; }
        .card h3 { font-size: 16px; font-weight: 700; color: #fff; margin-top: 2px; }
        .card p { font-size: 13.5px; color: var(--sub); }

        /* Comparison table */
        .cmp-wrap {
            background: var(--card); border: 1px solid var(--line); border-radius: var(--radius);
            overflow: hidden;
        }
        .cmp { width: 100%; border-collapse: collapse; font-size: 14px; }
        .cmp th, .cmp td { padding: 12px 16px; text-align: left; border-bottom: 1px solid var(--line); }
        .cmp tr:last-child td { border-bottom: 0; }
        .cmp thead th { background: var(--card-2); font-size: 13px; color: var(--sub); font-weight: 700; }
        .cmp thead th.col-vip { color: #fde189; }
        .cmp td:first-child { font-weight: 600; color: #fff; }
        .cmp .ok { color: var(--good); font-weight: 600; }
        .cmp .vip-v { color: #fde189; font-weight: 600; }
        .cmp .dim { color: var(--muted); }

        /* Promo banner */
        .banner {
            background: linear-gradient(135deg, rgba(229, 9, 20, .16), rgba(245, 198, 72, .12));
            border: 1px solid rgba(245, 198, 72, .28); border-radius: 20px;
            padding: 26px 24px; display: flex; flex-wrap: wrap; align-items: center;
            justify-content: space-between; gap: 18px;
        }
        .banner-t h2 { font-size: 20px; font-weight: 800; margin-bottom: 6px; }
        .banner-t p { font-size: 14px; color: var(--sub); max-width: 560px; }
        .banner-acts { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }

        /* FAQ */
        .faq-list { display: flex; flex-direction: column; gap: 10px; max-width: 820px; margin: 0 auto; }
        .faq {
            background: var(--card); border: 1px solid var(--line); border-radius: 12px;
            padding: 14px 18px;
        }
        .faq summary {
            cursor: pointer; font-weight: 700; font-size: 15px; list-style: none;
            display: flex; align-items: center; justify-content: space-between; gap: 12px;
        }
        .faq summary::-webkit-details-marker { display: none; }
        .faq summary::after { content: "+"; color: var(--sub); font-size: 18px; font-weight: 400; }
        .faq[open] summary::after { content: "−"; color: #ff6b73; }
        .faq p { margin-top: 10px; font-size: 13.8px; color: var(--sub); }

        /* Footer */
        footer {
            margin-top: 32px; border-top: 1px solid var(--line);
            padding: 24px 0 38px; text-align: center; font-size: 12.5px; color: var(--muted);
        }
        footer p + p { margin-top: 6px; }
        .ft-links { display: flex; flex-wrap: wrap; justify-content: center; gap: 14px; margin-bottom: 10px; color: var(--sub); }
        .ft-links a:hover { color: #fff; }

        @media (max-width: 820px) {
            .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        @media (max-width: 580px) {
            .grid { grid-template-columns: 1fr; }
            .nav-pill { display: none; }
            .hero { padding: 38px 0 26px; }
            .btn { width: 100%; font-size: 14.5px; padding: 12px 16px; }
            .cmp th, .cmp td { padding: 10px 10px; font-size: 13px; }
        }
    </style>
</head>
<body>
    <header class="top">
        <div class="wrap top-in">
            <a class="brand" href="/" aria-label="${escHtml(cfg.brand)} 官方导航">
                ${brandWordmarkSvg(cfg.brand)}
                <span class="age-pill">18+</span>
            </a>
            <div class="top-acts">
                ${tgLinkHtml}
                <a class="nav-pill" href="#compare">免费 vs 会员</a>
                <a class="nav-pill" href="#faq">常见问题</a>
                <a class="nav-go" href="${escHtml(cfg.siteUrl)}" rel="noopener">进入主站 ↗</a>
            </div>
        </div>
    </header>

    <main class="wrap">
        <section class="hero">
            <div class="eyebrow"><span class="dot" aria-hidden="true"></span>官方永久防失联导航页 · 全端免下载即点即看</div>
            <h1>${escHtml(cfg.brand)} 极速高清聚合站<br><em>${escHtml(trialText)}</em></h1>
            <p class="hero-sub">智能聚合多路高速片源与独家精选频道，自动测速毫秒切线；手机、平板、电脑全端适配，收藏本页随时直达最新可用入口。</p>
            <div class="cta-row">
                <a class="btn btn-primary" href="${escHtml(cfg.siteUrl)}" rel="noopener">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
                    <span>立即进入 ${escHtml(cfg.brand)}${cfg.dailyMin > 0 ? ' · 免费试看 ' + cfg.dailyMin + ' 分钟' : ''}</span>
                </a>
                ${buyCtaHtml}
            </div>
            <div class="meta-bar">
                <span class="url-chip">主站地址 <strong>${escHtml(siteHost)}</strong></span>
                ${promoBtnHtml}
                <span>按 <b>Ctrl+D</b> 或添加到主屏幕防失联</span>
            </div>
            ${backupHtml}
        </section>

        <section aria-label="核心特性">
            <div class="sec-h">
                <h2>为什么选择 ${escHtml(cfg.brand)}</h2>
                <p>从极速起播到跨端体验，每一项细节为流畅观看打磨</p>
            </div>
            <div class="grid">
                <article class="card">
                    <div class="c-top"><span class="c-ic" aria-hidden="true">⏱</span><span class="c-badge">免费开放</span></div>
                    <h3>${cfg.dailyMin > 0 ? '每日 ' + cfg.dailyMin + ' 分钟免费试看' : '免安装打开即看'}</h3>
                    <p>无需繁琐注册，确认年满 18 周岁即可浏览全站分类与搜索，每日可免费体验标准线路与手机竖屏刷短片。</p>
                </article>
                <article class="card">
                    <div class="c-top"><span class="c-ic" aria-hidden="true">⚡</span><span class="c-badge">免费开放</span></div>
                    <h3>多源聚合 · 智能测速优选</h3>
                    <p>同一内容自动聚合多条线路，打开即并发测速并优先选择最快线路；内置进度高能热度条、封面悬停预览与一键分享。</p>
                </article>
                <article class="card">
                    <div class="c-top"><span class="c-ic" aria-hidden="true">📱</span><span class="c-badge">全端适配</span></div>
                    <h3>手机 · 平板 · 电脑 · 电视</h3>
                    <p>针对竖屏手机、折叠屏、iPad 与桌面端分别优化排版，保留本地观看进度与页码定位，随时接着看。</p>
                </article>
                <article class="card vip">
                    <div class="c-top"><span class="c-ic" aria-hidden="true">✈</span><span class="c-badge">会员专享</span></div>
                    <h3>TG 独家频道 &amp; 申请抓取</h3>
                    <p>持续自动同步精选 Telegram 公开频道高清直传资源；会员还可在反馈中心提交想抓取的新频道链接。</p>
                </article>
                <article class="card vip">
                    <div class="c-top"><span class="c-ic" aria-hidden="true">🎬</span><span class="c-badge">会员专享</span></div>
                    <h3>4K / VR 高画质 &amp; 智能去广告</h3>
                    <p>解锁 4K 超清、VR 与全部高带宽优质备用线路，自动过滤片头片中插播广告，纯净观影不中断。</p>
                </article>
                <article class="card vip">
                    <div class="c-top"><span class="c-ic" aria-hidden="true">☁</span><span class="c-badge">会员专享</span></div>
                    <h3>不限时畅看 &amp; 高阶播放器</h3>
                    <p>解除每日时长与刷短片条数限制，解锁自由倍速、一键投屏、画中画、离线缓存、截帧分享与云端同步收藏。</p>
                </article>
            </div>
        </section>

        <section id="compare" aria-label="免费试看与会员权益对比">
            <div class="sec-h">
                <h2>免费试看 vs 全站会员</h2>
                <p>先免费试看满意再开通，买合作 VPN 即自动附赠全站会员资格</p>
            </div>
            <div class="cmp-wrap">
                <table class="cmp">
                    <thead>
                        <tr>
                            <th>功能权益</th>
                            <th>免费访客</th>
                            <th class="col-vip">全站会员（买 VPN 即送）</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td>每日观看时长</td>
                            <td>${cfg.dailyMin > 0 ? '每日 ' + cfg.dailyMin + ' 分钟' : '基础体验'}</td>
                            <td class="vip-v">不限时畅看</td>
                        </tr>
                        <tr>
                            <td>手机竖屏刷短片</td>
                            <td>${cfg.feedMax > 0 ? '每日 ' + cfg.feedMax + ' 条（计入时长）' : '限基础体验'}</td>
                            <td class="vip-v">无限刷看</td>
                        </tr>
                        <tr>
                            <td>TG 独家频道 &amp; 申请新增频道</td>
                            <td class="dim">仅会员</td>
                            <td class="vip-v">全部解锁 + 自由提交频道</td>
                        </tr>
                        <tr>
                            <td>4K / VR 高画质 &amp; 全部优质线路</td>
                            <td>基础清晰度线路</td>
                            <td class="vip-v">4K / VR / 全部多源线路</td>
                        </tr>
                        <tr>
                            <td>全站智能去广告</td>
                            <td class="dim">仅会员</td>
                            <td class="vip-v">自动过滤插播广告</td>
                        </tr>
                        <tr>
                            <td>倍速 / 投屏 / 画中画 / 离线缓存</td>
                            <td class="dim">仅会员（1.0× 标速）</td>
                            <td class="vip-v">全功能解锁</td>
                        </tr>
                        <tr>
                            <td>观看历史 &amp; 收藏同步</td>
                            <td>仅本地观看记录</td>
                            <td class="vip-v">云端多设备实时同步 + 收藏夹</td>
                        </tr>
                        <tr>
                            <td>热度条 / 封面预览 / 一键分享</td>
                            <td class="ok">免费开放</td>
                            <td class="ok">免费开放</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </section>

        <section aria-label="开通会员说明">
            <div class="banner">
                <div class="banner-t">
                    <h2>买高速 VPN，免费送 ${escHtml(cfg.brand)} 全站会员</h2>
                    <p>一个账号同时畅享高速科学上网与全站不限时 4K/TG 会员权益${cfg.promoCode ? '；注册结账时填写优惠码 ' + escHtml(cfg.promoCode) + ' 立享 ' + escHtml(cfg.promoOff) + '（' + escHtml(cfg.promoPrice) + '）' : ''}。</p>
                </div>
                <div class="banner-acts">
                    ${buyCtaHtml}
                    <a class="btn btn-primary" href="${escHtml(cfg.siteUrl)}" rel="noopener">先去免费试看 ↗</a>
                </div>
            </div>
        </section>

        <section id="faq" aria-label="常见问题">
            <div class="sec-h">
                <h2>常见问题</h2>
                <p>关于入口访问、试看规则与会员权益的快速解答</p>
            </div>
            <div class="faq-list">
                ${faqHtml}
            </div>
        </section>
    </main>

    <footer>
        <div class="wrap">
            <div class="ft-links">
                <a href="${escHtml(cfg.siteUrl)}" rel="noopener">主站入口 (${escHtml(siteHost)})</a>
                ${cfg.buyUrl ? '<a href="' + escHtml(cfg.buyUrl) + '" target="_blank" rel="noopener noreferrer">开通 VPN / 会员</a>' : ''}
                ${cfg.tgChannel ? '<a href="' + escHtml(cfg.tgChannel) + '" target="_blank" rel="noopener noreferrer">防失联频道</a>' : ''}
                <a href="#compare">权益说明</a>
                <a href="#faq">常见问题</a>
            </div>
            <p>⚠ 成人内容提示：本站及导航指向的站点仅面向年满 18 周岁（或当地法定成年年龄）的成年人开放，未成年人请立即离开。</p>
            <p>本页为静态产品介绍与永久导航页，本身不存储、不托管亦不分发任何视频文件。</p>
        </div>
    </footer>

    <script>
        (function () {
            var btn = document.getElementById('copy-promo');
            var lbl = document.getElementById('copy-promo-lbl');
            if (!btn) return;
            var timer = null;
            btn.addEventListener('click', function () {
                var code = btn.getAttribute('data-code') || '';
                if (!code) return;
                function done() {
                    if (lbl) lbl.textContent = '已复制 ✓';
                    clearTimeout(timer);
                    timer = setTimeout(function () { if (lbl) lbl.textContent = '复制'; }, 1800);
                }
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(code).then(done).catch(fallback);
                } else {
                    fallback();
                }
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
