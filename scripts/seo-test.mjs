#!/usr/bin/env node
// 🌐 SEO 落地页 / 站点地图(lib/seo)回归(离线、零网络:内存 SQLite + 假 TMDB + 本机临时端口的 express):
//   node scripts/seo-test.mjs
//  ① 纯函数:片名拆季号(含零宽字符)、中文季号、严格匹配(同名 / 年份 / 分不清不认)、分集页条件;
//     facts:类型翻中文、角色名、「2019年国产悬疑剧」、备注整理、剧集状态(集数前后一致)、标题字数、又名去重、每周几更新
//  ② 片库:追剧日历 + TMDB 排期 + 片名索引 → 候选 → TMDB 认片(额度、优先级)→ seo_title
//  ③ 页面:落地页 title(字数预算 / 第二季 / 电影 / 综艺)/ H1 + 副标题 / description(免费在线观看 + 事实 + 简介)/ canonical /
//     JSON-LD(creator / countryOfOrigin / inLanguage / sameAs / alternateName / containsSeason / dateModified;无 aggregateRating / VideoObject)/
//     开头一段 / 问答只答有数据的 / 又名 / 类型和角色名不漏英文 / 分集列表不放 nofollow 的 /?play= / 相关推荐 12~15 部且打散;
//     404 / 503;片库里的片子 TMDB 拿不到 → 200 轻量页(不是 503);冷 1 次热 0 次;Googlebot 与浏览器同一份;
//     季页(好几季才有、没内容的 noindex);分集页(标题带「剧情」、面包屑带季、片长、剧照)
//  ④ 列表页 /today、/category 翻页;⑤ 站点地图索引 + 子图(格式、条数、主机、海报 image:loc、季页分片、lastmod = 内容变了的时刻);
//  ⑤½ 片库里没有的 id 现查(能播 → 200 + 进下一次站点地图;不能播 → 404 且再来不花 TMDB;额度用完 / TMDB 出错 → 503;同名别的版本 / 类型对不上不认);
//  ⑥ canonicalForPlaySync(冷缓存也当场查)/ footerHtml / homeHtml;⑥½ onUrls(新页面 / 集数变了 / 新分集页,一批去重、每批上限;线路数变了不算、老指纹换新写法不算);
//  ⑥¾ 下架 block / unblock / blocked(410、哪儿都不列、现查不认回来、持久化);⑦ 过期的详情先用着、TMDB 出错 6 小时后重试;⑧ 没有 sqlite / TMDB 时退化
//  ⑨ 入口页接线(lib/seo/hubs 经 createSeo):trimDetail 留演员 id / 热度;/list /top /genre /person 经 seo.install 能打开;站点地图索引列出 lists / persons 分片;
//     落地页信息行 / 演员表链到入口 / 演员页、面包屑多一级「国产剧」(季页 / 分集页也是)、JSON-LD 演员带 url;相关推荐先同产地同类型;
//     首页目录 / 页脚带热播榜 + 地区入口;下架马上从入口页消失;新变成能被收录的入口 / 演员页走 onUrls;入口页模块坏了别的照常
// 改 lib/seo 后必跑(入口页本身另有 scripts/seo-hubs-test.mjs)。
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const Database = dep('better-sqlite3');
const express = dep('express');
const createSeo = require(path.join(ROOT, 'lib/seo'));
const M = require(path.join(ROOT, 'lib/seo/match.js'));
const F = require(path.join(ROOT, 'lib/seo/facts.js'));
const { createRenderer } = require(path.join(ROOT, 'lib/seo/render.js'));
const { createCalendar } = require(path.join(ROOT, 'lib/update-calendar'));
const { createTitleIndex, norm: tiNorm } = require(path.join(ROOT, 'lib/title-index'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 400))); } };

const DAY = 86400e3;
const NOW = Date.UTC(2026, 10, 28, 4, 0);   // 北京时间 2026-11-28 12:00
const SITE = 'https://ednovas.video';
const GOOGLEBOT = 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const escapeHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const unesc = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const len = (s) => Array.from(s).length;

// 只认 XML 声明 + 成对标签 + 五个实体
function wellFormed(xml) {
    if (!xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) return false;
    const body = xml.replace(/^<\?xml[^?]*\?>\s*/, '');
    const re = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>|([^<]+)/g;
    const stack = [];
    let m, pos = 0, roots = 0;
    while ((m = re.exec(body))) {
        if (m.index !== pos) return false;
        pos = re.lastIndex;
        if (m[5] !== undefined) {
            if (/&(?!(?:amp|lt|gt|quot|apos);)/.test(m[5])) return false;
            if (!stack.length && m[5].trim()) return false;
            continue;
        }
        if (m[1]) { if (stack.pop() !== m[2]) return false; }
        else if (!m[4]) { if (!stack.length) roots++; stack.push(m[2]); }
    }
    return pos === body.length && !stack.length && roots === 1;
}
const ldOf = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((x) => JSON.parse(x[1]));
const titleOf = (html) => unesc((/<title>([^<]*)<\/title>/.exec(html) || [])[1] || '');
const descOf = (html) => unesc((/<meta name="description" content="([^"]*)">/.exec(html) || [])[1] || '');
const canonOf = (html) => ((/<link rel="canonical" href="([^"]*)">/.exec(html) || [])[1] || '');
const robotsOf = (html) => ((/<meta name="robots" content="([^"]*)">/.exec(html) || [])[1] || '');
const h1Of = (html) => unesc(((/<h1>([\s\S]*?)<\/h1>/.exec(html) || [])[1] || '').replace(/<[^>]+>/g, ''));
const qaOf = (html) => [...html.matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)<\/dd>/g)].map((x) => [unesc(x[1]), unesc(x[2])]);
const enc = encodeURIComponent;
// 播放按钮是表单、不是链接(搜索引擎不会顺着去抓 /?play=);后面接 '样式名">按钮上的字</button></form>'
const pf = (name, ep) => '<form class="pf" action="/" method="get" rel="nofollow"><input type="hidden" name="play" value="' + name + '">'
    + (ep ? '<input type="hidden" name="ep" value="' + ep + '">' : '') + '<button type="submit" class="';
const playLinks = (html) => (html.match(/<a\b[^>]*href="[^"]*[?;&]play=/g) || []).length;   // 指向 /?play= 的链接数(应该一个都没有)
// 本机临时端口:fetch 不让连的端口(6000 / 6665~6669 / 10080 这些,Windows 的临时端口偶尔会分到)换一个
const BAD_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
async function listen(a) {
    for (;;) {
        const s = await new Promise((r) => { const v = a.listen(0, '127.0.0.1', () => r(v)); });
        if (!BAD_PORTS.has(s.address().port)) return s;
        await new Promise((r) => s.close(r));
    }
}

console.log('① 纯函数');
{
    const sp = (s) => M.splitName(s);
    ok(sp('庆余年第二季').base === '庆余年' && sp('庆余年第二季').season === 2, '拆季号:庆余年第二季');
    ok(sp('鬼灭之刃 第四季（国语版）').baseNk === '鬼灭之刃' && sp('鬼灭之刃 第四季（国语版）').season === 4, '拆季号 + 去语言尾巴');
    ok(sp('名侦探柯南(国语)').baseNk === '名侦探柯南' && sp('名侦探柯南(国语)').season === 0, '去括号语言尾巴');
    ok(sp('不完整').baseNk === '不完整' && sp('1917').baseNk === '1917', '片名本身的字不切');
    ok(sp('她主规则' + String.fromCharCode(0x200b)).baseNk === '她主规则' && sp('她主' + String.fromCharCode(0x200b) + '规则 第二季').season === 2, '零宽字符去掉(资源站片名里夹着的 U+200B)');
    ok(M.cnInt('十二') === 12 && M.cnInt('二十一') === 21 && M.cnInt('三') === 3 && M.cnInt('一百') === 0, '中文数字');
    ok([1, 2, 10, 11, 20, 21, 99].map(M.cnNum).join() === '一,二,十,十一,二十,二十一,九十九' && M.cnNum(100) === '100' && [1, 9, 10, 15, 30, 42, 99].every((n) => M.cnInt(M.cnNum(n)) === n), 'cnNum:季号写成中文(和 cnInt 互逆)');
    const R = (type, id, name, date, extra) => Object.assign({ media_type: type, id, [type === 'tv' ? 'name' : 'title']: name, [type === 'tv' ? 'first_air_date' : 'release_date']: date }, extra || {});
    const pm = (res, c) => M.pickMatch(res, Object.assign({ season: 0, cat: 'tv', year: 0 }, c));
    const hlm = [R('tv', 300, '红楼梦', '1987-01-01', { popularity: 90 }), R('tv', 301, '红楼梦', '2010-09-05'), R('movie', 302, '红楼梦', '1944-01-01')];
    ok(pm(hlm, { baseNk: '红楼梦', year: 2010 }).hit.id === 301, '同名多部:按年份挑 2010 版');
    ok(pm(hlm, { baseNk: '红楼梦', year: 2011 }).hit.id === 301, '年份差 1 也认');
    ok(pm(hlm, { baseNk: '红楼梦', year: 2005 }).reason === 'none', '年份差太多不认');
    ok(pm(hlm, { baseNk: '红楼梦', year: 0 }).reason === 'amb', '不知道年份 + 同名多部 → 分不清不认');
    ok(pm([R('tv', 1, '沉默的真相', '2020-10-14')], { baseNk: '沉默的真相' }).hit.id === 1, '不知道年份但只有一部:认');
    ok(pm([R('tv', 1, '沉默的真相', '2020-10-14'), R('movie', 2, '沉默的真相', '2001-01-01')], { baseNk: '沉默的真相' }).reason === 'amb', '不知道年份:别的类型也同名 → 不认');
    ok(pm([R('tv', 1, '沉默的真相 ', '2020-10-14')], { baseNk: '沉默的真相', cat: 'movie', year: 2020 }).reason === 'none', '分类是电影 → 不认剧');
    ok(pm([R('tv', 102, '庆余年', '2019-11-26')], { baseNk: '庆余年', season: 2, year: 2024 }).hit.id === 102, '第二季:首播年早于资源站年份也认');
    ok(pm([R('tv', 9, '庆余年后传', '2019-11-26')], { baseNk: '庆余年', year: 2019 }).reason === 'none', '只是包含不算同名');
    ok(pm([R('tv', 9, 'Nirvana in Fire', '2015-09-19', { original_name: '琅琊榜' })], { baseNk: '琅琊榜', year: 2015 }).hit.id === 9, '中文原名对上也认');
    ok(pm([R('tv', 9, '琅琊榜', '2015-09-19', { adult: true })], { baseNk: '琅琊榜', year: 2015 }).reason === 'none', '成人条目不要');
    // splitWide:splitName 认不出时多切一层
    const sw = (s, c) => M.splitWide(s, c || 'tv');
    ok(sw('黑白森林2024').baseNk === '黑白森林' && sw('黑白森林2024').year === 2024 && sw('黑白森林(2024)').year === 2024, '宽:片名尾年份切掉、当年份用');
    ok(sw('侠医粤语').baseNk === '侠医' && sw('侠医粤语4K').baseNk === '侠医' && sw('某剧国语版').baseNk === '某剧', '宽:不带括号的语言 / 4K 一层层切');
    ok(sw('你好，种地少年2', 'variety').baseNk === '你好种地少年' && sw('你好，种地少年2', 'variety').season === 2 && sw('你好，种地少年2', 'variety').digit === true, '宽:剧 / 综艺尾数字当季号(digit)');
    ok(sw('唐人街探案2', 'movie').baseNk === '唐人街探案2' && sw('1917', 'movie').baseNk === '1917' && sw('赛博朋克2077', 'anime').baseNk === '赛博朋克2077', '宽:电影的尾数字、纯数字片名、不像年份的数字不切');
    ok(sw('鬼灭之刃剧场版', 'anime').want === 'movie' && sw('鬼灭之刃剧场版', 'anime').baseNk === '鬼灭之刃' && sw('海贼王真人版').baseNk === '海贼王' && sw('海贼王真人版').want === '', '宽:剧场版只认电影;真人版不限类型');
    ok(sw('某剧2024第二季').season === 2 && sw('某剧2024第二季').year === 2024 && sw('某剧2024第二季').baseNk === '某剧', '宽:年份 + 季号叠着的');
    ok(sw('庆余年第二季').baseNk === sp('庆余年第二季').baseNk && sw('繁花').baseNk === '繁花', '宽:没东西可切时和 splitName 一样');
    ok(M.MOTION_RE.test('某某 动态漫画') && !M.MOTION_RE.test('某某动画'), '动态漫画认得出');
    ok(M.areaCc('大陆').join() === 'CN' && M.areaCc('香港,台湾').join() === 'HK,TW' && M.areaCc('中国香港').join() === 'HK' && M.areaCc('').length === 0, 'areaCc');
    const twoRose = [R('tv', 11, '红玫瑰', '2021-01-01', { origin_country: ['CN'], popularity: 50 }), R('tv', 12, '红玫瑰', '2021-06-01', { origin_country: ['HK'], popularity: 5 })];
    ok(pm(twoRose, { baseNk: '红玫瑰', year: 2021 }).hit.id === 11 && pm(twoRose, { baseNk: '红玫瑰', year: 2021, cc: ['HK'] }).hit.id === 12 && pm(twoRose, { baseNk: '红玫瑰', year: 2021, cc: ['JP'] }).hit.id === 11,
        '同名同年:资源站地区对得上的先挑,都对不上照旧按热度');
    ok(pm([R('tv', 21, '鬼灭之刃', '2019-04-06'), R('movie', 22, '鬼灭之刃', '2020-10-16')], { baseNk: '鬼灭之刃', cat: 'anime', want: 'movie', year: 2020 }).hit.id === 22, 'want = movie 只认电影');
    ok(M.catFor('tv', [16], 'tv') === 'anime' && M.catFor('tv', [10764], '') === 'variety' && M.catFor('movie', [28], 'movie') === 'movie' && M.catFor('tv', [18], 'tv') === 'tv', 'catFor');
    ok(M.catOfType('伦理片') === null && M.catOfType('短剧') === null && M.catOfType('纪录片') === null && M.catOfType('国产剧') === 'tv', '片名索引分类:伦理 / 短剧 / 纪录片不要');
    const { epPageOk, epRange } = createSeo;
    ok(epPageOk({ e: 1, air: '2026-11-01', overview: '阿宝在黄河路上遇见了玲子,一段往事就此开始。' }, '2026-11-28'), '分集页:有中文简介 + 已播');
    ok(!epPageOk({ e: 1, air: '2026-11-01', overview: '' }, '2026-11-28') && !epPageOk({ e: 1, air: '2026-11-01', overview: 'English overview only here.' }, '2026-11-28')
        && !epPageOk({ e: 1, air: '2026-12-01', overview: '阿宝在黄河路上遇见了玲子,一段往事就此开始。' }, '2026-11-28'), '分集页:没简介 / 英文简介 / 没播 → 不出');
    ok(epRange(3).join() === '1,2,3' && epRange(1000).length === 161 && epRange(1000)[10] === null && epRange(1000)[160] === 1000, 'epRange 长剧截断');

    // facts
    ok(F.genreNames([{ id: 10759, name: 'Action & Adventure' }, { id: 10765, name: 'Sci-Fi & Fantasy' }, { id: 16, name: '动画' }, { id: 1, name: 'Mystery' }, { id: 2, name: 'Weird' }]).join() === '动作冒险,科幻奇幻,动画,悬疑',
        'TMDB 没翻译的类型 → 中文,翻不出来的不要');
    ok(F.genreNames([{ id: 10768, name: 'War & Politics' }, { id: 10762, name: 'Kids' }, { id: 10763, name: 'News' }, { id: 10764, name: 'Reality' }, { id: 10766, name: 'Soap' }, { id: 10767, name: 'Talk' }]).join() === '战争政治,儿童,新闻,真人秀,肥皂剧,脱口秀', '剧集专有类型全有中文');
    ok(F.roleText('阿宝') === '饰 阿宝' && F.roleText('Zhu Zhanji') === '' && F.roleText('Conan Edogawa (voice)') === '配音' && F.roleText('(voice)') === '配音' && F.roleText('Self') === '' && F.roleText('江户川柯南 (voice)') === '饰 江户川柯南',
        '角色名:只有英文 / 拼音的不显示,配音写「配音」');
    ok(F.kindPhrase({ type: 'tv', cat: 'tv', year: 2019, countries: ['CN'], genres: ['剧情', '悬疑'] }) === '2019年国产悬疑剧' && F.kindPhrase({ type: 'tv', cat: 'tv', year: 2023, countries: ['CN'], genres: ['剧情'] }) === '2023年国产剧'
        && F.kindPhrase({ type: 'tv', cat: 'tv', year: 0, countries: ['KR'], genres: [] }) === '韩剧' && F.kindPhrase({ type: 'movie', cat: 'movie', year: 2023, countries: ['CN'], genres: ['科幻'] }) === '2023年国产科幻片'
        && F.kindPhrase({ type: 'tv', cat: 'anime', year: 2020, countries: ['JP'], genres: ['动画'] }) === '2020年日本动漫' && F.kindPhrase({ type: 'tv', cat: 'variety', year: 2014, countries: ['CN'], genres: [] }) === '2014年国产综艺'
        && F.kindPhrase({ type: 'tv', cat: 'tv', year: 2024, countries: ['US'], genres: ['喜剧'] }) === '2024年美国喜剧', '「2019年国产悬疑剧」这类说法(没有的部分不写、不拼「喜剧剧」)');
    ok(F.normRemarks('更新至第03集') === '更新至第3集' && F.normRemarks('第20261128期') === '2026年11月28日' && F.normRemarks('20261301期') === '20261301期' && F.normRemarks('HD') === 'HD', '备注整理:去掉前导 0、期号日期');
    ok(F.seasonFromRemarks('第11季 更新至第03集') === 11 && F.seasonFromRemarks('第二季全36集') === 2 && F.seasonFromRemarks('更新至第3集') === 0, '备注里的第几季');
    const s713 = F.statusOf('tv', 'anime', { nSeasons: 1, nEpisodes: 702, status: 'Returning Series', last: { s: 1, e: 712 } }, { ep: 713, done: false, season: 0 }, false);
    ok(s713.text === '更新至第713集' && s713.total === 0, '集数前后一致:资源站已更新到 713 集、TMDB 只有 702 集 → 不用 TMDB 的总集数', s713);
    const sEnd = F.statusOf('tv', 'tv', { nSeasons: 1, nEpisodes: 30, status: 'Ended' }, null, false);
    const sMulti = F.statusOf('tv', 'tv', { nSeasons: 2, nEpisodes: 82 }, { ep: 36, done: true, season: 2 }, true);
    const sRet = F.statusOf('tv', 'tv', { nSeasons: 1, nEpisodes: 40, status: 'Returning Series', last: { s: 1, e: 20 } }, null, false);
    ok(sEnd.text === '全30集' && sEnd.done && sEnd.total === 30 && sMulti.text === '第二季全36集' && sMulti.total === 82 && sRet.text === '更新至第20集' && sRet.total === 40,
        '状态:播完的「全N集」、第二季「第二季全36集」、还在播「更新至第N集」', [sEnd, sMulti, sRet]);
    ok(F.statusOf('movie', 'movie', {}, null, false).text === '' && F.statusOf('tv', 'variety', {}, { ep: 20261128 }, false).fresh === true && F.statusOf('tv', 'variety', {}, { ep: 20261128 }, false).text === '', '电影 / 综艺不报集数');
    ok(F.fit(['一二三四五', '一二三'], 4) === '一二三' && F.fit(['一二三四五', '一二三四'], 3) === '一二三四', 'fit:挑第一个放得下的');
    ok(F.altNames(['繁花', 'Blossoms Shanghai', '繁花（港版）', 'blossoms  shanghai', '', '繁 花'], '繁花').join('|') === 'Blossoms Shanghai|繁花（港版）', '又名:和片名 / 彼此归一化后相同的去掉');
    ok(F.weekdays(['2026-11-02', '2026-11-04', '2026-11-09', '2026-11-11', '2026-11-16', '2026-11-18']) === '每周一、周三' && F.weekdays(['2026-11-02', '2026-11-04']) === ''
        && F.weekdays(['2026-11-02', '2026-11-03', '2026-11-05', '2026-11-08', '2026-11-12']) === '', '每周几更新:要有规律才写');
    ok(F.kindShort({ type: 'movie', cat: 'movie', countries: ['SE'], genres: ['剧情'] }) === '瑞典剧情片' && F.kindShort({ type: 'tv', cat: 'tv', countries: ['KR'], genres: [], year: 2025 }) === '韩剧'
        && [['movie', 'movie'], ['tv', 'tv'], ['tv', 'anime'], ['tv', 'variety']].every(([type, cat]) => F.kindShort({ type, cat, countries: [], genres: [] }) === ''), '标题后半截的类型:不带年份;只有「电影 / 电视剧」这种没内容的不写');
    const dA = F.descText('免费在线观看《甲》高清完整版。', '讲的是一座城', ['导演乙。', '', '丙'.repeat(150) + '。', '全网免费。', '片长90分钟。']);
    ok(dA === '免费在线观看《甲》高清完整版。讲的是一座城。导演乙。片长90分钟。', 'descText:简介没句号先补上;放不下的 / 带「免费」的那句跳过,后面的照补', dA);
    const dB = F.descText('免费在线观看《甲》。', '城'.repeat(300), ['导演乙。']), dC = F.descText('免费在线观看《甲》。', '她问：“你是谁？”', ['片长90分钟。']);
    ok(len(dB) === F.DESC_MAX && dB.endsWith('…') && !dB.includes('导演') && dC === '免费在线观看《甲》。她问：“你是谁？”片长90分钟。', 'descText:简介长就截到 DESC_MAX;以引号收尾的不重复加句号', [len(dB), dC]);
    ok(F.readable('陈可辛') && F.readable('Ruben Östlund') && F.readable('CROSS ANGE 天使与龙的轮舞') && !['모완일', 'レイプハンター 狙われた女', 'Андрей Терентьев', ''].some(F.readable), '描述里的名字:只要中文 / 拉丁字母的');
    ok(['Zhi Dui Ni Zhuang Guai', 'Gong He Guo Yi Zhe', "Xi'an Shi Er Shi Chen"].every(F.isPinyin) && !['Love Actually', 'Blossoms Shanghai', 'The Square', '繁花', ''].some(F.isPinyin), '认出拼音别名');
    const t0 = Date.now();
    ok(F.isPinyin('ai'.repeat(3000) + 'v') === false && Date.now() - t0 < 500, '怪名字也一遍扫完(不会越试越久)', Date.now() - t0);
    const lA = F.listDesc('共3部韩剧。', '刚更新的有', ['甲', '乙', '甲', '免费的剧', '丙']), lB = F.listDesc('共60部韩剧。', '刚更新的有', Array.from({ length: 60 }, (x, i) => '第' + i + '部的片名')), lC = F.listDesc('字'.repeat(150) + '。', '有', ['放不下的片名']);
    ok(lA === '共3部韩剧。刚更新的有《甲》《乙》《丙》。' && lB.split('《').length === 9 && lB.endsWith('等。') && len(lB) <= F.DESC_MAX && lC === '字'.repeat(150) + '。' && F.listDesc('说明。', '有', []) === '说明。',
        'listDesc:去重、最多 8 部、没列完写「等」、放不下 / 没有片名就只留说明', [lA, lB]);
    ok(F.dateCn('2026-11-28') === '2026年11月28日' && F.mdCn('2026-01-05') === '1月5日' && F.dateCn('x') === '', '日期写法');
}

