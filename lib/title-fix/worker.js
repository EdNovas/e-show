'use strict';
// 搜索纠错 / 又名 / 相似度的计算线程:只读打开片名索引库(title-index.db),读出全部片名和又名建表(服务器上读 ~3 秒 + 建 ~4 秒),
// 之后收 { id, kw, variants } 回纠错结果,收 { id, op: 'find', kw, variants, full } 回「该再搜哪些名字」(见 similar.js 的 find);
// 收 { op: 'reload' } 重读一遍(片库每 6 小时有新片)。
// 建表 / 查询都在这个线程里,不卡主线程;建不出来(库还没有 / 坏了)回 { type: 'fail' },旧表照用。
const { parentPort, workerData } = require('worker_threads');
const { createFixer } = require('./core');
const { createSimilar } = require('./similar');
let adult = null;   // 成人内容不当纠错 / 相近片名的候选(见 lib/adult-filter)
try { adult = require('../adult-filter'); } catch (e) { /* 没有就都算 */ }

let fixer = null, near = null, aliasOnly = false;

function build() {
    let db = null;
    const t0 = Date.now();
    try {
        const Database = require('better-sqlite3');
        db = new Database(workerData.dbFile, { readonly: true, fileMustExist: true });
        // 同一个归一片名只要一行:n = 几个站有(越多越像大家要找的那部),t = 分类(认「解说」视频用)
        // h = 最近 45 天几个站更新过(正在播 / 刚上的):同样像的几部里先给它
        let rows = db.prepare('SELECT MAX(name) AS name, COUNT(DISTINCT site) AS n, MAX(tname) AS t, COUNT(DISTINCT CASE WHEN t > ? THEN site END) AS h FROM ti_titles GROUP BY norm').all(Date.now() - 45 * 864e5);
        let aliases = [];
        try { aliases = db.prepare('SELECT DISTINCT name, sub FROM ta_alias').all(); } catch (e) { /* 又名还没收(lib/title-alias 没开 / 第一次启动) */ }
        // 站点表里没有「关了搜索」的站 → 片名索引是空的:拿又名库里的片名当底子。那里只有写了又名的片,不全,
        // 所以只认「又名就是它」的;纠错和找相近的不做,免得把搜得到的片说成「没找到」
        const min = workerData.minRows || 0, few = rows.length < min && aliases.length > 0;
        if (few) rows = db.prepare("SELECT name, COUNT(DISTINCT site) AS n, '' AS t FROM ta_alias GROUP BY name").all();
        if (rows.length < min) throw new Error('片库只有 ' + rows.length + ' 部,先不建');
        // 几个站有这个片名才算「到处都有,不用找别名」:索引了 10 个站以上是 4 个,站少就跟着少(3 个站以内,1 个就算)
        // 最近几个站更新过才算「正在播」同理:9 个站以上是 3 个,4 个站以内 1 个就算
        const most = rows.reduce((m, r) => Math.max(m, r.n), 1), enough = Math.min(4, Math.ceil(most / 3)), hot = Math.min(3, Math.ceil(most / 4));
        const next = createFixer(adult ? rows.filter((r) => adult.classLevel(r.t) < 2 && !adult.titleLevel(r.name)) : rows, { light: few, enough, hot }), nextNear = createSimilar({ base: next.tables, aliases, opts: { enough, hot, aliasOnly: few } });
        fixer = next; near = nextNear; aliasOnly = few;
        parentPort.postMessage({ type: 'ready', size: next.size, aliases: nextNear.aliases, ms: Date.now() - t0 });
    } catch (e) {
        parentPort.postMessage({ type: 'fail', error: String(e && e.message || e) });
    } finally {
        try { if (db) db.close(); } catch (e) { /* 忽略 */ }
    }
}

parentPort.on('message', (m) => {
    if (m && m.op === 'reload') return build();
    let r = null;
    try { r = !fixer ? null : m.op === 'find' ? near.find(m.kw, m.variants, m.full && !aliasOnly, fixer.suggest, fixer.twins, fixer) : aliasOnly ? null : fixer.suggest(m.kw, m.variants); } catch (e) { r = null; }
    parentPort.postMessage({ id: m.id, r });
});

build();
