'use strict';
// 🖨️ SEO 页面的 HTML(lib/seo 用):落地页 / 季页 / 分集页 / 列表页 / 首页目录 / 404 / 410 / 503 共用一个外壳。
//   · 所有 UA 拿同一份(不分爬虫和真人);简体中文;深色(#141414,和站点一致);不带任何外部脚本,只有内联的一小段 CSS + 页尾一段访客记录脚本(VISIT_JS)
//   · 不可信文本(TMDB 社区可编辑、资源站片名)一律 esc();JSON-LD 里的 '<' 转成「反斜杠 u003c」,简介里的 </script> 闭合不了标签
//   · <title> 里不出现「免费」「无广告」;<meta description> 开头一句「免费在线观看《名》…」(站长定:免费只进描述),
//     接着一句事实(年份 · 产地 · 类型 · 主演),后面的简介照旧滤掉免费 / 无广告这类词;正文只说「登录 VPN 账号后自动跳过插播广告」
//     简介短的再补这一页自己的事实(导演 / 片长 / 排期 / 又名 / 线路数…),到 F.DESC_MAX 字为止
//   · 标题按字数挑写法(「|」前尽量 ≤ 30 个字,查询词在前;短的后面接「瑞典剧情片 / 韩剧」);H1 + 下面一行写同样的卖点(Google 少改写标题)
//   · 正文的线路数 / 更新到第几集 / 更新日 / 排期 / 问答都只用拿得到的数据,拿不到就不写那一项
//   · 不输出 aggregateRating(TMDB 评分不是本站用户打的)、不输出 VideoObject(页面上没有播放器)
const fs = require('fs');
const path = require('path');
const F = require('./facts');

const BRAND = 'E视界';
const CAT_LABEL = { tv: '电视剧', movie: '电影', anime: '动漫', variety: '综艺' };
const HUB_ORDER = ['tv', 'movie', 'anime', 'variety'];
const LOGIN_LINE = '登录 VPN 账号后自动跳过插播广告、换设备接着看';
// JSON-LD 防 </script>:'<' → 反斜杠 u003c(源码里不直接写这个转义,免得编辑工具把它改成字面字符)
const LT_ESC = String.fromCharCode(92) + 'u003c';
const TITLE_MAX = 30;   // 「| E视界」前面最多这么多字(手机搜索结果大约显示 30 个汉字)

const CSS = '*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}'
    + 'body{margin:0;background:#141414;color:#e5e5e5;font:15px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}'
    + 'a{color:#e5e5e5}img{max-width:100%}'
    + '.top{display:flex;gap:16px;align-items:center;padding:10px 16px;border-bottom:1px solid #262626;overflow-x:auto;white-space:nowrap}'
    + '.top a{color:#bbb;text-decoration:none;font-size:14px}.top .logo{color:#e50914;font-weight:700;font-size:18px;margin-right:4px}'
    + 'main{max-width:1100px;margin:0 auto;padding:12px 16px 24px}'
    + '.bc{font-size:13px;color:#8c8c8c;margin:4px 0 12px}.bc a{color:#8c8c8c;text-decoration:none}'
    + '.hero{display:flex;flex-wrap:wrap;gap:16px 24px}.poster{width:160px;height:auto;aspect-ratio:2/3;object-fit:cover;border-radius:8px;background:#222}'
    + '.info{flex:1 1 260px;min-width:0}h1{font-size:22px;line-height:1.35;margin:0 0 6px}h1 small{font-size:.7em;color:#9a9a9a;font-weight:400}'
    + 'h1 .k{font-size:.62em;color:#a8a8a8;font-weight:400;margin-left:6px;white-space:nowrap}'
    + '.meta{color:#a0a0a0;font-size:14px;margin:0 0 6px}.meta a,.ppl a{color:inherit;text-decoration:none;border-bottom:1px dotted #666}.meta a:hover,.ppl a:hover{color:#fff}.upd{color:#46d369;font-size:15px;font-weight:600;margin:0 0 6px}'
    + '.play{display:inline-block;background:#e50914;color:#fff;text-decoration:none;font-family:inherit;font-size:17px;font-weight:600;line-height:inherit;padding:11px 30px;border:0;border-radius:6px;margin:10px 0 4px;cursor:pointer}'
    + '.pf{display:inline;margin:0}.plk{background:none;border:0;padding:0;font:inherit;color:#e5e5e5;text-align:left;text-decoration:underline;cursor:pointer}'
    + '.sp{border:0;border-radius:4px;background:#2a2a2a;color:#fff;font-family:inherit;font-size:14px;line-height:inherit;padding:4px 14px;margin:0 0 10px;cursor:pointer}'
    + '.note{color:#8c8c8c;font-size:13px;margin:4px 0}.lead{color:#d6d6d6;margin:16px 0 0}'
    + 'h2{font-size:17px;margin:26px 0 10px;padding-left:9px;border-left:3px solid #e50914}h3{font-size:15px;margin:16px 0 8px;color:#ccc}h3 a{color:#ddd}'
    + 'p{margin:0 0 10px}.ov{color:#cfcfcf}'
    + '.qa{margin:0}.qa dt{font-weight:600;margin:12px 0 2px}.qa dd{margin:0;color:#cfcfcf}'
    + '.eps{display:flex;flex-wrap:wrap;gap:8px;list-style:none;margin:0;padding:0}.eps li{margin:0}'
    + '.eps a,.eps span{display:block;min-width:64px;text-align:center;padding:6px 10px;background:#1f1f1f;border-radius:4px;text-decoration:none;font-size:14px}'
    + '.eps a.pg{background:#2a2a2a;color:#fff}.eps span{color:#777}.eps span.cur{color:#fff;background:#e50914}'
    + '.still{display:block;width:300px;max-width:100%;height:auto;aspect-ratio:16/9;object-fit:cover;border-radius:6px;background:#222;margin:0 0 12px}'
    + '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(108px,1fr));gap:14px 12px;list-style:none;margin:0;padding:0}'
    + '.grid a{text-decoration:none;display:block}.grid img{width:100%;height:auto;aspect-ratio:2/3;object-fit:cover;border-radius:6px;background:#222;display:block}'
    + '.grid .t{display:block;font-size:14px;margin-top:5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.grid small{display:block;color:#8c8c8c;font-size:12px}'
    + '.list{list-style:none;margin:0;padding:0;columns:2 220px;column-gap:24px}.list li{break-inside:avoid;padding:3px 0;font-size:14px}.list small{color:#8c8c8c;margin-left:6px}'
    + '.tabs{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 14px}.tabs a{padding:4px 12px;border-radius:14px;background:#1f1f1f;text-decoration:none;font-size:13px}.tabs a.on{background:#e50914;color:#fff}'
    + '.pager{display:flex;gap:16px;justify-content:center;align-items:center;margin:24px 0 0;font-size:14px;color:#9a9a9a}.pager a{padding:6px 14px;background:#1f1f1f;border-radius:4px;text-decoration:none}'
    + '.pn{display:flex;flex-wrap:wrap;gap:10px;margin:20px 0 0}.pn a{padding:6px 14px;background:#1f1f1f;border-radius:4px;text-decoration:none;font-size:14px}'
    + 'footer{border-top:1px solid #262626;margin-top:32px;padding:18px 16px 28px;text-align:center;font-size:12px;color:#777}footer a{color:#999;margin:0 6px;text-decoration:none}'
    + '@media(min-width:720px){.poster{width:230px}h1{font-size:28px}}';