console.log('①½ 渲染(纯):标题字数预算 / 各类写法');
{
    const R = createRenderer({ esc: escapeHtml, brand: 'E视界' });
    const base = { site: SITE, canonical: SITE + '/tv/1', path: '/tv/1', type: 'tv', cat: 'tv', id: 1, year: 2026, play: 'x', st: { text: '更新至第6集', ep: 6 }, cast: [], seasons: [], related: [] };
    const long = R.landing(Object.assign({}, base, { name: '因为鼠标光标似乎可以操控现实所以我要疯狂点击女孩子' }));
    ok(titleOf(long) === '因为鼠标光标似乎可以操控现实所以我要疯狂点击女孩子 在线观看 | E视界', '片名太长:只留「名 在线观看」', titleOf(long));
    const mid = R.landing(Object.assign({}, base, { name: '斗罗大陆Ⅱ绝世唐门', year: 2023, st: { text: '更新至第100集', ep: 100 } }));
    ok(titleOf(mid) === '斗罗大陆Ⅱ绝世唐门全集在线观看 - 更新至第100集 | E视界' && len(titleOf(mid).split(' | ')[0]) <= 30, '放不下先去年份,集数状态留着', titleOf(mid));
    ok(h1Of(mid) === '斗罗大陆Ⅱ绝世唐门（2023）全集在线观看' && mid.includes('<p class="upd">更新至第100集</p>'), 'H1 + 副标题写同样的卖点(H1 里年份照留)', h1Of(mid));
    const mv = R.landing(Object.assign({}, base, { type: 'movie', cat: 'movie', name: '流浪地球2', year: 2023, st: { text: '' }, runtime: 173 }));
    ok(titleOf(mv) === '流浪地球2（2023）高清完整版在线观看 | E视界' && h1Of(mv) === '流浪地球2（2023）高清完整版在线观看', '电影:「名（年）高清完整版在线观看」', titleOf(mv));
    const mk = R.landing(Object.assign({}, base, { type: 'movie', cat: 'movie', name: '方形', year: 2017, st: { text: '' }, countryCodes: ['SE'], genres: ['剧情'], runtime: 151, cast: ['克拉斯·邦', '伊丽莎白·莫斯', '多米尼克·韦斯特', '特里·诺塔里'].map((name) => ({ name })),
        directors: ['루벤', '鲁本·奥斯特伦德'], alt: ['ザ・スクエア', '自由广场', 'The Square'], overview: '一位策展人的手机被偷了。', lines: 9, updDay: '2026-11-27' }));
    ok(titleOf(mk) === '方形（2017）高清完整版在线观看 - 瑞典剧情片 | E视界' && titleOf(R.landing(Object.assign({}, base, { type: 'movie', cat: 'movie', name: '一二三四五六七八九', year: 2017, st: { text: '' }, countryCodes: ['SE'], genres: ['剧情'] }))) === '一二三四五六七八九（2017）高清完整版在线观看 | E视界',
        '电影片名短:标题后面接「瑞典剧情片」;加上就超过 30 个字的不接', titleOf(mk));
    ok(descOf(mk) === '免费在线观看《方形》高清完整版。2017年瑞典剧情片，克拉斯·邦、伊丽莎白·莫斯主演。一位策展人的手机被偷了。导演鲁本·奥斯特伦德。片长151分钟。演员还有多米尼克·韦斯特、特里·诺塔里。又名：自由广场、The Square。E视界目前有9条线路可以在线播放，最近更新于2026年11月27日。',
        '简介短的:用这部片自己的事实补(导演 / 片长 / 别的演员 / 又名 / 线路数)', descOf(mk));
    const nk = R.landing(Object.assign({}, base, { name: '某韩剧', year: 2025, st: { text: '' }, countryCodes: ['KR'], genres: ['悬疑'] }));
    ok(titleOf(nk) === '某韩剧（2025）全集在线观看 - 韩国悬疑剧 | E视界', '剧集不知道更新到哪:标题后面写类型', titleOf(nk));
    const vr = R.landing(Object.assign({}, base, { cat: 'variety', name: '奔跑吧', year: 2014, st: { text: '', fresh: true } }));
    const vr0 = R.landing(Object.assign({}, base, { cat: 'variety', name: '奔跑吧', year: 2014, st: { text: '', fresh: false } }));
    ok(titleOf(vr) === '奔跑吧（2014）在线观看 - 最新一期 | E视界' && titleOf(vr0) === '奔跑吧（2014）在线观看 | E视界' && !/第\d+期|全集/.test(titleOf(vr)), '综艺:「名（年）在线观看 - 最新一期」,不写期数 / 全集', [titleOf(vr), titleOf(vr0)]);
    const sp = R.seasonPage({ site: SITE, canonical: SITE + '/tv/2/season/2', path: '/tv/2/season/2', seriesPath: '/tv/2', cat: 'tv', name: '庆余年', year: 2024, season: 2, count: 36, st: { text: '全36集', done: true }, play: '庆余年第二季', eps: [], seasons: [] });
    ok(titleOf(sp) === '庆余年 第二季（2024）全集在线观看 - 全36集 | E视界' && h1Of(sp) === '庆余年 第二季（2024）全集在线观看', '季页标题用中文季号', titleOf(sp));
    ok(R.seasonPage({ site: SITE, canonical: SITE + '/tv/2/season/2', path: '/tv/2/season/2', seriesPath: '/tv/2', cat: 'tv', name: 'x', season: 2, st: { text: '' }, play: 'a"b<c>&d', eps: [], seasons: [] })
        .includes(pf('a&quot;b&lt;c&gt;&amp;d') + 'play">▶ 立即播放</button></form>'), '播放按钮:片名里的引号 / 尖括号转义');
    const ep = R.episode({ site: SITE, canonical: SITE + '/tv/2/2/3', path: '/tv/2/2/3', seriesPath: '/tv/2', seasonPath: '/tv/2/season/2', cat: 'tv', name: '庆余年', season: 2, ep: 3, overview: '范闲回京。', play: 'x' });
    ok(titleOf(ep) === '庆余年 第二季 第3集剧情 在线观看 | E视界' && h1Of(ep) === '庆余年 第二季 第3集剧情', '分集页标题:「名 第二季 第N集剧情 在线观看」', titleOf(ep));
    const epT = (x) => titleOf(R.episode(Object.assign({ site: SITE, canonical: SITE + '/tv/2/1/3', path: '/tv/2/1/3', seriesPath: '/tv/2', cat: 'tv', name: '繁花', season: 1, ep: 3, overview: '阿宝回来了。', play: 'x', countryCodes: ['CN'], genres: [] }, x)));
    ok(epT({ epName: '黄河路' }) === '繁花 第3集剧情「黄河路」在线观看 - 国产剧 | E视界' && epT({ epName: '一二三四五六七八九十一' }) === '繁花 第3集剧情「一二三四五六七八九十一」在线观看 | E视界' && epT({ epName: '全场免费' }) === '繁花 第3集剧情 在线观看 - 国产剧 | E视界',
        '分集页标题:有集名写集名、放得下再接类型;带「免费」的集名不写', [epT({ epName: '黄河路' }), epT({ epName: '全场免费' })]);
    const lite = R.landing(Object.assign({}, base, { name: '某剧', overview: '', lite: true }));
    ok(!lite.includes('剧情简介') && lite.includes('▶ 立即播放'), '没简介:不出空的「剧情简介」');
}

// ---------- 假 TMDB ----------
const T = { calls: [], fail: false };
const tv = (id, name, date, extra) => Object.assign({ media_type: 'tv', id, name, original_name: name, first_air_date: date, poster_path: '/p' + id + '.jpg', genre_ids: [18], popularity: 10 }, extra || {});
const mv = (id, title, date, extra) => Object.assign({ media_type: 'movie', id, title, original_title: title, release_date: date, poster_path: '/p' + id + '.jpg', genre_ids: [878], popularity: 10 }, extra || {});
const SEARCH = {
    '繁花': [tv(101, '繁花', '2023-12-27', { popularity: 50 }), mv(501, '繁花', '1990-01-01')],
    '庆余年': [tv(102, '庆余年', '2019-11-26')],
    '流浪地球2': [mv(201, '流浪地球2', '2023-01-22')],
    '红楼梦': [tv(300, '红楼梦', '1987-01-01', { popularity: 90 }), tv(301, '红楼梦', '2010-09-05'), mv(302, '红楼梦', '1944-01-01')],
    '雪中悍刀行': [tv(601, '雪中悍刀行<>&"', '2021-12-15', { original_name: '雪中悍刀行' })],
    '陈情令': [tv(90761, '陈情令', '2019-06-27', { popularity: 80 }), mv(90762, '陈情令之乱魄', '2020-05-07')],
    '沉默的真相': [tv(401, '沉默的真相', '2020-10-14')],
    '寻找': [tv(701, '寻找', '2010-01-01'), mv(702, '寻找', '2015-01-01')],
    '琅琊榜': [tv(556, '琅琊榜', '2015-09-19')],
};
const ep = (n, overview, air, name, extra) => Object.assign({ episode_number: n, name: name || '第 ' + n + ' 集', overview: overview || '', air_date: air }, extra || {});
const DETAIL = {
    '/tv/101': {
        id: 101, name: '繁花', original_name: '繁花', overview: '九十年代初的上海,阿宝靠着爷叔的指点在黄河路上闯出一片天地。免费 无广告 </script><script>alert(1)</script>',
        first_air_date: '2023-12-27', poster_path: '/fanhua.jpg', genres: [{ id: 18, name: '剧情' }], episode_run_time: [45], number_of_seasons: 1, number_of_episodes: 30,
        seasons: [{ season_number: 0, episode_count: 2 }, { season_number: 1, episode_count: 30, air_date: '2023-12-27' }], origin_country: ['CN'], original_language: 'zh',
        created_by: [{ name: '王家卫' }], credits: { cast: [{ id: 81001, name: '胡歌', character: '阿宝' }, { name: '马伊琍', character: '玲子' }], crew: [] },
        recommendations: { results: [{ id: 102, media_type: 'tv' }, { id: 999, media_type: 'tv' }] }, status: 'Ended', vote_average: 8.1, vote_count: 900, popularity: 33.5,
        last_episode_to_air: { season_number: 1, episode_number: 30, air_date: '2024-01-09' },
        alternative_titles: { results: [{ iso_3166_1: 'TW', title: '繁花', type: '' }, { iso_3166_1: 'US', title: 'Blossoms Shanghai', type: '' }] },
        translations: { translations: [{ iso_639_1: 'zh', iso_3166_1: 'TW', data: { name: '繁花' } }, { iso_639_1: 'zh', iso_3166_1: 'HK', data: { name: '繁花（港版）' } }, { iso_639_1: 'en', iso_3166_1: 'US', data: { name: 'Blossoms Shanghai' } }] },
        external_ids: { imdb_id: 'tt12345678', wikidata_id: 'Q123456', tvdb_id: 1 },
    },
    '/tv/101/season/1': { episodes: [ep(1, '九十年代初的上海,阿宝在黄河路上第一次见到了玲子。', '2023-12-27', '', { still_path: '/still1.jpg' }), ep(2, '', '2023-12-27'), ep(3, '阿宝和爷叔商量对策,一场关于外贸的较量正式开始。', '2023-12-28', '黄河路')] },
    '/tv/102': {
        id: 102, name: '庆余年', original_name: '庆余年', overview: '范闲从儋州来到京都,卷入朝堂风云。', first_air_date: '2019-11-26', poster_path: '/qyn.jpg',
        genres: [{ id: 18, name: '剧情' }], number_of_seasons: 2, number_of_episodes: 82, origin_country: ['CN'],
        seasons: [{ season_number: 1, episode_count: 46, air_date: '2019-11-26' }, { season_number: 2, episode_count: 36, air_date: '2024-05-16' }], credits: { cast: [{ name: '张若昀', character: '范闲' }] },
        recommendations: { results: [{ id: 101, media_type: 'tv' }] }, last_episode_to_air: { season_number: 2, episode_number: 36, air_date: '2024-06-01' },
    },
    '/tv/102/season/1': { episodes: [ep(1, '范闲在儋州长大,身边只有奶奶和一个神秘的仆人。', '2019-11-26'), ep(2, '', '2019-11-26')] },
    '/tv/102/season/2': {
        overview: '范闲假死之后重返京都,与庆帝和各方势力展开新一轮较量,局势比以往更加凶险复杂,真相也渐渐浮出水面。', air_date: '2024-05-16', poster_path: '/qyn2.jpg',
        episodes: [ep(1, '范闲假死归来,重新回到京都的权力漩涡之中。', '2024-05-16'), ep(2, '范闲与二皇子再次交锋,局势越发紧张起来。', '2024-05-16')],
    },
    '/movie/201': {
        id: 201, title: '流浪地球2', original_title: '流浪地球2', overview: '太阳即将毁灭,人类在地球表面建造出巨大的推进器。', release_date: '2023-01-22', poster_path: '/ldq2.jpg',
        genres: [{ id: 878, name: '科幻' }], runtime: 173, production_countries: [{ iso_3166_1: 'CN', name: 'China' }],
        credits: { cast: [{ name: '吴京', character: '刘培强' }], crew: [{ job: 'Director', name: '郭帆' }, { job: 'Writer', name: '某编剧' }] }, recommendations: { results: [] },
    },
    '/tv/103': {
        id: 103, name: '奔跑吧', original_name: '奔跑吧', overview: '大型户外竞技真人秀节目。', first_air_date: '2014-10-10', poster_path: '/benpao.jpg',
        genres: [{ id: 10764, name: '真人秀' }], number_of_seasons: 10, number_of_episodes: 120, seasons: [{ season_number: 9, episode_count: 12 }, { season_number: 10, episode_count: 12 }], origin_country: ['CN'],
    },
    '/tv/301': { id: 301, name: '红楼梦', original_name: '红楼梦', overview: '新版红楼梦。', first_air_date: '2010-09-05', poster_path: '/hlm.jpg', number_of_seasons: 1, number_of_episodes: 50, seasons: [{ season_number: 1, episode_count: 50 }] },
    '/tv/601': {
        id: 601, name: '雪中悍刀行<>&"', original_name: '雪中悍刀行', overview: '徐凤年的江湖。', first_air_date: '2021-12-15', number_of_seasons: 1, number_of_episodes: 38, seasons: [{ season_number: 1, episode_count: 38 }],
        genres: [{ id: 10759, name: 'Action & Adventure' }, { id: 10765, name: 'Sci-Fi & Fantasy' }],
        credits: { cast: [{ name: '张若昀', character: 'Xu Fengnian' }, { name: '李庚希', character: '姜泥' }, { name: '某配音', character: '(voice)' }] },
    },
    // 下面这些片库里一开始没有(现查用)
    '/tv/90761': {
        id: 90761, name: '陈情令', original_name: '陈情令', overview: '魏无羡与蓝忘机携手探寻十六年前的往事真相。', first_air_date: '2019-06-27', poster_path: '/cql.jpg',
        genres: [{ id: 18, name: '剧情' }], number_of_seasons: 1, number_of_episodes: 50, seasons: [{ season_number: 1, episode_count: 50 }], origin_country: ['CN'], status: 'Ended',
        last_episode_to_air: { season_number: 1, episode_number: 50, air_date: '2019-08-07' },
    },
    '/tv/104': { id: 104, name: '未上架剧', original_name: '未上架剧', overview: '资源站还没有的剧。', first_air_date: '2026-12-01', number_of_seasons: 1, seasons: [{ season_number: 1, episode_count: 10 }] },
    // 404 页写片名用(资源站没有;搜索引擎留着的老地址)
    '/movie/705': { id: 705, title: '零女特警2', original_title: 'Zero WOMAN II', overview: '0 课女刑警。', release_date: '1995-09-05', production_countries: [{ iso_3166_1: 'JP' }], recommendations: { results: [{ id: 201, media_type: 'movie' }] } },
    '/movie/707': { id: 707, title: '某某艳情录', original_title: 'X', overview: '情色片。', release_date: '1984-01-01' },
    '/movie/44980': { id: 44980, title: '零女特警2', original_title: 'Zero WOMAN II', overview: '0 课女刑警。', release_date: '1995-09-05', production_countries: [{ iso_3166_1: 'JP' }] },
    '/movie/118285': { id: 118285, title: '零女特警之欲望的代价', original_title: 'ゼロ・ウーマンＲ', overview: '0 课女刑警。', release_date: '2007-05-26', production_countries: [{ iso_3166_1: 'JP' }] },
    '/tv/300': { id: 300, name: '红楼梦', original_name: '红楼梦', overview: '87 版红楼梦。', first_air_date: '1987-01-01', number_of_seasons: 1, number_of_episodes: 36, seasons: [{ season_number: 1, episode_count: 36 }] },
    '/tv/701': { id: 701, name: '寻找', original_name: '寻找', overview: '一部叫寻找的剧。', first_air_date: '2010-01-01', number_of_seasons: 1, number_of_episodes: 20, seasons: [{ season_number: 1, episode_count: 20 }] },
    '/movie/702': { id: 702, title: '寻找', original_title: '寻找', overview: '一部叫寻找的电影。', release_date: '2015-01-01', runtime: 90 },
    '/tv/556': { id: 556, name: '琅琊榜', original_name: '琅琊榜', overview: '梅长苏化名入京,搅动风云。', first_air_date: '2015-09-19', number_of_seasons: 1, number_of_episodes: 54, seasons: [{ season_number: 1, episode_count: 54 }], origin_country: ['CN'] },
};
async function tmdbGet(p, params) {
    T.calls.push(p + (params && params.query ? ' ' + params.query : ''));
    if (T.fail) throw new Error('timeout of 6000ms exceeded');
    if (p === '/search/multi') return { results: JSON.parse(JSON.stringify(SEARCH[params.query] || [])) };
    if (DETAIL[p]) return JSON.parse(JSON.stringify(DETAIL[p]));
    const e = new Error('Request failed with status code 404'); e.response = { status: 404 }; throw e;
}

