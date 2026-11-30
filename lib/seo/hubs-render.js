'use strict';
// 🖨️ SEO 入口页(lib/seo/hubs.js 用)的 HTML:地区 / 年份 / 类型入口、热播榜、演员页、404 / 503。
//   和 render.js 的落地页同一套外观(外壳 / CSS / 顶栏 / 页脚 / 面包屑照抄一份 —— 那边正在改,这里不 require 它的内部函数),顶栏多一个「热播榜」。
//   · 所有 UA 拿同一份;不带外部脚本(页尾内联一段访客记录脚本 VISIT_JS,同 render.js);不可信文本(TMDB 社区可编辑、资源站片名)一律 esc();JSON-LD 里的 '<' 转成「反斜杠 u003c」
//   · <title> 里不出现「免费」「无广告」;<meta description> 可以「免费在线观看…」开头(站长定),任何地方都不说「无广告」
const fs = require('fs');
const path = require('path');

const BRAND = 'E视界';
const CAT_LABEL = { tv: '电视剧', movie: '电影', anime: '动漫', variety: '综艺' };
const HUB_ORDER = ['tv', 'movie', 'anime', 'variety'];
const LOGIN_LINE = '登录 VPN 账号后自动跳过插播广告、换设备接着看';
const LT_ESC = String.fromCharCode(92) + 'u003c';   // 源码里不直接写这个转义,免得编辑工具把它改成字面字符
const BANNED = /免费|无广告|零广告|去广告/g;

const CSS = '*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}'
    + 'body{margin:0;background:#141414;color:#e5e5e5;font:15px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}'
    + 'a{color:#e5e5e5}img{max-width:100%}'
    + '.top{display:flex;gap:16px;align-items:center;padding:10px 16px;border-bottom:1px solid #262626;overflow-x:auto;white-space:nowrap}'
    + '.top a{color:#bbb;text-decoration:none;font-size:14px}.top .logo{color:#e50914;font-weight:700;font-size:18px;margin-right:4px}'
    + 'main{max-width:1100px;margin:0 auto;padding:12px 16px 24px}'
    + '.bc{font-size:13px;color:#8c8c8c;margin:4px 0 12px}.bc a{color:#8c8c8c;text-decoration:none}'
    + '.hero{display:flex;flex-wrap:wrap;gap:16px 24px}.poster{width:160px;height:auto;aspect-ratio:2/3;object-fit:cover;border-radius:8px;background:#222}'
    + '.info{flex:1 1 260px;min-width:0}h1{font-size:22px;line-height:1.35;margin:0 0 6px}h1 small{font-size:.7em;color:#9a9a9a;font-weight:400}'
    + '.meta{color:#a0a0a0;font-size:14px;margin:0 0 6px}.lead{color:#b5b5b5;font-size:14px;margin:0 0 12px}'
    + '.note{color:#8c8c8c;font-size:13px;margin:4px 0}'
    + 'h2{font-size:17px;margin:26px 0 10px;padding-left:9px;border-left:3px solid #e50914}'
    + 'p{margin:0 0 10px}.ov{color:#cfcfcf}'
    + '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(108px,1fr));gap:14px 12px;list-style:none;margin:0;padding:0}'
    + '.grid li{position:relative}.grid a{text-decoration:none;display:block}'
    + '.grid img{width:100%;height:auto;aspect-ratio:2/3;object-fit:cover;border-radius:6px;background:#222;display:block}'
    + '.grid .t{display:block;font-size:14px;margin-top:5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.grid small{display:block;color:#8c8c8c;font-size:12px}'
    + '.grid .no{position:absolute;left:0;top:0;min-width:26px;padding:1px 6px;border-radius:6px 0 6px 0;background:rgba(0,0,0,.72);color:#fff;font-size:13px;font-weight:700;text-align:center}'
    + '.grid .no.hi{background:#e50914}'
    + '.tabs{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 10px;align-items:center}.tabs .lb{color:#8c8c8c;font-size:13px;margin-right:2px}'
    + '.tabs a{padding:4px 12px;border-radius:14px;background:#1f1f1f;text-decoration:none;font-size:13px}.tabs a.on{background:#e50914;color:#fff}'
    + '.pager{display:flex;gap:16px;justify-content:center;align-items:center;margin:24px 0 0;font-size:14px;color:#9a9a9a}.pager a{padding:6px 14px;background:#1f1f1f;border-radius:4px;text-decoration:none}'
    + 'footer{border-top:1px solid #262626;margin-top:32px;padding:18px 16px 28px;text-align:center;font-size:12px;color:#777}footer a{color:#999;margin:0 6px;text-decoration:none}'
    + '@media(min-width:720px){.poster{width:230px}h1{font-size:28px}}';

