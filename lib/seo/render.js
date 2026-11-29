'use strict';
// 🖨️ SEO 页面的 HTML(lib/seo 用):落地页 / 分集页 / 列表页 / 404 / 503 共用一个外壳。
//   · 所有 UA 拿同一份(不分爬虫和真人);简体中文;深色(#141414,和站点一致);不带任何外部脚本,只有内联的一小段 CSS
//   · 不可信文本(TMDB 社区可编辑、资源站片名)一律 esc();JSON-LD 里的 '<' 转成「反斜杠 u003c」,简介里的 </script> 闭合不了标签
//   · <title> 里不出现「免费」「无广告」;<meta description> 开头一句「免费在线观看《名》…」(站长定:免费只进描述),
//     后面的简介照旧滤掉免费 / 无广告这类词;正文只说「登录 VPN 账号后自动跳过插播广告」
const BRAND = 'E视界';
const CAT_LABEL = { tv: '电视剧', movie: '电影', anime: '动漫', variety: '综艺' };
const HUB_ORDER = ['tv', 'movie', 'anime', 'variety'];
const LOGIN_LINE = '登录 VPN 账号后自动跳过插播广告、换设备接着看';
// JSON-LD 防 </script>:'<' → 反斜杠 u003c(源码里不直接写这个转义,免得编辑工具把它改成字面字符)
const LT_ESC = String.fromCharCode(92) + 'u003c';
const BANNED_META = /免费|无广告|零广告|去广告/g;

const CSS = '*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}'
    + 'body{margin:0;background:#141414;color:#e5e5e5;font:15px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}'
    + 'a{color:#e5e5e5}img{max-width:100%}'
    + '.top{display:flex;gap:16px;align-items:center;padding:10px 16px;border-bottom:1px solid #262626;overflow-x:auto;white-space:nowrap}'
    + '.top a{color:#bbb;text-decoration:none;font-size:14px}.top .logo{color:#e50914;font-weight:700;font-size:18px;margin-right:4px}'
    + 'main{max-width:1100px;margin:0 auto;padding:12px 16px 24px}'
    + '.bc{font-size:13px;color:#8c8c8c;margin:4px 0 12px}.bc a{color:#8c8c8c;text-decoration:none}'
    + '.hero{display:flex;flex-wrap:wrap;gap:16px 24px}.poster{width:160px;height:auto;aspect-ratio:2/3;object-fit:cover;border-radius:8px;background:#222}'
    + '.info{flex:1 1 260px;min-width:0}h1{font-size:22px;line-height:1.35;margin:0 0 6px}h1 small{font-size:.7em;color:#9a9a9a;font-weight:400}'
    + '.meta{color:#a0a0a0;font-size:14px;margin:0 0 6px}.upd{color:#46d369;font-size:14px;margin:0 0 6px}'
    + '.play{display:inline-block;background:#e50914;color:#fff;text-decoration:none;font-size:17px;font-weight:600;padding:11px 30px;border-radius:6px;margin:10px 0 4px}'
    + '.note{color:#8c8c8c;font-size:13px;margin:4px 0}'
    + 'h2{font-size:17px;margin:26px 0 10px;padding-left:9px;border-left:3px solid #e50914}h3{font-size:15px;margin:16px 0 8px;color:#ccc}'
    + 'p{margin:0 0 10px}.ov{color:#cfcfcf}'
    + '.eps{display:flex;flex-wrap:wrap;gap:8px;list-style:none;margin:0;padding:0}.eps li{margin:0}'
    + '.eps a,.eps span{display:block;min-width:64px;text-align:center;padding:6px 10px;background:#1f1f1f;border-radius:4px;text-decoration:none;font-size:14px}'
    + '.eps a.pg{background:#2a2a2a;color:#fff}.eps span{color:#777}'
    + '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(108px,1fr));gap:14px 12px;list-style:none;margin:0;padding:0}'
    + '.grid a{text-decoration:none;display:block}.grid img{width:100%;height:auto;aspect-ratio:2/3;object-fit:cover;border-radius:6px;background:#222;display:block}'
    + '.grid .t{display:block;font-size:14px;margin-top:5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.grid small{display:block;color:#8c8c8c;font-size:12px}'
    + '.list{list-style:none;margin:0;padding:0;columns:2 220px;column-gap:24px}.list li{break-inside:avoid;padding:3px 0;font-size:14px}.list small{color:#8c8c8c;margin-left:6px}'
    + '.tabs{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 14px}.tabs a{padding:4px 12px;border-radius:14px;background:#1f1f1f;text-decoration:none;font-size:13px}.tabs a.on{background:#e50914;color:#fff}'
    + '.pager{display:flex;gap:16px;justify-content:center;align-items:center;margin:24px 0 0;font-size:14px;color:#9a9a9a}.pager a{padding:6px 14px;background:#1f1f1f;border-radius:4px;text-decoration:none}'
    + '.pn{display:flex;flex-wrap:wrap;gap:10px;margin:20px 0 0}.pn a{padding:6px 14px;background:#1f1f1f;border-radius:4px;text-decoration:none;font-size:14px}'
    + 'footer{border-top:1px solid #262626;margin-top:32px;padding:18px 16px 28px;text-align:center;font-size:12px;color:#777}footer a{color:#999;margin:0 6px;text-decoration:none}'
    + '@media(min-width:720px){.poster{width:230px}h1{font-size:28px}}';

