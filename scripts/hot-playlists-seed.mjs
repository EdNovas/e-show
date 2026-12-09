#!/usr/bin/env node
// 🔥 重新生成热门片单的内置种子(lib/hot-playlists/seeds.json):从豆瓣的公开榜单 / 豆列按编号拿,按主题筛好存进代码。
//   线上不跑这个(线上平时不去抓豆瓣);想换种子时在本机跑一次、看一眼 diff 再提交:
//     node scripts/hot-playlists-seed.mjs            → 写 seeds.json
//     node scripts/hot-playlists-seed.mjs --dry      → 只打印每个片单几部、前几部
//   一共 50 来次请求,每次隔 3 秒;豆瓣拒绝(403 / 418 / 429)就停,不重试。
//   种子的 key 不要改(服务器按 key 记哪些种子加过,站长删掉的不会再自动加回来);改了 seeds 的 v 才会把新 key 加进去。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const axiosMod = dep('axios');
const axios = axiosMod.default || axiosMod;
const { fetchList, HEADERS } = require(path.join(ROOT, 'lib/hot-playlists/douban.js'));
const DRY = process.argv.includes('--dry');
const GAP = 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpGet = (url, o) => axios.get(url, { headers: o.headers, timeout: o.timeout, maxRedirects: 0, validateStatus: () => true });

const listCache = new Map();
async function douban(kind, id, max) {
    const k = kind + ':' + id;
    if (listCache.has(k)) return listCache.get(k);
    await sleep(GAP);
    const d = await fetchList({ kind, id }, { httpGet, gapMs: GAP, max: max || 300 });
    listCache.set(k, d);
    return d;
}
// 「豆瓣高分电影榜」(上)9.7–8.6 + (中):带原始年份、地区、类型(分类排行榜接口的年份是国内重映年份,不能用)
async function movies(re) {
    const all = (await douban('doulist', '240962', 700)).items.concat((await douban('doulist', '243559', 600)).items);
    return all.filter((x) => x.ty === 'movie' && re.test(x.gen || '')).sort(byScore);
}
const byScore = (a, b) => (b.s || 0) - (a.s || 0);
const notGen = (re) => (x) => !re.test(x.gen || '');
const hasGen = (re) => (x) => re.test(x.gen || '');

