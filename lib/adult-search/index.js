'use strict';
// [adult] 成人搜索补强统一入口:
//   - createAdultFixer({ dbPath, db?, adult, tags?, log?, opts? }):
//       生产(dbPath): 启动独立 worker_threads 建词典(不卡主线程), 超时 timeoutMs(350ms) 自动放行不拖慢搜索;
//       测试/inline(db 或 workers:false): 同进程同步构建, 方便全量单测。
//   - 主线程出口二次校验 policy.checkQuery / policy.checkItem(确保站长刚加的追加屏蔽词毫秒级生效)。

const path = require('path');
const REL = require('./relevance');
const { createAdultFixerCore, mineRecurringTerms, collectTagTerms } = require('./fixer-core');

const DEF = Object.freeze({
    startDelayMs: 15e3,
    reloadMs: 6 * 3600e3,
    timeoutMs: 350,
    cacheMax: 2000,
    cacheMs: 3600e3,
    maxWorks: 140000,
    mineMinCount: 10,
});

function createAdultFixer(o) {
    o = o || {};
    const opts = Object.assign({}, DEF, o.opts || {});
    const A = o.adult || require('../adult');
    const P = A.policy;
    const TG = o.tags || A.tags;
    const log = typeof o.log === 'function' ? o.log : (() => { });
    const enabled = typeof o.enabled === 'function' ? o.enabled : (() => true);
    const useWorker = !!o.dbPath && o.workers !== false && !o.db;

    let worker = null, syncFixer = null;
    let dead = false, stopped = false, ready = false;
    let size = 0, builtAt = 0, buildMs = 0, lastErr = '';
    let seq = 0, timer = null, reloadTimer = null;
    const pending = new Map();
    const cache = new Map();

    // 主线程强制安全兜底: 任何输入或纠错词过 policy.checkQuery + checkItem
    function mainSafe(term) {
        if (typeof term !== 'string' || !term.trim()) return false;
        try {
            if (P.checkQuery(term)) return false;
            if (typeof P.extraHit === 'function' && P.extraHit(term)) return false;
            return P.checkItem({ vod_name: term, type_name: '' }).ok;
        } catch (_) { return false; }
    }

    function buildInline() {
        const t0 = Date.now();
        try {
            const tagTerms = collectTagTerms(A, TG);
            const works = [], studios = [], actresses = [];
            const db = typeof o.db === 'function' ? o.db() : o.db;
            if (db && typeof db.prepare === 'function') {
                try {
                    for (const r of db.prepare("SELECT studio, COUNT(*) AS c FROM adult_works WHERE vis=1 AND hid=0 AND studio <> '' GROUP BY studio HAVING c >= 1 ORDER BY c DESC LIMIT 3000").all()) {
                        if (r && r.studio) studios.push({ name: r.studio, n: Math.min(55, 15 + Math.floor(Math.log2(1 + r.c) * 4)) });
                    }
                } catch (_) { }
                try {
                    const hasAct = db.prepare("SELECT 1 FROM sqlite_master WHERE name='actress'").get();
                    if (hasAct) {
                        for (const r of db.prepare('SELECT name, name_ja, name_zh, n_main FROM actress WHERE hidden=0 AND n_main >= 1 ORDER BY n_main DESC LIMIT 20000').all()) {
                            const w = Math.min(58, 18 + Math.floor(Math.log2(1 + (r.n_main || 1)) * 5));
                            if (r.name) actresses.push({ name: r.name, n: w });
                            if (r.name_ja && r.name_ja !== r.name) actresses.push({ name: r.name_ja, n: w });
                            if (r.name_zh && r.name_zh !== r.name) actresses.push({ name: r.name_zh, n: w });
                        }
                    }
                } catch (_) { }
                try {
                    const hasW = db.prepare("SELECT 1 FROM sqlite_master WHERE name='adult_works'").get();
                    if (hasW) {
                        for (const r of db.prepare("SELECT clean, name, n_sites FROM adult_works WHERE vis=1 AND hid=0 AND is_clip=0 AND COALESCE(review,'') NOT IN ('hide','code') ORDER BY n_sites DESC, first_seen DESC LIMIT ?").all(opts.maxWorks)) {
                            const nm = String((r.clean && r.clean.trim().length >= 2) ? r.clean : r.name || '').trim();
                            if (nm && nm.length >= 2 && nm.length <= 72) works.push({ name: nm, clean: nm, n: Math.max(1, Math.min(60, Number(r.n_sites) || 1)) });
                        }
                    }
                } catch (_) { }
            }
            const extraRows = Array.isArray(o.rows) ? o.rows : [];
            const extraActs = Array.isArray(o.actresses) ? o.actresses : [];
            const mined = mineRecurringTerms(works.concat(extraRows), o.mineMinCount || opts.mineMinCount, 8000);
            syncFixer = createAdultFixerCore({
                rows: studios.concat(mined, works, extraRows),
                tagTerms,
                actresses: actresses.concat(extraActs),
                adult: A,
            });
            ready = true;
            size = syncFixer.size;
            builtAt = Date.now();
            buildMs = builtAt - t0;
            lastErr = '';
            cache.clear();
        } catch (e) {
            lastErr = String(e && e.message || e);
            log('[adult-search] 纠错表构建失败: ' + lastErr);
        }
    }

    function spawn() {
        if (!useWorker) {
            if (!syncFixer) buildInline();
            return null;
        }
        if (worker || dead || stopped) return worker;
        try {
            const { Worker } = require('worker_threads');
            worker = new Worker(path.join(__dirname, 'fixer-worker.js'), {
                workerData: {
                    dbFile: path.resolve(o.dbPath),
                    adultModule: o.adultModule || path.join(__dirname, '..', 'adult'),
                    tagsModule: o.tagsModule || null,
                    maxWorks: opts.maxWorks,
                    mineMinCount: opts.mineMinCount,
                },
            });
            worker.unref();
            worker.on('message', (m) => {
                if (m && m.type === 'ready') {
                    ready = true;
                    size = m.size;
                    builtAt = Date.now();
                    buildMs = m.ms;
                    lastErr = '';
                    cache.clear();
                    log(`[adult-search] 纠错词典就绪: ${m.size} 词条 (作品 ${m.works}, 挖掘 ${m.mined}, 女优 ${m.actressSize}, 标签拼音 ${m.tagPySize}), ${m.ms}ms`);
                    return;
                }
                if (m && m.type === 'fail') {
                    lastErr = m.error;
                    log('[adult-search] 纠错词典暂未建成(下次重读再试): ' + m.error);
                    return;
                }
                const p = pending.get(m.id);
                if (p) { pending.delete(m.id); p(m.r || null); }
            });
            const fail = (e) => {
                log('[adult-search] 纠错线程退出: ' + (e && e.message ? e.message : e));
                dead = true; worker = null; ready = false;
                for (const [, p] of pending) p(null);
                pending.clear();
            };
            worker.on('error', fail);
            worker.on('exit', (code) => { if (!stopped && code !== 0) fail(new Error('exit ' + code)); });
        } catch (e) {
            dead = true; worker = null;
            log('[adult-search] 纠错线程启动失败: ' + e.message);
        }
        return worker;
    }

    function start() {
        if (stopped) return;
        if (!useWorker) { buildInline(); return; }
        if (timer) return;
        timer = setTimeout(() => { if (enabled()) spawn(); }, opts.startDelayMs);
        if (timer.unref) timer.unref();
        reloadTimer = setInterval(() => { if (worker && enabled()) worker.postMessage({ op: 'reload' }); }, opts.reloadMs);
        if (reloadTimer.unref) reloadTimer.unref();
    }

    function setExtraBlock(words) {
        cache.clear();
        if (useWorker) {
            if (worker) { try { worker.postMessage({ op: 'setExtraBlock', words }); } catch (_) { } }
        } else if (syncFixer) {
            buildInline();
        }
    }

    function reload() {
        cache.clear();
        if (useWorker) {
            if (worker) { try { worker.postMessage({ op: 'reload' }); } catch (_) { } }
            else spawn();
        } else {
            buildInline();
        }
    }

    function sanitizeResult(r) {
        if (!r || typeof r.to !== 'string' || !r.to.trim()) return null;
        if (!mainSafe(r.to)) return null;
        return { to: r.to.trim(), title: String(r.title || r.to).trim(), how: String(r.how || 'fuzzy'), cost: Number(r.cost) || 0 };
    }

    async function suggest(kw, variants, customTimeoutMs) {
        if (stopped || dead || !enabled()) return null;
        const k = String(kw == null ? '' : kw).normalize('NFKC').trim();
        if (!k || k.length > 60 || !mainSafe(k)) return null;
        const vs = (Array.isArray(variants) ? variants : []).map((v) => String(v == null ? '' : v)).filter(Boolean).slice(0, 8);
        const ck = k + '\u0001' + vs.join('\u0002');
        const hit = cache.get(ck);
        if (hit && Date.now() - hit.at < opts.cacheMs) return hit.r ? sanitizeResult(hit.r) : null;

        if (!useWorker) {
            if (!syncFixer) buildInline();
            const r = syncFixer ? sanitizeResult(syncFixer.suggest(k, vs)) : null;
            if (cache.size >= opts.cacheMax) cache.delete(cache.keys().next().value);
            cache.set(ck, { r, at: Date.now() });
            return r;
        }
        if (!worker) { spawn(); return null; }
        if (!ready) return null;
        const w = worker;
        const tmo = Math.max(50, Number(customTimeoutMs) || opts.timeoutMs);
        const raw = await new Promise((resolve) => {
            const id = ++seq;
            let t = null;
            pending.set(id, (v) => { if (t) clearTimeout(t); resolve(v); });
            t = setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve(undefined); } }, tmo);
            try { w.postMessage({ id, kw: k, variants: vs }); } catch (_) { pending.delete(id); clearTimeout(t); resolve(undefined); }
        });
        if (raw === undefined) return null;
        const r = sanitizeResult(raw);
        if (cache.size >= opts.cacheMax) cache.delete(cache.keys().next().value);
        cache.set(ck, { r, at: Date.now() });
        return r;
    }

    function status() {
        return { enabled: !!enabled(), ready, dead, size, builtAt, buildMs, mode: useWorker ? 'worker' : 'inline', error: lastErr || undefined };
    }

    function stop() {
        stopped = true;
        if (timer) clearTimeout(timer);
        if (reloadTimer) clearInterval(reloadTimer);
        for (const [, p] of pending) p(null);
        pending.clear();
        if (worker) { try { worker.terminate(); } catch (_) { } }
        worker = null;
    }

    return { start, suggest, reload, setExtraBlock, status, stop };
}

module.exports = { createAdultFixer, createAdultFixerCore, mineRecurringTerms, collectTagTerms, relevance: REL };
