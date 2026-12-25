// 🐢 搜索别被慢站拖住(lib/search-patience)。改 lib/search-patience、两后端的 /api/search、网页 / 电视版的搜索收尾后必跑:
//   node scripts/search-patience-test.mjs     (时间用假时钟,一秒内跑完)
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), require = createRequire(import.meta.url);
const P = require(path.join(ROOT, 'lib/search-patience')), R = require(path.join(ROOT, 'lib/search-relevance')), A = require(path.join(ROOT, 'lib/adult-filter'));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  ✗', m); } };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

// 假时钟:时间一到就按先后跑定时器
function clock() {
    let t = 1e6, id = 0; const q = new Map();
    return {
        now: () => t, setTimeout: (f, ms) => { q.set(++id, [t + ms, f]); return id; }, clearTimeout: (i) => { q.delete(i); }, left: () => q.size,
        async to(ms) { const end = 1e6 + ms; for (;;) { const n = [...q].filter((x) => x[1][0] <= end).sort((a, b) => a[1][0] - b[1][0])[0]; if (!n) break; q.delete(n[0]); t = Math.max(t, n[1][0]); n[1][1](); await flush(); } t = Math.max(t, end); await flush(); }
    };
}
// 一次搜索。spec:{ 站: [几毫秒回来, 成功没有] };返回 most 是第几毫秒到的、最后全部回来是第几毫秒
async function search(book, C, spec, opt, base = 0) {
    const sites = Object.keys(spec).map((k) => ({ key: k, name: k })), got = [], r = { most: null, all: null, got };
    let sent = false;
    const t0 = C.now(), w = book.watch(sites, { ...opt, ready: opt && opt.part ? () => sent : undefined });
    w.most.then(() => { r.most = C.now() - t0; });
    Promise.all(sites.map((s) => w.ask(s, async (tell) => {
        const [ms, good, n = 1] = spec[s.key];
        if (ms) await new Promise((x) => C.setTimeout(x, ms));
        tell(good); if (!good) return;
        if (n) sent = true;
        got.push(s.key);
    }))).then(() => { r.all = C.now() - t0; });
    await flush();
    r.run = (ms) => C.to(base + ms);
    return r;
}
const many = (n, ms = 1000) => Object.fromEntries(Array.from({ length: n }, (_, i) => ['s' + i, [ms + i * 20, true]]));

