// 生成简繁转换的两份表(数据来自 OpenCC,Apache-2.0;opencc-js 是 MIT):
//   ① public/libs/js/zh-hant.js 里 /*DATA*/ … /*END*/ 之间那段:简 → 繁(台湾用字,OpenCC cn → tw,不换台湾惯用词)
//      单字表 + 词组表。词组只留「逐字换会换错」的(头发 → 頭髮 不是 頭發、干净 → 乾淨 不是 幹淨),全收的话 1MB 多
//   ② lib/title-fix/hans-data.js:繁 → 简 单字表,只收「简体里不用的字」(不在 GB2312 里,比如 慶 / 餘 / 後 / 幹);
//      著 / 乾 / 吒 这类简体也照样用的字不收(名著、乾隆、哪吒),搜索时只要词里有一个 ② 里的字才转
//   要先装生成时才用的包:npm i --no-save opencc-js
//   node scripts/gen-zh-hant-data.mjs
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const OpenCC = require('opencc-js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const s2tw = OpenCC.Converter({ from: 'cn', to: 'tw' });
const hk2s = OpenCC.Converter({ from: 'hk', to: 'cn' });
const tw2s = OpenCC.Converter({ from: 'tw', to: 'cn' });

const BMP_HAN = /^[㐀-䶿一-鿿]$/;
const isBmp = (s) => !/[\ud800-\udfff]/.test(s);

// ---------- ① 简 → 繁 ----------
const CH = new Map();
for (let cp = 0x3400; cp <= 0x9fff; cp++) {
    if (cp > 0x4dbf && cp < 0x4e00) continue;
    const c = String.fromCodePoint(cp), t = s2tw(c);
    if (t !== c && t.length === 1 && BMP_HAN.test(t)) CH.set(c, t);
}
const naive = (s) => { let o = ''; for (const c of s) o += CH.get(c) || c; return o; };

// 词组候选:OpenCC 简 → 繁那几张表里所有两个字以上的词
const cand = new Set();
const addDict = (groups) => {
    for (const g of groups) for (const d of g) {
        for (const ent of String(d).split('|')) {
            const k = ent.split(' ')[0];
            if (k && [...k].length >= 2 && isBmp(k)) cand.add(k);
        }
    }
};
addDict(OpenCC.Locale.from.cn);
addDict(OpenCC.Locale.to.tw);

// 和网页里一样的最长匹配(按首字分桶,长的先试)
function makeConv(phr) {
    const by = new Map();
    for (const [k, v] of phr) { const a = by.get(k[0]) || []; a.push([k, v]); by.set(k[0], a); }
    for (const a of by.values()) a.sort((x, y) => y[0].length - x[0].length);
    return (s) => {
        let o = '';
        for (let i = 0; i < s.length;) {
            const a = by.get(s[i]);
            let hit = null;
            if (a) for (const [k, v] of a) if (s.startsWith(k, i)) { hit = [k, v]; break; }
            if (hit) { o += hit[1]; i += hit[0].length; continue; }
            o += CH.get(s[i]) || s[i];
            i++;
        }
        return o;
    };
}

// 先收逐字换会错的;再反复把「被收进来的短词截错了的长词」也收进来,直到候选词全都换对
const PH = new Map();
for (const k of cand) {
    const want = s2tw(k);
    if (isBmp(want) && want.length === k.length && naive(k) !== want) PH.set(k, want);
}
for (let round = 0; round < 6; round++) {
    const conv = makeConv(PH);
    let added = 0;
    for (const k of cand) {
        if (PH.has(k)) continue;
        const want = s2tw(k);
        if (!isBmp(want) || want.length !== k.length) continue;
        if (conv(k) !== want) { PH.set(k, want); added++; }
    }
    if (!added) break;
}
// (和 OpenCC 换出来长度不一样的词上面已经跳过:网页按位置换,长度变了会对不齐)
// 换过的字再换一遍不能变(轮播复制出来的卡片、代码把页面上的字读出来再写回去,都会让同一段字被换第二次):
//   干扰 → 干擾 里的「干」单字表会换成「幹」,所以「干擾」本身也收成一个词,原样不动;收到再换一遍一个字都不变为止
for (let round = 0; round < 6; round++) {
    const conv = makeConv(PH);
    let added = 0;
    for (const v of [...PH.values()]) {
        if (PH.has(v) || conv(v) === v) continue;
        PH.set(v, v);
        added++;
    }
    if (!added) break;
}
{
    const conv = makeConv(PH);
    let bad = 0, unstable = 0;
    for (const k of cand) {
        const want = s2tw(k);
        if (!isBmp(want) || want.length !== k.length) continue;
        const got = conv(k);
        if (got !== want) bad++;
        if (conv(got) !== got) unstable++;
    }
    console.log(`自检:候选词换错 ${bad} 个,换第二遍会变 ${unstable} 个`);
}
const chStr = [...CH].map(([k, v]) => k + v).join('');
const phStr = [...PH].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => k + ' ' + v).join('|');

