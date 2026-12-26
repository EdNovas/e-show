// 🚫 按版权方要求下架的片子(lib/takedown):改名单 / 改搜索、详情、首页路由必跑。不联网:假资源站 + 真的 server.js / api/index.js
//   node scripts/takedown-test.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const T = require('../lib/takedown');
let pass = 0, fail = 0;
const ok = (c, m, x) => { if (c) pass++; else { fail++; console.log('  ✗', m, x === undefined ? '' : JSON.stringify(x)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('① 认片名');
for (const [n, y] of [['墨'], ['墨2026'], ['墨 2026'], ['墨（2026）'], ['墨 Ink'], ['墨/Ink'], ['Ink 墨'], ['墨2026 4K'], ['墨[英语中字]'], ['墨HD中字'], ['墨', '2026'], ['墨', 2025], ['墨2026', '0'], ['Ink', '2026'], ['Tabloid', 2026], ['Ink 2026'], [' 墨\u200b ']])
    ok(T.hit(n, y), '要挡:' + n + ' ' + (y || ''));
for (const [n, y] of [['墨攻'], ['墨雨云间'], ['墨菲定律'], ['墨子'], ['墨水心'], ['水墨'], ['近墨者黑'], ['墨2'], ['墨 第二季'], ['墨', '1999'], ['墨1999'], ['Ink'], ['Ink', '2009'], ['Ink Master', '2026'], ['Tabloid', '2010'], ['2026'], ['高清'], [''], [null], [undefined]])
    ok(!T.hit(n, y), '不能误伤:' + n + ' ' + (y || ''));
ok(T.play('墨') && T.play(['墨', 'x']) && !T.play('墨攻') && !T.play({ a: '墨' }) && !T.play(undefined), '?play= 的各种写法');
const same = [{ vod_name: '墨攻' }]; ok(T.items(same) === same && T.items(undefined) === undefined, '没有要去掉的:原样返回');
for (const bad of [[{}], [{ names: ['x'] }], [{ names: [], years: [2026] }], [{ names: ['x'], years: ['2026'] }], [{ names: ['x'], years: [2026], tmdb: '123' }]]) {
    let e = ''; try { T.createTakedown(bad); } catch (x) { e = x.message; }
    ok(/第 1 条/.test(e), '名单写坏了要报错', bad);
}
{   // 名单里的每一部,自己的片名都得挡得住;带 tmdb 的都要交给 SEO,交过的不重复交
    for (const e of require('../lib/takedown/list.json')) for (const n of e.names) ok(T.hit(n) === e, '名单自查 ' + n);
    const calls = []; let has = [];
    const seo = { block: (x) => calls.push(x), blocked: () => has };
    ok(T.syncSeo(seo) === calls.length && calls.some((x) => x.type === 'movie' && x.id === 1532610), '交给 SEO 下架表', calls);
    has = calls.map((x) => ({ type: x.type, id: x.id })); ok(T.syncSeo(seo) === 0 && T.syncSeo(null) === 0, '交过的不重复');
}

// ---------- 假资源站 ----------
const VOD = [[1, '墨2026', '2026'], [2, '墨 Ink', ''], [3, '墨攻', '2006'], [4, '墨雨云间', '2024'], [5, '墨', '1999'], [6, 'Ink', '2009'], [7, 'Ink', '2026'], [8, '墨', '']]
    .map(([id, name, year]) => ({ vod_id: id, vod_name: name, vod_year: year, type_name: '剧情片', vod_remarks: 'HD', vod_pic: '', vod_play_from: 'm3u8', vod_play_url: `正片$http://127.0.0.1/${id}.m3u8` }));
const GOOD = '3,4,5', site = { sites: [] };
const src = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'), wd = u.searchParams.get('wd'), ids = u.searchParams.get('ids');
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/db.json') return res.end(JSON.stringify(site));
    const list = ids ? VOD.filter((v) => ids.split(',').includes(String(v.vod_id))) : wd ? VOD.filter((v) => v.vod_name.toLowerCase().includes(wd.toLowerCase())) : [];
    res.end(JSON.stringify({ code: 1, page: 1, pagecount: 1, total: list.length, class: ['动作片', '喜剧片', '爱情片', '科幻片', '剧情片', '国产剧'].map((type_name, i) => ({ type_id: i + 1, type_name })), list }));
});
await new Promise((r) => src.listen(0, '127.0.0.1', r));
const SRC = `http://127.0.0.1:${src.address().port}`;
site.sites = [{ key: 's1', name: '测试站', api: SRC + '/api.php/provide/vod', active: true }];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-takedown-'));
for (const f of ['server.js', 'db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
for (const d of ['lib', 'api', 'public/tv']) fs.cpSync(path.join(ROOT, d), path.join(tmp, d), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'public/index.html'));
fs.writeFileSync(path.join(tmp, 'db.json'), JSON.stringify(site));
fs.writeFileSync(path.join(tmp, 'vercel.cjs'), "require('./api/index.js').listen(Number(process.env.PORT), '127.0.0.1');");
const up = (d) => { for (; ; d = path.dirname(d)) { if (fs.existsSync(path.join(d, 'node_modules/express'))) return path.join(d, 'node_modules'); if (d === path.dirname(d)) return ''; } };
async function start(entry, env) {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const srv = spawn(process.execPath, [entry], {
        cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, {
            NODE_PATH: up(ROOT), PORT: String(port), CACHE_TYPE: 'memory', ACCESS_PASSWORD: '', OPEN_ACCESS: '', ADMIN_TOKEN: '', LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1',
            TITLE_INDEX_DISABLE: '1', CALENDAR_DISABLE: '1', SHORTS_DISABLE: '1', FAV_CHECK_DISABLE: '1', INDEXNOW_DISABLE: '1', CORS_PROXY_URL: '', REMOTE_DB_URL: '', TMDB_API_KEY: '',
            DANMU_API_URL: '', SITE_URL: '', CF_AI_ACCOUNT_ID: '', CF_AI_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', VAPID_SUBJECT: '',
        }, env),
    });
    let log = ''; srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 200; i++) { await sleep(100); try { if ((await fetch(base + '/api/debug')).ok) return { srv, base, log: () => log }; } catch (e) { /* 还没起来 */ } }
    srv.kill(); throw new Error('server did not start:\n' + log.slice(-1500));
}
const stop = async (X) => { const p = new Promise((r) => X.srv.once('exit', r)); X.srv.kill(); await p; };
const get = async (X, p, o) => { const r = await fetch(X.base + p, { redirect: 'manual', ...o }); const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (e) { /* 不是 JSON */ } return { status: r.status, text, j, h: r.headers }; };
const post = (X, p, b) => get(X, p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const ids = (l) => (l || []).map((x) => x.vod_id).sort().join();
const sse = (t) => t.split('\n\n').filter((x) => x.startsWith('data: [')).flatMap((x) => JSON.parse(x.slice(6)));
const WD = encodeURIComponent('墨');

async function common(X, tag) {
    let r = await get(X, '/api/search?wd=' + WD); ok(r.status === 200 && ids(r.j.list) === GOOD, tag + ' 搜索(JSON)', r.j);
    r = await get(X, '/api/search?stream=true&wd=' + WD); ok(ids(sse(r.text)) === GOOD && /event: done/.test(r.text), tag + ' 搜索(流式)', r.text.slice(0, 400));
    r = await get(X, `/api/search?site_key=s1&wd=${WD}`); ok(ids(r.j && r.j.list) === GOOD, tag + ' 搜索(指定一个站)', r.j);
    r = await get(X, '/api/search?stream=true&wd=Ink'); ok(ids(sse(r.text)) === '6', tag + ' 搜 Ink:只剩 2009 年那部', r.text.slice(0, 400));
    for (const id of [1, 2, 7, 8]) { r = await get(X, `/api/detail?site_key=s1&id=${id}`); ok(r.status === 410 && r.j.gone === true && !r.j.list.length && !/m3u8/.test(r.text), tag + ' 详情 410:' + id, r.text.slice(0, 200)); }
    for (const id of [3, 5, 6]) { r = await get(X, `/api/detail?site_key=s1&id=${id}`); ok(r.status === 200 && r.j.list[0].vod_id === id && /m3u8/.test(r.text), tag + ' 详情照常:' + id, r.text.slice(0, 200)); }
}
try {
    for (const cache of ['memory', 'sqlite']) {
        console.log(`② server.js(${cache})`);
        const X = await start('server.js', { CACHE_TYPE: cache });
        try {
            await common(X, cache);
            let r = await get(X, '/api/detail?site_key=s1&id=1'); ok(r.status === 410, '第二次(读缓存)也是 410', r.status);
            r = await get(X, '/api/detail?site_key=s1&id=1&nocache=1'); ok(r.status === 410, '刷新选集也是 410', r.status);
            r = await post(X, '/api/search', { keyword: '墨', siteKey: 's1' }); ok(ids(r.j && r.j.list) === GOOD, 'POST 搜索', r.j);
            r = await post(X, '/api/detail', { id: 1, siteKey: 's1' }); ok(r.status === 410, 'POST 详情 410', r.status);
            r = await post(X, '/api/detail', { id: 3, siteKey: 's1' }); ok(r.status === 200 && r.j.vod_id === 3, 'POST 详情照常', r.text.slice(0, 200));
            for (const p of [`/?play=${WD}`, `/?play=${WD}&ep=HD&w=abc&s=abcdefgh`, `/?play=${WD}2026`, `/index.html?play=${WD}`, `/?play=${WD}&_spa=1`, `/tv/?play=${WD}`, `/tv?play=${WD}`]) {
                r = await get(X, p);
                ok(r.status === 410 && /这部片子已下架/.test(r.text) && r.text.length < 3000 && r.h.get('cache-control') === 'no-store' && /noindex/.test(r.text), '播放页 410:' + decodeURIComponent(p), [r.status, r.text.length]);
            }
            for (const ua of ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Mozilla/5.0 (iPhone) MicroMessenger/8.0', 'TelegramBot (like TwitterBot)', 'Mozilla/5.0 (Linux; Android 5.1) Chrome/52.0 Safari/537.36']) {
                r = await get(X, `/?play=${WD}`, { headers: { 'user-agent': ua } }); ok(r.status === 410, '谁来都是 410:' + ua.slice(0, 40), r.status);
            }
            for (const p of ['/', `/?play=${WD}${encodeURIComponent('攻')}`, '/?play=Ink', '/tv/']) { r = await get(X, p); ok(r.status === 200 && r.text.length > 3000 && !/这部片子已下架<\/h1>/.test(r.text), '别的页面照常:' + decodeURIComponent(p), [r.status, r.text.length]); }
            r = await get(X, '/movie/1532610'); ok(r.status === 410, '落地页 /movie/1532610 → 410', r.status);
            r = await get(X, '/movie/1532611'); ok(r.status !== 410, '别的落地页不受影响', r.status);
            ok(!/UnhandledPromise|TypeError|ReferenceError/.test(X.log()), '日志里没有报错', X.log().slice(-600));
        } finally { await stop(X); }
    }
    console.log('③ api/index.js(Vercel 那份)');
    const V = await start('vercel.cjs', { VERCEL: '1', REMOTE_DB_URL: SRC + '/db.json' });
    try { await common(V, 'vercel'); } finally { await stop(V); }
} catch (e) { fail++; console.log('  ✗ 没跑完:', e.message); }
src.close();
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(fail ? `✗ ${fail} 项不对(${pass} 项对)` : `✓ ${pass} 项全对`);
process.exit(fail ? 1 : 0);
