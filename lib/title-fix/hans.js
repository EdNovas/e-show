'use strict';
// 🈶 繁体搜索词 → 简体:资源站片名基本都是简体,搜索是 LIKE '%词%',「慶餘年」搜不到「庆余年」。
//   toHans(s) → 换成简体的词;词里一个「简体里不用的繁体字」都没有(慶 / 餘 / 後 / 幹 这类,不在 GB2312 里)就原样返回:
//   著 / 乾 / 夥 这类简体也照样用的字不算(名著、乾隆照原样搜),简体用户的词一个字都不会被改。
//   表在 hans-data.js(scripts/gen-zh-hant-data.mjs 从 OpenCC 生成),和 core.js 纠错用的 T2S 不是一份:那份是比较用的,收得宽
const RAW = require('./hans-data');

let map = null;
function table() {
    if (map) return map;
    map = new Map();
    for (let i = 0; i + 1 < RAW.length; i += 2) map.set(RAW[i], RAW[i + 1]);
    return map;
}

function toHans(s) {
    const str = typeof s === 'string' ? s : String(s == null ? '' : s);
    if (!/[㐀-鿿]/.test(str)) return str;
    const m = table();
    let out = '', hit = false;
    for (const c of str) {
        const t = m.get(c);
        if (t) { out += t; hit = true; } else out += c;
    }
    return hit ? out : str;
}

module.exports = { toHans };