// ---------- 假数据:追剧日历 + 排期 + 片名索引 ----------
let now = NOW;
const db = new Database(':memory:');
const cal = createCalendar({ db: () => db, sites: () => [], httpGet: async () => ({}), now: () => now });
cal.status();   // 建 cal_ 表
const insCal = db.prepare('INSERT INTO cal_items (day, nk, title, cat, remarks, ep, pic, year, area, t, sites, n) VALUES (?, ?, ?, ?, ?, ?, \'\', ?, \'大陆\', ?, \'a\', ?)');
const today = '2026-11-28';
const CI = (title, cat, remarks, epN, year, t, n, day) => insCal.run(day || today, tiNorm(title).slice(0, 120), title, cat, remarks, epN, year, t, n || 1);
CI('繁花', 'tv', '更新至第12集', 12, 2023, NOW - 3600e3, 2);
CI('庆余年第二季', 'tv', '全36集', 36, 2024, NOW - 2 * 3600e3, 1);
CI('流浪地球2', 'movie', 'HD', 0, 2023, NOW - 3 * 3600e3, 1);
CI('奔跑吧', 'variety', '第20261128期', 20261128, 2026, NOW - 4 * 3600e3, 1);
CI('红楼梦', 'tv', '全50集', 50, 2010, NOW - 5 * 3600e3, 1);
CI('雪中悍刀行', 'tv', '全38集', 38, 2021, NOW - 6 * 3600e3, 1);
CI('某新剧', 'tv', '更新至第3集', 3, 2026, NOW - 7 * 3600e3, 1);
CI('某短剧', 'short', '全80集', 80, 2026, NOW - 7 * 3600e3, 1);
db.prepare(`INSERT INTO cal_sched (t, day, nk, title, cat, ep, ep2, season, tag, pic, year, area, score, tmdb) VALUES (?, ?, ?, ?, ?, 0, 0, 1, '', ?, ?, '大陆', 1, ?)`)
    .run(NOW + DAY, '2026-11-29', '奔跑吧', '奔跑吧', 'variety', 'https://image.tmdb.org/t/p/w342/benpao.jpg', 2014, 103);
db.prepare(`INSERT INTO cal_sched (t, day, nk, title, cat, ep, ep2, season, tag, pic, year, area, score, tmdb) VALUES (?, ?, ?, ?, ?, 0, 0, 1, '', '', 2026, '大陆', 1, ?)`)
    .run(NOW + DAY, '2026-11-29', '未上架剧', '未上架剧', 'tv', 104);
// 繁花的排期:第 12 集资源站已经有了(不该写成「下一集」),第 13 集 11 月 30 日
for (const [t, day, e] of [[NOW - 3600e3, '2026-11-28', 12], [NOW + 2 * DAY, '2026-11-30', 13]]) {
    db.prepare(`INSERT INTO cal_sched (t, day, nk, title, cat, ep, ep2, season, tag, pic, year, area, score, tmdb) VALUES (?, ?, '繁花', '繁花', 'tv', ?, ?, 1, '', '', 2023, '大陆', 1, 101)`).run(t, day, e, e);
}
const ti = createTitleIndex({ dbFile: ':memory:', sites: () => [], httpGet: async () => '', log: () => { } });
const insTi = ti._db().prepare('INSERT INTO ti_titles (site, vod_id, name, norm, tname, t) VALUES (?, ?, ?, ?, ?, ?)');
const TI = (site, id, name, tname, t) => insTi.run(site, id, name, tiNorm(name), tname, t);
TI('s1', '1', '庆余年', '国产剧', NOW - 30 * DAY);
TI('s1', '2', '沉默的真相', '国产剧', NOW - 10 * DAY);
TI('s2', '9', '沉默的真相', '国产剧', NOW - 5 * DAY);
TI('s1', '3', '寻找', '国产剧', NOW - 3 * DAY);
TI('s1', '4', '家', '国产剧', NOW - DAY);
TI('s1', '5', '某伦理片', '伦理片', NOW - DAY);
TI('s1', '6', '老剧', '国产剧', NOW - 3 * 365 * DAY);
TI('s2', '7', '繁花', '国产剧', NOW - 2 * DAY);

const logs = [];
const OPTS = { gapMs: 0, tiGapMs: 0, perTick: 60, firstDelayMs: 1e9, tickMs: 1e9, urlsDelayMs: 1e9 };
const seo = createSeo({ db: () => db, tmdbGet, getSiteUrl: () => SITE, escapeHtml, updateCalendar: cal, titleIndex: ti, log: (...a) => logs.push(a.join(' ')), now: () => now, opts: OPTS });
const URLS = [];   // onUrls 收到的每一批
seo.onUrls((list) => URLS.push(list));
const urlsNow = () => { seo._flushUrls(); const all = URLS.flat(); URLS.length = 0; return all; };

const app = express();
seo.install(app);
const server = await listen(app);
const base = 'http://127.0.0.1:' + server.address().port;
async function get(p, ua) {
    const r = await fetch(base + p, { headers: { 'user-agent': ua || CHROME }, redirect: 'manual' });
    return { status: r.status, headers: r.headers, body: await r.text() };
}

