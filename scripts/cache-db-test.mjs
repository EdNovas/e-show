// SQLite 数据库文件:Docker 里常见的几种挂法 / 写法都要能用,用不了时后台要说真正的原因。临时目录里起真正的 server.js,不联网。
//   ① cache.db 是目录(宿主机没有这个文件,Docker 会建成目录)→ 库放在目录里,后台能存设置,重启还在
//   ② CACHE_TYPE 的值带了看不见的空格 / 引号 / 大写 → 照样认
//   ③ cache.db 不是数据库文件 → 网站照常能开,后台写出原因,原文件不动
//   ④ CACHE_TYPE=json / 没设 → 后台说现在是 json
//   ⑤ 正常停掉后只留下 cache.db 一个文件(只挂了单个文件的容器重建)→ 刚存的设置还在
// 用法: node scripts/cache-db-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-db-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0, port = 20000 + Math.floor(Math.random() * 20000);
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  ✗ ' + m); } };

function site(name) {
    const d = path.join(tmp, name);
    fs.mkdirSync(d);
    for (const f of ['server.js', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(d, f));
    for (const f of ['lib', 'public']) fs.symlinkSync(path.join(ROOT, f), path.join(d, f), 'junction');
    fs.writeFileSync(path.join(d, 'db.json'), '{"sites":[]}');
    return d;
}
// Windows 上发不了 SIGTERM → 让子进程自己触发一次;没人接 = 当场强杀,和系统默认一样来不及收尾
const MAIN = "process.on('message', () => { if (!process.emit('SIGTERM')) process.kill(process.pid, 'SIGKILL'); }); require(require('path').resolve('server.js'));";
async function boot(d, cacheType) {
    const p = ++port, env = Object.assign({}, process.env, {
        NODE_PATH, PORT: String(p), ADMIN_TOKEN: 'adm', TMDB_API_KEY: 'x', CACHE_TYPE: cacheType, HOME_SOURCE: '',
        TITLE_INDEX_DISABLE: '1', CALENDAR_DISABLE: '1', LIVE_TV_DISABLED: '1', FAV_CHECK_DISABLE: '1', HOT_PLAYLISTS_DISABLE: '1', SHORTS_DISABLE: '1',
    });
    if (cacheType === undefined) delete env.CACHE_TYPE;
    const c = spawn(process.execPath, ['-e', MAIN], { cwd: d, env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    let err = ''; c.stderr.on('data', (b) => { err += b; });
    const gone = new Promise((r) => c.once('exit', r)), base = 'http://127.0.0.1:' + p;
    let up = false;
    for (let i = 0; i < 300 && !up && c.exitCode === null; i++) { try { up = (await fetch(base + '/api/config')).ok; } catch (e) { } if (!up) await sleep(100); }
    if (!up) throw new Error('没起来: ' + err.slice(0, 400));
    const src = async (source) => {
        const r = await fetch(base + '/api/admin/home-source', { method: source ? 'POST' : 'GET', headers: { 'x-admin-token': 'adm', 'content-type': 'application/json' }, body: source && JSON.stringify({ source }) });
        return Object.assign({ st: r.status }, await r.json());
    };
    return { src, stop: () => { c.send('stop'); return gone; }, kill: () => { c.kill('SIGKILL'); return gone; } };
}

const cases = [
    async () => {
        const d = site('dir'); fs.mkdirSync(path.join(d, 'cache.db'));
        let s = await boot(d, 'sqlite'); const a = await s.src();
        ok(a.dbOk && a.dbWhy === '' && a.saved === null, '① cache.db 是目录:数据库要能用 ' + JSON.stringify(a));
        ok((await s.src('tmdb')).saved === 'tmdb', '① 后台能存设置');
        await s.kill();
        ok(fs.statSync(path.join(d, 'cache.db', 'cache.db')).isFile(), '① 库放在目录里');
        s = await boot(d, 'sqlite'); ok((await s.src()).saved === 'tmdb', '① 强杀后重启,设置还在'); await s.kill();
    },
    ...[['看不见的空格', 'sqlite' + String.fromCharCode(160)], ['引号', '"sqlite"'], ['大写', ' SQLite ']].map(([n, v], i) => async () => {
        const s = await boot(site('odd' + i), v); ok((await s.src()).dbOk, '② CACHE_TYPE 带' + n + ':照样认'); await s.kill();
    }),
    async () => {
        const d = site('bad'), f = path.join(d, 'cache.db'), junk = 'not a database '.repeat(400); fs.writeFileSync(f, junk);
        const s = await boot(d, 'sqlite'), a = await s.src(), b = await s.src('tmdb');
        ok(!a.dbOk && a.dbWhy.includes('CACHE_TYPE 是 sqlite') && a.dbWhy.includes('not a database'), '③ 文件坏了:后台说真正的原因 ' + a.dbWhy);
        ok(b.st === 503 && b.error.includes('not a database'), '③ 存不了时也说原因 ' + JSON.stringify(b));
        await s.kill(); ok(fs.readFileSync(f, 'utf8') === junk, '③ 原文件不动');
    },
    ...[['json', 'json'], ['没设', undefined]].map(([n, v], i) => async () => {
        const s = await boot(site('json' + i), v), a = await s.src(); ok(!a.dbOk && a.dbWhy.includes('现在是 json'), '④ CACHE_TYPE ' + n + ':' + a.dbWhy); await s.kill();
    }),
    async () => {
        const d = site('wal'); let s = await boot(d, 'sqlite'); await s.src('tmdb'); const code = await s.stop();
        ok(code === 0, '⑤ 收到停止信号:自己退出 ' + code);
        for (const x of ['-wal', '-shm']) fs.rmSync(path.join(d, 'cache.db' + x), { force: true });
        s = await boot(d, 'sqlite'); ok((await s.src()).saved === 'tmdb', '⑤ 只留 cache.db 一个文件,刚存的设置还在'); await s.kill();
    },
];
await Promise.all(cases.map((f) => f().catch((e) => { fail++; console.log('  ✗ ' + e.message); })));
for (const n of fs.readdirSync(tmp)) for (const f of ['lib', 'public']) fs.unlinkSync(path.join(tmp, n, f));   // 先拆联接,别顺着删到仓库里
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(`cache-db-test: ${pass} 过, ${fail} 不过`);
process.exit(fail ? 1 : 0);
