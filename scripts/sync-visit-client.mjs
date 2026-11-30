#!/usr/bin/env node
// 把 lib/visitor-log/client.js(没登录访客的来访记录脚本,唯一源文件)同步进 public/index.html、public/tv/index.html 的
//   <script>/*<dg-visit>*/ … /*</dg-visit>*/</script> 之间(SEO 页由 lib/seo 的外壳运行时内联,不用同步)。
//   node scripts/sync-visit-client.mjs          写进去(按每个文件自己的换行:CRLF 的文件写 CRLF)
//   node scripts/sync-visit-client.mjs --check  只检查,不一致 / 缺标记退出 1,不写文件
// 改了 client.js 必跑;scripts/visitor-client-test.mjs 也会用同一套逻辑检查是否同步。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const START = '/*<dg-visit>*/';
export const END = '/*</dg-visit>*/';
export const CLIENT = path.join(ROOT, 'lib/visitor-log/client.js');
export const TARGETS = ['public/index.html', 'public/tv/index.html'].map((f) => path.join(ROOT, f));

// client.js 去掉 BOM、首尾空白;换行统一成 \n
export function clientSource(file = CLIENT) {
    let s = fs.readFileSync(file, 'utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    s = s.replace(/\r\n?/g, '\n').trim();
    if (/<\/script|<!--/i.test(s)) throw new Error('client.js 里不能出现 </script 或 <!--(会提前闭合内联的 <script>)');
    if (!s.startsWith('/*dg-visit*/')) throw new Error('client.js 要以 /*dg-visit*/ 开头(SEO 测试靠它认出这段脚本)');
    return s;
}

// 文件里 CRLF 多于单独的 LF 就算 CRLF 文件
export const isCrlf = (html) => {
    const crlf = (html.match(/\r\n/g) || []).length;
    return crlf > (html.match(/\n/g) || []).length - crlf;
};

// → { html: 同步后的全文, inSync: 原来就一致 } | { error }
export function applyTo(html, js) {
    const a = html.indexOf(START);
    if (a < 0) return { error: '缺开始标记 ' + START };
    if (html.indexOf(START, a + START.length) >= 0) return { error: '开始标记出现了不止一次' };
    const b = html.indexOf(END, a + START.length);
    if (b < 0) return { error: '缺结束标记 ' + END };
    const body = isCrlf(html) ? js.replace(/\n/g, '\r\n') : js;
    const out = html.slice(0, a + START.length) + body + html.slice(b);
    return { html: out, inSync: out === html };
}

function main(argv) {
    const check = argv.includes('--check');
    let js;
    try { js = clientSource(); } catch (e) { console.error('✗ ' + e.message); return 1; }
    const plans = [];
    for (const f of TARGETS) {
        const rel = path.relative(ROOT, f).replace(/\\/g, '/');
        if (!fs.existsSync(f)) { console.error('✗ ' + rel + ' 不存在'); return 1; }
        const r = applyTo(fs.readFileSync(f, 'utf8'), js);
        if (r.error) { console.error('✗ ' + rel + ':' + r.error + '(要先在 <head> 里放 <script>' + START + END + '</script>)'); return 1; }
        plans.push({ f, rel, r });
    }
    let bad = 0;
    for (const { f, rel, r } of plans) {
        if (r.inSync) { console.log('✓ ' + rel + ' 已同步'); continue; }
        if (check) { bad++; console.error('✗ ' + rel + ' 和 client.js 不一致(跑 node scripts/sync-visit-client.mjs)'); continue; }
        fs.writeFileSync(f, r.html);
        console.log('✎ ' + rel + ' 已写入');
    }
    return bad ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
