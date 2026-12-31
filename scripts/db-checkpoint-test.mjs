#!/usr/bin/env node
// 💾 数据库落盘放到后台线程(lib/db-checkpoint):离线、零网络。node scripts/db-checkpoint-test.mjs
//   ① 后台接手后主线程不再自己落盘;② 内容真的进了主文件;③ 一直在写也追得上,-wal 不会一直长;④ 线程没了 / 没消息 / 出错 → 改回主线程自己落盘;
//   ⑤ 退出前 flush:只留 cache.db 一个文件也不丢(后台正在搬的时候也行);⑥ 写到一半强杀:库没坏、说写好了的都在;⑦ server.js 接好了线
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url), ROOT = path.resolve(path.dirname(SELF), '..');
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { createCheckpointer } = require(path.join(ROOT, 'lib/db-checkpoint'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms) => { const end = Date.now() + (ms || 8000); while (Date.now() < end) { if (f()) return true; await sleep(15); } return !!f(); };
const open = (file) => { const db = new Database(file); db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL'); db.pragma('wal_autocheckpoint = 1000'); db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)'); return db; };
const auto = (db) => db.pragma('wal_autocheckpoint', { simple: true });
const PAGE = 'x'.repeat(3900);   // 一行差不多占一页

// 子进程:不停地写,写好一批就报数;等着被强杀
if (process.argv[2] === 'child') {
    const db = open(process.argv[3]);
    const ck = createCheckpointer({ opts: { everyMs: 20 } });
    ck.attach(db, process.argv[3]);
    const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
    const put = db.transaction(() => { let id = 0; for (let i = 0; i < 20; i++) id = ins.run(PAGE).lastInsertRowid; return Number(id); });
    const loop = () => { process.send({ id: put(), on: ck.status()[0].on }); setImmediate(loop); };
    loop();
} else {
    let pass = 0, fail = 0;
    const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 400))); } };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dbck-'));
    const size = (f) => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
    // 只拿主文件(不带 -wal)另开一份:看进了主文件的有多少、坏没坏
    let copies = 0;
    const alone = (file) => { const c = path.join(tmp, 'copy' + (++copies) + '.db'); fs.copyFileSync(file, c); const d = new Database(c); try { return { n: d.prepare('SELECT count(*) c FROM t').get().c, good: d.pragma('integrity_check', { simple: true }) === 'ok' }; } catch (e) { return { n: -1, err: e.message }; } finally { d.close(); } };
    const fill = (db, n) => { const ins = db.prepare('INSERT INTO t (v) VALUES (?)'); db.transaction(() => { for (let i = 0; i < n; i++) ins.run(PAGE); })(); };

    console.log('① 后台接手,主线程不再自己落盘');
    {
        const file = path.join(tmp, 'a.db'), db = open(file), logs = [];
        const ck = createCheckpointer({ log: (...a) => logs.push(a.join(' ')), opts: { everyMs: 1e9 } });
        ok(auto(db) === 1000 && ck.attach(db, file) === true && auto(db) === 1000, '后台还没打开成功之前:照旧自己落盘');
        ok(await until(() => auto(db) === 0), '后台打开成功 → 主线程关掉自动落盘', auto(db));
        ok(ck.status()[0].on === true && logs.length === 1 && /a\.db 的落盘交给后台线程了/.test(logs[0]), '记一条日志', logs);
        for (let i = 0; i < 6; i++) fill(db, 500);
        ok(size(file + '-wal') > 11e6 && alone(file).n < 3000, '写了 3000 页也没在主线程上落盘(以前 1000 页一次)', [size(file + '-wal'), alone(file)]);
        const db2 = open(file);
        ok(ck.attach(db2, file) === true && auto(db2) === 0, '同一个文件的第二个连接:直接关掉');
        db2.close();
        await ck.stop();
        ok(auto(db) === 1000, '停掉后台 → 改回自动落盘');
        db.close();
    }

    console.log('② ③ 内容进主文件;一直在写也追得上');
    {
        const file = path.join(tmp, 'b.db'), db = open(file);
        const ck = createCheckpointer({ opts: { everyMs: 60, chasePages: 60 } });
        ck.attach(db, file);
        await until(() => auto(db) === 0);
        const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
        // -wal 头里的第 12 字节起 = 从头复用过几次。写的节奏比线上(每秒 5 次、21 页)密好几倍
        const seq = () => { const fd = fs.openSync(file + '-wal', 'r'), b = Buffer.alloc(32); try { fs.readSync(fd, b, 0, 32, 0); return b.readUInt32BE(12); } finally { fs.closeSync(fd); } };
        let n = 0, maxWal = 0, s0 = -1, reused = 0;
        const end = Date.now() + 2500;
        while (Date.now() < end) {
            db.transaction(() => { for (let i = 0; i < 10; i++) { ins.run(PAGE); n++; } })();
            if (s0 < 0) s0 = seq(); reused = seq() - s0; maxWal = Math.max(maxWal, size(file + '-wal'));
            await sleep(30);
        }
        ok(n >= 400 && reused >= 2 && maxWal < n * 4120 * 0.6, '一直在写:-wal 长到 chasePages 就追上、从头复用,不是只增不减', [n + ' 页', '复用 ' + reused + ' 次', '-wal 最大 ' + Math.round(maxWal / 4120) + ' 页']);
        ok(await until(() => alone(file).n === n), '停下来以后全都在主文件里', [n, alone(file)]);
        const a = alone(file), s = ck.status()[0];
        ok(a.good && s.on && s.at > 0 && s.pages < 400, '主文件单独打开是好的;状态对', [a, s]);
        ok(db.prepare('SELECT count(*) c FROM t').get().c === n && db.pragma('integrity_check', { simple: true }) === 'ok', '主线程读到的一条不少');
        await ck.stop(); db.close();

        // 写得太密、一直追不上:到 hardPages 用 RESTART 收一次,不会无限长(rounds: 1 = 从来不追)
        const f2 = path.join(tmp, 'b2.db'), d2 = open(f2), c2 = createCheckpointer({ opts: { everyMs: 40, chasePages: 100, rounds: 1, hardPages: 300 } });
        c2.attach(d2, f2);
        await until(() => auto(d2) === 0);
        const i2 = d2.prepare('INSERT INTO t (v) VALUES (?)'); let m = 0, big = 0, seq0 = -1, seq1 = 0;
        for (const stop = Date.now() + 1500; Date.now() < stop;) {
            d2.transaction(() => { for (let i = 0; i < 20; i++) { i2.run(PAGE); m++; } })();
            const fd = fs.openSync(f2 + '-wal', 'r'), b = Buffer.alloc(32); fs.readSync(fd, b, 0, 32, 0); fs.closeSync(fd); seq1 = b.readUInt32BE(12); if (seq0 < 0) seq0 = seq1;
            big = Math.max(big, size(f2 + '-wal')); await sleep(5);
        }
        ok(seq1 > seq0 && big < 4120 * 1500 && d2.prepare('SELECT count(*) c FROM t').get().c === m && d2.pragma('integrity_check', { simple: true }) === 'ok', '一直追不上:到 hardPages 收一次,-wal 有上限、一条不少', [m + ' 页', '复用 ' + (seq1 - seq0) + ' 次', Math.round(big / 4120) + ' 页']);
        await c2.stop(); d2.close();
    }

    console.log('④ 后台出了事:改回主线程自己落盘');
    {
        const file = path.join(tmp, 'c.db'), db = open(file), logs = [];
        const ck = createCheckpointer({ log: (...a) => logs.push(a.join(' ')), opts: { everyMs: 50 } });
        ck.attach(db, file);
        await until(() => auto(db) === 0);
        ck._worker().terminate();
        ok(await until(() => auto(db) === 1000) && logs.some((x) => /改回由主线程自己落盘/.test(x)), '线程没了 → 改回自动落盘、记日志', [auto(db), logs]);
        fill(db, 1500); fill(db, 5);
        ok(alone(file).n >= 1500, '…而且真的在自己落盘', alone(file));
        const db2 = open(file); ck.attach(db2, file);
        ok(auto(db2) === 1000, '之后新开的连接也照旧自己落盘'); db2.close();
        await ck.stop(); db.close();

        const f2 = path.join(tmp, 'd.db'), d2 = open(f2), l2 = [];
        const c2 = createCheckpointer({ log: (...a) => l2.push(a.join(' ')), opts: { everyMs: 1e9, deadMs: 250 } });
        c2.attach(d2, f2);
        await until(() => auto(d2) === 0);
        ok(await until(() => auto(d2) === 1000) && l2.some((x) => /很久没消息/.test(x)), '很久没消息(卡死了)→ 改回自动落盘', [auto(d2), l2]);
        await c2.stop(); d2.close();

        // 接不了的:内存库 / 不是 WAL / 没有库 / 线程打不开文件
        const c3 = createCheckpointer({}), mem = new Database(':memory:'), del = new Database(path.join(tmp, 'e.db'));
        ok(c3.attach(mem, ':memory:') === false && c3.attach(del, path.join(tmp, 'e.db')) === false && c3.attach(null, 'x') === false && c3._worker() === null, '内存库 / 不是 WAL / 没有库:不管,也不起线程');
        await c3.stop(); mem.close(); del.close();
        const f4 = path.join(tmp, 'f.db'), d4 = open(f4), l4 = [];
        const c4 = createCheckpointer({ log: (...a) => l4.push(a.join(' ')) });
        c4.attach(d4, path.join(tmp, '没有这个文件.db'));
        ok(await until(() => l4.length > 0) && auto(d4) === 1000, '后台打不开这个文件 → 照旧自己落盘', l4);
        await c4.stop(); d4.close();
    }

    console.log('⑤ 退出前 flush:只留主文件一个也不丢');
    {
        const file = path.join(tmp, 'g.db'), db = open(file);
        const ck = createCheckpointer({ opts: { everyMs: 5 } });   // 后台几乎一直在搬,和 flush 抢
        ck.attach(db, file);
        await until(() => auto(db) === 0);
        let n = 0, good = 0;
        for (let i = 0; i < 25; i++) { fill(db, 120); n += 120; const r = ck.flush(db), a = alone(file); if (r && a.n === n && a.good && size(file + '-wal') === 0) good++; await sleep(7); }
        ok(good === 25, '后台正在搬的时候 flush 也搬得干净(25 次)', good);
        await ck.stop(); db.close();
    }

    console.log('⑥ 写到一半强杀');
    {
        let okN = 0, handed = 0; const bad = [];
        for (let i = 0; i < 6; i++) {
            const file = path.join(tmp, 'k' + i + '.db');
            const c = fork(SELF, ['child', file], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
            let last = 0, on = false;
            c.on('message', (m) => { last = m.id; on = on || m.on; });
            await until(() => on && last > 200, 15000);
            await sleep(40 + i * 67);
            const gone = new Promise((r) => c.once('exit', r));
            c.kill('SIGKILL'); await gone;
            const d = new Database(file), n = d.prepare('SELECT count(*) c, max(id) m FROM t').get(), good = d.pragma('integrity_check', { simple: true }) === 'ok';
            d.close();
            if (on) handed++;
            if (good && n.c === n.m && n.m >= last && n.c % 20 === 0) okN++; else bad.push([n, last, good]);
        }
        ok(okN === 6 && handed === 6, '6 次强杀:库没坏、说写好了的都在、没有写了一半的一批', bad);
    }

    console.log('⑦ server.js 接线');
    {
        const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
        ok(/dbCheckpoint\.attach\(cacheManager\.db, CACHE_DB_FILE\)/.test(src), 'cache.db 交给后台');
        ok((src.match(/onOpen: \(db\) => \{ if \(dbCheckpoint\) dbCheckpoint\.attach\(db, TITLE_INDEX_DB_FILE\); \}/g) || []).length === 2, 'title-index.db 的两个连接都交给后台');
        const ex = (/process\.on\('exit', \(\) => \{[^\n]*cacheManager\.db\.close\(\)[^\n]*/.exec(src) || [''])[0];
        ok(ex.indexOf('dbCheckpoint.flush(cacheManager.db)') > 0 && ex.indexOf('flush(') < ex.indexOf('.close()'), '退出时先 flush 再 close', ex);
        for (const m of ['title-index', 'title-alias']) ok(/if \(o\.onOpen\)/.test(fs.readFileSync(path.join(ROOT, 'lib', m, 'index.js'), 'utf8')), 'lib/' + m + ' 打开库时叫 onOpen');
    }

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* Windows 上偶尔还占着 */ }
    console.log('\n' + (fail ? '❌' : '✅') + ' db-checkpoint-test: ' + pass + ' 通过, ' + fail + ' 失败');
    process.exit(fail ? 1 : 0);
}
