'use strict';
// 后台落盘线程(见 index.js):每个库自己开一个连接,定时把 *-wal 里的内容搬进主文件。只搬,不读写任何业务数据。
const { parentPort, workerData } = require('worker_threads');
const opts = workerData.opts;
const files = new Map();   // 文件 → 连接

function add(file) {
    if (files.has(file)) { parentPort.postMessage({ op: 'ready', file }); return; }
    let db = null;
    try {
        const Database = require('better-sqlite3');
        db = new Database(file, { fileMustExist: true, timeout: opts.busyMs });
        if (db.pragma('journal_mode', { simple: true }) !== 'wal') throw new Error('不是 WAL 模式');
        db.pragma('synchronous = NORMAL');      // 落盘时两次 fsync 照做(先 -wal 后主文件)
        db.pragma('wal_autocheckpoint = 0');
    } catch (e) {
        try { if (db) db.close(); } catch (e2) { /* 忽略 */ }
        parentPort.postMessage({ op: 'fail', file, error: e.message });
        return;
    }
    files.set(file, db);
    run(file);   // 先搬一次:成了主线程才放手
}

// 搬一次。PASSIVE 不等人、不拿写锁,主线程照常写。
//   搬的时候主线程又写进来的不会一起搬走(r.log 是开始那一刻的页数,看不出来)→ -wal 会一直往后接、只增不减;
//   长到 chasePages 页就接着搬:一次比一次少,连着两次页数一样 = 真追上了,主线程下次写就会从头复用 -wal
function run(file) {
    const db = files.get(file), t0 = Date.now(), go = (mode) => db.pragma('wal_checkpoint(' + mode + ')')[0];
    try {
        let r = go('PASSIVE'), caught = false;
        for (let n = 1; !caught && r.log >= opts.chasePages && n < opts.rounds; n++) { const last = r.log; r = go('PASSIVE'); caught = r.log === last; }
        if (!caught && r.log >= opts.hardPages) { r = go('RESTART'); caught = !r.busy; }   // 追不上又太长了:拿一下写锁收尾(这时剩得不多)
        parentPort.postMessage({ op: 'ran', file, pages: r.log, caught, ms: Date.now() - t0 });
    } catch (e) { parentPort.postMessage({ op: 'fail', file, error: e.message }); }
}

const timer = setInterval(() => { for (const file of files.keys()) run(file); }, opts.everyMs);
parentPort.on('message', (m) => {
    if (m.op === 'add') add(m.file);
    else if (m.op === 'stop') {
        clearInterval(timer);
        for (const db of files.values()) { try { db.close(); } catch (e) { /* 忽略 */ } }
        parentPort.close();
    }
});