// 没登录访客的来访记录(lib/visitor-log/client.js):每个外壳的 </body> 前内联一份(所有 UA 同一份,登录 / 爬虫在脚本里自己不记)。
//   启动时读一次,去掉整行 // 注释和缩进;读不到 / 内容不安全就不放,不影响出页面。首页目录那块(嵌进 SPA 的)不放
const VISIT_JS = (() => {
    try {
        let s = fs.readFileSync(path.join(__dirname, '..', 'visitor-log', 'client.js'), 'utf8');
        if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
        const js = s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('//')).join('\n');
        return js.startsWith('/*dg-visit*/') && !/<\/script|<!--/i.test(js) ? '<script>' + js + '</script>' : '';
    } catch (e) { return ''; }
})();

// 首页(SPA 下面)那一块目录的样式:颜色用站点的 CSS 变量(没有就用默认灰),跟着站点的主题走。
//   无障碍:字色够亮(暗色下 --text-4/5,原来 --text-9 #777 对比度不够)、片名链接带下划线(不只靠颜色区分)、
//   每个链接至少 24px 高、上下左右留空(手指点得准)
const HOME_CSS = '.dg-seo-home{max-width:1100px;margin:24px auto 0;padding:12px 16px 4px;font-size:13px;line-height:1.8;color:var(--text-6,#8c8c8c);background:var(--bg,transparent)}'
    + '.dg-seo-home h1{font-size:16px;line-height:1.5;margin:0 0 6px;color:var(--text-5,#bdbdbd);font-weight:600}'
    + '.dg-seo-home h2{font-size:14px;margin:14px 0 4px;color:var(--text-5,#bdbdbd);font-weight:600}.dg-seo-home h2 a{color:inherit;text-decoration:none}'
    + '.dg-seo-home ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:6px 16px}.dg-seo-home p{margin:0}'
    + '.dg-seo-home a{display:inline-block;min-height:24px;line-height:24px;color:var(--text-4,#ccc);text-decoration:underline;text-decoration-color:rgba(var(--fg-rgb,255,255,255),.3);text-underline-offset:3px}.dg-seo-home a:hover{text-decoration-color:currentColor}.dg-seo-home h2 a,.dg-seo-home .nav a{text-decoration:none}.dg-seo-home small{margin-left:3px;opacity:.75}'
    + '.dg-seo-home .nav a{margin-right:12px;white-space:nowrap}';

