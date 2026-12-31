'use strict';
// 💾 把 SQLite 的「落盘」(WAL checkpoint)放到后台线程做,别停住主线程。
//   WAL 模式下写库先追加到 *-wal(很快),攒够 1000 页再由写的那个连接搬进主文件并 fsync。better-sqlite3 是同步的,写的连接就在主线程上 ——
//   机械盘上这一步要 0.6 ~ 2.7 秒,这期间整个网站一个请求都答不了(线上 2026-12-31 量到:约 20 秒停一次,75 秒里停了 6.5 秒)。
//   现在:主线程的连接关掉自动落盘,worker.js 用自己的连接定时做 PASSIVE checkpoint(不拿写锁,主线程照常读写)。
//   · 断电 / 强杀的保证和以前一样:synchronous 还是 NORMAL,先 fsync -wal 再写主文件,写完再 fsync 主文件,只是换了个线程做
//   · 后台线程没准备好 / 出错 / 很久没消息 → 主线程的连接改回自动落盘(和以前一模一样),不会没人管、-wal 一直长
//   · 退出前要调 flush(db):把剩下的搬进主文件(只挂了 cache.db 一个文件的容器,重建时 -wal 会丢)。
//     以前靠 close() 顺带做,但那只在「最后一个连接关闭」时才做,现在后台线程还开着一个连接
//
// createCheckpointer({ log?, opts? }) → { attach(db, file), flush(db), status(), stop() }
//   attach(db, file)  接管这个连接的落盘(同一个文件可以有好几个连接);不是 WAL 模式 / 内存库的不管
//   flush(db)         同步搬完(process 的 exit 事件里用)→ 搬干净了没有
//   status()          [{ file, on, pages, caught, ms, at }]:on = 后台在管;pages = 上一次搬的时候 -wal 有几页;caught = 那次追上了没有(没长到 chasePages 就不追)
//   stop()            → Promise:停掉后台线程,连接改回自动落盘
const path = require('path');

const DEF = Object.freeze({
    everyMs: 30e3,       // 多久搬一次(以前按 1000 页一次,线上大约也是 20 多秒)
    chasePages: 4000,    // -wal 长到这么多页(16MB)就接着搬到追上为止,好让它从头复用;不用每次都追(每复用一次,主线程要 fsync 一下 -wal 的头,几十毫秒)
    rounds: 12,          // 一次最多追几轮(线上每秒写 5 次,常有几百毫秒的空当,一般两三轮就追上)
    hardPages: 16000,    // 到这么多页(64MB)还追不上:用 RESTART 收一次(剩下的不多了,写库的最多等零点几秒)
    autoPages: 1000,     // 后台不管时,主线程的连接按这个自动落盘(SQLite 默认值)
    deadMs: 5 * 60e3,    // 这么久没消息 = 当它坏了
    busyMs: 2000,
});

function createCheckpointer(o) {
    o = o || {};
    const opts = Object.assign({}, DEF, o.opts || {});
    const log = typeof o.log === 'function' ? o.log : () => { };
    const files = new Map();   // 文件 → { conns: Set, on, seen, last }
    let worker = null, dead = false, stopped = false, timer = null;

    function setAuto(f, pages) {
        for (const db of [...f.conns]) {
            try { if (!db.open) f.conns.delete(db); else db.pragma('wal_autocheckpoint = ' + pages); } catch (e) { f.conns.delete(db); }
        }
    }
    // on:后台接手(主线程关掉自动落盘)/ 交还主线程
    function hand(f, on) {
        if (f.on === on) return;
        f.on = on;
        setAuto(f, on ? 0 : opts.autoPages);
    }
    function lost(why) {
        if (dead || stopped) return;
        dead = true; worker = null;
        for (const f of files.values()) hand(f, false);
        log('后台落盘线程没了,改回由主线程自己落盘:', why);
    }
    function onMessage(m) {
        const f = m && files.get(m.file);
        if (!f || dead || stopped) return;
        f.seen = Date.now();
        if (m.op === 'fail') { hand(f, false); log(path.basename(m.file) + ' 后台落盘出错,先改回主线程自己落盘:', m.error); return; }
        if (m.op === 'ran') f.last = { pages: m.pages, caught: m.caught, ms: m.ms, at: f.seen };
        if (!f.on) { hand(f, true); if (!f.told) { f.told = true; log(path.basename(m.file) + ' 的落盘交给后台线程了'); } }
    }
    function spawn() {
        if (worker || dead || stopped) return worker;
        try {
            const { Worker } = require('worker_threads');
            const w = new Worker(path.join(__dirname, 'worker.js'), { workerData: { opts } });
            w.unref();
            w.on('message', onMessage);
            w.on('error', (e) => { if (w === worker) lost(e && e.message ? e.message : e); });
            w.on('exit', (code) => { if (w === worker) lost('exit ' + code); });
            worker = w;
            timer = setInterval(() => {   // 卡死了不会有 error / exit:按多久没消息算
                for (const [file, f] of files) if (f.on && Date.now() - f.seen > opts.deadMs) { hand(f, false); log(path.basename(file) + ' 后台落盘很久没消息,先改回主线程自己落盘'); }
            }, Math.min(60e3, opts.deadMs));
            if (timer.unref) timer.unref();
        } catch (e) { dead = true; worker = null; log('后台落盘线程起不来,照旧由主线程落盘:', e.message); }
        return worker;
    }

    function attach(db, file) {
        if (!db || !file || stopped) return false;
        try { if (db.memory || db.pragma('journal_mode', { simple: true }) !== 'wal') return false; } catch (e) { return false; }
        file = path.resolve(String(file));
        let f = files.get(file);
        if (!f) { f = { conns: new Set(), on: false, seen: 0, last: null, told: false }; files.set(file, f); }
        f.conns.add(db);
        if (f.on) { setAuto(f, 0); return true; }
        const w = spawn();
        if (w) w.postMessage({ op: 'add', file });   // 后台打开成功、回了话才关主线程的自动落盘
        return !!w;
    }
    function flush(db) {
        try { const r = db.pragma('wal_checkpoint(TRUNCATE)')[0]; return !!r && !r.busy; } catch (e) { return false; }
    }
    function status() {
        return [...files].map(([file, f]) => Object.assign({ file: path.basename(file), on: f.on }, f.last || { pages: 0, caught: false, ms: 0, at: 0 }));
    }
    function stop() {
        const w = worker;
        stopped = true; worker = null;
        clearInterval(timer);
        for (const f of files.values()) hand(f, false);
        if (!w) return Promise.resolve();
        return new Promise((resolve) => { w.once('exit', () => resolve()); w.ref(); w.postMessage({ op: 'stop' }); });
    }
    return { attach, flush, status, stop, _worker: () => worker };
}

module.exports = { createCheckpointer, DEF };
