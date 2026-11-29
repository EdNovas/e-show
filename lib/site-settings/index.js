'use strict';
// ⚙️ 站点运行时设置(站长后台改了立刻生效、不用重启;server.js「开放 / SEO」一节用:开放访问开关、搜索引擎验证码)。
//   存 cache.db 的 site_settings(k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL) 表,内存里留一份:
//   读只读内存(开放访问每个请求都要问,不能每次查库),写先改内存再写库(write-through)。
//   · 库还没就绪(启动早期)→ 先只在内存;之后每次读写都再试,库一就绪就把库里的读进来(内存里已经改过的键以内存为准)并把改过的补写进去
//   · 没有 sqlite(CACHE_TYPE=memory / json,或 better-sqlite3 装不上)→ 一直只在内存,重启就没了(各项回到环境变量)
//   · 读写库出错:记一次日志,30 秒内不再试(不刷屏),值照样留在内存里
//   · 键:小写字母开头,字母 / 数字 / 下划线,≤ 64 个字符;值:字符串,≤ 4000 字;set(k, null) = 删掉(回到默认)
//   · onChange(fn):值真的变了才叫 fn(k, v, prev)(v / prev 为 null = 没有);从库里读进来、跟内存不一样的也算变化(首页整页缓存靠它作废)
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_VAL = 4000;
const RETRY_MS = 30e3;

function createSiteSettings(deps) {
    deps = deps || {};
    const dbOf = typeof deps.db === 'function' ? deps.db : () => null;
    const log = typeof deps.log === 'function' ? deps.log : () => { };
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    const mem = new Map();       // k → { v, t }
    const dirty = new Set();     // 改过、还没写进库的键(内存里没有 = 要从库里删)
    const subs = [];
    let loaded = false, tableDb = null, retryAt = 0;

    function db() { try { return dbOf() || null; } catch (e) { return null; } }
    function table(d) {
        if (tableDb === d) return;
        d.exec('CREATE TABLE IF NOT EXISTS site_settings (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)');
        tableDb = d;
    }
    function emit(k, v, prev) {
        for (const fn of subs.slice()) {
            try { fn(k, v, prev); } catch (e) { log('onChange 回调出错:', e && e.message ? e.message : e); }
        }
    }
    function persist(d) {
        if (!dirty.size) return;
        const up = d.prepare('INSERT INTO site_settings (k, v, t) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t');
        const del = d.prepare('DELETE FROM site_settings WHERE k = ?');
        for (const k of Array.from(dirty)) {
            const e = mem.get(k);
            if (e) up.run(k, e.v, e.t); else del.run(k);
            dirty.delete(k);
        }
    }
    // 库就绪了就:第一次把库里的读进来;有改过没写进去的就补写。没就绪 / 刚出过错 → 什么都不做(先按内存走)
    function sync() {
        if (loaded && !dirty.size) return;
        if (retryAt && now() < retryAt) return;
        const d = db();
        if (!d) return;
        try {
            table(d);
            if (!loaded) {
                const rows = d.prepare('SELECT k, v, t FROM site_settings').all();
                loaded = true;
                for (const r of rows) {
                    if (!r || typeof r.k !== 'string' || !KEY_RE.test(r.k) || dirty.has(r.k)) continue;
                    const v = String(r.v == null ? '' : r.v);
                    const prev = mem.has(r.k) ? mem.get(r.k).v : null;
                    mem.set(r.k, { v, t: Number(r.t) || 0 });
                    if (prev !== v) emit(r.k, v, prev);
                }
            }
            persist(d);
            retryAt = 0;
        } catch (e) {
            retryAt = now() + RETRY_MS;
            log('读写 site_settings 失败(先只用内存里的):', e && e.message ? e.message : e);
        }
    }

    function get(k) {
        if (typeof k !== 'string') return null;
        sync();
        const e = mem.get(k);
        return e ? e.v : null;
    }
    function set(k, v) {
        if (typeof k !== 'string' || !KEY_RE.test(k)) throw new Error('设置键名不对: ' + String(k).slice(0, 80));
        const next = v === null || v === undefined ? null : String(v);
        if (next !== null && next.length > MAX_VAL) throw new Error('设置值太长(最多 ' + MAX_VAL + ' 字)');
        sync();   // 先把库里的读进来,免得之后读库把这次改的盖掉
        const prev = mem.has(k) ? mem.get(k).v : null;
        if (next === null) mem.delete(k); else mem.set(k, { v: next, t: now() });
        dirty.add(k);
        retryAt = 0;
        sync();
        if (prev !== next) emit(k, next, prev);
        return next;
    }
    function all() {
        sync();
        const out = Object.create(null);
        for (const [k, e] of mem) out[k] = e.v;
        return out;
    }
    function onChange(fn) {
        if (typeof fn !== 'function') return () => { };
        subs.push(fn);
        return () => { const i = subs.indexOf(fn); if (i >= 0) subs.splice(i, 1); };
    }
    // 存进库了没有(没 sqlite / 还没写进去 = false:重启会丢)
    function stored() { sync(); return loaded && !dirty.size; }

    return { get, set, all, onChange, stored };
}

module.exports = { createSiteSettings, KEY_RE, MAX_VAL };
