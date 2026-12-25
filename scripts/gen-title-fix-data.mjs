// 生成 lib/title-fix/data.js:字 → 全部读音(不带声调)+ 多音字最常用的读音 + 繁 → 简 单字表。
//   要先装两个只在生成时用的包:npm i --no-save pinyin-pro opencc-js(装在别处就用 NODE_PATH 指过去)
//   node scripts/gen-title-fix-data.mjs
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const { pinyin } = require('pinyin-pro');
const OpenCC = require('opencc-js');
const hk = OpenCC.Converter({ from: 'hk', to: 'cn' });
const tw = OpenCC.Converter({ from: 'tw', to: 'cn' });

const by = new Map();    // 读音 → 字串
const main = new Map();  // 多音字:最常用的读音不是按字母排第一个的 → 单独记(pinyin-pro 给的第一个读音就是最常用的)
const add = (m, k, c) => m.set(k, (m.get(k) || '') + c);
const t2s = [];
for (let cp = 0x3400; cp <= 0x9FFF; cp++) {
    if (cp > 0x4DBF && cp < 0x4E00) continue;
    const c = String.fromCodePoint(cp);
    const r = [...new Set(pinyin(c, { multiple: true, type: 'array', toneType: 'none' })
        .map((s) => s.replace(/ü/g, 'v').toLowerCase()).filter((s) => /^[a-z]+$/.test(s) && s !== c))];
    for (const s of r) add(by, s, c);
    if (r.length > 1 && r.slice().sort()[0] !== r[0]) add(main, r[0], c);
    const a = hk(c), b = tw(c), s = a !== c ? a : b;
    if (s !== c && [...s].length === 1) t2s.push(c + s);
}
const pack = (m) => [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => k + ':' + v).join(';');
const head = "'use strict';\n// 自动生成,别手改:node scripts/gen-title-fix-data.mjs(要先 npm i --no-save pinyin-pro opencc-js)\n" +
    '// PY:读音 → 有这个读音的字(不带声调,ü 写成 v;多音字每个读音都列),数据来自 pinyin-pro(MIT)\n' +
    '// MAIN:多音字里,最常用的读音不是按字母排第一个的那些(行 → xing,不是 hang)\n' +
    '// T2S:繁体字 + 对应的简体字,两个一组,数据来自 OpenCC(Apache-2.0)\n';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'title-fix', 'data.js');
fs.writeFileSync(out, head + 'module.exports = {\n    PY: ' + JSON.stringify(pack(by)) + ',\n    MAIN: ' + JSON.stringify(pack(main)) + ',\n    T2S: ' + JSON.stringify(t2s.join('')) + '\n};\n');
console.log(`读音 ${by.size} 个,常用读音单记 ${[...main.values()].join('').length} 字,繁简 ${t2s.length} 对 → ${out}`);