// 没登录访客的来访记录(lib/visitor-log/client.js):和 render.js 一样启动时读一次、去掉整行注释和缩进,</body> 前内联;读不到就不放
const VISIT_JS = (() => {
    try {
        let s = fs.readFileSync(path.join(__dirname, '..', 'visitor-log', 'client.js'), 'utf8');
        if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
        const js = s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('//')).join('\n');
        return js.startsWith('/*dg-visit*/') && !/<\/script|<!--/i.test(js) ? '<script>' + js + '</script>' : '';
    } catch (e) { return ''; }
})();

function createHubRenderer(o) {
    const esc = o.esc;
    const brand = o.brand || BRAND;
    const imgPath = (size, p) => (p ? '/api/tmdb-image/' + size + p : '');

    // 截断到 n 个字(按码点算)
    function trunc(s, n) {
        const a = Array.from(String(s || '').replace(/\s+/g, ' ').trim());
        return a.length <= n ? a.join('') : a.slice(0, n - 1).join('') + '…';
    }
    // 不可信的文本片段(片名 / 简介)放进描述前滤掉「免费 / 无广告」这类词;正文里的 TMDB 简介只滤「无广告」这类说法
    const clean = (s) => String(s || '').replace(BANNED, '');
    const noAd = (s) => String(s || '').replace(/无广告|零广告|去广告/g, '');
    function jsonLd(obj) { return '<script type="application/ld+json">' + JSON.stringify(obj).replace(/</g, LT_ESC) + '</script>'; }

    function nav(active) {
        let h = '<header class="top"><a class="logo" href="/">' + esc(brand) + '</a><a href="/today"' + (active === 'today' ? ' aria-current="page"' : '') + '>今日更新</a>';
        for (const c of HUB_ORDER) h += '<a href="/category/' + c + '"' + (active === c ? ' aria-current="page"' : '') + '>' + CAT_LABEL[c] + '</a>';
        return h + '<a href="/top"' + (active === 'top' ? ' aria-current="page"' : '') + '>热播榜</a></header>';
    }
    function foot() {
        let h = '<footer><p><a href="/">' + esc(brand) + '首页</a><a href="/today">今日更新</a>';
        for (const c of HUB_ORDER) h += '<a href="/category/' + c + '">' + CAT_LABEL[c] + '</a>';
        return h + '<a href="/top">热播榜</a></p><p>' + esc(LOGIN_LINE) + '</p></footer>';
    }
    // items: [{name, href?}],最后一项是当前页(不带链接)
    function crumbs(items) {
        return '<nav class="bc" aria-label="面包屑">' + items.map((x) => (x.href ? '<a href="' + esc(x.href) + '">' + esc(x.name) + '</a>' : '<span>' + esc(x.name) + '</span>')).join(' › ') + '</nav>';
    }
    function crumbLd(site, items) {
        return { '@type': 'BreadcrumbList', itemListElement: items.map((x, i) => ({ '@type': 'ListItem', position: i + 1, name: x.name, item: site + (x.href || x.self) })) };
    }
    // 外壳:p = { title, desc, canonical, robots, image, ld: [], head, active, body, ogType }
    function layout(p) {
        let h = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
            + '<meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<title>' + esc(p.title) + '</title>';
        if (p.desc) h += '<meta name="description" content="' + esc(p.desc) + '">';
        h += '<meta name="robots" content="' + esc(p.robots || 'index,follow,max-image-preview:large') + '">';
        if (p.canonical) h += '<link rel="canonical" href="' + esc(p.canonical) + '">';
        if (p.head) h += p.head;
        h += '<meta name="theme-color" content="#141414"><link rel="icon" href="/libs/img/favicon-64.png" type="image/png">';
        if (p.canonical) {
            h += '<meta property="og:site_name" content="' + esc(brand) + '"><meta property="og:locale" content="zh_CN">'
                + '<meta property="og:type" content="' + esc(p.ogType || 'website') + '"><meta property="og:title" content="' + esc(p.ogTitle || p.title) + '">'
                + '<meta property="og:url" content="' + esc(p.canonical) + '">';
            if (p.desc) h += '<meta property="og:description" content="' + esc(p.desc) + '">';
            if (p.image) h += '<meta property="og:image" content="' + esc(p.image) + '"><meta name="twitter:card" content="summary">';
        }
        for (const x of p.ld || []) h += jsonLd(x);
        h += '<style>' + CSS + '</style></head><body>' + nav(p.active) + '<main>' + p.body + '</main>' + foot() + VISIT_JS + '</body></html>';
        return h;
    }
    // 卡片:[{href, name, year, poster, sub}];rank = 起始名次(热播榜才有)
    function grid(list, rank) {
        let h = rank ? '<ol class="grid">' : '<ul class="grid">';
        list.forEach((x, i) => {
            h += '<li>';
            if (rank) h += '<span class="no' + (rank + i <= 3 ? ' hi' : '') + '">' + (rank + i) + '</span>';
            h += '<a href="' + esc(x.href) + '">';
            if (x.poster) h += '<img src="' + esc(imgPath('w342', x.poster)) + '" width="342" height="513"' + (i < 6 ? '' : ' loading="lazy"') + ' decoding="async" alt="' + esc(x.name) + '">';
            h += '<span class="t">' + esc(x.name) + '</span>';
            if (x.sub) h += '<small>' + esc(x.sub) + '</small>';
            h += '</a></li>';
        });
        return h + (rank ? '</ol>' : '</ul>');
    }
    // 兄弟入口:[{label, links:[{label, href, on}]}](只放能被收录的入口;当前页高亮)
    function rows(list) {
        let h = '';
        for (const r of list || []) {
            if (!r.links || !r.links.length) continue;
            h += '<nav class="tabs" aria-label="' + esc(r.label) + '"><span class="lb">' + esc(r.label) + '</span>';
            for (const a of r.links) h += '<a href="' + esc(a.href) + '"' + (a.on ? ' class="on" aria-current="page"' : '') + '>' + esc(a.label) + '</a>';
            h += '</nav>';
        }
        return h;
    }

    // ---------- 入口页(/list、/genre、/top)----------
    // c = { site, path, page, pages, total, h1, title, desc, intro, crumbs:[{name, href}], items, rank(bool), robots, rows, active, empty }
    function hub(c) {
        const self = c.page > 1 ? c.path + '?page=' + c.page : c.path;
        const canonical = c.site + self;
        let head = '';
        if (c.page > 1) head += '<link rel="prev" href="' + esc(c.site + (c.page === 2 ? c.path : c.path + '?page=' + (c.page - 1))) + '">';
        if (c.page < c.pages) head += '<link rel="next" href="' + esc(c.site + c.path + '?page=' + (c.page + 1)) + '">';
        const items = c.crumbs.concat([{ name: c.page > 1 ? c.h1 + '（第' + c.page + '页）' : c.h1, self }]);
        const start = (c.page - 1) * (c.pageSize || 48) + 1;
        const list = {
            '@type': 'ItemList', '@id': canonical + '#list', name: c.h1, numberOfItems: c.items.length,
            itemListElement: c.items.map((x, i) => ({ '@type': 'ListItem', position: start + i, url: c.site + x.href, name: x.name })),
        };
        if (c.rank) list.itemListOrder = 'https://schema.org/ItemListOrderDescending';
        const page = { '@type': 'CollectionPage', '@id': canonical, name: c.h1, url: canonical, inLanguage: 'zh-CN', isPartOf: { '@type': 'WebSite', name: brand, url: c.site + '/' }, mainEntity: { '@id': canonical + '#list' } };
        if (c.intro) page.description = c.intro;
        const ld = [{ '@context': 'https://schema.org', '@graph': [page, list, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<h1>' + esc(c.h1) + (c.page > 1 ? ' <small>第' + c.page + '页</small>' : '') + '</h1>';
        if (c.intro) b += '<p class="lead">' + esc(c.intro) + '</p>';
        b += rows(c.rows);
        b += c.items.length ? grid(c.items, c.rank ? start : 0) : '<p>' + esc(c.empty || '这里暂时还没有内容。') + '先去 <a href="/today">今日更新</a> 看看。</p>';
        if (c.pages > 1) {
            b += '<nav class="pager" aria-label="翻页">';
            if (c.page > 1) b += '<a rel="prev" href="' + esc(c.page === 2 ? c.path : c.path + '?page=' + (c.page - 1)) + '">上一页</a>';
            b += '<span>第 ' + c.page + ' / ' + c.pages + ' 页</span>';
            if (c.page < c.pages) b += '<a rel="next" href="' + esc(c.path + '?page=' + (c.page + 1)) + '">下一页</a>';
            b += '</nav>';
        }
        const image = c.items.length && c.items[0].poster ? c.site + imgPath('w500', c.items[0].poster) : '';
        return layout({ title: c.title, desc: c.desc, canonical, robots: c.robots, head, ld, body: b, active: c.active, image, ogTitle: c.h1 + ' - ' + brand });
    }

    // ---------- 演员页(/person/:id)----------
    // c = { site, path, name, alt[], h1, title, desc, intro, bio, profile, meta[], groups:[{h2, items}], sameAs[], birthday, crumbs, rows, robots }
    function person(c) {
        const canonical = c.site + c.path;
        const items = (c.crumbs || [{ name: '首页', href: '/' }]).concat([{ name: c.name, self: c.path }]);
        const image = c.profile ? c.site + imgPath('w500', c.profile) : '';
        const node = { '@type': 'Person', '@id': canonical + '#person', name: c.name, url: canonical };
        if (c.alt && c.alt.length) node.alternateName = c.alt;
        if (image) node.image = image;
        if (c.bio) node.description = trunc(noAd(c.bio), 300);
        if (c.birthday) node.birthDate = c.birthday;
        if (c.sameAs && c.sameAs.length) node.sameAs = c.sameAs;
        const all = [];
        for (const g of c.groups) for (const x of g.items) all.push(x);
        const list = { '@type': 'ItemList', name: c.h1 + '的作品', numberOfItems: all.length, itemListElement: all.map((x, i) => ({ '@type': 'ListItem', position: i + 1, url: c.site + x.href, name: x.name })) };
        const page = { '@type': 'ProfilePage', '@id': canonical, url: canonical, name: c.title.replace(/ \| .*$/, ''), inLanguage: 'zh-CN', mainEntity: { '@id': canonical + '#person' } };
        const ld = [{ '@context': 'https://schema.org', '@graph': [page, node, list, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<article><div class="hero">';
        if (c.profile) {
            b += '<img class="poster" src="' + esc(imgPath('w342', c.profile)) + '" srcset="' + esc(imgPath('w342', c.profile)) + ' 342w, ' + esc(imgPath('w500', c.profile)) + ' 500w"'
                + ' sizes="(min-width:720px) 230px, 160px" width="342" height="513" alt="' + esc(c.name + '照片') + '" fetchpriority="high">';
        }
        b += '<div class="info"><h1>' + esc(c.h1) + '</h1>';
        if (c.meta && c.meta.length) b += '<p class="meta">' + esc(c.meta.join(' · ')) + '</p>';
        if (c.alt && c.alt.length) b += '<p class="meta">又名：' + esc(c.alt.join(' / ')) + '</p>';
        if (c.intro) b += '<p class="lead">' + esc(c.intro) + '</p>';
        b += '</div></div>';
        if (c.bio) b += '<section><h2>' + esc(c.name) + '简介</h2><p class="ov">' + esc(trunc(noAd(c.bio), 420)) + '</p></section>';
        for (const g of c.groups) {
            if (!g.items.length) continue;
            b += '<section><h2>' + esc(g.h2) + '</h2>' + grid(g.items, 0) + '</section>';
        }
        if (c.rows && c.rows.length) b += '<section><h2>更多</h2>' + rows(c.rows) + '</section>';
        b += '</article>';
        return layout({ title: c.title, desc: c.desc, canonical, robots: c.robots, ld, body: b, image, ogType: 'profile', ogTitle: c.name + ' - ' + brand });
    }

    function links(list) {
        if (!list || !list.length) return '';
        return '<nav class="tabs" aria-label="热门入口">' + list.map((a) => '<a href="' + esc(a.href) + '">' + esc(a.label) + '</a>').join('') + '</nav>';
    }
    function notFound(navList) {
        const b = '<h1>没有找到这个页面</h1><p>链接可能写错了，或者这个列表暂时没有内容。</p>' + links(navList) + '<p><a href="/">回到首页</a></p>';
        return layout({ title: '页面不存在 | ' + brand, robots: 'noindex,follow', body: b });
    }
    function unavailable(navList) {
        const b = '<h1>页面暂时打不开</h1><p>列表正在整理，请过一两分钟再刷新。</p>' + links(navList) + '<p><a href="/">回到首页</a></p>';
        return layout({ title: '请稍后再试 | ' + brand, robots: 'noindex,follow', body: b });
    }

    return { hub, person, notFound, unavailable, trunc, clean, imgPath };
}

module.exports = { createHubRenderer, CAT_LABEL, HUB_ORDER, BRAND, LOGIN_LINE };