try {
    console.log('② 片库还空着:任意 TMDB id 都出页(和旧版一样能打开)');
    {
        const r = await get('/tv/101');
        ok(r.status === 200 && titleOf(r.body).startsWith('繁花（2023）全集在线观看'), '片库空:/tv/101 照样出页', [r.status, titleOf(r.body)]);
        ok(r.body.includes(pf('繁花') + 'play">'), '片库空:播放按钮用 TMDB 片名');
        ok(seo.canonicalForPlaySync('繁花') === null, '片库空:canonicalForPlaySync → null');
        ok(seo.homeHtml(SITE) === '', '片库空:homeHtml → ""');
    }

    console.log('② 片库:候选 → 认片');
    T.calls = [];
    await seo.tick();
    const cand = (nk) => db.prepare('SELECT * FROM seo_cand WHERE nk = ?').get(nk) || {};
    const title = (type, id) => db.prepare('SELECT * FROM seo_title WHERE type = ? AND id = ?').get(type, id);
    ok(cand('繁花').st === 'ok' && cand('繁花').mid === 101 && cand('繁花').n === 2, '繁花 → tv 101(日历 + 索引合并,n = 2)', cand('繁花'));
    ok(cand('庆余年第二季').mid === 102 && cand('庆余年第二季').season === 2, '庆余年第二季 → tv 102 第 2 季', cand('庆余年第二季'));
    ok(cand('庆余年').mid === 102 && cand('庆余年').season === 0, '片名索引的庆余年 → tv 102', cand('庆余年'));
    ok(cand('流浪地球2').mtype === 'movie' && cand('流浪地球2').mid === 201, '流浪地球2 → movie 201');
    ok(cand('红楼梦').mid === 301, '红楼梦(2010)→ 301,不是 1987 版');
    ok(cand('奔跑吧').mid === 103 && !T.calls.some((c) => c.endsWith(' 奔跑吧')), '奔跑吧:TMDB 排期自带 id,不用搜', T.calls);
    ok(cand('未上架剧').st !== 'ok' && !title('tv', 104), '只在排期里、资源站没有的不进片库');
    ok(cand('寻找').st === 'amb', '寻找:不知道年份又同名两部 → amb', cand('寻找'));
    ok(cand('家').st !== 'ok' && !T.calls.some((c) => c.endsWith(' 家')), '一个字的片名不搜');
    ok(!cand('某伦理片').nk && !cand('某短剧').nk, '伦理 / 短剧 不进候选');
    ok(cand('老剧').play === 1 && cand('老剧').src === 'ti' && cand('老剧').st === 'none', '三年前更新的老剧也进候选、照样去认(不再只要近两年)', cand('老剧'));
    ok(cand('某新剧').st === 'none', 'TMDB 搜不到 → none');
    ok(T.calls.filter((c) => c.startsWith('/search/multi')).length === 8 && !T.calls.includes('/search/multi 繁花'), '搜索次数:同一个基础片名只搜一次(庆余年 / 庆余年第二季),排期直认(繁花 / 奔跑吧)/ 一个字的不花', T.calls.filter((c) => c.startsWith('/search/multi')));
    const qyn = title('tv', 102);
    ok(qyn && qyn.play === '庆余年第二季' && qyn.cat === 'tv' && qyn.name === '庆余年', 'seo_title:主播放名 = 最近更新的那条', qyn);
    ok(qyn && qyn.ns === 2 && qyn.area === 'CN' && qyn.g === '18' && title('tv', 101).lines === 2, 'seo_title:几季 / 产地 / 类型 / 线路数也记下来', [qyn, title('tv', 101)]);
    ok(title('tv', 101).mt === NOW && /^2:[0-9a-f]{8}$/.test(title('tv', 101).mh), 'seo_title:内容指纹 + 内容变了的时刻', title('tv', 101));
    ok(title('tv', 103) && title('tv', 103).cat === 'variety', '奔跑吧分类 = 综艺');
    ok(title('tv', 601) && title('tv', 601).name === '雪中悍刀行<>&"', '名字原样存(输出时再转义)');
    ok(T.calls.includes('/tv/101/season/1') && T.calls.includes('/tv/102/season/2') && T.calls.includes('/movie/201'), '剩下的额度预热详情 + 最新两季', T.calls);
    ok(!T.calls.some((c) => /\/tv\/103\/season/.test(c)), '综艺不拉分集');
    const ss = db.prepare('SELECT season, ok FROM seo_season WHERE id = 102 ORDER BY season').all();
    ok(ss.length === 2 && ss[0].ok === 0 && ss[1].ok === 1, '季能不能收录:第二季有自己的简介 → ok,第一季没有、有简介的集也不到 3 集 → 不收', ss);

    console.log('⑥½ onUrls:新进片库的页面');
    {
        const u = urlsNow();
        ok(u.includes(SITE + '/tv/101') && u.includes(SITE + '/tv/102') && u.includes(SITE + '/movie/201') && u.includes(SITE + '/tv/103'), '新认出来的落地页', u);
        ok(u.includes(SITE + '/tv/101/1/1') && u.includes(SITE + '/tv/101/1/3') && !u.includes(SITE + '/tv/101/1/2') && u.includes(SITE + '/tv/102/2/2'), '新出的分集页(没简介的不算)', u);
        ok(u.includes(SITE + '/tv/102/season/2') && !u.includes(SITE + '/tv/102/season/1'), '能收录的季页', u);
        ok(u.every((x) => x.startsWith(SITE + '/')) && new Set(u).size === u.length && !u.some((x) => /\/tv\/(104|701)\b/.test(x)), '都是 SITE_URL 主机的绝对地址、去重、没认出来的不发', u);
        ok(URLS.length === 0 && seo._flushUrls() === 0, '发完就清空');
    }

    console.log('② 额度:每天最多 dailyBudget 次');
    {
        const db2 = new Database(':memory:');
        const cal2 = createCalendar({ db: () => db2, sites: () => [], httpGet: async () => ({}), now: () => now });
        cal2.status();
        const ins2 = db2.prepare('INSERT INTO cal_items (day, nk, title, cat, remarks, ep, pic, year, area, t, sites, n) VALUES (?, ?, ?, ?, \'\', 0, \'\', 2023, \'\', ?, \'a\', 1)');
        for (const [i, nm] of ['繁花', '庆余年', '红楼梦', '流浪地球2', '雪中悍刀行'].entries()) ins2.run(today, tiNorm(nm), nm, nm === '流浪地球2' ? 'movie' : 'tv', NOW - i * 1000);
        let n = 0;
        const s2 = createSeo({ db: () => db2, tmdbGet: async (p, q) => { n++; return tmdbGet(p, q); }, getSiteUrl: () => SITE, updateCalendar: cal2, now: () => now, opts: Object.assign({}, OPTS, { dailyBudget: 2 }) });
        await s2.tick(); await s2.tick();
        ok(n === 2, '一天 2 次额度:两轮一共只调了 2 次', n);
        ok(db2.prepare("SELECT count(*) AS n FROM seo_cand WHERE st = ''").get().n === 3, '没轮到的留着明天');
        ok(db2.prepare("SELECT nk FROM seo_cand WHERE tried > 0 ORDER BY pri DESC").all().map((r) => r.nk).join() === '繁花,庆余年', '按优先级(最近更新的先)', db2.prepare('SELECT nk, pri FROM seo_cand').all());
        now = NOW + DAY;
        await s2.tick();
        ok(n === 4, '第二天额度恢复', n);
        now = NOW;
        s2.stop();
    }

    console.log('② 片名索引候选:不论多老;几个站都有的排前面,同样多再按最近更新');
    {
        const db3 = new Database(':memory:');
        const ti3 = createTitleIndex({ dbFile: ':memory:', sites: () => [], httpGet: async () => '', log: () => { } });
        const ins3 = ti3._db().prepare('INSERT INTO ti_titles (site, vod_id, name, norm, tname, t) VALUES (?, ?, ?, ?, ?, ?)');
        const T3 = (site, vid, name, t) => ins3.run(site, vid, name, tiNorm(name), '国产剧', t);
        T3('a', '1', '陈情令', Date.UTC(2019, 7, 1)); T3('b', '1', '陈情令', Date.UTC(2019, 7, 1)); T3('c', '1', '陈情令', Date.UTC(2019, 7, 2));
        T3('a', '2', '两站剧', NOW - 100 * DAY); T3('c', '2', '两站剧', NOW - 90 * DAY);
        T3('a', '3', '一站新剧', NOW - DAY);
        T3('b', '4', '一站旧剧', NOW - 400 * DAY);
        T3('b', '5', '一站坏时间', -5e12);
        const q3 = [];
        const s3b = createSeo({ db: () => db3, tmdbGet: async (p, x) => { q3.push(x && x.query); return { results: [] }; }, getSiteUrl: () => SITE, titleIndex: ti3, now: () => now, opts: Object.assign({}, OPTS, { tiKeep: 3, dailyBudget: 2 }) });
        await s3b.tick();
        const rows = db3.prepare('SELECT nk, n, t FROM seo_cand ORDER BY pri DESC').all();
        ok(rows.map((r) => r.nk).join() === '陈情令,两站剧,一站新剧', '留前 tiKeep 个:2019 年的三站剧排第一,两站 > 一站,一站里新的挤掉旧的', rows);
        ok(rows[0].n === 3 && rows[0].t === Date.UTC(2019, 7, 2) + 12 * 3600e3 && rows[1].n === 2, '几个站 / 最近更新时刻记对', rows);
        ok(q3.join() === '陈情令,两站剧', '按这个顺序去认(每天 2 次额度)', q3);
        s3b.stop(); ti3.stop();
    }

    console.log('②¾ 认片规则变宽:多切一层尾巴 / 资源站年份 / TMDB 别名(都要年份对得上)/ 产地 / 动态漫画 / 重新排队 / 现查');
    {
        const dbW = new Database(':memory:');
        const tiW = createTitleIndex({ dbFile: ':memory:', sites: () => [], httpGet: async () => '', log: () => { } });
        const tdbW = tiW._db();
        tdbW.prepare("INSERT INTO ti_state (site, api) VALUES ('sA', 'https://res.example/api.php/provide/vod/'), ('sB', 'https://b.example/api.php?x=1')").run();
        const insW = tdbW.prepare('INSERT INTO ti_titles (site, vod_id, name, norm, tname, t) VALUES (?, ?, ?, ?, ?, ?)');
        let vid = 100;
        const TW = (name, tname, site, t) => insW.run(site || 'sA', String(++vid), name, tiNorm(name), tname || '国产剧', t || NOW - DAY);
        TW('黑白森林2024'); TW('侠医粤语', '港台剧'); TW('你好，种地少年2', '综艺'); TW('某综艺5', '综艺');
        TW('双城'); TW('赴汤蹈火'); TW('经验为零的我', '日本动漫'); TW('一触即发', '欧美剧'); TW('红玫瑰', '港台剧', 'sB'); TW('某某动态漫画', '国产动漫');
        TW('新剧名国语', '国产剧', 'sA', NOW - 400 * DAY);
        // 资源站详情(按 vod_name 给年份 / 地区)
        const RES = { 双城: ['2021', '大陆'], 赴汤蹈火: ['2025', '大陆'], 经验为零的我: ['2025', '日本'], 一触即发: ['2024', '美国'], 红玫瑰: ['2021', '香港'] };
        const resCalls = [];
        const resGet = async (url) => {
            resCalls.push(url);
            const id = /[?&]ids=([^&]+)/.exec(url)[1];
            const row = tdbW.prepare('SELECT name FROM ti_titles WHERE vod_id = ?').get(decodeURIComponent(id));
            const r = row && RES[row.name];
            return '﻿' + JSON.stringify({ code: 1, list: r ? [{ vod_id: Number(id), vod_name: row.name, vod_year: r[0], vod_area: r[1] }] : [] });
        };
        const SW = {
            '黑白森林': [tv(8001, '黑白森林', '2024-03-01')],
            '侠医': [tv(8002, '侠医', '2025-01-01')],
            '你好,种地少年': [tv(8003, '你好，种地少年', '2023-01-01')],   // 搜的是 NFKC 以后的片名(全角逗号变半角)
            '某综艺': [tv(8004, '某综艺', '2020-01-01')],
            '双城': [tv(8010, '双城', '2010-01-01'), tv(8011, '双城', '2021-05-01')],
            '赴汤蹈火': [mv(8020, '赴汤蹈火', '2025-01-01'), tv(8021, '赴汤蹈火', '2009-01-01')],
            '经验为零的我': [tv(8030, '位于恋爱光谱极端的我们', '2025-04-01', { genre_ids: [16] })],
            '一触即发': [tv(8040, '杰克·莱恩', '2018-08-31')],
            '红玫瑰': [tv(8050, '红玫瑰', '2021-01-01', { origin_country: ['CN'], popularity: 50 }), tv(8051, '红玫瑰', '2021-06-01', { origin_country: ['HK'], popularity: 5 })],
            '旧没认出': [tv(8060, '旧没认出', '2020-01-01'), tv(8061, '旧没认出', '1990-01-01')],
            '新剧名': [tv(8070, '新剧名', '2022-01-01')],
        };
        const DW = {
            '/tv/8003': { id: 8003, name: '你好，种地少年', original_name: '你好，种地少年', first_air_date: '2023-01-01', number_of_seasons: 3, seasons: [1, 2, 3].map((n) => ({ season_number: n, episode_count: 12 })) },
            '/tv/8004': { id: 8004, name: '某综艺', original_name: '某综艺', first_air_date: '2020-01-01', number_of_seasons: 2, seasons: [1, 2].map((n) => ({ season_number: n, episode_count: 12 })) },
            '/tv/8030': { id: 8030, name: '位于恋爱光谱极端的我们', original_name: '恋愛経験ゼロ', first_air_date: '2025-04-01', genres: [{ id: 16, name: '动画' }],
                translations: { translations: [{ iso_639_1: 'zh', iso_3166_1: 'TW', data: { name: '经验为零的我' } }] } },
            '/tv/8040': { id: 8040, name: '杰克·莱恩', original_name: 'Jack Ryan', first_air_date: '2018-08-31', alternative_titles: { results: [{ iso_3166_1: 'CN', title: '一触即发' }] } },
            '/tv/8070': { id: 8070, name: '新剧名', original_name: '新剧名', overview: '一部新剧。', first_air_date: '2022-01-01', number_of_seasons: 1, seasons: [{ season_number: 1, episode_count: 20 }] },
        };
        const TC = [];
        const tmdbW = async (p, x) => {
            TC.push(p + (x && x.query ? ' ' + x.query : ''));
            if (p === '/search/multi') return { results: JSON.parse(JSON.stringify(SW[x.query] || [])) };
            if (DW[p]) return JSON.parse(JSON.stringify(DW[p]));
            const e = new Error('404'); e.response = { status: 404 }; throw e;
        };
        const sW = createSeo({ db: () => dbW, tmdbGet: tmdbW, getSiteUrl: () => SITE, escapeHtml, titleIndex: tiW, resGet, now: () => now, opts: Object.assign({}, OPTS, { resGapMs: 0, resPerTick: 2, prefetchTop: 0 }) });
        sW.status();   // 建表
        // 以前没认出来的(追剧日历来的,带年份):规则更新后重新排队
        dbW.prepare("INSERT INTO seo_cand (nk, name, cat, year, t, n, src, play, pri, st, tried) VALUES ('旧没认出', '旧没认出', 'tv', 2020, ?, 1, 'cal', 1, 9e15, 'amb', ?)").run(NOW - DAY, NOW - DAY);
        const cw = (nk) => dbW.prepare('SELECT * FROM seo_cand WHERE nk = ?').get(tiNorm(nk).slice(0, 120)) || {};
        await sW.tick();
        ok(cw('旧没认出').st === 'ok' && cw('旧没认出').mid === 8060, '规则更新:以前没认出来的重新排队(带年份的同名两部 → 2020 版)', cw('旧没认出'));
        ok(resCalls.length === 2, '资源站详情每轮最多 resPerTick 次', resCalls);
        for (let i = 0; i < 4 && dbW.prepare("SELECT count(*) AS n FROM seo_cand WHERE st = ''").get().n; i++) await sW.tick();
        ok(dbW.prepare("SELECT count(*) AS n FROM seo_cand WHERE st = ''").get().n === 0, '取不完的留到下一轮,几轮后都排完了');
        ok(cw('黑白森林2024').mid === 8001 && cw('侠医粤语').mid === 8002, '片名尾年份 / 不带括号的「粤语」:切掉后认出', [cw('黑白森林2024'), cw('侠医粤语')]);
        ok(cw('你好，种地少年2').mid === 8003 && cw('你好，种地少年2').season === 2, '尾数字当季号:TMDB 有 3 季 → 第 2 季', cw('你好，种地少年2'));
        ok(cw('某综艺5').st === 'none', '尾数字当季号:TMDB 只有 2 季 → 不认第 5 季', cw('某综艺5'));
        ok(cw('双城').mid === 8011 && cw('双城').ry === 2021, '同名分不清:资源站写了 2021 年 → 2021 版', cw('双城'));
        ok(cw('赴汤蹈火').st === 'none' && cw('赴汤蹈火').mid === 0, '资源站分类说是剧、同名剧差 16 年 → 不认(不会按「剧只有一部」认错)', cw('赴汤蹈火'));
        ok(cw('经验为零的我').mid === 8030 && cw('经验为零的我').mtype === 'tv', 'TMDB 用了别的中文名:年份对得上、中文译名里有 → 认', cw('经验为零的我'));
        ok(cw('一触即发').st === 'none' && !TC.includes('/tv/8040'), 'TMDB 别名里有、但年份差 6 年 → 不认,连详情都不拉', [cw('一触即发'), TC]);
        ok(cw('红玫瑰').mid === 8051 && cw('红玫瑰').rarea === '香港', '同名同年两部:资源站地区香港 → 港剧那部', cw('红玫瑰'));
        ok(cw('某某动态漫画').st === 'none' && !TC.some((c) => /动态漫画/.test(c)), '动态漫画不搜', TC);
        ok(resCalls.length === 6 && resCalls.every((u) => /ac=detail&ids=\d+$/.test(u)) && resCalls.some((u) => u.startsWith('https://b.example/api.php?x=1&ac=detail')), '资源站详情只取要核年份的 6 部(某综艺5 季数不够、还要看别名),地址拼对', resCalls);
        ok(!resCalls.some((u) => /黑白森林|侠医/.test(decodeURIComponent(u))) && cw('黑白森林2024').ry === 0, '片名里就有年份 / 一下就认出来的不取资源站');
        const n0 = resCalls.length;
        dbW.prepare("UPDATE seo_cand SET st = '' WHERE nk IN ('双城', '赴汤蹈火')").run();
        await sW.tick();
        ok(resCalls.length === n0 && cw('双城').mid === 8011 && cw('赴汤蹈火').st === 'none', '资源站年份记下来了:再认不再取', resCalls.length);
        // 现查:片名索引里只有「新剧名国语」(没进片库候选的冷门老片)
        const aW = express(); sW.install(aW);
        const svW = await listen(aW);
        try {
            const r = await fetch('http://127.0.0.1:' + svW.address().port + '/tv/8070');
            ok(r.status === 200, '现查:资源站叫「新剧名国语」也对上 TMDB 的「新剧名」', r.status);
        } finally { svW.close(); }
        sW.stop(); tiW.stop();
    }

    console.log('③ 落地页');
    seo._clearCaches();
    T.calls = [];
    const fh = await get('/tv/101', GOOGLEBOT);
    {
        const h = fh.body;
        ok(fh.status === 200, '/tv/101 → 200', fh.status);
        ok(titleOf(h) === '繁花（2023）全集在线观看 - 更新至第12集 | E视界', 'title:更新至第N集(追剧日历)', titleOf(h));
        ok(h1Of(h) === '繁花（2023）全集在线观看' && h.includes('<p class="upd">更新至第12集</p>') && !h.includes('繁花 （'), 'H1 + 副标题写标题里的卖点(H1 括号前没有空格)', h1Of(h));
        ok(canonOf(h) === SITE + '/tv/101', 'canonical = SITE_URL 主机', canonOf(h));
        ok(fh.headers.get('cache-control') === 'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400', 'Cache-Control(CDN 最多 1 小时)', fh.headers.get('cache-control'));
        const d = descOf(h);
        ok(!/免费|无广告/.test(titleOf(h)) && d.startsWith('免费在线观看《繁花》全集，更新至第12集。2023年国产剧，胡歌、马伊琍主演。九十年代初的上海') && !/免费/.test(d.slice(6)) && !/无广告/.test(d) && len(d) <= F.DESC_MAX && len(d) >= 100,
            'title 没有「免费 / 无广告」;description:「免费在线观看《名》全集，更新至第N集。」+ 年份产地类型主演 + 滤过的简介,100 字以上、不超过 DESC_MAX', d);
        ok(d.includes('下一集（第13集）预计11月30日播出。主创王家卫。每集约45分钟。'), 'description:简介不长,后面补排期 / 主创 / 每集多长', d);
        const ld = ldOf(h);
        const g = ld[0] && ld[0]['@graph'];
        ok(g && g[0]['@type'] === 'TVSeries' && g[0].numberOfEpisodes === 30 && g[0].numberOfSeasons === 1 && g[0].url === SITE + '/tv/101', 'JSON-LD TVSeries', g && g[0]);
        ok(g && g[0].actor[0].name === '胡歌' && g[0].creator[0].name === '王家卫' && !g[0].director && g[0].image === SITE + '/api/tmdb-image/w500/fanhua.jpg' && g[0].datePublished === '2023-12-27' && g[0].startDate === '2023-12-27',
            'JSON-LD 演员 / 主创用 creator(不是 director)/ 图 / 日期', g && g[0]);
        ok(g && JSON.stringify(g[0].countryOfOrigin) === JSON.stringify([{ '@type': 'Country', name: '中国大陆' }]) && g[0].inLanguage === 'zh' && g[0].dateModified === new Date(NOW).toISOString().replace(/\.\d{3}Z$/, '+00:00'),
            'JSON-LD countryOfOrigin / inLanguage / dateModified', g && g[0]);
        ok(g && JSON.stringify(g[0].sameAs) === JSON.stringify(['https://www.themoviedb.org/tv/101', 'https://www.imdb.com/title/tt12345678/', 'https://www.wikidata.org/wiki/Q123456'])
            && JSON.stringify(g[0].alternateName) === JSON.stringify(['繁花（港版）', 'Blossoms Shanghai']), 'JSON-LD sameAs(TMDB / IMDb / Wikidata)、alternateName(又名去重)', g && g[0]);
        ok(h.includes('<p class="meta">又名：繁花（港版） / Blossoms Shanghai</p>'), '页面上写「又名」(和 JSON-LD 一致)');
        ok(g && g[1]['@type'] === 'BreadcrumbList' && g[1].itemListElement.length === 3 && g[1].itemListElement[1].item === SITE + '/category/tv', 'JSON-LD BreadcrumbList');
        ok(!/aggregateRating|AggregateRating|VideoObject|ratingValue/.test(h), '没有 aggregateRating / VideoObject');
        ok(!h.includes('</script><script>alert(1)') && h.includes('&lt;/script&gt;&lt;script&gt;alert(1)'), '简介里的 </script> 闭合不了标签,正文已转义');
        ok(h.includes('src="/api/tmdb-image/w342/fanhua.jpg"'), '海报走 /api/tmdb-image/w342');
        ok(h.includes(pf('繁花') + 'play">▶ 立即播放</button></form>'), '立即播放 → 表单打开 /?play=片名');
        ok(h.includes('<p class="lead">《繁花》是2023年国产剧，共30集，胡歌、马伊琍主演。E视界目前有 2 条线路可以播放，更新至第12集，最近一次更新在2026年11月28日。下一集（第13集）预计11月30日播出。</p>'),
            '开头一段:我们这里的线路数 / 更新到哪 / 更新日 / 排期(资源站已经有的第 12 集不算「下一集」)', (/<p class="lead">[^<]*<\/p>/.exec(h) || [])[0]);
        ok(h.includes('<h2>《繁花》剧情简介</h2>') && h.includes('<h2>《繁花》演员表</h2>') && h.includes('<h2>《繁花》分集</h2>') && h.includes('<h2>和《繁花》类似的电视剧</h2>'), 'H2 带片名');
        const qa = qaOf(h);
        ok(JSON.stringify(qa) === JSON.stringify([
            ['《繁花》在哪里看？', '可以在E视界在线观看《繁花》，目前有 2 条线路，点上面的「立即播放」就能看。'],
            ['《繁花》更新到第几集了？', '已更新至第12集（2026年11月28日）。'],
            ['《繁花》什么时候更新？', '下一集（第13集）预计11月30日播出。'],
            ['《繁花》一共多少集？', '共30集，目前更新到第12集。'],
            ['《繁花》主演是谁？', '胡歌（饰 阿宝）、马伊琍（饰 玲子）。'],
        ]), '问答:只答有数据的', qa);
        ok(!qaOf((await get('/tv/601')).body).some(([q]) => /什么时候更新/.test(q)), '问答:没有排期就不问「什么时候更新」');
        ok(h.includes('href="/tv/101/1/1"') && h.includes('href="/tv/101/1/3"') && !h.includes('href="/tv/101/1/2"'), '分集:有中文简介的集链到分集页,没简介的不链');
        ok(h.includes('<li><span>第2集</span></li>') && !h.includes('&amp;ep=') && (h.match(/rel="nofollow"/g) || []).length === 1, '没分集页的集只写字:不再放 nofollow 的 /?play=&ep= 链接');
        ok(playLinks(h) === 0, '页面上没有指向 /?play= 的链接(写成链接时带 nofollow 谷歌照样去抓)', playLinks(h));
        ok(h.includes('<span>第12集</span>') && !h.includes('<span>第13集</span>'), '集数列到资源站更新到的那一集');
        ok(h.includes('href="/tv/102"') && !h.includes('/tv/999'), '相关推荐只留片库里有的');
        ok(h.includes('登录 VPN 账号后自动跳过插播广告、换设备接着看') && h.split('登录 VPN 账号').length === 2, '登录提示只出现一次(页脚不再重复)');
        // 除了 JSON-LD,只许 </body> 前那一段访客记录脚本(lib/visitor-log/client.js,以 /*dg-visit*/ 开头);不许外部脚本
        const js = [...h.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => m[1] !== ' type="application/ld+json"');
        ok(h.includes('<html lang="zh-CN">') && !/<script[^>]*\bsrc\s*=/i.test(h) && js.length === 1 && js[0][1] === '' && js[0][2].startsWith('/*dg-visit*/')
            && h.indexOf(js[0][0]) + js[0][0].length === h.indexOf('</body>') && !/<!--/.test(js[0][2]),
            '简体中文、没有外部 JS;内联 JS 只有 JSON-LD + </body> 前的访客记录脚本', js.map((m) => m[0].slice(0, 80)));
        ok(T.calls.length === 0, '热的时候 0 次 TMDB', T.calls);
    }
    {
        seo._clearCaches();
        const b = await get('/tv/101', CHROME);
        ok(b.status === 200 && b.body === fh.body, 'Googlebot 与浏览器拿到同一份 HTML');
    }
    {
        const r = await get('/tv/102');
        const h = r.body;
        ok(titleOf(h) === '庆余年（2019）全集在线观看 - 第二季全36集 | E视界', '完结的剧:全N集;集数是第二季的 → 标出「第二季」(中文季号)', titleOf(h));
        ok(h.includes('<p class="upd">第二季全36集 · 已完结</p>'), '副标题也标第几季');
        ok(h.includes(pf('庆余年第二季') + 'play">▶ 立即播放'), '主播放 = 最新一季的资源站片名');
        ok(h.includes('href="/tv/102/1/1"') && h.includes('href="/tv/102/2/1"') && h.includes('href="/tv/102/2/2"'), '两季都有分集页');
        ok(h.includes('<h3><a href="/tv/102/season/2">第二季（36集）</a></h3>') && !h.includes(pf('庆余年第二季') + 'sp">'), '能收录的季:标题链到季页');
        ok(h.includes('<h3>第一季（46集）</h3>' + pf('庆余年') + 'sp">▶ 播放第一季</button></form>') && !h.includes('href="/tv/102/season/1"') && playLinks(h) === 0,
            '季页是 noindex 的季(没简介):不链过去,直接给这一季的播放键', (/<h3>第一季[\s\S]{0,260}/.exec(h) || [])[0]);
        const g = ldOf(h)[0]['@graph'][0];
        ok(JSON.stringify(g.containsSeason) === JSON.stringify([
            { '@type': 'TVSeason', seasonNumber: 1, name: '第一季', numberOfEpisodes: 46 },
            { '@type': 'TVSeason', seasonNumber: 2, name: '第二季', numberOfEpisodes: 36, url: SITE + '/tv/102/season/2' }]), 'JSON-LD containsSeason(能收录的季页才带地址)', g.containsSeason);
        ok(qaOf(h).some(([q, a]) => q === '《庆余年》一共多少集？' && a === '第二季全36集，已完结。全剧共2季82集。'), '问答:多季剧的总集数', qaOf(h));
    }
    {
        const r = await get('/movie/201');
        const g = ldOf(r.body)[0]['@graph'][0];
        ok(r.status === 200 && titleOf(r.body) === '流浪地球2（2023）高清完整版在线观看 - 国产科幻片 | E视界', '电影 title', titleOf(r.body));
        ok(g['@type'] === 'Movie' && g.duration === 'PT173M' && g.director[0].name === '郭帆' && g.director.length === 1 && g.dateCreated === '2023-01-22', 'JSON-LD Movie(director / dateCreated)');
        ok(r.body.includes('片长 173 分钟') && r.body.includes('中国大陆') && !r.body.includes('id="eps"'), '电影:片长、产地、没有分集');
        ok(descOf(r.body).startsWith('免费在线观看《流浪地球2》高清完整版。2023年国产科幻片，吴京主演。太阳即将毁灭'), '电影 description', descOf(r.body));
        ok(qaOf(r.body).some(([q, a]) => q === '《流浪地球2》片长多少？' && a === '片长173分钟。') && !qaOf(r.body).some(([q]) => /几集/.test(q)), '电影问答:片长,不问集数');
    }
    {
        const r = await get('/tv/103');
        ok(r.status === 200 && titleOf(r.body) === '奔跑吧（2014）在线观看 - 国产综艺最新一期 | E视界' && r.body.includes('最近更新：2026年11月28日') && !r.body.includes('id="eps"'), '综艺:标题「最新一期」、期号写成日期、不列分集', titleOf(r.body));
        ok(qaOf(r.body).some(([q, a]) => q === '《奔跑吧》最新一期是哪天？' && a === '最近一期是2026年11月28日更新的；下一期预计11月29日播出。'), '综艺问答:最新一期 + TMDB 排期', qaOf(r.body));
        ok(r.body.includes('下一期预计11月29日播出'), '开头一段带排期');
        // 资源站片名写明了第几季(「奔跑吧第十季」)的综艺:以前结构化数据里照样写季页地址,谷歌抓到的全是 404
        db.prepare("INSERT INTO seo_cand (nk, name, cat, year, t, n, src, play, st, mtype, mid, season) VALUES (?, ?, 'variety', 2026, ?, 1, 'cal', 1, 'ok', 'tv', 103, 10)").run(tiNorm('奔跑吧第十季'), '奔跑吧第十季', NOW - 86400e3);
        seo._clearCaches();
        const vb = (await get('/tv/103')).body, cs = ldOf(vb)[0]['@graph'][0].containsSeason;
        ok(Array.isArray(cs) && cs.length === 2 && cs.every((x) => !x.url) && !vb.includes('/season/'), '综艺没有季页:结构化数据里只列有哪几季,不写季页地址', cs);
        db.prepare('DELETE FROM seo_cand WHERE nk = ?').run(tiNorm('奔跑吧第十季'));
        seo._clearCaches();
    }
    {
        const r = await get('/tv/601');
        ok(r.status === 200 && r.body.includes('动作冒险 / 科幻奇幻') && !/Sci-Fi|Action &amp;/.test(r.body), 'TMDB 没翻译的类型显示中文', (/<p class="meta">[^<]*<\/p>/.exec(r.body) || [])[0]);
        ok(r.body.includes('（饰 姜泥）') && !r.body.includes('Xu Fengnian') && !r.body.includes('(voice)') && r.body.includes('某配音<small style="color:#8c8c8c">（配音）</small>'), '角色名:只有英文的不显示,(voice) → 配音');
        ok(titleOf(r.body) === '雪中悍刀行<>&"（2021）全集在线观看 - 全38集 | E视界' && r.body.includes('雪中悍刀行&lt;&gt;&amp;&quot;'), '片名转义');
    }
    {
        T.calls = [];
        const a = await get('/tv/999'), b = await get('/movie/101'), c = await get('/tv/0101'), d = await get('/tv/104');
        ok(a.status === 404 && b.status === 404 && c.status === 404 && d.status === 404, 'TMDB 没这部 / 类型不对 / 前导 0 / 资源站没有(只在排期里)→ 404', [a.status, b.status, c.status, d.status]);
        ok(!a.headers.get('location') && /noindex/.test(a.body) && a.body.includes('href="/today"'), '404 是真 404(不跳转),页面带列表页链接');
        ok(T.calls.join() === '/tv/999,/movie/101,/tv/104', '片库里没有的现查:每个最多 1 次 TMDB 详情(资源站一个同名都没有就不搜);前导 0 不查', T.calls);
        seo._clearCaches();
        T.calls = [];
        const a2 = await get('/tv/999'), b2 = await get('/movie/101'), d2 = await get('/tv/104');
        ok(a2.status === 404 && b2.status === 404 && d2.status === 404 && T.calls.length === 0, '再来一次(清掉内存缓存也一样):还是 404、0 次 TMDB', [a2.status, b2.status, d2.status, T.calls]);
        ok(db.prepare("SELECT count(*) AS n FROM seo_miss WHERE k IN ('tv:999', 'movie:101', 'tv:104')").get().n === 3 && !title('tv', 104), '认不出的记进 seo_miss;不进片库');
        ok(titleOf(a.body) === '页面不存在 | E视界' && titleOf(d2.body) === '《未上架剧》暂无片源 | E视界', 'TMDB 没这部 → 普通 404;TMDB 认得、没片源 → 404 写片名', [titleOf(a.body), titleOf(d2.body)]);
    }
    {
        // 搜索引擎留着的老地址:TMDB 认得、资源站没有 → 还是 404 + noindex,但写片名、给站内搜索、列片库里同系列 + 相近的
        const { searchKw } = createSeo;
        ok(searchKw('零女特警2') === '零女特警' && searchKw('复仇者联盟4：终局之战') === '复仇者联盟' && searchKw('门2：东京日记') === '门2：东京日记'
            && searchKw('被抛弃的青春') === '被抛弃的青春' && searchKw('仙逆剧场版：弑仙之战') === '仙逆剧场版' && searchKw('Zero WOMAN II') === 'Zero WOMAN II'
            && searchKw('八佰') === '八佰' && searchKw('魔戒III') === '魔戒',
            'searchKw:去掉续集号 / 副标题,剩不到 2 个汉字就退回去', ['零女特警2', '复仇者联盟4：终局之战', '门2：东京日记', '仙逆剧场版：弑仙之战', '魔戒III'].map(searchKw));
        db.prepare("INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, area) VALUES ('movie', 706, '零女特警', '零女特警', 2012, 'movie', '零女特警', '/zw.jpg', ?, 'JP')").run(NOW);
        seo._clearCaches();
        T.calls = [];
        const r = await get('/movie/705');
        const i706 = r.body.indexOf('href="/movie/706"'), i201 = r.body.indexOf('href="/movie/201"');
        ok(r.status === 404 && robotsOf(r.body) === 'noindex,follow' && titleOf(r.body) === '《零女特警2》暂无片源 | E视界' && r.body.includes('<h1>《零女特警2》<small>（1995）</small>暂时没有片源</h1>'),
            '404 + noindex,标题和 h1 写片名 / 年份', [r.status, robotsOf(r.body), titleOf(r.body)]);
        ok(r.body.includes('href="/?search=' + enc('零女特警') + '" rel="nofollow">在站内搜「零女特警」</a>'), '站内搜:去掉续集号的词');
        ok(i706 > 0 && i201 > i706 && !r.body.includes('href="/movie/705"') && r.body.includes('href="/today"'), '先列同系列(名字开头一样的),再列 TMDB 推荐里片库有的;不链自己;带列表页链接', [i706, i201]);
        ok(T.calls.join() === '/movie/705', '只花现查那 1 次 TMDB', T.calls);
        seo._clearCaches();
        T.calls = [];
        const r2 = await get('/movie/705');
        ok(r2.status === 404 && r2.body.includes('暂时没有片源') && r2.body.includes('href="/movie/706"') && T.calls.length === 0, '再来(记进 seo_miss 了):同样的页面,0 次 TMDB', T.calls);
        const n = await get('/movie/707');
        ok(n.status === 404 && titleOf(n.body) === '页面不存在 | E视界' && !n.body.includes('艳情'), '情色片名 → 普通 404,不写片名', titleOf(n.body));
        // 人工核对的系列表(lib/seo/series):第 2 部没有 → 列同系列本站能看的(资源站片名不一样的写出来),在站内搜按钮前面,不放海报
        const s1 = await get('/movie/44980');
        const iSer = s1.body.indexOf('同系列本站能看'), iSearch = s1.body.indexOf('在站内搜「');
        ok(s1.status === 404 && robotsOf(s1.body) === 'noindex,follow' && titleOf(s1.body) === '《零女特警2》暂无片源 | E视界'
            && s1.body.includes('href="/?play=' + enc('赤裸特工女之欲望的代价') + '" rel="nofollow">▶ 《零女特警之欲望的代价》</a><small>2007 · 资源站叫「赤裸特工女之欲望的代价」</small>')
            && s1.body.includes('href="/?play=' + enc('零女特警') + '" rel="nofollow">▶ 《零女特警：最后的命令》</a>')
            && s1.body.includes('href="/?play=' + enc('零女特警：消失的记忆') + '" rel="nofollow">▶ 《零女特警：消失的记忆》</a><small>1997</small>')
            && iSer > 0 && iSearch > iSer && !s1.body.slice(iSer, iSearch).includes('<img'),
            '系列表里的片没片源:404 + noindex,同系列本站能看的列在站内搜前面', [s1.status, titleOf(s1.body), iSer, iSearch]);
        // 这部本站其实有(资源站叫别的名字):不说「暂时没有片源」,直接给播放,再列同系列别的
        const s2 = await get('/movie/118285');
        ok(s2.status === 404 && robotsOf(s2.body) === 'noindex,follow' && titleOf(s2.body) === '《零女特警之欲望的代价》 | E视界'
            && s2.body.includes('<h1>《零女特警之欲望的代价》<small>（2007）</small></h1>') && !s2.body.includes('暂时没有片源')
            && s2.body.includes('href="/?play=' + enc('赤裸特工女之欲望的代价') + '" rel="nofollow">▶ 立即播放</a>')
            && s2.body.includes('同系列本站还能看') && !s2.body.includes('▶ 《零女特警之欲望的代价》'),
            '系列表里本站其实有的:直接给播放,同系列只列别的', [s2.status, titleOf(s2.body)]);
        db.prepare("DELETE FROM seo_title WHERE type = 'movie' AND id = 706").run();
        db.prepare("DELETE FROM seo_miss WHERE k IN ('movie:705', 'movie:707', 'movie:44980', 'movie:118285')").run();
        seo._clearCaches();
    }
    {
        db.prepare("DELETE FROM seo_tmdb WHERE k = 'movie:201'").run();
        seo._clearCaches();
        T.calls = [];
        await get('/movie/201');
        ok(T.calls.length === 1, '冷的时候 1 次 TMDB(详情 + 演职员 + 推荐 + 又名 + 外部 id 一起)', T.calls);
        seo._clearCaches();
        T.calls = [];
        await get('/movie/201');
        ok(T.calls.length === 0, '存进 SQLite 后再冷启动也是 0 次', T.calls);
    }
    {
        // 片库里的片子:TMDB 连不上 / 额度用完 → 不回 503,出轻量页(片库里有的名字 / 年份 / 播放名 / 追剧日历)
        db.prepare("DELETE FROM seo_tmdb WHERE k = 'tv:301'").run();
        seo._clearCaches();
        T.fail = true;
        const r = await get('/tv/301');
        T.fail = false;
        ok(r.status === 200 && r.headers.get('cache-control') === 'public, max-age=300' && !r.headers.get('retry-after'), 'TMDB 连不上:片库里的片子 → 200 轻量页(短缓存),不是 503', [r.status, r.headers.get('cache-control')]);
        ok(titleOf(r.body) === '红楼梦（2010）全集在线观看 - 全50集 | E视界' && r.body.includes(pf('红楼梦') + 'play">▶ 立即播放') && !r.body.includes('剧情简介') && robotsOf(r.body).startsWith('index'),
            '轻量页:标题 / 播放按钮照有,没有简介那一节', titleOf(r.body));
        const x = await (async () => { const s = createSeo({ db: () => db, tmdbGet, getSiteUrl: () => SITE, escapeHtml, updateCalendar: cal, titleIndex: ti, now: () => now, opts: Object.assign({}, OPTS, { fgDaily: 0 }) });
            const a = express(); s.install(a);
            const sv = await listen(a);
            T.calls = [];
            const y = await fetch('http://127.0.0.1:' + sv.address().port + '/tv/301');
            const out = { status: y.status, body: await y.text(), calls: T.calls.length };
            sv.close(); s.stop();
            return out; })();
        ok(x.status === 200 && x.calls === 0 && titleOf(x.body).startsWith('红楼梦（2010）'), '页面额度用完:片库里的片子也是轻量页', x.status);
        T.calls = [];
        await seo.tick();
        ok(T.calls.includes('/tv/301'), '后台下一轮把详情补上', T.calls);
        seo._clearCaches();
        const r2 = await get('/tv/301');
        ok(r2.status === 200 && r2.body.includes('剧情简介') && r2.headers.get('cache-control').includes('s-maxage'), '补上之后是完整页');
    }
    {
        seo._clearCaches();
        const r = await get('/tv/401');
        ok(r.status === 404 && title('tv', 401).gone === 1, 'TMDB 说没这部 → 404 并标记 gone', [r.status, title('tv', 401)]);
    }

    console.log('③ 季页');
    {
        const r = await get('/tv/102/season/2');
        const g = ldOf(r.body)[0]['@graph'];
        ok(r.status === 200 && titleOf(r.body) === '庆余年 第二季（2024）全集在线观看 - 全36集 | E视界' && canonOf(r.body) === SITE + '/tv/102/season/2', '季页 title / canonical', titleOf(r.body));
        ok(h1Of(r.body) === '庆余年 第二季（2024）全集在线观看' && r.body.includes('<p class="upd">全36集 · 已完结</p>') && robotsOf(r.body).startsWith('index'), '季页 H1 + 副标题;有自己的简介 → 收录');
        ok(r.body.includes(pf('庆余年第二季') + 'play">▶ 立即播放') && playLinks(r.body) === 0 && r.body.includes('href="/tv/102/2/1"') && r.body.includes('<span>第36集</span>'), '季页:用这一季的资源站片名播、列这一季的集');
        ok(g[0]['@type'] === 'TVSeason' && g[0].seasonNumber === 2 && g[0].numberOfEpisodes === 36 && g[0].partOfSeries.url === SITE + '/tv/102' && g[0].episode.length === 2 && g[0].episode[0].url === SITE + '/tv/102/2/1', 'JSON-LD TVSeason + partOfSeries + 分集', g[0]);
        ok(g[1].itemListElement.map((x) => x.name).join('›') === '首页›电视剧›庆余年›第二季', '面包屑 首页›电视剧›名›第二季', g[1]);
        ok(r.body.includes('<h2>《庆余年》第二季剧情简介</h2>') && !r.body.includes('href="/tv/102/season/1"') && descOf(r.body).startsWith('免费在线观看《庆余年》第二季全集，全36集。范闲假死'), '季页:简介 / 不链 noindex 的第一季 / description', descOf(r.body));
        const s1 = await get('/tv/102/season/1');
        ok(s1.status === 200 && titleOf(s1.body) === '庆余年 第一季（2019）全集在线观看 - 全46集 | E视界' && robotsOf(s1.body) === 'noindex,follow' && s1.body.includes(pf('庆余年') + 'play">') && s1.body.includes('<a href="/tv/102/season/2">第二季</a>'),
            '没有自己简介的季页:noindex(不进站点地图);第一季用没写季号的片名播', [titleOf(s1.body), robotsOf(s1.body)]);
        const a = await get('/tv/101/season/1'), b = await get('/tv/102/season/3'), c = await get('/tv/103/season/10'), d = await get('/tv/102/season/0');
        ok(a.status === 404 && b.status === 404 && d.status === 404, '只有一季 / 没这季 / 第 0 季 → 404', [a.status, b.status, d.status]);
        const c9 = await get('/tv/103/season/99');
        ok(c.status === 301 && c.headers.get('location') === '/tv/103' && c9.status === 404, '综艺:真有这一季 → 301 到这档综艺的页面;没有的季 → 404', [c.status, c.headers.get('location'), c9.status]);
    }

    console.log('③ 分集页');
    {
        const r = await get('/tv/101/1/1');
        const g = ldOf(r.body)[0]['@graph'];
        ok(r.status === 200 && titleOf(r.body) === '繁花 第1集剧情 在线观看 - 国产剧 | E视界', '分集页 title', titleOf(r.body));
        ok(canonOf(r.body) === SITE + '/tv/101/1/1' && descOf(r.body).startsWith('免费在线观看《繁花》第1集。九十年代初的上海') && descOf(r.body).includes('播出，片长45分钟。《繁花》是2023年国产剧，胡歌、马伊琍主演。'), '分集页 canonical / description(简介后面补播出日期、是什么剧、谁演的)', descOf(r.body));
        ok(g[0]['@type'] === 'TVEpisode' && g[0].episodeNumber === 1 && g[0].partOfSeries['@type'] === 'TVSeries' && g[0].partOfSeries.url === SITE + '/tv/101' && g[0].partOfSeason.seasonNumber === 1 && g[0].duration === 'PT45M', 'JSON-LD TVEpisode + partOfSeries + 片长', g[0]);
        ok(r.body.includes('href="/tv/101/1/3"') && r.body.includes('href="/tv/101#eps"') && r.body.includes(pf('繁花', '第1集') + 'play">▶ 播放第1集</button></form>') && playLinks(r.body) === 0, '下一集(跳过没简介的第 2 集)/ 回落地页 / 播放这一集');
        ok(r.body.includes('片长 45 分钟') && r.body.includes('src="/api/tmdb-image/w300/still1.jpg"') && g[0].image === SITE + '/api/tmdb-image/w300/still1.jpg' && g[1].itemListElement.length === 4, '分集页:片长、剧照;单季剧面包屑没有季那一级');
        ok(r.body.includes('第3集 黄河路 ›'), '下一集带集名');
        const s2 = await get('/tv/102/2/2');
        const g2 = ldOf(s2.body)[0]['@graph'];
        ok(s2.status === 200 && titleOf(s2.body) === '庆余年 第二季 第2集剧情 在线观看 - 国产剧 | E视界' && s2.body.includes(pf('庆余年第二季', '第2集')) && s2.body.includes('href="/tv/102/2/1"'), '第二季分集页:标题带「第二季」、用第二季片名播、有上一集', titleOf(s2.body));
        ok(g2[1].itemListElement.map((x) => x.name).join('›') === '首页›电视剧›庆余年›第二季›第2集' && g2[1].itemListElement[3].item === SITE + '/tv/102/season/2' && g2[0].partOfSeason.url === SITE + '/tv/102/season/2', '面包屑带季那一级(链到季页)', g2[1]);
        const s3 = await get('/tv/102/1/1'), g3 = ldOf(s3.body)[0]['@graph'];
        ok(s3.status === 200 && !s3.body.includes('/tv/102/season/1') && s3.body.includes('href="/tv/102#eps"') && !g3[0].partOfSeason.url && g3[1].itemListElement.map((x) => x.name).join('›') === '首页›电视剧›庆余年›第1集',
            '这一季的季页是 noindex:分集页的面包屑 / 全部分集 / 结构化数据都不链它', g3[1].itemListElement.map((x) => x.name));
        const x = await get('/tv/101/1/2'), y = await get('/tv/101/1/99'), z = await get('/tv/103/10/1'), w = await get('/tv/101/0/1');
        ok(x.status === 404 && y.status === 404 && z.status === 404 && w.status === 404, '没简介 / 没这集 / 综艺 / 第 0 季 → 404', [x.status, y.status, z.status, w.status]);
        const t3 = await get('/tv/101/1/3');
        ok(t3.body.includes('本集：黄河路'), '有正式集名的显示集名');
    }

    console.log('③ 相关推荐:12~15 部,不总是最新那几部');
    {
        const db4 = new Database(':memory:');
        const s4 = createSeo({ db: () => db4, tmdbGet: async () => { throw new Error('offline'); }, getSiteUrl: () => SITE, escapeHtml, now: () => now, opts: OPTS });
        s4.status();   // 建表
        const ins = db4.prepare("INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, area, g, mh, mt) VALUES ('tv', ?, ?, ?, ?, 'tv', ?, '', ?, ?, ?, 'x', ?)");
        for (let i = 0; i < 60; i++) ins.run(1000 + i, 'tz' + i, '填充剧' + i, 2018 + (i % 6), '填充剧' + i, NOW - i * 1000, i % 2 ? 'CN' : 'KR', i % 3 ? '18' : '35', NOW);
        ins.run(2000, 'zj', '主剧', 2022, '主剧', NOW - 99e3, 'CN', '18', NOW);
        ins.run(2001, 'zj2', '主剧二', 2019, '主剧二', NOW - 98e3, 'CN', '35', NOW);
        const det = (id, g, y, recs) => ({ type: 'tv', id, name: '主剧', orig: '主剧', overview: '', date: y + '-01-01', poster: '', genres: [{ id: g, name: '剧情' }], countries: ['CN'], cast: [], directors: [], recs, seasons: [], nSeasons: 1, nEpisodes: 10 });
        db4.prepare('INSERT INTO seo_tmdb (k, v, at) VALUES (?, ?, ?)').run('tv:2000', JSON.stringify(det(2000, 18, 2022, [{ type: 'tv', id: 1001 }, { type: 'tv', id: 9999 }])), NOW);
        db4.prepare('INSERT INTO seo_tmdb (k, v, at) VALUES (?, ?, ?)').run('tv:2001', JSON.stringify(det(2001, 35, 2019, [])), NOW);
        s4._clearCaches();   // status() 建表时片库还是空的(会记 30 秒「没有片库」)
        const a4 = express(); s4.install(a4);
        const sv4 = await listen(a4);
        const g4 = async (p) => (await fetch('http://127.0.0.1:' + sv4.address().port + p)).text();
        const rel = (h) => { const m = /<h2>和《[^》]*》类似的电视剧<\/h2><ul class="grid">([\s\S]*?)<\/ul>/.exec(h); return m ? [...m[1].matchAll(/href="\/tv\/(\d+)"/g)].map((x) => +x[1]) : []; };
        const r0 = rel(await g4('/tv/2000')), r1 = rel(await g4('/tv/2001'));
        ok(r0.length >= 12 && r0.length <= 15 && r0[0] === 1001 && !r0.includes(2000) && !r0.includes(9999), '12~15 部:TMDB 推荐里片库有的排前面,不链自己', r0);
        ok(r0.slice(1).every((id) => (id - 1000) % 2 === 1 || id === 2001), '再按同产地挑', r0);
        const newest = Array.from({ length: 15 }, (x, i) => 1000 + i);
        ok(JSON.stringify(r0) !== JSON.stringify(r1) && !newest.every((id) => r0.includes(id)), '不同的片子推荐不一样,不是都挤在最新的那几部', [r0, r1]);
        sv4.close(); s4.stop();
    }

    console.log('④ 列表页');
    {
        const r = await get('/today');
        ok(r.status === 200 && /^今日更新 - 11月28日/.test(titleOf(r.body)) && canonOf(r.body) === SITE + '/today', '/today', titleOf(r.body));
        ok(r.body.includes('href="/tv/101">繁花</a>') && r.body.includes('<li>' + pf('某新剧') + 'plk">某新剧</button></form>') && playLinks(r.body) === 0 && !r.body.includes('某短剧'), '/today:认出来的链落地页,没认出来的给播放按钮(不是链接),短剧不列');
        ok(r.body.includes('<small>2026年11月28日</small>') && ldOf(r.body)[0]['@graph'][0].mainEntity.itemListElement.some((x) => x.url === SITE + '/tv/101'), '/today:期号写成日期、ItemList 只列落地页');
        const c = await get('/category/tv');
        ok(c.status === 200 && titleOf(c.body) === '最新电视剧在线观看 - 2026电视剧大全、每日更新 | E视界' && canonOf(c.body) === SITE + '/category/tv', '/category/tv(标题不再和今日更新撞)', titleOf(c.body));
        ok(c.body.includes('href="/tv/101"') && !c.body.includes('href="/tv/401"') && !c.body.includes('href="/movie/201"'), '分类页只列这个分类、不列 gone 的');
        ok(ldOf(c.body)[0]['@graph'][0].mainEntity.itemListElement[0].position === 1 && !c.body.includes('按资源站'), '分类页 ItemList;不写「资源站」这种行话');
        const s3 = createSeo({ db: () => db, tmdbGet, getSiteUrl: () => SITE, updateCalendar: cal, now: () => now, opts: Object.assign({}, OPTS, { pageSize: 2 }) });
        const app3 = express(); s3.install(app3);
        const srv3 = await listen(app3);
        const g3 = async (p) => { const x = await fetch('http://127.0.0.1:' + srv3.address().port + p); return { status: x.status, body: await x.text() }; };
        const p1 = await g3('/category/tv'), p2 = await g3('/category/tv?page=2'), p9 = await g3('/category/tv?page=9'), pa = await g3('/category/tv?page=abc'), bad = await g3('/category/foo');
        ok(p1.body.includes('<link rel="next" href="' + SITE + '/category/tv?page=2">') && !p1.body.includes('rel="prev"'), '第 1 页:rel=next');
        ok(p2.status === 200 && canonOf(p2.body) === SITE + '/category/tv?page=2' && p2.body.includes('<link rel="prev" href="' + SITE + '/category/tv">') && titleOf(p2.body).includes('第2页'), '第 2 页:自己的 canonical + rel=prev', [canonOf(p2.body), titleOf(p2.body)]);
        const l2 = ldOf(p2.body)[0]['@graph'];
        ok(descOf(p2.body).includes('（第2页）') && descOf(p2.body) !== descOf(p1.body) && l2[1].itemListElement[1].item === SITE + '/category/tv' && l2[0].mainEntity.itemListElement[0].position === 3, '第 2 页:描述不和第 1 页重复、面包屑第二级指第 1 页、ItemList 从 3 开始', l2);
        ok(p9.status === 404 && pa.status === 404 && bad.status === 404, '超出页数 / 页码不是数字 / 没有的分类 → 404', [p9.status, pa.status, bad.status]);
        srv3.close(); s3.stop();
    }

    console.log('⑤ 站点地图');
    {
        const r = await get('/sitemap.xml');
        ok(r.status === 200 && /xml/.test(r.headers.get('content-type')) && wellFormed(r.body) && r.body.includes('<sitemapindex'), '/sitemap.xml 是合法的 sitemapindex', r.body.slice(0, 300));
        const locs = [...r.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((x) => x[1]);
        ok(locs.includes(SITE + '/sitemaps/hubs.xml') && locs.includes(SITE + '/sitemaps/titles-1.xml') && locs.includes(SITE + '/sitemaps/seasons-1.xml') && locs.includes(SITE + '/sitemaps/episodes-1.xml'), '索引列出 hubs / titles / seasons / episodes', locs);
        const all = [];
        for (const u of locs) {
            const c = await get(u.slice(SITE.length));
            ok(c.status === 200 && wellFormed(c.body) && c.body.includes('<urlset'), u + ' 合法', c.body.slice(0, 200));
            const us = [...c.body.matchAll(/<url><loc>([^<]+)<\/loc>/g)].map((x) => x[1]);
            ok(us.length > 0 && us.length <= 50000 && us.every((x) => x.startsWith(SITE + '/')), u + ' 条数 ≤ 50000、都在 SITE_URL 主机', us.length);
            ok(!/changefreq|priority/.test(c.body), u + ' 没有 changefreq / priority');
            ok([...c.body.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].every((x) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/.test(x[1])), u + ' lastmod 格式');
            all.push(...us);
        }
        ok(all.includes(SITE + '/tv/101') && all.includes(SITE + '/movie/201') && all.includes(SITE + '/tv/102'), 'titles 列出认出来的片子');
        ok(!all.includes(SITE + '/tv/401') && !all.includes(SITE + '/tv/104') && !all.includes(SITE + '/tv/701'), 'gone / 资源站没有 / 没认出来的不列');
        ok(all.includes(SITE + '/tv/101/1/1') && all.includes(SITE + '/tv/101/1/3') && !all.includes(SITE + '/tv/101/1/2') && all.includes(SITE + '/tv/102/2/2'), 'episodes 只列真有的分集页');
        ok(all.includes(SITE + '/tv/102/season/2') && !all.includes(SITE + '/tv/102/season/1') && !all.some((x) => /\/tv\/101\/season/.test(x)), 'seasons 只列能收录的季页(单季剧没有)');
        ok(all.includes(SITE + '/today') && all.includes(SITE + '/category/tv') && all.includes(SITE + '/category/variety'), 'hubs 列出今日更新 / 分类');
        ok((await get('/sitemaps/titles-9.xml')).status === 404 && (await get('/sitemaps/seasons-9.xml')).status === 404 && (await get('/sitemaps/evil.xml')).status === 404, '没有的子图 → 404');
        const tx = (await get('/sitemaps/titles-1.xml')).body;
        ok(tx.includes('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"') && tx.includes('<loc>' + SITE + '/tv/101</loc><lastmod>') && tx.includes('<image:image><image:loc>' + SITE + '/api/tmdb-image/w500/fanhua.jpg</image:loc></image:image>'),
            'titles 带海报 image:loc(和页面 og:image 同一个地址)', tx.slice(0, 500));
        const lm = /<url><loc>https:\/\/ednovas\.video\/tv\/101<\/loc><lastmod>([^<]+)<\/lastmod>/.exec(tx);
        ok(lm && Date.parse(lm[1]) === NOW, '落地页 lastmod = 页面内容变了的时刻(进片库 / 拿到详情 / 多了分集页)', lm && lm[1]);
    }

    console.log('⑤½ 片库里没有的 id:现查');
    {
        ok(!(await get('/sitemaps/titles-1.xml')).body.includes('/tv/90761'), '现查前:站点地图里没有《陈情令》');
        urlsNow();
        // 片名索引里有(2019 年 / 2023 年更新过,两个站),但后台还没排到:不在 seo_cand 里
        TI('s1', '20', '陈情令', '国产剧', Date.UTC(2019, 7, 1));
        TI('s2', '21', '陈情令', '国产剧', Date.UTC(2023, 8, 22));
        TI('s1', '22', '陈情令之乱魄', '剧情片', Date.UTC(2020, 4, 7));
        ok(!cand('陈情令').nk, '《陈情令》还不在候选里');
        T.calls = [];
        const r = await get('/tv/90761', GOOGLEBOT);
        ok(r.status === 200 && titleOf(r.body) === '陈情令（2019）全集在线观看 - 全50集 | E视界' && canonOf(r.body) === SITE + '/tv/90761', '能播、没认过的 id → 200 落地页', [r.status, titleOf(r.body)]);
        ok(r.body.includes(pf('陈情令') + 'play">▶ 立即播放'), '播放按钮用资源站片名');
        ok(T.calls.join() === '/tv/90761,/search/multi 陈情令', '现查:详情 1 次 + 没搜过的同名搜 1 次', T.calls);
        const t1 = title('tv', 90761);
        ok(t1 && t1.name === '陈情令' && t1.year === 2019 && t1.cat === 'tv' && t1.play === '陈情令' && t1.gone === 0 && t1.t === Date.UTC(2023, 8, 22), '写进 seo_title(资源站最近更新)', t1);
        ok(cand('陈情令').st === 'ok' && cand('陈情令').mid === 90761 && cand('陈情令').src === 'ondemand' && cand('陈情令').n === 2 && !cand('陈情令之乱魄').nk,
            'seo_cand 记为现查认出(ondemand);只是开头一样的「陈情令之乱魄」不算', [cand('陈情令'), cand('陈情令之乱魄')]);
        ok(urlsNow().includes(SITE + '/tv/90761'), 'onUrls:现查认出的新落地页也通知');
        T.calls = [];
        const r2 = await get('/tv/90761');
        seo._clearCaches();
        const r3 = await get('/tv/90761');
        ok(r2.status === 200 && r3.status === 200 && T.calls.length === 0, '再来:0 次 TMDB(片库里已经有了)', T.calls);
        now = NOW + 3601e3;   // 站点地图 1 小时重算一次
        const sm = await get('/sitemaps/titles-1.xml'), ct = await get('/category/tv');
        ok(sm.body.includes('<loc>' + SITE + '/tv/90761</loc>') && ct.body.includes('href="/tv/90761"'), '下一次重算的站点地图 / 分类页带上它', sm.body.slice(0, 600));
        now = NOW;

        // 同名的别的版本:资源站的「红楼梦」写了 2010 年、已认成 301 → 87 版(300)不认,也不用搜
        T.calls = [];
        const h = await get('/tv/300');
        ok(h.status === 404 && T.calls.join() === '/tv/300' && !title('tv', 300), '同名别的版本(资源站那部认成了 2010 版)→ 404,不搜', T.calls);
        // 《寻找》:同名一部剧一部电影(后台分不清),资源站放在「国产剧」→ 电影不认、剧认(用后台搜过的结果,不再搜)
        T.calls = [];
        const m7 = await get('/movie/702'), t7 = await get('/tv/701');
        ok(m7.status === 404 && t7.status === 200 && T.calls.join() === '/movie/702,/tv/701', '资源站分类是剧:同名电影 404、剧 200,不再搜', [m7.status, t7.status, T.calls]);
        ok(cand('寻找').st === 'ok' && cand('寻找').mtype === 'tv' && cand('寻找').mid === 701 && !!title('tv', 701) && !title('movie', 702), '《寻找》记到剧 701', cand('寻找'));

        // 查不清:额度用完 / TMDB 出错 → 503(不是 404),也不记成认不出
        const mk = (o2) => {
            const s = createSeo({ db: () => db, tmdbGet, getSiteUrl: () => SITE, escapeHtml, updateCalendar: cal, titleIndex: ti, now: () => now, opts: Object.assign({}, OPTS, o2) });
            const a = express(); s.install(a);
            return listen(a).then((sv) => ({ s, sv, get: async (p) => { const x = await fetch('http://127.0.0.1:' + sv.address().port + p); return { status: x.status, headers: x.headers, body: await x.text() }; } }));
        };
        for (const [o2, label] of [[{ fgDaily: 0 }, '页面额度用完'], [{ odDaily: 0 }, '现查每天的额度用完'], [{ odPerMin: 0 }, '现查每分钟的额度用完']]) {
            const x = await mk(o2);
            T.calls = [];
            const r5 = await x.get('/tv/90763');
            ok(r5.status === 503 && r5.headers.get('retry-after') === '120' && T.calls.length === 0, label + ' → 片库里没有的 id 503 + Retry-After,不请求 TMDB', [r5.status, T.calls]);
            x.sv.close(); x.s.stop();
        }
        T.fail = true;
        const f5 = await get('/tv/90763');
        T.fail = false;
        ok(f5.status === 503 && !db.prepare("SELECT 1 AS x FROM seo_miss WHERE k = 'tv:90763'").get(), 'TMDB 出错 → 503,不记成认不出', f5.status);
        T.calls = [];
        const g5 = await get('/tv/90763');
        ok(g5.status === 404 && T.calls.join() === '/tv/90763', 'TMDB 好了再来:真没有 → 404', [g5.status, T.calls]);
        ok(seo.status().misses >= 5, 'status() 带认不出的条数', seo.status().misses);
        seo._clearCaches();
    }

    console.log('⑥ canonicalForPlaySync / footerHtml / homeHtml');
    {
        seo._clearCaches();
        ok(seo.canonicalForPlaySync('繁花') === SITE + '/tv/101', '冷缓存也当场查库 → 落地页地址(不再第一次先回 null)');
        ok(seo.canonicalForPlaySync('庆余年第二季') === SITE + '/tv/102' && seo.canonicalForPlaySync(' 繁花 ', 'https://e.show') === 'https://e.show/tv/101', '季名 → 剧的落地页;给了 siteUrl 用它');
        ok(seo.canonicalForPlaySync('某新剧') === null && seo.canonicalForPlaySync('沉默的真相') === null && seo.canonicalForPlaySync('') === null, '没认出来 / gone / 空 → null');
        const f = seo.footerHtml(SITE);
        ok(f.includes('class="dg-seo-foot"') && f.includes('href="/today"') && f.includes('href="/category/tv"') && f.includes('href="/tv/101">繁花</a>'), 'footerHtml:列表页 + 今天更新的片子', f);
        ok(f.includes('雪中悍刀行&lt;&gt;&amp;&quot;') && !f.includes('雪中悍刀行<>'), 'footerHtml 转义片名');
        ok(!f.includes('/tv/401') && !f.includes('play='), 'footerHtml 只链落地页');
        ok(seo.footerHtml(SITE) === f, 'footerHtml 有缓存');
        const hm = seo.homeHtml(SITE);
        ok(hm.startsWith('<style>') && hm.includes('<section class="dg-seo-home"') && hm.includes('<h1>E视界 - 电视剧、电影、动漫、综艺在线观看</h1>'), 'homeHtml:真 H1', hm.slice(0, 300));
        ok(hm.includes('href="/tv/101">繁花</a><small>2023</small>') && hm.includes('href="/movie/201">流浪地球2</a>') && hm.includes('href="/tv/103">奔跑吧</a>') && hm.includes('href="/tv/90761">陈情令</a>'), 'homeHtml:各分类最近更新的片子(带年份)');
        ok(hm.includes('href="/today"') && ['tv', 'movie', 'anime', 'variety'].every((c) => hm.includes('href="/category/' + c + '"')) && hm.includes('雪中悍刀行&lt;&gt;&amp;&quot;'), 'homeHtml:今日更新 / 分类链接,片名转义');
        ok(!hm.includes('/tv/401') && !hm.includes('play=') && !/<script/.test(hm) && seo.homeHtml(SITE) === hm, 'homeHtml:只链落地页、不带脚本、有缓存');
    }

    console.log('⑥½ onUrls:集数变了 / 没变');
    {
        urlsNow();
        CI('繁花', 'tv', '更新至第13集', 13, 2023, NOW + 1000, 2, '2026-11-29');
        await seo.tick();
        const u = urlsNow();
        ok(u.includes(SITE + '/tv/101') && title('tv', 101).mt === NOW, '更新到第几集变了 → 落地页通知、mt 更新', u);
        await seo.tick();
        ok(!urlsNow().includes(SITE + '/tv/101'), '什么都没变 → 不再通知');
        const bigList = [];
        const sB = createSeo({ db: () => db, getSiteUrl: () => 'https://e.show', now: () => now, opts: Object.assign({}, OPTS, { urlsBatch: 2 }) });
        sB.onUrls((l) => bigList.push(l));
        sB.block({ type: 'tv', id: 102 });
        sB._flushUrls();
        ok(bigList.length === 3 && bigList[0].length === 2 && bigList[2].length === 1 && bigList.flat().every((x) => x.startsWith('https://e.show/tv/102')) && bigList.flat().includes('https://e.show/tv/102/season/2'),
            '每批最多 urlsBatch 个(落地页 + 季页 + 分集页)', bigList);
        sB.unblock({ type: 'tv', id: 102 });
        sB.stop();
        seo._clearCaches();
        urlsNow();
    }

    console.log('⑥½ onUrls:线路数变了不算「内容变了」;老指纹(里面算了线路数)换成新写法不算');
    {
        const at = (n) => db.prepare("UPDATE seo_title SET mt = 5, mh = COALESCE(?, mh) WHERE type = 'tv' AND id = 101").run(n);
        const bump = async (n, i) => { db.prepare("UPDATE cal_items SET n = ?, t = ? WHERE nk = ? AND day = '2026-11-29'").run(n, NOW + 2000 + i, tiNorm('繁花')); await seo.tick(); return urlsNow().includes(SITE + '/tv/101'); };
        at(null);
        ok(await bump(9, 1) === false && title('tv', 101).lines === 9 && title('tv', 101).mt === 5, '多接了几个资源站(2 → 9 条线路):不通知、lastmod 不动', title('tv', 101));
        // 线上老库里的指纹是这么算的(线路数夹在中间,而且可能不是现在的数)
        const v = JSON.parse(db.prepare("SELECT v FROM seo_tmdb WHERE k = 'tv:101'").get().v), t = title('tv', 101);
        const old = (lines, ep) => F.hash32(JSON.stringify([t.name, t.year, t.poster, t.cat, t.play, lines, [ep, false],
            [String(v.overview || '').length, String(v.overview || '').slice(0, 40), v.nSeasons, v.nEpisodes, v.status, v.last ? v.last.e : 0, (v.cast || []).slice(0, 3).map((c) => c.name), (v.alt || []).length]]));
        at(old(9, 13));
        ok(await bump(9, 2) === false && title('tv', 101).mh === t.mh && title('tv', 101).mt === 5, '老指纹、内容没变 → 悄悄换成新写法', title('tv', 101));
        at(old(3, 13));
        ok(await bump(10, 3) === false && title('tv', 101).mh === t.mh, '老指纹、只有线路数对不上 → 也悄悄换(不然一升级又是几万部「变了」)', title('tv', 101));
        at(old(9, 12));
        ok(await bump(9, 4) === true && title('tv', 101).mh === t.mh && title('tv', 101).mt === NOW, '老指纹、集数真的变了 → 照样通知', title('tv', 101));
    }

    console.log('⑥¾ 下架 block / unblock / blocked');
    {
        ok(seo.block({ type: 'x', id: 1 }).ok === false && seo.block({ type: 'tv', id: -3 }).ok === false, '类型 / id 不对 → ok:false');
        ok(JSON.stringify(seo.block({ type: 'tv', id: 101, reason: '版权方投诉' })) === '{"ok":true}', 'block → {ok:true}');
        const a = await get('/tv/101'), b = await get('/tv/101/1/1'), c = await get('/tv/101/season/1');
        ok(a.status === 410 && b.status === 410 && c.status === 410 && robotsOf(a.body) === 'noindex,follow' && a.body.includes('已下架'), '落地页 / 分集页 / 季页 → 410(noindex 小页)', [a.status, b.status, c.status]);
        const sm = (await get('/sitemaps/titles-1.xml')).body, se = (await get('/sitemaps/episodes-1.xml')).body;
        ok(!sm.includes(SITE + '/tv/101<') && !se.includes('/tv/101/'), '站点地图里没有了', sm.slice(0, 300));
        const ct = await get('/category/tv'), td = await get('/today');
        ok(!ct.body.includes('href="/tv/101"') && !td.body.includes('繁花'), '分类页 / 今日更新里没有了(连 /?play= 都不列)');
        ok(!seo.homeHtml(SITE).includes('/tv/101"') && !seo.footerHtml(SITE).includes('/tv/101"') && seo.canonicalForPlaySync('繁花') === null, '首页目录 / 页脚 / canonical 里没有了');
        ok(!(await get('/tv/102')).body.includes('href="/tv/101"'), '别的片子的相关推荐里也没有了');
        const u = urlsNow();
        ok(u.includes(SITE + '/tv/101') && u.includes(SITE + '/tv/101/1/1'), 'onUrls:下架的页面也通知(410 了)', u);
        const bl = seo.blocked();
        ok(bl.length === 1 && bl[0].type === 'tv' && bl[0].id === 101 && bl[0].name === '繁花' && bl[0].reason === '版权方投诉' && bl[0].at === NOW && seo.status().blocked === 1, 'blocked() / status().blocked', bl);
        await seo.tick();
        seo._clearCaches();
        ok((await get('/tv/101')).status === 410 && title('tv', 101).gone === 2, '后台重算 / 刷新详情也不会放出来');
        const s5 = createSeo({ db: () => db, now: () => now, opts: OPTS });
        ok(s5.blocked().length === 1 && s5.status().blocked === 1, '存在 seo_block 里(重启后还在)');
        s5.stop();
        // 片库里还没有的 id 先下架:现查不认、不花 TMDB
        TI('s3', '30', '琅琊榜', '国产剧', NOW - DAY);
        seo.block({ type: 'tv', id: 556, reason: 'test' });
        T.calls = [];
        const l = await get('/tv/556');
        ok(l.status === 410 && T.calls.length === 0 && cand('琅琊榜').st !== 'ok' && !title('tv', 556), '没进片库的先下架:410、不现查、不认', [l.status, T.calls, cand('琅琊榜')]);
        ok(JSON.stringify(seo.unblock({ type: 'tv', id: 101 })) === '{"ok":true}' && seo.unblock({ type: 'tv', id: 556 }).ok === true, 'unblock → {ok:true}');
        const back = await get('/tv/101');
        ok(back.status === 200 && seo.blocked().length === 0 && seo.status().blocked === 0 && title('tv', 101).gone === 0 && seo.canonicalForPlaySync('繁花') === SITE + '/tv/101', '恢复之后又能看了');
        ok(urlsNow().includes(SITE + '/tv/101'), 'onUrls:恢复也通知');
    }

    console.log('⑦ 过期先用着 / 出错重试');
    {
        now = NOW + 3 * DAY;   // 详情缓存(2 天)过期了
        seo._clearCaches();
        T.calls = [];
        const r = await get('/tv/101');
        ok(r.status === 200 && T.calls.length === 0, '详情过期:页面先用旧的,不现查', T.calls);
        await seo.tick();
        ok(T.calls.includes('/tv/101'), '下一轮后台刷新过期的详情', T.calls);
        CI('新剧甲', 'tv', '更新至第1集', 1, 2026, now - 1000, 1, '2026-12-01');
        SEARCH['新剧甲'] = [tv(801, '新剧甲', '2026-11-01')];
        T.fail = true;
        await seo.tick();
        T.fail = false;
        ok(cand('新剧甲').st === 'err', 'TMDB 出错 → err', cand('新剧甲'));
        await seo.tick();
        ok(cand('新剧甲').st === 'err', '6 小时内不重试');
        now += 7 * 3600e3;
        await seo.tick();
        ok(cand('新剧甲').st === 'ok' && cand('新剧甲').mid === 801, '过了 6 小时重试成功', cand('新剧甲'));
        ok(cand('陈情令').src === 'ondemand' && cand('陈情令').st === 'ok' && cand('陈情令').mid === 90761 && seo.status().ondemand === 2, '片名索引又扫了一遍:现查认出的记号 / 认片结果都还在', [cand('陈情令'), seo.status().ondemand]);
        const st = seo.status();
        ok(st.seasons >= 1 && st.blocked === 0 && typeof st.urlsPending === 'number' && st.episodes > 0, 'status() 带季页数 / 下架数 / 待通知数', st);
        now = NOW;
        seo._clearCaches();
    }

    console.log('⑧ 退化');
    {
        const s0 = createSeo({ db: () => null, tmdbGet: null, getSiteUrl: () => SITE, updateCalendar: null, titleIndex: null, now: () => now });
        await s0.tick();
        ok(s0.footerHtml(SITE) === '' && s0.homeHtml(SITE) === '' && s0.canonicalForPlaySync('繁花') === null, '没 sqlite 没 TMDB:footer / homeHtml 空、canonical null');
        ok(s0.block({ type: 'tv', id: 5 }).ok === true && s0.blocked().length === 1 && s0.status().blocked === 1, '没 sqlite:下架只记在内存里');
        const a0 = express(); s0.install(a0);
        const sv = await listen(a0);
        const g0 = async (p) => { const x = await fetch('http://127.0.0.1:' + sv.address().port + p); return { status: x.status, body: await x.text() }; };
        const l = await g0('/tv/101'), sm = await g0('/sitemap.xml'), td = await g0('/today'), ct = await g0('/category/tv'), hb = await g0('/sitemaps/hubs.xml'), b5 = await g0('/tv/5');
        ok(l.status === 404 && sm.status === 200 && wellFormed(sm.body) && !sm.body.includes('titles-') && wellFormed(hb.body), '落地页 404,站点地图只有 hubs', [l.status, sm.status]);
        ok(td.status === 200 && /noindex/.test(td.body) && ct.status === 200 && /noindex/.test(ct.body), '空列表页 200 + noindex');
        ok(b5.status === 410, '没 sqlite:下架的照样 410', b5.status);
        sv.close(); s0.stop();
        let thrown = false;
        const sT = createSeo({ db: () => { throw new ReferenceError('TDZ'); }, tmdbGet, getSiteUrl: () => SITE, now: () => now });
        try { await sT.tick(); sT.footerHtml(SITE); sT.homeHtml(SITE); sT.canonicalForPlaySync('繁花'); sT.blocked(); sT.status(); await new Promise((r) => setImmediate(r)); } catch (e) { thrown = true; }
        ok(!thrown, 'db() 抛错(server.js 启动早期 TDZ)当作没库');
        const s1 = createSeo({ db: () => null, tmdbGet, getSiteUrl: () => SITE, now: () => now });
        const a1 = express(); s1.install(a1);
        const sv1 = await listen(a1);
        const x1 = await fetch('http://127.0.0.1:' + sv1.address().port + '/tv/101');
        ok(x1.status === 200 && titleOf(await x1.text()).startsWith('繁花'), '没 sqlite 有 TMDB(Vercel):落地页照样出(内存缓存)');
        sv1.close(); s1.stop();
    }

    console.log('⑨ 入口页接线(lib/seo/hubs 经 createSeo):路由 / 站点地图分片 / 落地页链接 / 面包屑 / 相关推荐 / 首页页脚 / onUrls / 下架 / 退化');
    {
        now = NOW;
        // trimDetail 留演员的 TMDB 人物 id(没有的记 0)和热度 / 评分(主实例拉过的 tv:101)
        const v101 = JSON.parse(db.prepare("SELECT v FROM seo_tmdb WHERE k = 'tv:101'").get().v);
        ok(v101.cast[0].id === 81001 && v101.cast[1].id === 0 && v101.pop === 33.5 && v101.vote === 8.1 && v101.votes === 900, 'trimDetail:演员带人物 id、留热度 / 评分', [v101.cast, v101.pop, v101.vote, v101.votes]);
        ok(seo.hubs && typeof seo.hubs.linksForTitle === 'function' && seo.status().hubs && seo.status().hubs.enabled === true, 'createSeo 里建好了入口页模块(seo.hubs / status().hubs)', seo.status().hubs);

        // 单独一个库:15 部国产剧(12 部悬疑)+ 3 部韩剧(不够 12 部 → 韩剧入口 noindex、不链)
        const db9 = new Database(':memory:');
        const s9 = createSeo({ db: () => db9, tmdbGet: null, getSiteUrl: () => SITE, escapeHtml, now: () => now, opts: OPTS });
        s9.status();   // 建表
        const insT = db9.prepare("INSERT INTO seo_title (type, id, nk, name, year, cat, play, poster, t, gone, ns, lines, area, g, mh, mt) VALUES ('tv', ?, ?, ?, 2025, 'tv', ?, ?, ?, 0, ?, 2, ?, ?, 'x', ?)");
        const insD = db9.prepare('INSERT OR REPLACE INTO seo_tmdb (k, v, at) VALUES (?, ?, ?)');
        const G = { 18: '剧情', 9648: '悬疑', 35: '喜剧' };
        const T9 = (id, name, cc, gids, t, x) => {
            x = x || {};
            const seasons = x.seasons || [{ n: 1, count: 10, air: '2025-03-01' }];
            insT.run(id, tiNorm(name), name, x.play || name, '/p' + id + '.jpg', t, seasons.length, cc, gids.join(','), NOW);
            insD.run('tv:' + id, JSON.stringify({ type: 'tv', id, name, orig: name, overview: name + '讲的是一座老城里几户人家的故事。', date: '2025-03-01', poster: '/p' + id + '.jpg',
                genres: gids.map((g) => ({ id: g, name: G[g] })), runtime: 45, nSeasons: seasons.length, nEpisodes: 10 * seasons.length, seasons, countries: [cc], lang: cc === 'KR' ? 'ko' : 'zh',
                cast: x.cast || [], directors: [], recs: x.recs || [], status: 'Ended', last: x.last || null, next: null, alt: [], imdb: '', wikidata: '', pop: 10, vote: 7, votes: 100 }), NOW);
        };
        for (let i = 0; i < 15; i++) {
            const cast = i < 3 ? [{ id: 7001, name: '主演甲', role: '林夕' }] : [];
            if (i === 0) cast.push({ id: 7002, name: '配角乙', role: '' });
            const x = { cast };
            if (i === 0) x.recs = [{ type: 'tv', id: 3100 }, { type: 'tv', id: 9999 }];
            if (i === 1) Object.assign(x, { seasons: [{ n: 1, count: 10, air: '2024-03-01' }, { n: 2, count: 10, air: '2025-03-01' }], last: { s: 2, e: 10, air: '2025-05-01' }, play: '城南旧事1第二季' });
            T9(3000 + i, '城南旧事' + i, 'CN', i < 12 ? [18, 9648] : i < 14 ? [18] : [35], NOW - (i + 1) * 3600e3, x);
        }
        for (let i = 0; i < 3; i++) T9(3100 + i, '首尔故事' + i, 'KR', [18, 9648], NOW - 60e3 * (i + 1));
        db9.prepare("INSERT INTO seo_cand (nk, name, cat, year, t, n, src, play, st, mtype, mid, season) VALUES (?, ?, 'tv', 2025, ?, 2, 'cal', 1, 'ok', 'tv', 3001, 2)").run(tiNorm('城南旧事1第二季'), '城南旧事1第二季', NOW - 2 * 3600e3);
        insD.run('tv:3001:s2', JSON.stringify({ n: 2, name: '', overview: '', air: '2025-03-01', poster: '', eps: [{ e: 1, name: '', overview: '第二季开头，主角回到了阔别多年的老城区，一切都变了样。', air: '2025-03-01', runtime: 45 }] }), NOW);
        s9._clearCaches();
        const U9 = [];
        s9.onUrls((l) => U9.push(...l));
        const a9 = express(); s9.install(a9);
        const sv9 = await listen(a9);
        const g9 = async (p) => { const x = await fetch('http://127.0.0.1:' + sv9.address().port + p, { redirect: 'manual' }); return { status: x.status, headers: x.headers, body: await x.text() }; };
        const relOf = (h) => { const m = /<h2>和《[^》]*》类似的电视剧<\/h2><ul class="grid">([\s\S]*?)<\/ul>/.exec(h); return m ? [...m[1].matchAll(/href="\/tv\/(\d+)"/g)].map((x) => +x[1]) : []; };
        const crumbNames = (h) => (ldOf(h)[0]['@graph'].find((x) => x['@type'] === 'BreadcrumbList') || { itemListElement: [] }).itemListElement;
        try {
            // 入口页第一次整理完之前:入口页 503、落地页照常(不链入口)、站点地图没有入口分片
            const pre = await g9('/list/cn-tv'), preL = await g9('/tv/3000'), preI = await g9('/sitemap.xml');
            ok(pre.status === 503 && pre.headers.get('retry-after') === '120', '经 seo.install 注册了 /list:整理完之前 503 + Retry-After', pre.status);
            ok(preL.status === 200 && !preL.body.includes('href="/list/') && !preL.body.includes('href="/person/') && crumbNames(preL.body).length === 3, '整理完之前:落地页照常出、不链入口 / 演员页、面包屑三级');
            ok(preI.status === 200 && !preI.body.includes('lists-') && !preI.body.includes('persons-'), '整理完之前:站点地图索引里没有 lists / persons 分片');
            ok(await s9.hubs.rebuild() === true, '入口页整理一轮');
            s9._clearCaches();

            // 路由
            const lc = await g9('/list/cn-tv'), lkr = await g9('/list/kr-tv'), tp = await g9('/top'), gx = await g9('/genre/xuanyi-tv'), pp = await g9('/person/7001'), p2 = await g9('/person/7002'), bad = await g9('/list/zz-tv');
            ok(lc.status === 200 && canonOf(lc.body) === SITE + '/list/cn-tv' && robotsOf(lc.body).startsWith('index') && lc.body.includes('href="/tv/3000"') && !lc.body.includes('href="/tv/3100"'), '/list/cn-tv:200、canonical、只列国产剧', [lc.status, canonOf(lc.body)]);
            ok(lkr.status === 200 && robotsOf(lkr.body) === 'noindex,follow' && tp.status === 200 && gx.status === 200 && bad.status === 404, '韩剧不够 12 部 → noindex;/top、/genre 200;不认得的 404', [lkr.status, robotsOf(lkr.body), tp.status, gx.status, bad.status]);
            ok(pp.status === 200 && pp.body.includes('主演甲') && pp.body.includes('href="/tv/3000"') && p2.status === 404, '演员页:≥ 3 部 200,不够 404', [pp.status, p2.status]);

            // 站点地图:索引列出 lists / persons 分片,地址是 SITE_URL 主机的绝对地址
            now = NOW + 61e3;   // 整理完之前的站点地图只放 1 分钟
            const ix = await g9('/sitemap.xml');
            const locs = [...ix.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((x) => x[1]);
            ok(wellFormed(ix.body) && locs.includes(SITE + '/sitemaps/lists-1.xml') && locs.includes(SITE + '/sitemaps/persons-1.xml') && locs.includes(SITE + '/sitemaps/titles-1.xml'), '站点地图索引列出 lists-1 / persons-1(1 分钟内补上)', locs);
            const lx = await g9('/sitemaps/lists-1.xml'), px = await g9('/sitemaps/persons-1.xml');
            const lu = [...lx.body.matchAll(/<url><loc>([^<]+)<\/loc>/g)].map((x) => x[1]), pu = [...px.body.matchAll(/<url><loc>([^<]+)<\/loc>/g)].map((x) => x[1]);
            ok(lx.status === 200 && wellFormed(lx.body) && ['/list/cn-tv', '/list/2025-cn-tv', '/genre/juqing-tv', '/genre/xuanyi-tv', '/top', '/top/tv', '/top/cn-tv'].every((p) => lu.includes(SITE + p))
                && !lu.some((x) => /kr-tv|xiju-tv|\/person\//.test(x)) && lu.every((x) => x.startsWith(SITE + '/')), 'lists-1.xml:只有能被收录的入口(绝对地址)', lu);
            ok(lx.body.includes('<loc>' + SITE + '/list/cn-tv</loc><lastmod>2026-11-28T03:00:00+00:00</lastmod>'), 'lists-1.xml 的 lastmod = 列表里最近一次更新', lx.body.slice(0, 400));
            ok(px.status === 200 && wellFormed(px.body) && pu.length === 1 && pu[0] === SITE + '/person/7001', 'persons-1.xml:够格的演员页', pu);
            ok((await g9('/sitemaps/lists-2.xml')).status === 404 && (await g9('/sitemaps/persons-2.xml')).status === 404 && (await g9('/sitemaps/lists-0.xml')).status === 404, '没有的分片 404');
            now = NOW;

            // 片库比 coreMax 多:/sitemap.xml 只报精选(首页 / 分类 + 入口页 + 热播分最高的 coreMax 部),全部的在 /sitemap-all.xml
            {
                const locOf = (b) => [...b.matchAll(/<loc>([^<]+)<\/loc>/g)].map((x) => x[1].slice(SITE.length));
                const mk = async (o2) => {
                    const s = createSeo({ db: () => db9, tmdbGet: null, getSiteUrl: () => SITE, escapeHtml, now: () => now, opts: Object.assign({}, OPTS, o2) });
                    const a = express(); s.install(a); const sv = await listen(a);
                    return { s, get: async (p) => { const x = await fetch('http://127.0.0.1:' + sv.address().port + p); return { status: x.status, body: await x.text() }; }, close: () => { sv.close(); s.stop(); } };
                };
                const c = await mk({ coreMax: 4 });
                try {
                    // 刚重启、入口页还没整理好:先报最近更新的 4 部(3 部韩剧 + 1 部国产剧),也不能把全部报出去
                    const i0 = locOf((await c.get('/sitemap.xml')).body), c0 = locOf((await c.get('/sitemaps/core.xml')).body);
                    ok(i0.join() === '/sitemaps/hubs.xml,/sitemaps/core.xml' && c0.slice().sort().join() === '/tv/3000,/tv/3100,/tv/3101,/tv/3102', '精选:入口页没整理好时先报最近更新的', [i0, c0]);
                    db9.prepare('UPDATE seo_meta SET pop = 500 WHERE id IN (3007, 3011)').run();
                    ok(await c.s.hubs.rebuild() === true, '精选:入口页整理一轮');
                    now = NOW + 61e3;   // 没整理好时的那份只放 1 分钟
                    const ix2 = await c.get('/sitemap.xml'), i1 = locOf(ix2.body), core = await c.get('/sitemaps/core.xml'), c1 = locOf(core.body);
                    ok(ix2.status === 200 && wellFormed(ix2.body) && i1.join() === '/sitemaps/hubs.xml,/sitemaps/lists-1.xml,/sitemaps/core.xml', '精选:/sitemap.xml 只有 hubs / lists / core,没有 titles / seasons / episodes / persons', i1);
                    ok(core.status === 200 && wellFormed(core.body) && c1.length === 4 && c1.slice(0, 2).sort().join() === '/tv/3007,/tv/3011' && core.body.includes('<image:loc>'), '精选:core.xml = 热播分最高的 coreMax 部,高的在前、带海报', c1);
                    const al = await c.get('/sitemap-all.xml'), i2 = locOf(al.body), t1 = locOf((await c.get('/sitemaps/titles-1.xml')).body);
                    ok(al.status === 200 && wellFormed(al.body) && i2.includes('/sitemaps/titles-1.xml') && i2.includes('/sitemaps/persons-1.xml') && i2.includes('/sitemaps/lists-1.xml') && !i2.includes('/sitemaps/core.xml') && t1.length === 18, '全部的那份:/sitemap-all.xml 列出所有分片,titles-1.xml 还是全的', [i2, t1.length]);
                    c.s.block({ type: 'tv', id: 3007, reason: 'dmca' });
                    ok(!locOf((await c.get('/sitemaps/core.xml')).body).includes('/tv/3007') && !locOf((await c.get('/sitemaps/titles-1.xml')).body).includes('/tv/3007'), '下架的马上从精选和全部里都消失');
                    c.s.unblock({ type: 'tv', id: 3007 });
                } finally { c.close(); now = NOW; }
                const w = await mk({ coreMax: 18 });
                try {
                    const i3 = locOf((await w.get('/sitemap.xml')).body);
                    ok(i3.includes('/sitemaps/titles-1.xml') && !i3.includes('/sitemaps/core.xml') && (await w.get('/sitemaps/core.xml')).status === 404, '片库不比 coreMax 多:/sitemap.xml 照旧报全部,没有 core.xml', i3);
                } finally { w.close(); }
                db9.prepare('UPDATE seo_meta SET pop = 10 WHERE id IN (3007, 3011)').run();
            }

            // 落地页:信息行 / 演员表链到入口 / 演员页,面包屑多一级「国产剧」,JSON-LD 演员带 url
            const L0 = (await g9('/tv/3000')).body;
            ok(L0.includes('<p class="meta"><a href="/list/2025-cn-tv">2025</a> · <a href="/list/cn-tv">中国大陆</a> · <a href="/genre/juqing-tv">剧情</a> / <a href="/genre/xuanyi-tv">悬疑</a> · 共10集'),
                '信息行:年份 / 地区 / 类型链到入口页', (/<p class="meta">[\s\S]*?<\/p>/.exec(L0) || [])[0]);
            ok(L0.includes('<p class="ppl">主演：<a href="/person/7001">主演甲</a><small style="color:#8c8c8c">（饰 林夕）</small>、配角乙</p>'), '演员表:够格的演员链到演员页,不够格的只写字', (/<p class="ppl">[\s\S]*?<\/p>/.exec(L0) || [])[0]);
            const g0 = ldOf(L0)[0]['@graph'][0];
            ok(g0.actor[0].url === SITE + '/person/7001' && g0.actor[1].url === undefined, 'JSON-LD 演员:有演员页的带 url', g0.actor);
            const cr = crumbNames(L0);
            ok(cr.map((x) => x.name).join('›') === '首页›电视剧›国产剧›城南旧事0' && cr[2].item === SITE + '/list/cn-tv' && L0.includes('<a href="/list/cn-tv">国产剧</a> › <span>城南旧事0</span>'), '面包屑 首页 › 电视剧 › 国产剧 › 片名', cr);
            const K0 = (await g9('/tv/3100')).body;
            ok(!K0.includes('href="/list/kr-tv"') && !K0.includes('href="/list/2025-kr-tv"') && K0.includes('韩国') && crumbNames(K0).length === 3 && K0.includes('<a href="/genre/xuanyi-tv">悬疑</a>'), '不够格的入口(韩剧)不链、面包屑不加那一级;类型入口照链', crumbNames(K0));
            const S2 = await g9('/tv/3001/season/2'), E1 = await g9('/tv/3001/2/1');
            ok(S2.status === 200 && crumbNames(S2.body).map((x) => x.name).join('›') === '首页›电视剧›国产剧›城南旧事1›第二季', '季页面包屑带地区入口', [S2.status, crumbNames(S2.body)]);
            ok(E1.status === 200 && crumbNames(E1.body).map((x) => x.name).join('›') === '首页›电视剧›国产剧›城南旧事1›第二季›第1集', '分集页面包屑带地区入口', [E1.status, E1.status === 200 && crumbNames(E1.body)]);

            // 相关推荐:同分类同产地类型重合的先(哪怕韩剧更新得更近)→ TMDB 推荐(韩剧)→ 剩下的同产地;不重复、不链自己、片库没有的不要
            const rel = relOf(L0);
            ok(rel.length === 14 && new Set(rel).size === rel.length && rel.slice(0, 12).every((x) => x > 3000 && x <= 3013) && rel[12] === 3100
                && !rel.includes(3000) && !rel.includes(3014) && !rel.includes(3101) && !rel.includes(9999), '相关推荐:先同产地同类型,再 TMDB 推荐,不重复', rel);
            ok(rel.slice(0, 11).every((x) => x <= 3011), '类型重合多的(剧情 + 悬疑)排在只重合一个的前面', rel);

            // 首页目录 / 页脚:热播榜 + 能被收录的地区入口
            const hm = s9.homeHtml(SITE), ft = s9.footerHtml(SITE);
            ok(hm.includes('<p class="nav"><a href="/top">热播榜</a><a href="/list/cn-tv">国产剧</a></p>') && !hm.includes('/list/kr-tv'), '首页目录:热播榜 + 国产剧(韩剧不够格不链)', hm.slice(0, 900));
            ok(ft.includes('<a href="/category/tv">最新电视剧</a><a href="/top">热播榜</a><a href="/list/cn-tv">国产剧</a></p>') && !ft.includes('/list/kr-tv'), '页脚:热播榜 + 国产剧', ft);
            const st9 = s9.status().hubs;
            ok(st9 && st9.ready === true && st9.hubsIndexable >= 7 && st9.persons === 1 && st9.castIds === true, 'status().hubs', st9);

            // 下架:入口页 / 演员页马上不列(不等入口页重算)
            s9._flushUrls(); U9.length = 0;
            s9.block({ type: 'tv', id: 3002, reason: 'test' });
            const lb = await g9('/list/cn-tv'), pb = await g9('/person/7001'), rb = relOf((await g9('/tv/3000')).body);
            ok(!lb.body.includes('href="/tv/3002"') && lb.body.includes('href="/tv/3001"') && pb.status === 404 && !rb.includes(3002) && rb.length >= 12, '下架:入口页 / 相关推荐马上没有它,演员作品不够 3 部 → 演员页 404', [pb.status, rb]);
            s9.unblock({ type: 'tv', id: 3002 });
            ok((await g9('/list/cn-tv')).body.includes('href="/tv/3002"') && (await g9('/person/7001')).status === 200, '恢复:又列出来了');

            // onUrls:第一次看到的入口只记下来(每天另外交一次,hubPaths);后来新变成能被收录的入口才通知;演员页从 seo_person_new 里一轮拿几个
            ok(s9.hubPaths(1e15).includes('/list/cn-tv') && s9.hubPaths(1e15).includes('/top') && !s9.hubPaths(1e15).some((p) => /person|kr-tv/.test(p)) && s9.hubPaths(1).length === 0, 'hubPaths:最近有更新的入口页(不含演员页 / 不够格的)', s9.hubPaths(1e15));
            await s9.tick();
            s9._flushUrls();
            ok(!U9.some((x) => /\/(?:list|genre|top)\b/.test(x)) && U9.includes(SITE + '/person/7001') && !U9.includes(SITE + '/person/7002') && U9.includes(SITE + '/tv/3000') && U9.length === new Set(U9).size,
                '第一次看到的入口页不通知;没通知过的演员页通知;精选那批补交一次', U9);
            U9.length = 0;
            await s9.tick();
            s9._flushUrls();
            ok(!U9.length && db9.prepare('SELECT count(*) AS n FROM seo_person_new').get().n === 0, '第二轮:精选 / 演员页都不重复交', U9);
            for (let i = 3; i < 15; i++) T9(3100 + i, '首尔故事' + i, 'KR', [18], NOW - 60e3 * (i + 1), { cast: i < 6 ? [{ id: 7003, name: '韩演员', role: '' }] : [] });
            ok(await s9.hubs.rebuild() === true, '片库多了 12 部韩剧,入口页重算');
            await s9.tick();
            s9._flushUrls();
            ok(['/list/kr-tv', '/list/2025-kr-tv', '/top/kr-tv', '/person/7003'].every((p) => U9.includes(SITE + p)) && !U9.includes(SITE + '/list/cn-tv') && !U9.includes(SITE + '/top') && !U9.includes(SITE + '/person/7001'),
                '新变成能被收录的入口 / 演员页 → onUrls(绝对地址);早就有的不再发', U9);
            U9.length = 0;
            await s9.tick();
            s9._flushUrls();
            ok(!U9.length, '入口页没重算:不再发', U9);

            // 入口页方法抛错:落地页照常(只是不链)
            const keep = s9.hubs.linksForTitle;
            s9.hubs.linksForTitle = () => { throw new Error('boom'); };
            s9._clearCaches();
            const LE = await g9('/tv/3000');
            s9.hubs.linksForTitle = keep;
            ok(LE.status === 200 && !LE.body.includes('href="/list/cn-tv"') && crumbNames(LE.body).length === 3, 'linksForTitle 抛错:落地页 200、不链入口');
        } finally { sv9.close(); s9.stop(); }

        // 入口页模块建不起来:hubs = null,别的照常
        const logX = [];
        const sX = createSeo({ db: () => db9, tmdbGet: null, getSiteUrl: () => SITE, escapeHtml, log: (...a) => logX.push(a.join(' ')), now: () => now, opts: OPTS, hubsOpts: { get brand() { throw new Error('boom'); } } });
        const aX = express(); sX.install(aX);
        const svX = await listen(aX);
        try {
            const gX = async (p) => { const x = await fetch('http://127.0.0.1:' + svX.address().port + p); return { status: x.status, body: await x.text() }; };
            const lX = await gX('/tv/3000'), iX = await gX('/sitemap.xml'), hX = await gX('/list/cn-tv');
            ok(sX.hubs === null && sX.status().hubs === null && logX.some((x) => /入口页模块加载失败/.test(x)), '入口页模块建不起来:seo.hubs = null、status().hubs = null、日志里写明', logX);
            ok(lX.status === 200 && !lX.body.includes('href="/list/') && iX.status === 200 && !iX.body.includes('lists-') && hX.status === 404 && sX.homeHtml(SITE).includes('dg-seo-home') && !sX.homeHtml(SITE).includes('/top'),
                '…落地页 / 站点地图 / 首页目录照常,只是没有入口页', [lX.status, iX.status, hX.status]);
        } finally { svX.close(); sX.stop(); }
        now = NOW;
    }
} finally {
    server.close();
    seo.stop();
}

console.log(`\n${fail ? '❌' : '✅'} seo-test: ${pass} 通过, ${fail} 失败`);
if (logs.length) console.log('  [SEO 日志] ' + logs.slice(0, 5).join(' | '));
process.exit(fail ? 1 : 0);