const rtFile = path.join(ROOT, 'public', 'libs', 'js', 'zh-hant.js');
const rt = fs.readFileSync(rtFile, 'utf8');
const A = '/*DATA*/', B = '/*END*/';
const i = rt.indexOf(A), j = rt.indexOf(B);
if (i < 0 || j < i) throw new Error('zh-hant.js 里找不到 /*DATA*/ … /*END*/');
const block = A + '\n    var CH = ' + JSON.stringify(chStr) + ';\n    var PH = ' + JSON.stringify(phStr) + ';\n    ' + B;
fs.writeFileSync(rtFile, rt.slice(0, i) + block + rt.slice(j + B.length));

// ---------- ② 繁 → 简(搜索用) ----------
const gb = new Set();
const dec = new TextDecoder('gbk');
for (let hi = 0xb0; hi <= 0xf7; hi++) for (let lo = 0xa1; lo <= 0xfe; lo++) {
    const c = dec.decode(new Uint8Array([hi, lo]));
    if (c.length === 1 && c !== '�') gb.add(c);
}
if (gb.size < 6700) throw new Error('GB2312 字表只有 ' + gb.size + ' 个字,这台机器的 Node 可能没带完整 ICU');
// GB2312 里 OpenCC 也会换的 18 个字:么 乾 著 薹 拚 捱 吒(哪吒)徵 夥 榘 袷 麴 麽 简体照样用,留着不收;
//   这几个其实是繁体写法(简体写 后 / 于 / 烟 / 折 / 糖),收:
for (const c of '後於菸摺醣') gb.delete(c);
const t2s = [];
for (let cp = 0x3400; cp <= 0x9fff; cp++) {
    if (cp > 0x4dbf && cp < 0x4e00) continue;
    const c = String.fromCodePoint(cp);
    if (gb.has(c)) continue;
    const a = hk2s(c), b = tw2s(c), s = a !== c ? a : b;
    if (s !== c && s.length === 1 && BMP_HAN.test(s)) t2s.push(c + s);
}
const hansFile = path.join(ROOT, 'lib', 'title-fix', 'hans-data.js');
fs.writeFileSync(hansFile, "'use strict';\n// 自动生成,别手改:node scripts/gen-zh-hant-data.mjs(要先 npm i --no-save opencc-js)\n" +
    '// 繁体字 + 对应的简体字,两个一组;只收简体里不用的字(不在 GB2312 里),数据来自 OpenCC(Apache-2.0)\n' +
    'module.exports = ' + JSON.stringify(t2s.join('')) + ';\n');

console.log(`简→繁:单字 ${CH.size} 个,词组 ${PH.size} 个(候选 ${cand.size}),表 ${(Buffer.byteLength(chStr + phStr) / 1024).toFixed(0)}KB → ${rtFile}`);
console.log(`繁→简(搜索):${t2s.length} 对 → ${hansFile}`);