// key 别改(见文件头)
const SEEDS = [
    { key: 'top250', name: '豆瓣 Top250 · 前 50 部', desc: '豆瓣评分最高的 50 部电影,影史经典一次补全', tags: ['classic'],
        get: async () => (await douban('collection', 'movie_top250', 50)).items },
    { key: 'suspense', name: '高分悬疑片', desc: '豆瓣悬疑类高分电影,烧脑、反转一部接一部', tags: ['suspense', 'classic'], max: 40, get: () => movies(/悬疑/) },
    { key: 'crime', name: '高分犯罪片', desc: '警匪、黑帮、犯罪题材的高分电影', tags: ['crime'], max: 40, get: () => movies(/犯罪/) },
    { key: 'scifi', name: '高分科幻片', desc: '豆瓣高分科幻电影,太空、时间、人工智能', tags: ['scifi'], max: 40, get: () => movies(/科幻/) },
    { key: 'anime-movie', name: '高分动画电影', desc: '宫崎骏、皮克斯、今敏……豆瓣高分动画电影', tags: ['anime'], max: 40, get: async () => (await douban('doulist', '223781', 400)).items.filter((x) => x.ty === 'movie').sort(byScore) },
    { key: 'comedy', name: '高分喜剧片', desc: '笑完还能回味的高分喜剧电影', tags: ['comedy'], max: 40, get: () => movies(/喜剧/) },
    { key: 'romance', name: '高分爱情片', desc: '豆瓣高分爱情电影', tags: ['romance'], max: 40, get: () => movies(/爱情/) },
    { key: 'action', name: '高分动作片', desc: '打得好看、也拍得好看的高分动作电影', tags: ['action'], max: 40, get: () => movies(/动作/) },
    { key: 'doc', name: '高分纪录片', desc: '自然、人文、历史,豆瓣高分纪录片', tags: ['doc'], max: 40, get: async () => (await douban('doulist', '947900', 400)).items.filter((x) => (x.s || 0) >= 8.5).sort(byScore) },
    { key: 'horror', name: '高分恐怖惊悚片', desc: '胆小慎入:豆瓣高分恐怖、惊悚电影', tags: ['horror'], max: 40, get: () => movies(/恐怖|惊悚/) },
    { key: 'hk-classic', name: '经典港片', desc: '2010 年以前的高分香港电影:警匪、武侠、喜剧、文艺', tags: ['hk', 'classic'], max: 40,
        get: async () => (await movies(/./)).filter((x) => /香港/.test(x.reg) && +x.y > 0 && +x.y <= 2010) },
    { key: 'jp-healing', name: '温暖治愈日剧', desc: '没有凶案、没有反转,看完心里暖暖的高分日剧', tags: ['jp', 'healing'], max: 40,
        get: async () => (await douban('doulist', '3151243')).items.filter((x) => x.ty === 'tv' && (x.s || 0) >= 8.3).filter(hasGen(/家庭|喜剧|爱情/)).filter(notGen(/悬疑|犯罪|惊悚|恐怖|动作|战争/)).sort(byScore) },
    { key: 'jp-mystery', name: '烧脑日剧', desc: '推理、悬疑、犯罪题材的高分日剧', tags: ['jp', 'suspense'], max: 40,
        get: async () => (await douban('doulist', '3151243')).items.filter((x) => x.ty === 'tv' && (x.s || 0) >= 8.2).filter(hasGen(/悬疑|犯罪|惊悚/)).sort(byScore) },
    { key: 'kr-drama', name: '高分韩剧', desc: '豆瓣 8 分以上、上千人评过的韩剧', tags: ['kr'], max: 40,
        get: async () => (await douban('doulist', '2942804')).items.filter((x) => x.ty === 'tv').sort(byScore) },
    { key: 'cn-drama', name: '高分国产剧', desc: '豆瓣过万人评分、8.5 分以上的大陆电视剧', tags: ['cn', 'classic'], max: 40,
        get: async () => (await douban('doulist', '585287')).items.filter((x) => x.ty === 'tv') },
    { key: 'us-drama', name: '高分英美剧', desc: '豆瓣 8.5 分以上的英美剧,很多是一季就完结的限定剧', tags: ['west'], max: 40,
        get: async () => (await douban('doulist', '466170')).items.concat((await douban('doulist', '43998925')).items).filter((x) => x.ty === 'tv' && (x.s || 0) >= 8.5).sort(byScore) },
    { key: 'hidden-gems', name: '冷门高分佳作', desc: '9 分以上、评分人数不到一万的冷门好片', tags: ['hidden'], max: 60,
        get: async () => (await douban('doulist', '138161606')).items },
];

const out = { v: 1, built: new Date().toISOString().slice(0, 10), lists: [] };
for (const s of SEEDS) {
    let items;
    try { items = await s.get(); } catch (e) { console.log('✗ ' + s.key + ':', e.message); if (/拒绝|refused|4\d\d/.test(e.message)) process.exit(1); continue; }
    const seen = new Set(), list = [];
    for (const x of items) {
        const k = x.db || x.t + '|' + x.y;
        if (seen.has(k)) continue;
        seen.add(k);
        const it = { t: x.t };
        if (x.y) it.y = x.y;
        it.ty = x.ty;
        if (x.db) it.db = x.db;
        if (x.s) it.s = x.s;
        list.push(it);
        if (list.length >= (s.max || 50)) break;
    }
    console.log(`${list.length >= 12 ? '✓' : '!'} ${s.key} ${s.name}: ${list.length} 部  ${list.slice(0, 6).map((x) => x.t + (x.y ? '(' + x.y + ')' : '')).join(' / ')}`);
    out.lists.push({ key: s.key, name: s.name, desc: s.desc, tags: s.tags, items: list });
}
if (!DRY) {
    const f = path.join(ROOT, 'lib/hot-playlists/seeds.json');
    fs.writeFileSync(f, JSON.stringify(out, null, 0).replace(/\},\{"key"/g, '},\n{"key"').replace('"lists":[{', '"lists":[\n{') + '\n');
    console.log('写好了', path.relative(ROOT, f), '·', out.lists.length, '个片单');
}