// ---------- ① 什么时候算「差不多了」 ----------
{
    const C = clock(), B = P.createBook(C);
    const r = await search(B, C, many(40), P.STREAM); await r.run(60000);
    ok(r.most === 1780 && r.all === 1780, `都正常:最后一个站一回来就好(${r.most})`);
    ok(C.left() === 0, '定时器都收干净了');
}
{
    const C = clock(), B = P.createBook(C);
    const r = await search(B, C, { ...many(39), kz_fy4k: [9500, true] }, P.STREAM); await r.run(60000);
    // 40 个站,回来 30 个(第 30 个在 1580)后再等 3 秒
    ok(r.most === 4580, `一个站要 9.5 秒:大部分回来 3 秒后就不再等(${r.most})`);
    ok(r.all === 9500 && r.got.includes('kz_fy4k'), '它晚到的结果没丢');
}
{
    const C = clock(), B = P.createBook(C);
    const none = Object.fromEntries(Object.entries(many(39)).map(([k, v]) => [k, [v[0], true, 0]]));
    const r = await search(B, C, { ...none, kz_fy4k: [9500, true] }, P.STREAM); await r.run(60000);
    ok(r.most === 9500, `一条都没搜到:多等一会儿,等到慢的那个站搜到为止(${r.most})`);
    const C2 = clock(), r2 = await search(P.createBook(C2), C2, { ...none, kz_fy4k: [30000, false] }, P.STREAM); await r2.run(60000);
    ok(r2.most === 12000, `一直没有:最多 12 秒就说没找到(${r2.most})`);
}
{
    const C = clock(), r = await search(P.createBook(C), C, { a: [300, true], b: [500, true], c: [8000, true] }, P.STREAM); await r.run(60000);
    ok(r.most === 8000, `一共就三个站:等齐(${r.most})`);
    const C2 = clock(), slow = Object.fromEntries(Object.entries(many(40, 9000))); const r2 = await search(P.createBook(C2), C2, slow, P.STREAM); await r2.run(60000);
    ok(r2.most === 9780, `自建的网络慢、每个站都要 9 秒:照样等齐(${r2.most})`);
    const C3 = clock(), r3 = await search(P.createBook(C3), C3, {}, P.STREAM); ok(r3.most === 0, '一个站都没有:马上结束');
}
{
    const C = clock(), r = await search(P.createBook(C), C, { ...many(39), x: [9500, true], y: [28000, false] }, P.JSON_ALL); await r.run(60000);
    ok(r.most === 15000 && r.got.includes('x'), `刷新线路(一次给全的):9.5 秒的等到,28 秒的不等,第 15 秒给(${r.most})`);
    const C2 = clock(), r2 = await search(P.createBook(C2), C2, { x: [18000, true] }, {}); await r2.run(60000);
    ok(r2.most === 18000, '指定了一个站的:一直等它');
}
// ---------- ② 连着失败的站不再等 ----------
{
    const C = clock(), logs = [], B = P.createBook({ ...C, log: (m) => logs.push(m) });
    let base = 0; const go = async (spec) => { const r = await search(B, C, spec, P.STREAM, base); await r.run(60000); base += 60000; return r; };
    const bad = { ...many(20), dead: [8000, false] };
    const m = []; for (let i = 0; i < 3; i++) m.push((await go(bad)).most);
    ok(m.every((x) => x > 4000) && B.isBad('dead') && !B.isBad('s1'), `头三次照常等(${m.join(' ')}),三次都失败就记下`);
    const r4 = await go(bad); ok(r4.most === 1380, `第四次起不等它(${r4.most})`);
    ok(logs.length === 1 && /dead 连着失败 3 次/.test(logs[0]), '日志只说一次');
    const r5 = await go({ ...many(20), dead: [900, true] }); ok(r5.got.includes('dead') && !B.isBad('dead') && /恢复/.test(logs[1]), '每次还是问它:一好就自动恢复');
    await go(bad); await go(bad); const r8 = await go({ ...many(20), dead: [700, true, 0] }); await go(bad);
    ok(!B.isBad('dead') && r8.got.includes('dead'), '搜到 0 条不算失败;失败两次又好了,重新数');
}
{
    const C = clock(), B = P.createBook(C); let base = 0;
    const go = async (spec) => { const r = await search(B, C, spec, P.STREAM, base); await r.run(60000); base += 60000; return r; };
    const fy = { kz_fy4k: [30000, false], kz_fyrr: [30000, false], kz_fybl: [30000, false], kz_fymg: [30000, false] };
    await go({ ...many(20), ...fy }); await go({ ...many(20), ...fy });
    ok(!B.isBad('kz_fy4k'), '福盈四条线路是同一个上游:一次搜索只记一次失败');
    await go({ ...many(20), ...fy }); ok(B.isBad('kz_fy4k') && B.isBad('kz_fymg'), '三次之后四条一起不等');
    const hit = Object.fromEntries(Object.keys(fy).map((k) => [k, [0, true]]));
    await go({ ...many(20), ...hit }); ok(B.isBad('kz_fy4k'), '从缓存里拿到的不算恢复');
    await go({ ...many(20), ...fy, kz_fyrr: [9000, true] }); ok(!B.isBad('kz_fybl'), '有一条真问到了就算恢复');
}
{
    const C = clock(), B = P.createBook(C); let base = 0;
    const go = async (spec) => { const r = await search(B, C, spec, P.STREAM, base); await r.run(60000); base += 60000; return r; };
    const down = Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['s' + i, [100, false]]));
    for (let i = 0; i < 3; i++) await go(down);
    const r = await go(many(20)); ok(r.most === 1380 && r.got.length === 20, `自己的网断过一阵(全都失败):恢复后第一次搜就是全的(${r.most})`);
    const C2 = clock(), B2 = P.createBook(C2), w = B2.watch([{ key: 'a', name: 'a' }], {}); const er = await w.ask({ key: 'a', name: 'a' }, async () => { throw new Error('boom'); });
    ok(Array.isArray(er), '里面抛错也不会变成没人接的 rejection(那会让整个进程退出)');
}
// ---------- ③ 两道闸门:先按搜完了放一次,后面到的照样收 ----------
{
    const K = R.keywords('庆余年', ''), out = [], g = R.createGate({ K, send: (a) => out.push(...a.map((x) => x.vod_name)), setTimeout: () => null, clearTimeout: () => { } });
    g.push('a', [{ vod_id: 1, vod_name: '庆余年' }]); const like = [{ vod_id: 2, vod_name: '庆余' }];
    g.push('b', like); g.most(); const n = out.length; g.push('c', [{ vod_id: 3, vod_name: '庆余年第二季' }]);
    ok(out.length === n + 1 && out.includes('庆余年第二季'), '相关度:放过一次之后,晚到的照样发');
    g.end(); g.push('d', [{ vod_id: 4, vod_name: '庆余年' }]); ok(!out.slice(n + 1).some((x) => x === '庆余年'), '真正结束后的不再收');
    const o2 = [], ag = A.createGate({ show: false, send: (k, a) => o2.push(...a) });
    ag.push('a', [{ vod_id: 1, vod_name: '某伦理片', type_name: '伦理片', vod_year: '2023' }]);
    ok(ag.count() === 1 && !o2.length, '成人过滤:还没搜完也说得出扣了几条');
    ag.push('b', [{ vod_id: 2, vod_name: '某伦理片', type_name: '剧情片', vod_year: '2023' }]);
    ok(o2.length === 2 && ag.count() === 0 && ag.end() === 0, '问过之后,别的站证明它是普通片照样放出来');
}
// ---------- ④ 真的接上了 ----------
for (const f of ['server.js', 'api/index.js']) {
    const s = readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n'), a = s.slice(s.indexOf("app.get('/api/search'")), one = a.slice(0, a.indexOf("res.write('event: done\\ndata: {}\\n\\n');\n    res.end();\n});"));
    ok(/patience\.watch\(targetSites, siteKey \? \{\} : searchPatience\.JSON_ALL\)/.test(one) && /await watch\.most;/.test(one), `${f}:一次给全的只等到该等的,指定一个站的不限`);
    // 点了才连接的站(稀饭,只有 server.js 有)查的是本地表,永远第一个回来 → 不算在「大部分回来了」里
    ok((f === 'server.js' ? /patience\.watch\(sites\.filter\(\(s\) => !s\.lazy\), \{ \.\.\.searchPatience\.STREAM, ready: \(\) => sentAny \|\| lazyHits\.length > 0 \}\)/
        : /patience\.watch\(sites, \{ \.\.\.searchPatience\.STREAM, ready: \(\) => sentAny \}\)/).test(one), `${f}:流式的接上了`);
    ok(/if \(res\.writableEnded\) return;\n\s+gate\.most\(\);\n\s+sayHidden\(ag\.count\(\)\);\n\s+res\.write\('event: most\\ndata: \{\}\\n\\n'\);/.test(one), `${f}:event: most(连接已经结束就不写)`);
    ok((one.match(/tell\(true\)/g) || []).length >= 4 && (one.match(/tell\(false\)/g) || []).length >= 4, `${f}:成功失败都记了`);
    ok(!/sites\.map\(async \(site\)|targetSites\.map\(async/.test(one), `${f}:没有漏掉没接上的`);
}
{
    const h = readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');
    const m = h.slice(h.indexOf("this._evtSource.addEventListener('most'")).slice(0, 420);
    ok(/if \(this\._evtSource !== _fixEs\) return;\n\s+this\.loading = false;\n\s+this\.\$nextTick\(\(\) => this\.tryOpenDeepLink\(true\)\);/.test(m) && !/\.close\(\)/.test(m.slice(0, m.indexOf('});'))), '网页:不再转圈,但连接不关');
    ok(/es\.addEventListener\('most', \(\) => \{ if \(this\._fillEs === es\) this\.srcFilling = false; \}\);/.test(h), '网页:补齐线路也认');
    const t = readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8'), ts = readFileSync(path.join(ROOT, 'public/tv/search.js'), 'utf8');
    ok(/addEventListener\('most', function \(\) \{ if \(done\) return; if \(opt\.onMost\) opt\.onMost\(works\(\)\); else finish\(\); \}\)/.test(t) && /onMost: function \(ws\)/.test(ts) && /paint\(word, partial, most\)/.test(ts), '电视版:搜索页接着补,找片到此为止');
}
console.log(`${fail ? '✗' : '✓'} 搜索慢站 ${pass} 过${fail ? `,${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