function createRenderer(o) {
    const esc = o.esc;
    const brand = o.brand || BRAND;
    const imgPath = (size, p) => (p ? '/api/tmdb-image/' + size + p : '');

    // 截断到 n 个字(按码点算,不劈开 emoji / 生僻字)
    function trunc(s, n) {
        const a = Array.from(String(s || '').replace(/\s+/g, ' ').trim());
        return a.length <= n ? a.join('') : a.slice(0, n - 1).join('') + '…';
    }
    // <meta description>:去掉「免费 / 无广告」这类词,≤ 120 字
    function metaDesc(s) { return trunc(String(s || '').replace(BANNED_META, ''), 120); }
    // 开头一句(事实)+ 简介:lead 不过滤(「免费在线观看」是站长定的说法),简介滤词后补到 120 字以内
    function leadDesc(lead, overview) {
        const rest = 120 - Array.from(lead).length;
        const ov = String(overview || '').replace(BANNED_META, '').replace(/\s+/g, ' ').trim();
        return ov && rest > 8 ? lead + trunc(ov, rest) : lead;
    }
    function jsonLd(obj) { return '<script type="application/ld+json">' + JSON.stringify(obj).replace(/</g, LT_ESC) + '</script>'; }
    const playHref = (name, ep) => '/?play=' + encodeURIComponent(name) + (ep ? '&ep=' + encodeURIComponent(ep) : '');

    function nav(active) {
        let h = '<header class="top"><a class="logo" href="/">' + esc(brand) + '</a><a href="/today"' + (active === 'today' ? ' aria-current="page"' : '') + '>今日更新</a>';
        for (const c of HUB_ORDER) h += '<a href="/category/' + c + '"' + (active === c ? ' aria-current="page"' : '') + '>' + CAT_LABEL[c] + '</a>';
        return h + '</header>';
    }
    function foot() {
        let h = '<footer><p><a href="/">' + esc(brand) + '首页</a><a href="/today">今日更新</a>';
        for (const c of HUB_ORDER) h += '<a href="/category/' + c + '">' + CAT_LABEL[c] + '</a>';
        return h + '</p><p>' + esc(LOGIN_LINE) + '</p></footer>';
    }
    function crumbs(items) {
        // items: [{name, href?}],最后一项是当前页(不带链接)
        return '<nav class="bc" aria-label="面包屑">' + items.map((x) => (x.href ? '<a href="' + esc(x.href) + '">' + esc(x.name) + '</a>' : '<span>' + esc(x.name) + '</span>')).join(' › ') + '</nav>';
    }
    function crumbLd(site, items) {
        return { '@type': 'BreadcrumbList', itemListElement: items.map((x, i) => ({ '@type': 'ListItem', position: i + 1, name: x.name, item: site + (x.href || x.self) })) };
    }

    // 外壳:p = { site, title, desc, canonical, robots, ogType, image, ld: [], head, active, body }
    function layout(p) {
        let h = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
            + '<meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<title>' + esc(p.title) + '</title>';
        if (p.desc) h += '<meta name="description" content="' + esc(p.desc) + '">';
        h += '<meta name="robots" content="' + esc(p.robots || 'index,follow,max-image-preview:large') + '">';
        if (p.canonical) h += '<link rel="canonical" href="' + esc(p.canonical) + '">';
        if (p.head) h += p.head;
        h += '<meta name="theme-color" content="#141414"><link rel="icon" href="/icon.png">';
        if (p.canonical) {
            h += '<meta property="og:site_name" content="' + esc(brand) + '"><meta property="og:locale" content="zh_CN">'
                + '<meta property="og:type" content="' + esc(p.ogType || 'website') + '"><meta property="og:title" content="' + esc(p.ogTitle || p.title) + '">'
                + '<meta property="og:url" content="' + esc(p.canonical) + '">';
            if (p.desc) h += '<meta property="og:description" content="' + esc(p.desc) + '">';
            if (p.image) h += '<meta property="og:image" content="' + esc(p.image) + '"><meta name="twitter:card" content="summary">';
        }
        for (const x of p.ld || []) h += jsonLd(x);
        h += '<style>' + CSS + '</style></head><body>' + nav(p.active) + '<main>' + p.body + '</main>' + foot() + '</body></html>';
        return h;
    }

    // ---------- 落地页 ----------
    // c = { site, canonical, type, cat, id, name, orig, year, date, overview, poster, genres[], countries[], runtime, nSeasons, nEpisodes,
    //       cast[{name, role}], directors[], latest: {ep, remarks, done} | null, play, seasons: [{n, label, eps:[{e, page, href}], note}],
    //       related: [{href, name, year, poster}], status }
    function landing(c) {
        const catLabel = CAT_LABEL[c.cat] || (c.type === 'movie' ? '电影' : '电视剧');
        const y = c.year ? '（' + c.year + '）' : '';
        let title;
        if (c.type === 'movie') title = c.name + y + '在线观看 | ' + brand;
        else {
            const ep = c.latest && c.latest.ep > 0 && c.latest.ep < 10000 && c.cat !== 'variety' ? c.latest.ep : 0;
            // 追剧日历的集数是主播放那一季的:第 2 季起标出来(「- 第2季更新至第8集」),不然多季剧看着像只有这么几集
            const sp = ep && c.latest.season > 1 ? '第' + c.latest.season + '季' : '';
            title = c.name + y + '全集在线观看' + (ep ? ' - ' + sp + (c.latest.done ? '全' + ep + '集' : '更新至第' + ep + '集') : '') + ' | ' + brand;
        }
        const area = (c.countries || []).join(' / ');
        const gen = (c.genres || []).slice(0, 4).join(' / ');
        const count = c.type === 'movie' ? '' : (c.nSeasons > 1 ? '共 ' + c.nSeasons + ' 季' : '') + (c.nEpisodes ? (c.nSeasons > 1 ? ' · ' : '') + c.nEpisodes + ' 集' : '');
        // 开头一句:电影「免费在线观看《名》高清完整版。」;剧「免费在线观看《名》全集，更新至第N集。」/「…全N集。」(综艺不报集数)
        const epN = c.type !== 'movie' && c.latest && c.latest.ep > 0 && c.latest.ep < 10000 && c.cat !== 'variety' ? c.latest.ep : 0;
        const lead = c.type === 'movie' ? '免费在线观看《' + c.name + '》高清完整版。'
            : '免费在线观看《' + c.name + '》全集' + (epN ? '，' + (c.latest.done ? '全' + epN + '集' : '更新至第' + epN + '集') : '') + '。';
        let desc = leadDesc(lead, c.overview);
        if (desc === lead) desc = leadDesc(lead, (c.year ? c.year + '年' : '') + (area ? area : '') + catLabel + (count ? '，' + count.replace(/ /g, '') : '') + '，多条线路可选。');
        const image = c.poster ? c.site + imgPath('w500', c.poster) : '';
        const items = [{ name: '首页', href: '/' }, { name: catLabel, href: '/category/' + (c.cat || (c.type === 'movie' ? 'movie' : 'tv')) }, { name: c.name, self: c.path }];

        const node = {
            '@type': c.type === 'movie' ? 'Movie' : 'TVSeries', name: c.name, url: c.canonical,
        };
        if (c.orig && c.orig !== c.name) node.alternateName = c.orig;
        if (c.overview) node.description = trunc(c.overview, 300);
        if (image) node.image = image;
        if (c.date) node.datePublished = c.date;
        if (c.genres && c.genres.length) node.genre = c.genres.slice(0, 6);
        if (c.cast && c.cast.length) node.actor = c.cast.slice(0, 10).map((x) => ({ '@type': 'Person', name: x.name }));
        if (c.directors && c.directors.length) node.director = c.directors.map((x) => ({ '@type': 'Person', name: x }));
        if (c.type === 'movie') { if (c.runtime > 0) node.duration = 'PT' + c.runtime + 'M'; }
        else { if (c.nSeasons > 0) node.numberOfSeasons = c.nSeasons; if (c.nEpisodes > 0) node.numberOfEpisodes = c.nEpisodes; }
        const ld = [{ '@context': 'https://schema.org', '@graph': [node, crumbLd(c.site, items)] }];

        let b = crumbs(items) + '<article><div class="hero">';
        if (c.poster) {
            b += '<img class="poster" src="' + esc(imgPath('w342', c.poster)) + '" srcset="' + esc(imgPath('w342', c.poster)) + ' 342w, ' + esc(imgPath('w500', c.poster)) + ' 500w"'
                + ' sizes="(min-width:720px) 230px, 160px" width="342" height="513" alt="' + esc(c.name + '海报') + '" fetchpriority="high">';
        }
        b += '<div class="info"><h1>' + esc(c.name) + (c.year ? ' <small>' + esc(y) + '</small>' : '') + '</h1>';
        const meta = [c.year ? String(c.year) : '', area, gen, count, c.type === 'movie' && c.runtime > 0 ? '片长 ' + c.runtime + ' 分钟' : (c.runtime > 0 ? '每集约 ' + c.runtime + ' 分钟' : '')].filter(Boolean);
        if (meta.length) b += '<p class="meta">' + esc(meta.join(' · ')) + '</p>';
        if (c.orig && c.orig !== c.name) b += '<p class="meta">原名：' + esc(c.orig) + '</p>';
        if (c.latest && c.latest.remarks) b += '<p class="upd">' + esc((c.cat === 'variety' ? '最近更新：' : c.latest.season > 1 ? '第' + c.latest.season + '季 ' : '') + c.latest.remarks) + '</p>';
        b += '<a class="play" href="' + esc(playHref(c.play)) + '">▶ 立即播放</a>';
        b += '<p class="note">' + esc(LOGIN_LINE) + '</p></div></div>';
        b += '<section><h2>剧情简介</h2><p class="ov">' + esc(c.overview || '暂无简介。') + '</p></section>';
        if ((c.directors && c.directors.length) || (c.cast && c.cast.length)) {
            b += '<section><h2>演职员</h2>';
            if (c.directors && c.directors.length) b += '<p>' + (c.type === 'movie' ? '导演' : '主创') + '：' + esc(c.directors.join(' / ')) + '</p>';
            if (c.cast && c.cast.length) b += '<p>主演：' + c.cast.map((x) => esc(x.name) + (x.role ? '<small style="color:#8c8c8c">（饰 ' + esc(x.role) + '）</small>' : '')).join('、') + '</p>';
            b += '</section>';
        }
        if (c.seasons && c.seasons.length) {
            b += '<section id="eps"><h2>分集</h2>';
            for (const s of c.seasons) {
                if (c.seasons.length > 1 || s.n > 1) b += '<h3>' + esc(s.label) + '</h3>';
                if (s.note) b += '<p class="note">' + esc(s.note) + '</p>';
                if (s.eps && s.eps.length) {
                    b += '<ul class="eps">';
                    for (const e of s.eps) {
                        if (e.gap) { b += '<li><span>…</span></li>'; continue; }
                        b += '<li><a' + (e.page ? ' class="pg"' : ' rel="nofollow"') + ' href="' + esc(e.href) + '">第' + e.e + '集</a></li>';
                    }
                    b += '</ul>';
                }
            }
            b += '</section>';
        }
        if (c.related && c.related.length) b += '<section><h2>相关推荐</h2>' + grid(c.related) + '</section>';
        b += '</article>';
        return layout({
            site: c.site, title, desc, canonical: c.canonical, ogType: c.type === 'movie' ? 'video.movie' : 'video.tv_show', image, ld, body: b,
            ogTitle: c.name + y + ' - ' + brand, active: c.cat,
        });
    }

    // ---------- 分集页 ----------
    // c = { site, canonical, path, seriesPath, cat, name, year, season, ep, epName, overview, air, poster, play, prev, next }
    function episode(c) {
        const catLabel = CAT_LABEL[c.cat] || '电视剧';
        const sLabel = c.season > 1 ? '第' + c.season + '季 ' : '';
        const head = c.name + ' ' + sLabel + '第' + c.ep + '集';
        const title = head + ' 在线观看 | ' + brand;
        const desc = leadDesc('免费在线观看《' + c.name + '》' + sLabel + '第' + c.ep + '集。', c.overview);
        const image = c.poster ? c.site + imgPath('w500', c.poster) : '';
        const items = [{ name: '首页', href: '/' }, { name: catLabel, href: '/category/' + (c.cat || 'tv') }, { name: c.name, href: c.seriesPath }, { name: sLabel + '第' + c.ep + '集', self: c.path }];
        const node = {
            '@type': 'TVEpisode', name: c.epName || '第' + c.ep + '集', episodeNumber: c.ep, url: c.canonical,
            description: trunc(c.overview, 300),
            partOfSeason: { '@type': 'TVSeason', seasonNumber: c.season },
            partOfSeries: { '@type': 'TVSeries', name: c.name, url: c.site + c.seriesPath },
        };
        if (c.air) node.datePublished = c.air;
        if (image) node.image = image;
        const ld = [{ '@context': 'https://schema.org', '@graph': [node, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<article><h1>' + esc(head) + '</h1>';
        const meta = [c.epName ? '本集：' + c.epName : '', c.air ? '播出日期 ' + c.air : '', c.year ? c.name + '（' + c.year + '）' : ''].filter(Boolean);
        if (meta.length) b += '<p class="meta">' + esc(meta.join(' · ')) + '</p>';
        b += '<a class="play" href="' + esc(playHref(c.play, '第' + c.ep + '集')) + '" rel="nofollow">▶ 播放第' + c.ep + '集</a>';
        b += '<p class="note">' + esc(LOGIN_LINE) + '</p>';
        b += '<section><h2>本集剧情</h2><p class="ov">' + esc(c.overview) + '</p></section>';
        b += '<nav class="pn" aria-label="上一集 / 下一集">';
        if (c.prev) b += '<a rel="prev" href="' + esc(c.prev.href) + '">‹ 第' + c.prev.e + '集</a>';
        b += '<a href="' + esc(c.seriesPath) + '#eps">' + esc(c.name) + ' 全部分集</a>';
        if (c.next) b += '<a rel="next" href="' + esc(c.next.href) + '">第' + c.next.e + '集 ›</a>';
        b += '</nav></article>';
        return layout({ site: c.site, title, desc, canonical: c.canonical, ogType: 'video.episode', image, ld, body: b, ogTitle: head + ' - ' + brand, active: c.cat });
    }

    function grid(list) {
        let h = '<ul class="grid">';
        for (const x of list) {
            h += '<li><a href="' + esc(x.href) + '"' + (x.nofollow ? ' rel="nofollow"' : '') + '>';
            if (x.poster) h += '<img src="' + esc(imgPath('w342', x.poster)) + '" width="342" height="513" loading="lazy" decoding="async" alt="' + esc(x.name) + '">';
            h += '<span class="t">' + esc(x.name) + '</span>';
            const sub = [x.year ? String(x.year) : '', x.remarks || ''].filter(Boolean).join(' · ');
            if (sub) h += '<small>' + esc(sub) + '</small>';
            h += '</a></li>';
        }
        return h + '</ul>';
    }

    // ---------- 分类页(/category/:slug)----------
    // c = { site, cat, page, pages, total, items:[{href,name,year,poster,remarks}], path }
    function category(c) {
        const label = CAT_LABEL[c.cat];
        const title = '最新' + label + '在线观看 - ' + (c.page > 1 ? '第' + c.page + '页' : '今日更新') + ' | ' + brand;
        const desc = metaDesc(brand + '最新' + label + '列表，按资源站更新时间排列，' + (c.total ? '共 ' + c.total + ' 部，' : '') + '点开看剧情简介、演员和分集，多条线路在线观看。');
        const base = '/category/' + c.cat;
        const self = c.page > 1 ? base + '?page=' + c.page : base;
        const canonical = c.site + self;
        let head = '';
        if (c.page > 1) head += '<link rel="prev" href="' + esc(c.site + (c.page === 2 ? base : base + '?page=' + (c.page - 1))) + '">';
        if (c.page < c.pages) head += '<link rel="next" href="' + esc(c.site + base + '?page=' + (c.page + 1)) + '">';
        const items = [{ name: '首页', href: '/' }, { name: label, self }];
        const ld = [{ '@context': 'https://schema.org', '@graph': [
            { '@type': 'CollectionPage', name: '最新' + label, url: canonical, inLanguage: 'zh-CN' }, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<h1>最新' + esc(label) + (c.page > 1 ? ' <small>第' + c.page + '页</small>' : '') + '</h1>' + tabs(c.cat)
            + '<p class="note">按资源站最近更新时间排列，点开看剧情简介、演员和分集。</p>';
        b += c.items.length ? grid(c.items) : '<p>这里暂时还没有内容，先去 <a href="/today">今日更新</a> 看看。</p>';
        if (c.pages > 1) {
            b += '<nav class="pager" aria-label="翻页">';
            if (c.page > 1) b += '<a rel="prev" href="' + esc(c.page === 2 ? base : base + '?page=' + (c.page - 1)) + '">上一页</a>';
            b += '<span>第 ' + c.page + ' / ' + c.pages + ' 页</span>';
            if (c.page < c.pages) b += '<a rel="next" href="' + esc(base + '?page=' + (c.page + 1)) + '">下一页</a>';
            b += '</nav>';
        }
        return layout({ site: c.site, title, desc, canonical, robots: c.items.length ? '' : 'noindex,follow', head, ld, body: b, active: c.cat });
    }
    function tabs(active) {
        let h = '<nav class="tabs" aria-label="分类"><a href="/today"' + (active === 'today' ? ' class="on"' : '') + '>今日更新</a>';
        for (const c of HUB_ORDER) h += '<a href="/category/' + c + '"' + (active === c ? ' class="on"' : '') + '>' + CAT_LABEL[c] + '</a>';
        return h + '</nav>';
    }

    // ---------- 今日更新(/today)----------
    // c = { site, day, blocks: [{title, items:[{href, name, remarks, nofollow}]}], total }
    function today(c) {
        const md = /^\d{4}-(\d{2})-(\d{2})$/.exec(c.day || '');
        const dl = md ? (+md[1]) + '月' + (+md[2]) + '日' : '';
        const title = '今日更新 - ' + (dl ? dl + ' ' : '') + '电视剧、动漫、综艺、电影在线观看 | ' + brand;
        const desc = metaDesc(brand + (dl ? dl : '今天') + '更新的电视剧、动漫、综艺和电影' + (c.total ? '，共 ' + c.total + ' 部' : '') + '，按更新时间排列，点开即可在线观看。');
        const canonical = c.site + '/today';
        const items = [{ name: '首页', href: '/' }, { name: '今日更新', self: '/today' }];
        const ld = [{ '@context': 'https://schema.org', '@graph': [
            { '@type': 'CollectionPage', name: '今日更新', url: canonical, inLanguage: 'zh-CN' }, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<h1>今日更新' + (dl ? ' <small>' + esc(dl) + '（北京时间）</small>' : '') + '</h1>' + tabs('today');
        if (!c.total) b += '<p>今天还没有更新的内容，稍后再来看看。</p>';
        for (const blk of c.blocks) {
            if (!blk.items.length) continue;
            b += '<section><h2>' + esc(blk.title) + '</h2><ul class="list">';
            for (const x of blk.items) {
                b += '<li><a href="' + esc(x.href) + '"' + (x.nofollow ? ' rel="nofollow"' : '') + '>' + esc(x.name) + '</a>' + (x.remarks ? '<small>' + esc(x.remarks) + '</small>' : '') + '</li>';
            }
            b += '</ul></section>';
        }
        return layout({ site: c.site, title, desc, canonical, robots: c.total ? '' : 'noindex,follow', ld, body: b, active: 'today' });
    }

    // ---------- 404 / 503 ----------
    function notFound(site) {
        const b = '<h1>没有找到这个页面</h1><p>链接可能写错了，或者这部片子暂时不在片库里。</p>' + tabs('') + '<p><a class="play" href="/">回到首页</a></p>';
        return layout({ site, title: '页面不存在 | ' + brand, robots: 'noindex,follow', body: b });
    }
    function unavailable(site) {
        const b = '<h1>页面暂时打不开</h1><p>影片资料服务暂时连不上，请过一两分钟再刷新。</p>' + tabs('') + '<p><a class="play" href="/">回到首页</a></p>';
        return layout({ site, title: '请稍后再试 | ' + brand, robots: 'noindex,follow', body: b });
    }

    return { landing, episode, category, today, notFound, unavailable, metaDesc, trunc, playHref, imgPath };
}

module.exports = { createRenderer, CAT_LABEL, HUB_ORDER, LOGIN_LINE, BRAND };