function createRenderer(o) {
    const esc = o.esc;
    const brand = o.brand || BRAND;
    const imgPath = (size, p) => (p ? '/api/tmdb-image/' + size + p : '');
    const iso = (t) => (t > 0 ? new Date(t).toISOString().replace(/\.\d{3}Z$/, '+00:00') : '');

    const trunc = F.trunc;
    // 描述里的「E视界目前有 N 条线路可以在线播放，最近更新于…。」(只有一条线路就不写)
    const linesFact = (c) => (c.lines > 1 ? brand + '目前有' + c.lines + '条线路可以在线播放' + (c.updDay ? '，最近更新于' + F.dateCn(c.updDay) : '') + '。' : '');
    // 「演员还有C、D、E。」(前两位开头那句已经写了)
    function moreCast(c) {
        const n = (c.cast || []).slice(2, 6).map((x) => x.name).filter(F.readable);
        return n.length ? (c.cat === 'anime' ? '配音还有' : c.cat === 'variety' ? '出演的还有' : '演员还有') + n.join('、') + '。' : '';
    }
    function jsonLd(obj) { return '<script type="application/ld+json">' + JSON.stringify(obj).replace(/</g, LT_ESC) + '</script>'; }
    const playHref = (name, ep) => '/?play=' + encodeURIComponent(name) + (ep ? '&ep=' + encodeURIComponent(ep) : '');
    // 播放按钮用表单,不用链接:点了打开的网址和 playHref 一样(没有脚本也能用),但搜索引擎只跟着 <a href> 走,不会来抓。
    //   写成链接时带了 nofollow 谷歌照样抓(2026-12 后台 783 个「备用网页(有适当的规范标记)」全是 /?play=):
    //   /?play= 是播放器,每部片、每一集都多抓一个 300 多 KB 的空壳,占掉新页面的抓取次数
    function playForm(name, ep, label, cls) {
        return '<form class="pf" action="/" method="get" rel="nofollow"><input type="hidden" name="play" value="' + esc(name) + '">'
            + (ep ? '<input type="hidden" name="ep" value="' + esc(ep) + '">' : '') + '<button type="submit" class="' + (cls || 'play') + '">' + esc(label) + '</button></form>';
    }

    function nav(active) {
        let h = '<header class="top"><a class="logo" href="/">' + esc(brand) + '</a><a href="/today"' + (active === 'today' ? ' aria-current="page"' : '') + '>今日更新</a>';
        for (const c of HUB_ORDER) h += '<a href="/category/' + c + '"' + (active === c ? ' aria-current="page"' : '') + '>' + CAT_LABEL[c] + '</a>';
        return h + '</header>';
    }
    function foot() {
        let h = '<footer><p><a href="/">' + esc(brand) + '首页</a><a href="/today">今日更新</a>';
        for (const c of HUB_ORDER) h += '<a href="/category/' + c + '">' + CAT_LABEL[c] + '</a>';
        return h + '</p></footer>';
    }
    function crumbs(items) {
        // items: [{name, href?}],最后一项是当前页(不带链接)
        return '<nav class="bc" aria-label="面包屑">' + items.map((x) => (x.href ? '<a href="' + esc(x.href) + '">' + esc(x.name) + '</a>' : '<span>' + esc(x.name) + '</span>')).join(' › ') + '</nav>';
    }
    function crumbLd(site, items) {
        return { '@type': 'BreadcrumbList', itemListElement: items.map((x, i) => ({ '@type': 'ListItem', position: i + 1, name: x.name, item: site + (x.href || x.self) })) };
    }
    const person = (n) => ({ '@type': 'Person', name: n });
    // 入口页 / 演员页链接(lib/seo/hubs 的 linksForTitle;只有能被收录的才在里面):缺的字段补成空数组
    function linksOf(x) {
        const arr = (v) => (Array.isArray(v) ? v.filter((y) => y && typeof y.href === 'string' && y.href.startsWith('/')) : []);
        return { regions: arr(x && x.regions), years: arr(x && x.years), genres: arr(x && x.genres), cast: arr(x && x.cast) };
    }
    // 有地址就包成链接(文字一律转义)
    const lk = (t, href) => (href ? '<a href="' + esc(href) + '">' + esc(t) + '</a>' : esc(t));
    const hrefIn = (list, f) => (list.find(f) || {}).href || '';
    // 演员页地址:有人物 id 的按 id 对(重名的不会链错),没有 id 的按名字
    const castHref = (L, x) => hrefIn(L.cast, (p) => (x && x.id ? p.id === x.id : !!x && p.name === x.name));
    // 面包屑:首页 › 分类 › (地区入口)› …
    const crumbHead = (c, catLabel, catHref) => [{ name: '首页', href: '/' }, { name: catLabel, href: catHref }].concat(c.region && c.region.href && c.region.name ? [{ name: c.region.name, href: c.region.href }] : []);
    function posterImg(p, alt) {
        return '<img class="poster" src="' + esc(imgPath('w342', p)) + '" srcset="' + esc(imgPath('w342', p)) + ' 342w, ' + esc(imgPath('w500', p)) + ' 500w"'
            + ' sizes="(min-width:720px) 230px, 160px" width="342" height="513" alt="' + esc(alt) + '" fetchpriority="high">';
    }
    // 集数列表:有分集页的链过去,没有的只写字(不再放一大堆 nofollow 的 /?play= 链接)
    function epList(eps, cur) {
        let h = '<ul class="eps">';
        for (const e of eps) {
            if (e.gap) { h += '<li><span>…</span></li>'; continue; }
            if (cur && e.e === cur) h += '<li><span class="cur">第' + e.e + '集</span></li>';
            else if (e.href) h += '<li><a class="pg" href="' + esc(e.href) + '">第' + e.e + '集</a></li>';
            else h += '<li><span>第' + e.e + '集</span></li>';
        }
        return h + '</ul>';
    }
    function qaHtml(name, list) {
        if (!list.length) return '';
        let h = '<section><h2>《' + esc(name) + '》常见问题</h2><dl class="qa">';
        for (const [qq, aa] of list) h += '<dt>' + esc(qq) + '</dt><dd>' + esc(aa) + '</dd>';
        return h + '</dl></section>';
    }
    // 排期那半句:「下一集（第13集）预计11月30日播出；最近四周一般每周一、周三更新」
    function schedText(c) {
        const out = [];
        if (c.next && c.next.day) out.push((c.cat === 'variety' ? '下一期' : '下一集' + (c.next.ep > 0 && c.next.ep < 10000 ? '（第' + c.next.ep + '集）' : '')) + '预计' + F.mdCn(c.next.day) + '播出');
        if (c.weekdays) out.push('最近四周一般' + c.weekdays + '更新');
        return out.join('；');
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
        h += '<meta name="theme-color" content="#141414"><link rel="icon" href="/libs/img/favicon-64.png" type="image/png">';
        if (p.canonical) {
            h += '<meta property="og:site_name" content="' + esc(brand) + '"><meta property="og:locale" content="zh_CN">'
                + '<meta property="og:type" content="' + esc(p.ogType || 'website') + '"><meta property="og:title" content="' + esc(p.ogTitle || p.title) + '">'
                + '<meta property="og:url" content="' + esc(p.canonical) + '">';
            if (p.desc) h += '<meta property="og:description" content="' + esc(p.desc) + '">';
            if (p.image) h += '<meta property="og:image" content="' + esc(p.image) + '"><meta name="twitter:card" content="summary">';
            if (p.modified) h += '<meta property="og:updated_time" content="' + esc(p.modified) + '">';
        }
        for (const x of p.ld || []) h += jsonLd(x);
        h += '<style>' + CSS + '</style></head><body>' + nav(p.active) + '<main>' + p.body + '</main>' + foot() + VISIT_JS + '</body></html>';
        return h;
    }

    // ---------- 落地页 ----------
    // c = { site, canonical, path, type, cat, id, name, year, date, overview, poster, genres[中文], countries[中文], countryCodes[], runtime,
    //       nSeasons, nEpisodes, total, st (facts.statusOf), cast[{id, name, role}], directors[], alt[], sameAs[], lang, mt,
    //       latest: {ep, remarks, done, season, t} | null, play, lines, updDay, next: {day, ep} | null, weekdays,
    //       seasons: [{n, label, href, play, note, eps:[{e, href} | {gap}]}](play = 没有能收录的季页时,直接给这一季的播放键), seasonLd: [{n, count, href}],
    //       related: [{href, name, year, poster}], lite,
    //       links: hubs.linksForTitle() 的结果 | null(信息行 / 演员名链到入口 / 演员页), region: {name, href} | null(面包屑里的地区入口) }
    function landing(c) {
        const catLabel = CAT_LABEL[c.cat] || (c.type === 'movie' ? '电影' : '电视剧');
        const L = linksOf(c.links);
        const y = c.year ? '（' + c.year + '）' : '';
        const st = c.st || { text: '' };
        const kind = c.type === 'movie' ? '高清完整版在线观看' : c.cat === 'variety' ? '在线观看' : '全集在线观看';
        // 标题:查询词在前,放不下时依次去掉类型 / 年份 / 集数状态 / 「全集」
        const ks = F.kindShort({ type: c.type, cat: c.cat, countries: c.countryCodes, genres: c.genres });
        let cands;
        if (c.type === 'movie') cands = (ks ? [c.name + y + kind + ' - ' + ks] : []).concat([c.name + y + kind, c.name + kind, c.name + y + '在线观看', c.name + ' 在线观看']);
        else if (c.cat === 'variety') {
            const nw = st.fresh ? '最新一期' : '', s = nw ? ' - ' + nw : '';
            cands = (ks ? [c.name + y + kind + ' - ' + ks + nw] : []).concat([c.name + y + kind + s, c.name + kind + s, c.name + y + kind, c.name + ' 在线观看']);
        } else {
            const s = st.text ? ' - ' + st.text : ks ? ' - ' + ks : '';
            cands = [c.name + y + kind + s, c.name + kind + s, c.name + y + kind, c.name + kind, c.name + ' 在线观看'];
        }
        const head = F.fit(cands, TITLE_MAX);
        const title = head + ' | ' + brand;
        const kp = F.kindPhrase({ type: c.type, cat: c.cat, year: c.year, countries: c.countryCodes, genres: c.genres });
        const cp = F.castPhrase((c.cast || []).map((x) => x.name), c.cat);
        // 描述:「免费在线观看《名》全集，更新至第N集。」+「2023年国产剧，胡歌、马伊琍主演。」+ 简介(滤词)
        const lead = c.type === 'movie' ? '免费在线观看《' + c.name + '》高清完整版。'
            : c.cat === 'variety' ? '免费在线观看《' + c.name + '》' + (st.fresh ? '最新一期' : '') + '。'
                : '免费在线观看《' + c.name + '》全集' + (st.text ? '，' + st.text : '') + '。';
        const factLine = kp + (cp ? '，' + cp : '') + '。';
        // 简介短的补:排期 → 导演 / 主创 → 片长 → 几季几集 → 别的演员 → 又名 → 几条线路、哪天更新的
        const when = c.type === 'movie' ? '' : schedText(c), who = (c.directors || []).filter(F.readable).slice(0, 2).join('、');
        const zh = /^(?:CN|HK|TW|MO)$/.test((c.countryCodes || [])[0] || ''), alt = (c.alt || []).filter((x) => F.readable(x) && !F.RACY.test(x) && !(zh && F.isPinyin(x))).slice(0, 2).join('、');
        const desc = F.descText(lead + factLine, c.overview, [
            when ? when + '。' : '',
            who ? (c.type === 'movie' ? '导演' : '主创') + who + '。' : '',
            c.runtime > 0 ? (c.type === 'movie' ? '片长' : '每集约') + c.runtime + '分钟。' : '',
            c.type === 'movie' ? '' : c.nSeasons > 1 ? '共' + c.nSeasons + '季' + (c.total ? c.total + '集' : '') + '。' : c.total && !(st.done && st.ep === c.total) ? '共' + c.total + '集。' : '',
            moreCast(c), alt ? '又名：' + alt + '。' : '', linesFact(c),
        ]);
        const image = c.poster ? c.site + imgPath('w500', c.poster) : '';
        const items = crumbHead(c, catLabel, '/category/' + (c.cat || (c.type === 'movie' ? 'movie' : 'tv'))).concat([{ name: c.name, self: c.path }]);
        const count = c.type === 'movie' ? '' : c.nSeasons > 1 ? '共' + c.nSeasons + '季' + (c.total ? ' · ' + c.total + '集' : '') : c.total ? '共' + c.total + '集' : '';

        const node = { '@type': c.type === 'movie' ? 'Movie' : 'TVSeries', name: c.name, url: c.canonical };
        if (c.alt && c.alt.length) node.alternateName = c.alt.slice(0, 8);
        if (c.overview) node.description = trunc(c.overview, 300);
        if (image) node.image = image;
        if (c.date) {
            node.datePublished = c.date;
            if (c.type === 'movie') node.dateCreated = c.date; else node.startDate = c.date;
        }
        if (c.mt > 0) node.dateModified = iso(c.mt);
        if (c.genres && c.genres.length) node.genre = c.genres.slice(0, 6);
        if (c.countries && c.countries.length) node.countryOfOrigin = c.countries.map((n) => ({ '@type': 'Country', name: n }));
        if (c.lang) node.inLanguage = c.lang;
        if (c.cast && c.cast.length) node.actor = c.cast.slice(0, 10).map((x) => { const p = person(x.name), h = castHref(L, x); if (h) p.url = c.site + h; return p; });
        // 剧的 created_by 是主创(编剧 / 原作者常在里面),不是导演
        if (c.directors && c.directors.length) node[c.type === 'movie' ? 'director' : 'creator'] = c.directors.map(person);
        if (c.sameAs && c.sameAs.length) node.sameAs = c.sameAs;
        if (c.type === 'movie') { if (c.runtime > 0) node.duration = 'PT' + c.runtime + 'M'; }
        else {
            if (c.nSeasons > 0) node.numberOfSeasons = c.nSeasons;
            if (c.total > 0) node.numberOfEpisodes = c.total;
            if (c.seasonLd && c.seasonLd.length > 1) {
                node.containsSeason = c.seasonLd.map((s) => {
                    const x = { '@type': 'TVSeason', seasonNumber: s.n, name: F.seasonLabel(s.n) };
                    if (s.count > 0) x.numberOfEpisodes = s.count;
                    if (s.href) x.url = c.site + s.href;
                    return x;
                });
            }
        }
        const ld = [{ '@context': 'https://schema.org', '@graph': [node, crumbLd(c.site, items)] }];

        let b = crumbs(items) + '<article><div class="hero">';
        if (c.poster) b += posterImg(c.poster, c.name + '海报');
        b += '<div class="info"><h1>' + esc(c.name + y) + '<span class="k">' + esc(kind) + '</span></h1>';
        // 副标题:标题里的卖点(更新至第N集 / 全N集)原样写在页面上
        let sub = '';
        if (c.type === 'movie') sub = '高清完整版' + (c.runtime > 0 ? ' · 片长' + c.runtime + '分钟' : '');
        else if (c.cat === 'variety') { const r = c.latest && c.latest.remarks ? F.normRemarks(c.latest.remarks) : ''; sub = r ? '最近更新：' + r : c.updDay && st.fresh ? '最近更新：' + F.dateCn(c.updDay) : ''; }
        else sub = st.text + (st.text && st.done ? ' · 已完结' : '');
        if (sub) b += '<p class="upd">' + esc(sub) + '</p>';
        // 信息行:年份 / 地区 / 类型能链到入口页的就链(「2025年国产剧」「国产剧」「悬疑剧」),别的照旧只写字
        const yHref = c.year ? hrefIn(L.years, (x) => x.text === String(c.year)) : '';
        const meta = [c.year ? lk(String(c.year), yHref) : '',
            (c.countries || []).map((n) => lk(n, hrefIn(L.regions, (x) => x.text === n))).join(' / '),
            (c.genres || []).slice(0, 4).map((g) => lk(g, hrefIn(L.genres, (x) => Array.isArray(x.match) && x.match.indexOf(g) >= 0))).join(' / '), esc(count),
            esc(c.type === 'movie' ? (c.runtime > 0 ? '片长 ' + c.runtime + ' 分钟' : '') : (c.runtime > 0 ? '每集约 ' + c.runtime + ' 分钟' : ''))].filter(Boolean);
        if (meta.length) b += '<p class="meta">' + meta.join(' · ') + '</p>';
        if (c.alt && c.alt.length) b += '<p class="meta">又名：' + esc(c.alt.slice(0, 8).join(' / ')) + '</p>';
        b += playForm(c.play, '', '▶ 立即播放');
        b += '<p class="note">' + esc(LOGIN_LINE) + '</p></div></div>';

        // 开头一段:这部是什么 + 我们这里的情况(线路、更新到哪、什么时候更新)—— 每一句都来自数据,没有的不写
        let s1 = '《' + c.name + '》是' + kp;
        if (c.type === 'movie') {
            if (c.directors && c.directors.length) s1 += '，' + c.directors.slice(0, 2).join('、') + '执导';
            if (c.runtime > 0) s1 += '，片长' + c.runtime + '分钟';
        } else if (c.nSeasons > 1) s1 += '，共' + c.nSeasons + '季' + (c.total ? c.total + '集' : '');
        else if (c.total) s1 += '，共' + c.total + '集';
        if (cp) s1 += '，' + cp;
        let s2 = brand + (c.lines > 1 ? '目前有 ' + c.lines + ' 条线路可以播放' : '可以在线观看');
        if (st.text) s2 += '，' + st.text + (st.done ? '，已完结' : '');
        if (c.updDay) s2 += '，最近一次更新在' + F.dateCn(c.updDay);
        const sched = st.done ? '' : schedText(c);
        b += '<p class="lead">' + esc(s1 + '。' + s2 + '。' + (sched ? sched + '。' : '')) + '</p>';

        if (c.overview) b += '<section><h2>《' + esc(c.name) + '》剧情简介</h2><p class="ov">' + esc(c.overview) + '</p></section>';
        if ((c.directors && c.directors.length) || (c.cast && c.cast.length)) {
            b += '<section><h2>《' + esc(c.name) + '》演员表</h2>';
            if (c.directors && c.directors.length) b += '<p>' + (c.type === 'movie' ? '导演' : '主创') + '：' + esc(c.directors.join(' / ')) + '</p>';
            if (c.cast && c.cast.length) {
                b += '<p class="ppl">' + (c.cat === 'anime' ? '配音' : c.cat === 'variety' ? '成员' : '主演') + '：' + c.cast.map((x) => {
                    const r = F.roleText(x.role);
                    return lk(x.name, castHref(L, x)) + (r ? '<small style="color:#8c8c8c">（' + esc(r) + '）</small>' : '');
                }).join('、') + '</p>';
            }
            b += '</section>';
        }
        if (c.seasons && c.seasons.length) {
            b += '<section id="eps"><h2>《' + esc(c.name) + '》分集</h2>';
            for (const s of c.seasons) {
                if (c.seasons.length > 1 || s.n > 1) b += '<h3>' + (s.href ? '<a href="' + esc(s.href) + '">' + esc(s.label) + '</a>' : esc(s.label)) + '</h3>';
                if (s.note) b += '<p class="note">' + esc(s.note) + '</p>';
                if (s.play) b += playForm(s.play, '', '▶ 播放' + F.seasonLabel(s.n), 'sp');
                if (s.eps && s.eps.length) b += epList(s.eps);
            }
            b += '</section>';
        }
        b += qaHtml(c.name, landingQa(c, st));
        if (c.related && c.related.length) b += '<section><h2>和《' + esc(c.name) + '》类似的' + esc(catLabel) + '</h2>' + grid(c.related) + '</section>';
        b += '</article>';
        return layout({
            site: c.site, title, desc, canonical: c.canonical, ogType: c.type === 'movie' ? 'video.movie' : 'video.tv_show', image, ld, body: b,
            ogTitle: head, active: c.cat, modified: iso(c.mt),
        });
    }
    // 问答:只答数据里有的(在哪看 / 更新到第几集 / 什么时候更新 / 一共多少集 / 片长 / 主演),最多 5 个
    function landingQa(c, st) {
        const N = '《' + c.name + '》';
        const out = [[N + '在哪里看？', '可以在' + brand + '在线观看' + N + (c.lines > 1 ? '，目前有 ' + c.lines + ' 条线路' : '') + '，点上面的「立即播放」就能看。']];
        const sl = st.season > 1 ? F.seasonLabel(st.season) : '';
        if (c.type !== 'movie' && c.cat !== 'variety') {
            if (st.ep && !st.done) out.push([N + '更新到第几集了？', sl + '已更新至第' + st.ep + '集' + (c.updDay ? '（' + F.dateCn(c.updDay) + '）' : '') + '。']);
            const when = st.done ? '' : schedText(c);
            if (when) out.push([N + '什么时候更新？', when + '。']);
            let tot = '';
            if (st.done && st.ep) tot = sl + '全' + st.ep + '集，已完结。' + (c.nSeasons > 1 ? '全剧共' + c.nSeasons + '季' + (c.total ? c.total + '集' : '') + '。' : '');
            else if (c.nSeasons > 1) tot = '共' + c.nSeasons + '季' + (c.total ? c.total + '集' : '') + (st.ep ? '，' + st.text : '') + '。';
            else if (c.total) tot = '共' + c.total + '集' + (st.ep && !st.done ? '，目前更新到第' + st.ep + '集' : '') + '。';
            else if (st.done && st.text) tot = st.text + '，已完结。';
            if (tot) out.push([N + '一共多少集？', tot]);
        }
        if (c.cat === 'variety') {
            const r = c.latest && c.latest.remarks ? F.normRemarks(c.latest.remarks) : '';
            const day = /\d{4}年\d{1,2}月\d{1,2}日/.test(r) ? r.match(/\d{4}年\d{1,2}月\d{1,2}日/)[0] : st.fresh && c.updDay ? F.dateCn(c.updDay) : '';
            const when = schedText(c);
            if (day) out.push([N + '最新一期是哪天？', '最近一期是' + day + '更新的' + (when ? '；' + when : '') + '。']);
            else if (when) out.push([N + '什么时候更新？', when + '。']);
        }
        if (c.type === 'movie' && c.runtime > 0) out.push([N + '片长多少？', '片长' + c.runtime + '分钟。']);
        const people = (c.cast || []).slice(0, 4);
        if (people.length) {
            const q = c.cat === 'anime' ? '配音演员有谁？' : c.cat === 'variety' ? '有哪些成员？' : '主演是谁？';
            out.push([N + q, people.map((x) => { const r = F.roleText(x.role); return x.name + (r ? '（' + r + '）' : ''); }).join('、') + (c.cast.length > 4 ? '等' : '') + '。']);
        }
        return out.slice(0, 5);
    }

    // ---------- 季页(/tv/:id/season/:n,只有好几季、这一季有片源的剧才有)----------
    // c = { site, canonical, path, seriesPath, cat, name, year, season, count, air, overview, poster, st: {text, done}, play, lines, updDay,
    //       eps: [{e, href} | {gap}], seasons: [{n, href, cur}], cast[], genres[], countries[], countryCodes[], robots, mt, epLd: [{e, name, href}],
    //       region: {name, href} | null(面包屑里的地区入口) }
    function seasonPage(c) {
        const catLabel = CAT_LABEL[c.cat] || '电视剧';
        const sl = F.seasonLabel(c.season);
        const nm = c.name + ' ' + sl;
        const y = c.year ? '（' + c.year + '）' : '';
        const st = c.st || { text: '' };
        const s = st.text ? ' - ' + st.text : '';
        const head = F.fit([nm + y + '全集在线观看' + s, nm + '全集在线观看' + s, nm + y + '全集在线观看', nm + '全集在线观看', nm + ' 在线观看'], TITLE_MAX);
        const title = head + ' | ' + brand;
        const cp = F.castPhrase((c.cast || []).map((x) => x.name), c.cat);
        const fact = '《' + c.name + '》' + sl + (c.air ? '于' + F.dateCn(c.air) + '开播' : '') + (c.count ? '，共' + c.count + '集' : '') + (cp ? '，' + cp : '') + '。';
        const kp = F.kindShort({ type: 'tv', cat: c.cat, countries: c.countryCodes, genres: c.genres });
        const lead = '免费在线观看《' + c.name + '》' + sl + '全集' + (st.text ? '，' + st.text : '') + '。';
        const desc = F.descText(c.overview ? lead : lead + fact, c.overview, [c.overview ? fact : '', kp ? '《' + c.name + '》是' + kp + '。' : '', moreCast(c), linesFact(c)]);
        const image = c.poster ? c.site + imgPath('w500', c.poster) : '';
        const items = crumbHead(c, catLabel, '/category/' + (c.cat || 'tv')).concat([{ name: c.name, href: c.seriesPath }, { name: sl, self: c.path }]);
        const node = {
            '@type': 'TVSeason', name: nm, seasonNumber: c.season, url: c.canonical,
            partOfSeries: { '@type': 'TVSeries', name: c.name, url: c.site + c.seriesPath },
        };
        if (c.count > 0) node.numberOfEpisodes = c.count;
        if (c.air) { node.datePublished = c.air; node.startDate = c.air; }
        if (c.overview) node.description = trunc(c.overview, 300);
        if (image) node.image = image;
        if (c.mt > 0) node.dateModified = iso(c.mt);
        if (c.epLd && c.epLd.length) node.episode = c.epLd.slice(0, 60).map((e) => ({ '@type': 'TVEpisode', episodeNumber: e.e, name: e.name || '第' + e.e + '集', url: c.site + e.href }));
        const ld = [{ '@context': 'https://schema.org', '@graph': [node, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<article><div class="hero">';
        if (c.poster) b += posterImg(c.poster, nm + '海报');
        b += '<div class="info"><h1>' + esc(nm + y) + '<span class="k">全集在线观看</span></h1>';
        if (st.text) b += '<p class="upd">' + esc(st.text + (st.done ? ' · 已完结' : '')) + '</p>';
        const meta = [c.air ? c.air.slice(0, 4) : '', (c.countries || []).join(' / '), (c.genres || []).slice(0, 4).join(' / '), c.count ? '共' + c.count + '集' : ''].filter(Boolean);
        if (meta.length) b += '<p class="meta">' + esc(meta.join(' · ')) + '</p>';
        b += playForm(c.play, '', '▶ 立即播放');
        b += '<p class="note">' + esc(LOGIN_LINE) + '</p></div></div>';
        let s2 = brand + (c.lines > 1 ? '目前有 ' + c.lines + ' 条线路可以播放' + sl : '可以在线观看' + sl);
        if (st.text) s2 += '，' + st.text + (st.done ? '，已完结' : '');
        if (c.updDay) s2 += '，最近一次更新在' + F.dateCn(c.updDay);
        b += '<p class="lead">' + esc(fact + s2 + '。') + '</p>';
        if (c.overview) b += '<section><h2>《' + esc(c.name) + '》' + esc(sl) + '剧情简介</h2><p class="ov">' + esc(c.overview) + '</p></section>';
        if (c.eps && c.eps.length) b += '<section id="eps"><h2>《' + esc(c.name) + '》' + esc(sl) + '分集</h2>' + epList(c.eps) + '</section>';
        if (c.seasons && c.seasons.length > 1) {
            b += '<section><h2>《' + esc(c.name) + '》全部季</h2><nav class="tabs" aria-label="分季">';
            for (const x of c.seasons) b += x.cur ? '<a class="on" aria-current="page" href="' + esc(x.href) + '">' + esc(F.seasonLabel(x.n)) + '</a>' : '<a href="' + esc(x.href) + '">' + esc(F.seasonLabel(x.n)) + '</a>';
            b += '<a href="' + esc(c.seriesPath) + '">' + esc(c.name) + ' 全部</a></nav></section>';
        }
        b += '</article>';
        return layout({ site: c.site, title, desc, canonical: c.canonical, robots: c.robots, ogType: 'video.tv_show', image, ld, body: b, ogTitle: head, active: c.cat, modified: iso(c.mt) });
    }

    // ---------- 分集页 ----------
    // c = { site, canonical, path, seriesPath, seasonPath, cat, name, year, season, ep, epName, overview, air, runtime, poster, still, play, prev, next, nav: [{e, href}],
    //       cast[], genres[], countryCodes[], lines, region: {name, href} | null }
    function episode(c) {
        const catLabel = CAT_LABEL[c.cat] || '电视剧';
        const sLabel = c.season > 1 ? F.seasonLabel(c.season) : '';
        const head = c.name + ' ' + (sLabel ? sLabel + ' ' : '') + '第' + c.ep + '集剧情';
        // 标题短的后面接集名 / 类型:「繁花 第3集剧情「集名」在线观看 - 国产剧」
        const kc = { type: 'tv', cat: c.cat, year: c.year, countries: c.countryCodes, genres: c.genres }, ks = F.kindShort(kc) ? ' - ' + F.kindShort(kc) : '';
        const en = c.epName && !F.hasBanned(c.epName) ? '「' + c.epName + '」' : '';
        const title = F.fit((en ? [head + en + '在线观看' + ks, head + en + '在线观看'] : []).concat([head + ' 在线观看' + ks, head + ' 在线观看']), TITLE_MAX) + ' | ' + brand;
        const cp = F.castPhrase((c.cast || []).map((x) => x.name), c.cat);
        const desc = F.descText('免费在线观看《' + c.name + '》' + sLabel + '第' + c.ep + '集' + en + '。', c.overview, [
            c.air ? F.dateCn(c.air) + '播出' + (c.runtime > 0 ? '，片长' + c.runtime + '分钟' : '') + '。' : c.runtime > 0 ? '本集片长' + c.runtime + '分钟。' : '',
            '《' + c.name + '》是' + F.kindPhrase(kc) + (cp ? '，' + cp : '') + '。', moreCast(c), linesFact(c),
        ]);
        const image = c.still ? c.site + imgPath('w300', c.still) : c.poster ? c.site + imgPath('w500', c.poster) : '';
        const items = crumbHead(c, catLabel, '/category/' + (c.cat || 'tv')).concat([{ name: c.name, href: c.seriesPath }]);
        if (c.seasonPath) items.push({ name: F.seasonLabel(c.season), href: c.seasonPath });
        items.push({ name: (c.seasonPath ? '' : sLabel) + '第' + c.ep + '集', self: c.path });
        const season = { '@type': 'TVSeason', seasonNumber: c.season };
        if (c.seasonPath) season.url = c.site + c.seasonPath;
        const node = {
            '@type': 'TVEpisode', name: c.epName || '第' + c.ep + '集', episodeNumber: c.ep, url: c.canonical,
            description: trunc(c.overview, 300),
            partOfSeason: season,
            partOfSeries: { '@type': 'TVSeries', name: c.name, url: c.site + c.seriesPath },
        };
        if (c.air) node.datePublished = c.air;
        if (c.runtime > 0) node.duration = 'PT' + c.runtime + 'M';
        if (image) node.image = image;
        const ld = [{ '@context': 'https://schema.org', '@graph': [node, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<article>';
        if (c.still) b += '<img class="still" src="' + esc(imgPath('w300', c.still)) + '" width="300" height="169" alt="' + esc(c.name + sLabel + '第' + c.ep + '集剧照') + '" fetchpriority="high">';
        b += '<h1>' + esc(head) + '</h1>';
        const meta = [c.epName ? '本集：' + c.epName : '', c.air ? '播出日期 ' + c.air : '', c.runtime > 0 ? '片长 ' + c.runtime + ' 分钟' : '', c.year ? c.name + '（' + c.year + '）' : ''].filter(Boolean);
        if (meta.length) b += '<p class="meta">' + esc(meta.join(' · ')) + '</p>';
        b += playForm(c.play, '第' + c.ep + '集', '▶ 播放第' + c.ep + '集');
        b += '<p class="note">' + esc(LOGIN_LINE) + '</p>';
        b += '<section><h2>《' + esc(c.name) + '》' + esc(sLabel) + '第' + c.ep + '集剧情介绍</h2><p class="ov">' + esc(c.overview) + '</p></section>';
        b += '<nav class="pn" aria-label="上一集 / 下一集">';
        if (c.prev) b += '<a rel="prev" href="' + esc(c.prev.href) + '">‹ 第' + c.prev.e + '集' + (c.prev.name ? ' ' + esc(c.prev.name) : '') + '</a>';
        b += '<a href="' + esc(c.seasonPath || c.seriesPath + '#eps') + '">' + esc(c.name) + (c.seasonPath ? ' ' + esc(F.seasonLabel(c.season)) : '') + ' 全部分集</a>';
        if (c.next) b += '<a rel="next" href="' + esc(c.next.href) + '">第' + c.next.e + '集' + (c.next.name ? ' ' + esc(c.next.name) : '') + ' ›</a>';
        b += '</nav>';
        if (c.nav && c.nav.length > 1) b += '<section><h2>《' + esc(c.name) + '》' + esc(sLabel) + '分集剧情</h2>' + epList(c.nav, c.ep) + '</section>';
        b += '</article>';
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
    const itemList = (site, list, off) => ({ '@type': 'ItemList', itemListElement: list.map((x, i) => ({ '@type': 'ListItem', position: (off || 0) + i + 1, url: site + x.href, name: x.name })) });

    // ---------- 分类页(/category/:slug)----------
    // c = { site, cat, page, pages, total, items:[{href,name,year,poster,remarks}], offset, yNow(今年) }
    function category(c) {
        const label = CAT_LABEL[c.cat];
        const title = '最新' + label + '在线观看' + (c.page > 1 ? '（第' + c.page + '页）' : '') + ' - ' + (c.yNow || '') + label + '大全' + (c.page > 1 ? '' : '、每日更新') + ' | ' + brand;
        const desc = F.listDesc(brand + '最新' + label + '列表' + (c.page > 1 ? '（第' + c.page + '页）' : '') + '，按最近更新时间排列，' + (c.total ? '共 ' + c.total + ' 部，' : '') + '点开看剧情简介、演员和分集，多条线路在线观看。',
            c.page > 1 ? '这一页有' : '刚更新的有', c.items.map((x) => x.name));
        const base = '/category/' + c.cat;
        const self = c.page > 1 ? base + '?page=' + c.page : base;
        const canonical = c.site + self;
        let head = '';
        if (c.page > 1) head += '<link rel="prev" href="' + esc(c.site + (c.page === 2 ? base : base + '?page=' + (c.page - 1))) + '">';
        if (c.page < c.pages) head += '<link rel="next" href="' + esc(c.site + base + '?page=' + (c.page + 1)) + '">';
        const items = c.page > 1 ? [{ name: '首页', href: '/' }, { name: label, href: base }, { name: '第' + c.page + '页', self }] : [{ name: '首页', href: '/' }, { name: label, self }];
        const page = { '@type': 'CollectionPage', name: '最新' + label + (c.page > 1 ? '（第' + c.page + '页）' : ''), url: canonical, inLanguage: 'zh-CN' };
        if (c.items.length) page.mainEntity = itemList(c.site, c.items, c.offset);
        const ld = [{ '@context': 'https://schema.org', '@graph': [page, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<h1>最新' + esc(label) + (c.page > 1 ? ' <small>第' + c.page + '页</small>' : '') + '</h1>' + tabs(c.cat)
            + '<p class="note">按最近更新时间排列，点开看剧情简介、演员和分集。</p>';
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
    // c = { site, day, blocks: [{title, items:[{href, name, remarks} | {play, name, remarks}(没有落地页的:点了直接播)]}], total }
    function today(c) {
        const md = /^\d{4}-(\d{2})-(\d{2})$/.exec(c.day || '');
        const dl = md ? (+md[1]) + '月' + (+md[2]) + '日' : '';
        const title = '今日更新 - ' + (dl ? dl + ' ' : '') + '电视剧、动漫、综艺、电影在线观看 | ' + brand;
        const desc = F.listDesc(brand + (dl ? dl : '今天') + '更新的电视剧、动漫、综艺和电影' + (c.total ? '，共 ' + c.total + ' 部' : '') + '，按更新时间排列，点开即可在线观看。',
            '包括', c.blocks.flatMap((x) => x.items.slice(0, 3).map((y) => y.name)));
        const canonical = c.site + '/today';
        const items = [{ name: '首页', href: '/' }, { name: '今日更新', self: '/today' }];
        const page = { '@type': 'CollectionPage', name: '今日更新', url: canonical, inLanguage: 'zh-CN' };
        const linked = [];
        for (const blk of c.blocks) for (const x of blk.items) if (x.href && linked.length < 100) linked.push(x);
        if (linked.length) page.mainEntity = itemList(c.site, linked, 0);
        const ld = [{ '@context': 'https://schema.org', '@graph': [page, crumbLd(c.site, items)] }];
        let b = crumbs(items) + '<h1>今日更新' + (dl ? ' <small>' + esc(dl) + '（北京时间）</small>' : '') + '</h1>' + tabs('today');
        if (!c.total) b += '<p>今天还没有更新的内容，稍后再来看看。</p>';
        for (const blk of c.blocks) {
            if (!blk.items.length) continue;
            b += '<section><h2>' + esc(blk.title) + '</h2><ul class="list">';
            for (const x of blk.items) {
                b += '<li>' + (x.play ? playForm(x.play, '', x.name, 'plk') : '<a href="' + esc(x.href) + '">' + esc(x.name) + '</a>') + (x.remarks ? '<small>' + esc(F.normRemarks(x.remarks)) + '</small>' : '') + '</li>';
            }
            b += '</ul></section>';
        }
        return layout({ site: c.site, title, desc, canonical, robots: c.total ? '' : 'noindex,follow', ld, body: b, active: 'today' });
    }

    // ---------- 首页目录(SPA #app 后面,真人也看得到;只有片库里能播的片子)----------
    // c = { cats: [{cat, items: [{href, name, year}]}], today: 有没有追剧日历(没有就不链 /today),
    //       nav: [{label, href}](热播榜 + 主要的地区入口,lib/seo/hubs 的 navLinks;没有就不写这一行) } → '' 表示什么都没有
    function home(c) {
        const cats = (c.cats || []).filter((x) => x.items && x.items.length);
        if (!cats.length) return '';
        let h = '<style>' + HOME_CSS + '</style><section class="dg-seo-home" aria-label="影视目录"><h1>' + esc(brand) + ' - 电视剧、电影、动漫、综艺在线观看</h1>'
            + '<p class="nav">' + (c.today ? '<a href="/today">今日更新</a>' : '');
        for (const k of HUB_ORDER) h += '<a href="/category/' + k + '">' + CAT_LABEL[k] + '</a>';
        h += '</p>';
        const nav = (Array.isArray(c.nav) ? c.nav : []).filter((x) => x && x.href && x.label);
        if (nav.length) h += '<p class="nav">' + nav.map((x) => '<a href="' + esc(x.href) + '">' + esc(x.label) + '</a>').join('') + '</p>';
        for (const x of cats) {
            h += '<h2><a href="/category/' + x.cat + '">最近更新的' + CAT_LABEL[x.cat] + '</a></h2><ul>';
            for (const t of x.items) h += '<li><a href="' + esc(t.href) + '">' + esc(t.name) + '</a>' + (t.year ? '<small>' + t.year + '</small>' : '') + '</li>';
            h += '<li><a href="/category/' + x.cat + '">更多' + CAT_LABEL[x.cat] + ' ›</a></li></ul>';
        }
        return h + '</section>';
    }

    // ---------- 404 / 410 / 503 ----------
    // x(可选,落地页才有)= { name, year, kw, series, related: [{href, name, year, poster}] }:TMDB 认得、片库里没片源的片子 ——
    //   还是 404 + noindex,但写出片名,给「站内搜」按钮(kw = 去掉续集号 / 副标题的词)和片库里相近的片子
    //   series(lib/seo/series 人工核对的系列表)= { self, items }:self = 这部本站其实有(资源站叫别的名字)→ 直接给播放;
    //   items = 同系列本站能看的 → 列 片名 + 年份 + 播放链接(不放海报)。页面照旧 404 + noindex
    function notFound(site, x) {
        if (!x || !x.name) {
            const b = '<h1>没有找到这个页面</h1><p>链接可能写错了，或者这部片子暂时不在片库里。</p>' + tabs('') + '<p><a class="play" href="/">回到首页</a></p>';
            return layout({ site, title: '页面不存在 | ' + brand, robots: 'noindex,follow', body: b });
        }
        const kw = x.kw || x.name;
        const sr = x.series && (x.series.self || (x.series.items && x.series.items.length)) ? x.series : null;
        const self = sr && sr.self;
        const items = (sr && sr.items) || [];
        let b = '<h1>《' + esc(x.name) + '》' + (x.year ? '<small>（' + x.year + '）</small>' : '') + (self ? '' : '暂时没有片源') + '</h1>';
        if (self) {
            b += '<p>本站能看这部，资源站里叫「' + esc(self.play) + '」。</p>'
                + '<p><a class="play" href="' + esc(playHref(self.play)) + '" rel="nofollow">▶ 立即播放</a></p>';
        } else {
            b += '<p>本站接入的资源站里暂时还没有这部片子。' + (items.length ? '同系列下面几部本站能直接看，也可以在站内搜一搜。' : '可以在站内搜一搜别的版本、同系列，或者看看下面片库里相近的片子。') + '</p>';
        }
        if (items.length) {
            b += '<section><h2>' + (self ? '同系列本站还能看' : '同系列本站能看') + '</h2><ul class="list">';
            for (const it of items) {
                b += '<li><a href="' + esc(playHref(it.play)) + '" rel="nofollow">▶ 《' + esc(it.name) + '》</a><small>' + (it.year || '')
                    + (it.play !== it.name ? (it.year ? ' · ' : '') + '资源站叫「' + esc(it.play) + '」' : '') + '</small></li>';
            }
            b += '</ul></section>';
        }
        b += '<p><a class="play" href="' + esc('/?search=' + encodeURIComponent(kw)) + '" rel="nofollow">在站内搜「' + esc(kw) + '」</a></p>';
        if (x.related && x.related.length) b += '<section><h2>片库里相近的片子</h2>' + grid(x.related) + '</section>';
        b += '<h2>随便逛逛</h2>' + tabs('') + '<p><a href="/">回到首页</a></p>';
        return layout({ site, title: '《' + trunc(x.name, TITLE_MAX - 6) + '》' + (self ? '' : '暂无片源') + ' | ' + brand, robots: 'noindex,follow', body: b });
    }
    function gone(site) {
        const b = '<h1>这部片子已下架</h1><p>按相关方的要求，本站不再提供这部片子。可以看看别的：</p>' + tabs('') + '<p><a class="play" href="/">回到首页</a></p>';
        return layout({ site, title: '内容已下架 | ' + brand, robots: 'noindex,follow', body: b });
    }
    function unavailable(site) {
        const b = '<h1>页面暂时打不开</h1><p>影片资料服务暂时连不上，请过一两分钟再刷新。</p>' + tabs('') + '<p><a class="play" href="/">回到首页</a></p>';
        return layout({ site, title: '请稍后再试 | ' + brand, robots: 'noindex,follow', body: b });
    }

    return { landing, seasonPage, episode, category, today, home, notFound, gone, unavailable, trunc, playHref, imgPath };
}

module.exports = { createRenderer, CAT_LABEL, HUB_ORDER, LOGIN_LINE, BRAND, TITLE_MAX };
