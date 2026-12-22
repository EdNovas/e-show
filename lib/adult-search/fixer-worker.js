'use strict';
// [adult] 成人站纠错词典后台线程(node:worker_threads):
//   只读打开 catalog.db，拉取 featured 标签/分类 + 片商 + AVDB 女优/别名 + 热门可见作品(上限 14 万) + 挖掘的高频人名/系列词，
//   建好纠错表(预计 1.5~3 秒、内存 <120MB)后响应 { id, kw, variants }，完全不阻塞主线程。

const { parentPort, workerData } = require('worker_threads');
const { createAdultFixerCore, mineRecurringTerms, collectTagTerms } = require('./fixer-core');

const wd = workerData || {};
let adult = null;
let tags = null;
let fixer = null;

try {
    adult = require(wd.adultModule);
    tags = wd.tagsModule ? require(wd.tagsModule) : (adult && adult.tags);
} catch (e) {
    parentPort.postMessage({ type: 'fail', error: 'load adult failed: ' + (e && e.message || e) });
}

function loadExtraBlock(db) {
    if (!adult || !adult.policy || typeof adult.policy.setExtraBlock !== 'function') return;
    try {
        const r = db.prepare("SELECT v FROM adult_meta WHERE k='admin:block'").get();
        if (r && r.v != null) adult.policy.setExtraBlock(JSON.parse(r.v));
    } catch (_) { /* 保持现状 */ }
}

function build() {
    if (!adult) return;
    let db = null;
    const t0 = Date.now();
    try {
        const Database = require('better-sqlite3');
        db = new Database(wd.dbFile, { readonly: true, fileMustExist: true });
        try { db.pragma('query_only = 1'); db.pragma('busy_timeout = 2000'); } catch (_) { }
        loadExtraBlock(db);

        const maxWorks = Math.max(1000, Math.min(200000, Number(wd.maxWorks) || 60000));
        const mineScan = Math.max(maxWorks, Math.min(140000, Number(wd.mineScan) || 120000));
        const tagTerms = collectTagTerms(adult, tags);

        // 1. 高频片商
        const studios = [];
        try {
            for (const r of db.prepare("SELECT studio, COUNT(*) AS c FROM adult_works WHERE vis=1 AND hid=0 AND studio <> '' GROUP BY studio HAVING c >= 3 ORDER BY c DESC LIMIT 3000").all()) {
                if (r && r.studio) studios.push({ name: r.studio, n: Math.min(55, 15 + Math.floor(Math.log2(r.c) * 4)) });
            }
        } catch (_) { }

        // 2. AVDB 女优 + 别名
        const actresses = [];
        try {
            const hasAct = db.prepare("SELECT 1 FROM sqlite_master WHERE name='actress'").get();
            if (hasAct) {
                for (const r of db.prepare('SELECT name, name_ja, name_zh, n_main FROM actress WHERE hidden=0 AND n_main >= 1 ORDER BY n_main DESC LIMIT 20000').all()) {
                    const w = Math.min(58, 18 + Math.floor(Math.log2(1 + (r.n_main || 1)) * 5));
                    if (r.name) actresses.push({ name: r.name, n: w });
                    if (r.name_ja && r.name_ja !== r.name) actresses.push({ name: r.name_ja, n: w });
                    if (r.name_zh && r.name_zh !== r.name) actresses.push({ name: r.name_zh, n: w });
                }
                const hasAl = db.prepare("SELECT 1 FROM sqlite_master WHERE name='actress_alias'").get();
                if (hasAl) {
                    for (const r of db.prepare("SELECT al.display, a.n_main FROM actress_alias al JOIN actress a ON a.aid=al.aid WHERE a.hidden=0 AND a.n_main >= 2 AND al.display IS NOT NULL AND length(al.display) >= 2 ORDER BY a.n_main DESC LIMIT 25000").all()) {
                        if (r.display) actresses.push({ name: r.display, n: Math.min(50, 12 + Math.floor(Math.log2(1 + (r.n_main || 1)) * 4)) });
                    }
                }
            }
        } catch (_) { }

        // 3. 热门可见作品(全量扫描前 mineScan 条用于挖掘高频人名/厂牌词,保留前 maxWorks 条进纠错核心兼顾建表速度与查询毫秒级)
        const works = [];
        const allForMine = [];
        try {
            const sql = `SELECT clean, name, n_sites FROM adult_works
                         WHERE vis=1 AND hid=0 AND is_clip=0 AND COALESCE(review,'') NOT IN ('hide','code')
                         ORDER BY n_sites DESC, first_seen DESC LIMIT ?`;
            for (const r of db.prepare(sql).iterate(mineScan)) {
                const nm = String((r.clean && r.clean.trim().length >= 2) ? r.clean : r.name || '').trim();
                if (!nm || nm.length < 2 || nm.length > 72) continue;
                const row = { name: nm, clean: nm, n: Math.max(1, Math.min(60, Number(r.n_sites) || 1)) };
                allForMine.push(row);
                if (works.length < maxWorks) works.push(row);
            }
        } catch (_) { }

        // 4. 从热门片名自动挖掘高频 2~6 字中文词(女优中文名/系列/工作室)
        const mined = mineRecurringTerms(allForMine, wd.mineMinCount || 12, 8000);
        const rows = studios.concat(mined, works);

        const next = createAdultFixerCore({ rows, tagTerms, actresses, adult });
        fixer = next;
        parentPort.postMessage({
            type: 'ready',
            size: next.size,
            tagPySize: next.tagPySize,
            actressSize: next.actressSize,
            works: works.length,
            mined: mined.length,
            ms: Date.now() - t0,
        });
    } catch (e) {
        parentPort.postMessage({ type: 'fail', error: String(e && e.message || e) });
    } finally {
        try { if (db) db.close(); } catch (_) { }
    }
}

parentPort.on('message', (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.op === 'reload') return build();
    if (m.op === 'setExtraBlock') {
        try { if (adult && adult.policy && typeof adult.policy.setExtraBlock === 'function') adult.policy.setExtraBlock(m.words); } catch (_) { }
        return build();
    }
    let r = null;
    try { r = fixer ? fixer.suggest(m.kw, m.variants) : null; } catch (_) { r = null; }
    parentPort.postMessage({ id: m.id, r });
});

build();
