// [adult] TG 频道片源回归:node scripts/tg-test.mjs
//   签名(成人站 lib/adult/tg.js ↔ 中转 tg-relay/lib/common.js 两份算法一致、播放器 _isTgUrl 认得出)/ 配文整理 / 收不收 /
//   频道停用(频道名命中、未成年比例)/ 经假中转走真目录入库 / 闸门详情签名 / 中转的 Range、分块缓存、限流解析
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const TGL = require(path.join(ROOT, 'lib/adult/tg.js'));
const RC = require(path.join(ROOT, 'tg-relay/lib/common.js'));
const adult = require(path.join(ROOT, 'lib/adult'));
const { createCatalog } = require(path.join(ROOT, 'lib/site-catalog'));
const { createAdultGate } = require(path.join(ROOT, 'lib/adult-gate'));
const Database = require('better-sqlite3');

let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 600))); } };
const SECRET = 'test-secret-0123456789';
const NOW = 1795400000;   // 秒
const ENV = { ADULT_TG_RELAY: 'https://relay.example.com', ADULT_TG_SECRET: SECRET, ADULT_TG_CHANNELS: 'TS88158:伪娘:120, ntong_1:女同, https://t.me/s/AI538, bad-name, ts88158' };

// ---------- 1. 配置 ----------
{
    const cfg = TGL.config(ENV);
    ok(cfg.on, 'config on', cfg.problems);
    ok(cfg.channels.length === 3, '频道去重 / 坏名字丢掉 / t.me 链接认得', cfg.channels);
    const ts = cfg.channels.find((c) => c.ch === 'TS88158');
    ok(ts && ts.cls === '伪娘' && ts.minSec === 120 && ts.key === 'tg_ts88158', '频道:分类 + 最短秒', ts);
    const nt = cfg.channels.find((c) => c.ch === 'ntong_1');
    ok(nt && nt.cls === '女同' && nt.minSec === 180, '默认最短 180 秒', nt);
    ok(cfg.channels.some((c) => c.ch === 'AI538' && c.cls === ''), 't.me/s/xxx 链接', cfg.channels);
    // 多个分类词:+ / 、 / 同一项里空格隔开(非频道名的词接到分类后面);空格隔开的纯频道名表照旧
    const chs = (s) => TGL.config({ ...ENV, ADULT_TG_CHANNELS: s }).channels.map((c) => c.ch + ':' + c.cls + ':' + c.minSec).join(' | ');
    ok(chs('JpSub01:日本+中文字幕') === 'JpSub01:日本+中文字幕:180', '多分类:+', chs('JpSub01:日本+中文字幕'));
    ok(chs('JpSub01:日本、中文字幕:300') === 'JpSub01:日本+中文字幕:300', '多分类:、', chs('JpSub01:日本、中文字幕:300'));
    ok(chs('JpSub01:日本 中文字幕, ntong_1:女同') === 'JpSub01:日本+中文字幕:180 | ntong_1:女同:180', '多分类:空格(不再把"中文字幕"丢了)', chs('JpSub01:日本 中文字幕, ntong_1:女同'));
    ok(chs('JpSub01:日本 中文字幕 ntong_1:女同') === 'JpSub01:日本+中文字幕:180 | ntong_1:女同:180', '多分类:空格后带冒号的是下一个频道', chs('JpSub01:日本 中文字幕 ntong_1:女同'));
    ok(chs('JpSub01:日本 中文字幕:300,ntong_1') === 'JpSub01:日本+中文字幕:300 | ntong_1::180', '多分类:空格 + 最短秒', chs('JpSub01:日本 中文字幕:300,ntong_1'));
    ok(chs('TS88158 ntong_1\nAI538') === 'TS88158::180 | ntong_1::180 | AI538::180', '空格 / 换行隔开的频道表照旧', chs('TS88158 ntong_1\nAI538'));
    ok(chs('TS88158 中文字幕, ntong_1') === 'TS88158::180 | ntong_1::180', '没写分类的频道后面跟的词不当分类(防手滑)', chs('TS88158 中文字幕, ntong_1'));
    ok(!TGL.config({ ADULT_TG_RELAY: 'relay.example.com', ADULT_TG_SECRET: SECRET, ADULT_TG_CHANNELS: 'abcd' }).on, '中转不是 http(s) → 不启用');
    ok(!TGL.config({ ADULT_TG_RELAY: 'https://r.x', ADULT_TG_SECRET: 'short', ADULT_TG_CHANNELS: 'abcd' }).on, '密钥太短 → 不启用');
    ok(TGL.config({ ...ENV, ADULT_TG_MIN_SEC: '300' }).channels.find((c) => c.ch === 'ntong_1').minSec === 300, 'ADULT_TG_MIN_SEC');
    const tg = TGL.createTg(ENV);
    const sites = tg.sites();
    ok(sites.length === 3 && sites.every((s) => s.family === 'tg' && s.strict === true && s.search === false && s.crawl === false && /^https:\/\/relay\.example\.com\/api\/list\?ch=/.test(s.api)), 'TG 站:严格站、不搜、不走 maccms 爬虫', sites);
    tg.setKilled('tg_ai538', 'x');
    ok(tg.sites().length === 2 && !tg.sites().some((s) => s.key === 'tg_ai538'), '停用的频道不在站点表里');
    ok(TGL.createTg({}).sites().length === 0, '没配 = 空表');
}

// ---------- 2. 签名:两份算法一致 + 中转验得过 + 播放器认得出 ----------
{
    for (const [kind, ch, id, exp] of [['v', 'TS88158', 1, NOW + 100], ['t', 'ntong_1', 987654, TGL.THUMB_EXP], ['v', 'AI538', 42, NOW]]) {
        ok(TGL.sign(SECRET, kind, ch, id, exp) === RC.sign(SECRET, kind, ch, id, exp), '两边签名一致 ' + kind + ch);
    }
    ok(RC.sign(SECRET, 'v', 'TS88158', 1, 5) === RC.sign(SECRET, 'v', 'ts88158', 1, 5), '频道名不分大小写');
    const s = RC.sign(SECRET, 'v', 'TS88158', 7, NOW + 60);
    ok(RC.verify(SECRET, 'v', 'TS88158', '7', String(NOW + 60), s, NOW), 'verify 正常');
    ok(!RC.verify(SECRET, 'v', 'TS88158', '8', String(NOW + 60), s, NOW), '换消息 id 不行');
    ok(!RC.verify(SECRET, 't', 'TS88158', '7', String(NOW + 60), s, NOW), '视频签名不能当封面用');
    ok(!RC.verify(SECRET, 'v', 'TS88158', '7', String(NOW + 60), s, NOW + 61), '过期不行');
    ok(!RC.verify(SECRET + 'x', 'v', 'TS88158', '7', String(NOW + 60), s, NOW), '密钥不同不行');
    ok(!RC.verify(SECRET, 'v', '../etc', '7', String(NOW + 60), s, NOW), '频道名非法不行');
    const cfg = TGL.config(ENV);
    const pu = TGL.playUrl(cfg, 'TS88158', '123', NOW);
    const u = new URL(pu);
    ok(Number(u.searchParams.get('e')) % 3600 === 0 && Number(u.searchParams.get('e')) >= NOW + TGL.PLAY_TTL, '到期按整点、至少 48h', pu);
    ok(RC.verify(SECRET, 'v', 'TS88158', '123', u.searchParams.get('e'), u.searchParams.get('s'), NOW), '中转验得过成人站签的播放地址');
    ok(TGL.playUrl(cfg, 'TS88158', '123', NOW) === TGL.playUrl(cfg, 'TS88158', '123', NOW + 30), '同一小时内地址不变(浏览器缓存得住)');
    const tu = new URL(TGL.thumbUrl(cfg, 'TS88158', '123'));
    ok(/^\/t\/TS88158\/123\.jpg$/.test(tu.pathname) && tu.searchParams.get('v') === '2' && RC.verify(SECRET, 't', 'TS88158', '123', tu.searchParams.get('e'), tu.searchParams.get('s'), NOW), '封面地址:长期有效、带 v=2 缓存破除、中转验得过', tu.href);
    ok(TGL.TG_RULES >= 6, 'TG_RULES 已升级到 >=6(文件名取片名 + 跨页/前置配文补齐 + 纯无字无标题收录)', TGL.TG_RULES);
    ok(TGL.signPlayUrls(cfg, '正片$tg://TS88158/123', NOW) === '正片$' + pu, 'tg:// → 签名地址');
    ok(TGL.signPlayUrls(cfg, '第1集$https://x.com/a.m3u8', NOW) === '第1集$https://x.com/a.m3u8', '别的地址不动');
    // 卡片预览片地址(/p/,签名种类 p:拿播放 / 封面的签名换不来)
    const pvu = new URL(TGL.previewOf(cfg, '正片$tg://TS88158/123', NOW));
    ok(pvu.pathname === '/p/TS88158/123' && RC.verify(SECRET, 'p', 'TS88158', '123', pvu.searchParams.get('e'), pvu.searchParams.get('s'), NOW), '预览片地址:中转验得过', pvu.href);
    ok(!RC.verify(SECRET, 'v', 'TS88158', '123', pvu.searchParams.get('e'), pvu.searchParams.get('s'), NOW), '预览片签名不能拿去取整个视频');
    ok(TGL.previewOf(cfg, '正片$https://x.com/a.m3u8', NOW) === '' && TGL.previewOf({ on: false }, '正片$tg://TS88158/1', NOW) === '', '不是 tg:// / 没启用 → 没有预览片');
    // 播放器的 _isTgUrl 和长片起播看门狗(从 index.html 抽出来)
    const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
    const m = html.match(/_isTgUrl\(u\) \{ return typeof u === 'string' && (\/\^.*?\$\/)\.test\(u\); \}/);
    ok(!!m, 'index.html 里有 _isTgUrl');
    ok(/startWdMs = isTgPlay \? 45000 : 14000/.test(html) && /isTgPlay && !v\.error && v\.networkState === 2 && tgExtends < 3/.test(html), 'index.html:TG 长片看门狗首轮 45s + 加载中延展');
    if (m) {
        const re = new Function('return ' + m[1])();
        ok(re.test(pu), '_isTgUrl 认得签名地址', pu);
        ok(!re.test('https://relay.example.com/v/TS88158/123'), '_isTgUrl:没签名不算');
        ok(!re.test('https://cdn.example.com/v/abc/index.m3u8'), '_isTgUrl:普通地址不算');
        ok(!re.test('tg://TS88158/123'), '_isTgUrl:没签名的 tg:// 不算');
    }
    // 中转路由认得签名地址的路径
    const relaySrc = fs.readFileSync(path.join(ROOT, 'tg-relay/server.js'), 'utf8');
    const rm = relaySrc.match(/const m = (\/\^\\\/\(\[vtp\]\).*?\$\/)\.exec\(u\.pathname\);/);
    ok(!!rm, '中转 server.js 的路由正则');
    if (rm) {
        const re = new Function('return ' + rm[1])();
        ok(re.test(new URL(pu).pathname) && re.test(tu.pathname) && re.test(pvu.pathname), '中转路由认得播放 / 封面 / 预览片地址');
    }
}

// ---------- 3. Range ----------
{
    const r = RC.parseRange;
    ok(JSON.stringify(r('bytes=0-', 1000)) === '[0,999]', 'bytes=0-');
    ok(JSON.stringify(r('bytes=100-199', 1000)) === '[100,199]', 'bytes=a-b');
    ok(JSON.stringify(r('bytes=900-5000', 1000)) === '[900,999]', '超过结尾截到结尾');
    ok(JSON.stringify(r('bytes=-100', 1000)) === '[900,999]', '最后 n 字节');
    ok(r('bytes=1000-', 1000) === false && r('bytes=5-4', 1000) === false, '越界 → 416');
    ok(r('items=0-1', 1000) === null && r('', 1000) === null, '不认得的 Range → 整个文件');
}

// ---------- 4. 配文整理 ----------
{
    const c1 = TGL.cleanCaption('#伪娘 #tscd #雌堕 #人妖 黑丝伪娘小姐姐被大屌狠狠插入 真的好爽');
    ok(c1.meaningful && c1.tags.join() === '伪娘,tscd,雌堕,人妖' && !/#/.test(c1.body), '标签拆出来、正文留下', c1);
    ok(!TGL.cleanCaption('#伪娘 #人妖 #tscd').meaningful, '只有标签 = 没正文');
    ok(!TGL.cleanCaption('https://t.me/abcde @somechannel 🔥🔥🔥').meaningful, '只有链接 / @ / 表情 = 没正文');
    const c2 = TGL.cleanCaption('🥰【独家系列】极品伪娘颜值很高 想看完整无码版？点击加入会员，解锁全部精彩内容！\n频道:@abcd');
    ok(c2.meaningful && !/会员|频道|解锁/.test(c2.body) && /极品伪娘/.test(c2.body), '引流话术后面整段丢', c2.body);
    const c3 = TGL.cleanCaption('Hot femboy gets fucked hard\n#femboy');
    ok(c3.meaningful && c3.tags[0] === 'femboy', '英文正文');
    ok(!TGL.cleanCaption('投稿: @xxxx\n商务: @yyyy').meaningful, '只有投稿 / 商务行 = 没正文');
}

// ---------- 5. 收不收 ----------
{
    const cfg = TGL.config(ENV);
    const ch = cfg.channels.find((c) => c.ch === 'TS88158');
    const base = { id: 5, date: NOW, text: '#伪娘 黑丝伪娘在酒店自慰 射了好多', dur: 637, w: 1280, h: 720, mime: 'video/mp4', thumb: true };
    const a = TGL.toVod(cfg, ch, base, '伪娘');
    ok(a.ok && a.counted, '正常的收', a);
    ok(a.vod.vod_play_url === '正片$tg://TS88158/5' && a.vod.vod_duration === '10:37' && a.vod.type_name === '伪娘' && a.vod.vod_tag === '伪娘', '条目字段', a.vod);
    ok(/^https:\/\/relay\.example\.com\/t\/TS88158\/5\.jpg\?e=.*&v=2$/.test(a.vod.vod_pic), '封面 = 中转封面地址(带 v=2)');
    const noTh = TGL.toVod(cfg, ch, Object.assign({}, base, { thumb: false }), '伪娘');
    ok(noTh.ok && /^https:\/\/relay\.example\.com\/t\/TS88158\/5\.jpg\?e=.*&v=2$/.test(noTh.vod.vod_pic), '无自带缩略图(thumb:false)也生成 /t/ 地址供中转抽帧补图', noTh.vod);
    const b = TGL.toVod(cfg, ch, Object.assign({}, base, { dur: 60 }), '伪娘');
    ok(!b.ok && b.counted && b.reason === 'tg:short', '太短不收(但算进比例)', b);
    const c = TGL.toVod(cfg, ch, Object.assign({}, base, { mime: 'video/x-matroska', name: 'a.mkv' }), '伪娘');
    ok(!c.ok && c.counted && c.reason === 'tg:mime', 'mkv 不收');
    // 用户 2026-11-24:只有标签也收(标签当片名过硬过滤、算比例);片名带消息号,一个字都没有的才不收
    const d = TGL.toVod(cfg, ch, Object.assign({}, base, { text: '#锅包柚 #伪娘 #男娘 #TS极品 #TS 109V' }), '伪娘');
    ok(d.ok && d.counted && d.vod.vod_name === '锅包柚 伪娘 男娘 TS极品 TS · 109V #5' && d.vod.vod_tag === '锅包柚,伪娘,男娘,TS极品,TS', '只有标签:收,片名 = 标签 + 剩下几个字 + 消息号', d.vod);
    // 用户 2026-12-22:一个字都没有 / 纯数字标签 / 只有链接和引流 / 机器文件名 → 以「无标题 #<id>」收录并归入频道分类,但 counted=false(不稀释未成年比例分母)
    for (const t of ['', '   ', '#2023 #12', 'https://t.me/abcde @somechannel 🔥🔥🔥', '投稿: @xxxx\n商务: @yyyy']) {
        const e = TGL.toVod(cfg, ch, Object.assign({}, base, { text: t }), '伪娘');
        ok(e.ok && !e.counted && e.vod.vod_name === '无标题 #5' && e.vod.type_name === '伪娘' && e.vod.tg_untitled === 1,
            '纯无文字视频 → 收为「无标题 #5」且归入频道分类,counted=false 不稀释比例: ' + JSON.stringify(t), e);
    }
    const shortNoText = TGL.toVod(cfg, ch, Object.assign({}, base, { text: '', dur: 60 }), '伪娘');
    ok(!shortNoText.ok && !shortNoText.counted && shortNoText.reason === 'tg:short', '纯无文字但太短的视频仍不收(tg:short)');
    // 视频文件名(msg.name)提取真实片名 / 番号,机器文件名排除,违规文件名照样过硬过滤
    for (const badFn of ['VID_20251201_183012.mp4', 'IMG_4821.MOV', 'document_59128374123.mp4', 'wx_camera_1701234567.mp4',
        'v0200fg10000c1234567890abcdef.mp4', 'a8f3e29c1b4d7081e9f0a1b2c3d4e5f6.mp4', '11月28日 (1)(15).mp4', '52721 TG频道@TBBAD.mp4', '高清完整版.mp4']) {
        ok(TGL.cleanFileName(badFn) === null, '机器/日期/纯数字文件名排除: ' + badFn);
    }
    const fnVod1 = TGL.toVod(cfg, ch, Object.assign({}, base, { text: '', name: '(EROTICA)性感泳装 发表会 #中文 TG频道@TBBAD.mp4' }), '伪娘');
    ok(fnVod1.ok && fnVod1.counted && fnVod1.vod.vod_name === '(EROTICA)性感泳装 发表会' && fnVod1.vod.vod_tag === '中文' && !fnVod1.vod.tg_untitled,
        '无配文但文件名有片名+#标签:提取真实片名与标签,去掉 TG频道@引流尾巴', fnVod1.vod);
    const fnVod2 = TGL.toVod(cfg, ch, Object.assign({}, base, { text: '#中文字幕', name: 'SSIS-600.mp4' }), '日本+中文字幕');
    ok(fnVod2.ok && fnVod2.counted && fnVod2.vod.vod_name === 'SSIS-600' && fnVod2.vod.vod_tag === '中文字幕',
        '配文只有 #标签 + 文件名是真实番号:用番号做片名并合并配文标签', fnVod2.vod);
    const fnBad = TGL.toVod(cfg, ch, Object.assign({}, base, { text: '', name: '极品萝莉学生妹自拍.mp4' }), '伪娘');
    const PM0 = require(path.join(ROOT, 'lib/adult/policy.js'));
    ok(fnBad.counted && !PM0.checkItem(fnBad.vod, { strict: true, strictFloor: false, siteTrust: false }).ok,
        '文件名里的违规词照样被硬过滤拦截并计入未成年比例', fnBad.vod);
    const g1 = TGL.toVod(cfg, ch, Object.assign({}, base, { gid: '123' }), '伪娘'), g2 = TGL.toVod(cfg, ch, Object.assign({}, base, { id: 6, gid: '123' }), '伪娘');
    ok(g1.vod.vod_name === '黑丝伪娘在酒店自慰 射了好多 #5' && g2.vod.vod_name === '黑丝伪娘在酒店自慰 射了好多 #6' && a.vod.vod_name === '黑丝伪娘在酒店自慰 射了好多', '相册里共用配文的片名带消息号(不然按片名并成一部);单条不带(能和资源站按片名合并)', [g1.vod.vod_name, a.vod.vod_name]);
    const TT = require(path.join(ROOT, 'lib/adult/title.js'));
    ok(TT.parseTitle(g1.vod.vod_name, '伪娘').titleKey !== TT.parseTitle(g2.vod.vod_name, '伪娘').titleKey && !TT.parseTitle(d.vod.vod_name, '伪娘').code, '消息号让片名键各不相同,也不被当成番号');
    const m = TGL.toVod(cfg, ch, Object.assign({}, base, { text: '#伪娘 #萝莉' }), '伪娘');
    const PM = require(path.join(ROOT, 'lib/adult/policy.js'));
    ok(m.counted && !PM.checkItem(m.vod, { strict: true, strictFloor: false, siteTrust: false }).ok, '只有标签的照样过硬过滤(#萝莉 拦)');
    ok(TGL.toVod(cfg, ch, Object.assign({}, base, { mime: 'video/quicktime' }), '伪娘').ok, 'mov 收');
    ok(TGL.hms(3725) === '1:02:05' && TGL.hms(59) === '0:59', 'hms');
    const U = require(path.join(ROOT, 'lib/site-catalog/util.js'));
    ok(U.parseDur(TGL.hms(637)) === 637 && U.parseDur(TGL.hms(3725)) === 3725, '目录 parseDur 读得回 hms');
    ok(a.vod.tg_fsize === 0 && TGL.toVod(cfg, ch, Object.assign({}, base, { size: 123456789 }), '伪娘').vod.tg_fsize === 123456789, '条目带文件字节数(认同一个文件用)');
    ok(a.vod.tg_res === '1280x720' && a.vod.tg_gid === '' && g1.vod.tg_gid === '123', '条目带分辨率和相册组号', { a: [a.vod.tg_res, a.vod.tg_gid], g1: g1.vod.tg_gid });
    const solo = TGL.toVod(cfg, ch, Object.assign({}, base, { gid: '999' }), '伪娘', { album: false });
    ok(solo.vod.vod_name === '黑丝伪娘在酒店自慰 射了好多' && solo.vod.tg_gid === '', '单视频图文贴(album:false)不加消息号、不记相册组号', solo.vod);
}

// ---------- 5b. 片名(TG_RULES 3,用户 2026-11-25):括号里的标签算正文、字段行 / 分隔线不当片名、带上编号 ----------
{
    const cfg = TGL.config(ENV);
    const ch = cfg.channels.find((c) => c.ch === 'TS88158');
    const nm = (text, extra) => TGL.toVod(cfg, ch, Object.assign({ id: 27, date: NOW, text, dur: 637, mime: 'video/mp4' }, extra || {}), '伪娘').vod.vod_name;
    ok(nm('【#欧美女主调教私奴虐阳】\n编号：#OS2023111002\n女主：#Alora #Alika\n出品：#CBT\n标签：#欧美FEMDOM') === '【欧美女主调教私奴虐阳】 OS2023111002', '括号里的标签留字 + 编号接在后面(不再是「【 】 编号」)', nm('【#欧美女主调教私奴虐阳】\n编号：#OS2023111002'));
    ok(nm('标题:美妖化为中间插头了\n#伪娘') === '美妖化为中间插头了', '去掉「标题:」');
    ok(nm('标题:护士伪娘遭主人龟头虐后猛入 简介:可爱伪娘肉棒被撸到崩溃 标签') === '护士伪娘遭主人龟头虐后猛入', '一行几个字段:片名到下一个字段名为止');
    ok(!/─/.test(nm('◤硬邦邦◢  \n───────  \n博主：#czu\n\n简评：散步时掀裙子好刺激')), '分隔线不进片名', nm('◤硬邦邦◢  \n───────  \n博主：#czu\n\n简评：散步时掀裙子好刺激'));
    ok(nm('伪娘:莹 国产人妖母狗莹内射精后舔食自己的精液~') === '伪娘:莹 国产人妖母狗莹内射精后舔食自己的精液~', '不认识的"xx:"开头照样是正文');
    ok(nm('#人夫伪娘 #人妖 #熟女\n\n只要能让其进入到喉咙 应该能吞下很长的肉棒') === '只要能让其进入到喉咙 应该能吞下很长的肉棒', '普通配文片名不变');
    const S = require(path.join(ROOT, 'lib/site-catalog/tg-same.js'));
    ok(S.similarTitle('最美韩国ts逆天颜值公主极品闺蜜▌Sugar▌3P爆肏极品小妹_双头龙互插嫩鲍后庭', '最美韩TS逆天颜值公主极品闺蜜Sugar 3P狂肏小骚妹双头龙互插嫩鲍后庭谁更浪 #20') > 0, '相似片名:改了几个字');
    ok(S.similarTitle('女王调教胖奴_边操边撸双重刺激很享受', '标题:超美的妖妖时诗君君黑丝女王调教胖奴_边操边撸双重刺激很享受 #88') > 0, '相似片名:一边前面多了博主名 / 标题: / 消息号');
    ok(S.similarTitle('伪娘户外露出', '眼镜伪娘户外露出') === 0 && S.similarTitle('浴室play浴室play', '古风伪娘御姐Bela浴室play,坐在浴缸里搔首弄姿') === 0, '泛标题(太短)不算');
    ok(S.similarTitle('伪娘Kyla最新视频完整版(1V,18min)已更新', '伪娘Kyla最新视频完整版(2V,共60min)已更新') === 0, '数字对不上不算(1V / 2V)');
    ok(S.similarTitle('黑丝伪娘小姐姐酒店里被大屌猛操 第一部', '黑丝伪娘小姐姐酒店里被大屌猛操 第二部') === 0 && S.similarTitle('黑丝伪娘小姐姐酒店里被大屌猛操 上集', '黑丝伪娘小姐姐酒店里被大屌猛操 下集') === 0, '上下集 / 第几部不算');
    ok(S.stripMsgNo('伪娘 人妖 #123') === '伪娘 人妖' && S.stripMsgNo('第2部') === '第2部', 'stripMsgNo 只去末尾的 #消息号');
    // v4 纯函数:引流套话 / 同模板不同博主 / 末尾集号 / 括号上下集 / 防 MD5 微调 / 裁剪改写重发
    ok(S.similarTitle('所有完整版已上传会员频道', '全部完整版已上传会员频道') === 0, '纯引流套话片名不算相似');
    ok(S.similarTitle('预览剪辑,伪娘林婉佳最新视频完整版(36V)已更新至 频道. [共36V]', '预览剪辑,伪娘萱十七已订阅,最新视频完整版(36V,共181min)已更新至 频道. [共36V]') === 0, '同模板不同博主不算相似');
    ok(S.similarTitle('预览剪辑,星野みつき已订阅,最新视频完整版(2V,共13min)已更新至 频道. [共23V]', '预览剪辑,伪娘星野みつき已订阅,最新视频完整版(2V,共13min)已更新至 频道. [共23V]') > 0, '同模板同博主跨频道算相似');
    ok(S.similarTitle('伪娘小甜甜肉丝高跟职业装约炮', '伪娘小甜甜肉丝高跟职业装约炮3') === 0, '末尾裸集号不同不算相似');
    ok(S.similarTitle('七夕企划-代驾艳遇变情夫(上)', '七夕企划-代驾艳遇变情夫(下)') === 0 && S.similarTitle('黑丝伪娘小姐姐酒店里被大屌猛操', '黑丝伪娘小姐姐酒店里被大屌猛操 第二部') === 0, '括号上下集 / 单边第几部不算相似');
    ok(S.nearFile({ fsz: 2e8, dur: 280, res: '' }, { fsz: 2e8, dur: 280, res: '' }), 'nearFile:字节与秒数完全一致');
    ok(S.nearFile({ fsz: 2e8, dur: 280, res: '720x960' }, { fsz: 2e8 + 16, dur: 280, res: '720x960' }), 'nearFile:同秒同分辨率差 16B(防 MD5 微调)算同一个文件');
    ok(!S.nearFile({ fsz: 2e8, dur: 280, res: '' }, { fsz: 2e8 + 16, dur: 280, res: '' }), 'nearFile:缺分辨率时差 16B 不并');
    ok(!S.nearFile({ fsz: 2e8, dur: 280, res: '720x960' }, { fsz: 2e8 + 1723, dur: 280, res: '720x960' }), 'nearFile:差 1723B(不同 CBR 视频)不算');
    const rpA = {
        dur: 631, fsz: 340119000, res: '1280x720', gid: '', tags: '人妖,男娘,药娘',
        name: '快来看这个极品骚货!纯情药娘被男娘大姐姐从后面死死顶住,暴力扩肛把屁眼操得稀烂',
        body: '快来看这个极品骚货!纯情药娘被男娘大姐姐从后面死死顶住,那根大屌直接暴力扩肛,把屁眼和骚穴操得稀烂。看着这只贱狗被调教到雌堕,一边流口水一边求饶。',
    };
    const rpB = {
        dur: 628, fsz: 338644000, res: '1280x720', gid: '', tags: '男娘,药娘,人妖',
        name: '快来看看这个骚到没边的极品!药娘小贱货被男娘大姐姐从后方死死顶住,暴力撕开屁眼',
        body: '快来看看这个骚到没边的极品!药娘小贱货被男娘大姐姐从后方死死顶住,那根大屌直接暴力撕开屁眼,把骚穴操得稀烂。看着这只贱狗被调教到彻底雌堕,口水顺着嘴角流。',
    };
    ok(S.sameRepost(rpA, rpB), 'sameRepost:裁剪 3 秒 + 同分辨率同码率 + 同标签 + AI 改写文案 → 认出是重发');
    ok(S.sameRepost(rpA, Object.assign({}, rpB, { tags: '别的标签' })), 'sameRepost:高正文重合 + 同分辨率同码率(标签略有变化)也能认出');
    ok(!S.sameRepost(rpA, Object.assign({}, rpB, { res: '1920x1080' })), 'sameRepost:分辨率不同不算');
    ok(!S.sameRepost(rpA, Object.assign({}, rpB, { fsz: 310000000 })), 'sameRepost:码率差 >0.5% 不算');
    ok(!S.sameRepost(rpA, Object.assign({}, rpB, { dur: 615, fsz: Math.round(340119000 * 615 / 631) })), 'sameRepost:时长差 >10 秒不算');
    ok(!S.sameRepost(Object.assign({}, rpA, { gid: 'g1' }), Object.assign({}, rpB, { gid: 'g1' })), 'sameRepost:同一多视频相册不算');
    ok(!S.sameRepost(rpA, {
        dur: 629, fsz: Math.round(340119000 * 629 / 631), res: '1280x720', gid: '', tags: '欧美,熟女,皮靴',
        name: '这欧美熟女大胸长腿穿着皮靴在客厅里给肌肉男口交深喉',
        body: '这欧美熟女大胸长腿穿着皮靴在客厅里给肌肉男口交深喉,口水流得满地都是,最后在沙发上各种姿势猛干到虚脱。',
    }), 'sameRepost:同分辨率同码率 CBR 但内容和标签都不同 → 不误并');
    ok(!S.sameRepost(
        { dur: 181, fsz: 50000000, res: '1080x1920', gid: '', tags: '伪娘,男娘', name: '预览剪辑,伪娘辣辣姜不辣最新视频《教练与学员》完整版(2V,共23min)已更新至 频道. [共119V]', body: '预览剪辑,伪娘辣辣姜不辣最新视频《教练与学员》完整版(2V,共23min)已更新至 频道. [共119V]' },
        { dur: 182, fsz: 50276000, res: '1080x1920', gid: '', tags: '伪娘,男娘', name: '预览剪辑,伪娘辣辣姜不辣最新视频完整版:教练哄骗人妻(1V,25min)已更新至 频道. [共120V]', body: '预览剪辑,伪娘辣辣姜不辣最新视频完整版:教练哄骗人妻(1V,25min)已更新至 频道. [共120V]' },
    ), 'sameRepost:预览模板不同更新不算重发');
    ok(!S.sameRepost(
        Object.assign({}, rpA, { name: 'DWD-108 ' + rpA.name }),
        Object.assign({}, rpB, { name: 'CMF-006 ' + rpB.name }),
    ), 'sameRepost:番号不同不算重发');
}

// ---------- 6. 经假中转走真目录:收 / 拦 / 停用 / 进度 ----------
const captions = {
    good: (i) => '#伪娘 #人妖 黑丝伪娘小姐姐第' + i + '部 酒店里被大屌猛操',
    minor: '#伪娘 萝莉装男娘穿黑丝自慰 射了好多',
};
function mkRelay() {
    const calls = [];
    const flags = { warm404: false };
    const chans = {
        TS88158: { info: { title: '伪娘男娘TS人妖 精品收藏', about: '', members: 41736, top: 30 }, msgs: [] },
        ntong_1: { info: { title: '萝莉女同合集', about: '', members: 100, top: 3 }, msgs: [] },
        AI538: { info: { title: '🌈TS人妖CD伪娘甄选阁', about: '', members: 9920, top: 400 }, msgs: [] },
    };
    for (let i = 1; i <= 30; i++) {
        const m = { id: i, date: NOW - 86400 * (40 - i), text: captions.good(i), dur: 600 + i, w: 1280, h: 720, mime: 'video/mp4', thumb: true, size: 1e8 };
        if (i === 7) m.dur = 60;                    // 太短
        if (i === 8) m.text = '';                     // 一个字都没有
        if (i === 10) m.text = '#伪娘博主小美 #人妖';     // 只有标签:照样收
        if (i === 9) m.text = captions.minor;         // 未成年:1 条(< 2 条,不停用;这一条被硬过滤拦)
        chans.TS88158.msgs.push(m);
    }
    chans.ntong_1.msgs.push({ id: 1, date: NOW, text: '女同百合 姐姐们在床上互相舔', dur: 900, mime: 'video/mp4', thumb: true });
    for (let i = 1; i <= 160; i++) {
        const m = { id: i, date: NOW - 86400, text: captions.good(i), dur: 700, mime: 'video/mp4', thumb: true };
        if (i >= 120 && i % 10 === 0) { m.text = captions.minor; m.dur = 30; }   // 第 2 页 4 条预告片带未成年(4/160 = 2.5%):太短本来不收,照样算进比例
        chans.AI538.msgs.push(m);
    }
    const fetch = async (url, opts) => {
        const u = new URL(url);
        calls.push(u.pathname + u.search);
        const auth = (opts && opts.headers && opts.headers.authorization) || '';
        const json = (code, j) => ({ ok: code === 200, status: code, json: async () => j });
        if (auth !== 'Bearer ' + SECRET) return json(401, { error: 'UNAUTHORIZED' });
        if (u.pathname === '/api/health') return json(200, { ok: true, usable: 1, streams: 2, cache: { chunks: 3, bytes: 3 * 1048576, cap: 800 * 1073741824 }, fromTg: 5, fromCache: 1, accounts: [{ name: 'a1', ok: true, floodSec: 0, active: 1, served: 9, errors: 0 }, { name: 'a2', ok: false, dead: 'SESSION_REVOKED', floodSec: 0, active: 0, served: 0, errors: 2 }] });
        if (u.pathname === '/api/warm') return flags.warm404 ? json(404, { error: 'NOT_FOUND' }) : json(200, { ok: true, on: true, queued: (u.searchParams.get('ids') || '').split(',').length, have: 0 });
        const ch = u.searchParams.get('ch');
        const c = chans[ch];
        if (!c) return json(404, { error: 'USERNAME_NOT_OCCUPIED' });
        if (u.pathname === '/api/msg') {
            const m = c.msgs.find((x) => x.id === Number(u.searchParams.get('id')));
            return m ? json(200, { ok: true, ch, item: m }) : json(404, { error: 'NOT_VIDEO' });
        }
        const after = Number(u.searchParams.get('after')) || 0, limit = Number(u.searchParams.get('limit')) || 100;
        const rows = c.msgs.filter((m) => m.id > after).slice(0, limit);
        const next = rows.length ? rows[rows.length - 1].id : after;
        return json(200, { ok: true, ch, info: u.searchParams.get('info') === '1' ? c.info : null, next, done: rows.length < limit, items: rows });
    };
    return { fetch, calls, chans, flags };
}
{
    const relay = mkRelay();
    const tg = TGL.createTg(ENV);
    const db = new Database(':memory:');
    let now = NOW * 1000;
    const logs = [];
    const cat = createCatalog({ db, getSites: () => tg.sites(), adult, httpGet: async () => { throw new Error('no maccms'); }, log: (m) => logs.push(m), env: {}, now: () => now, sleep: async () => { }, tg, fetch: relay.fetch });
    await cat.tgKick();
    const rows = (site) => db.prepare('SELECT * FROM adult_items WHERE site=?').all(site);
    const ts = rows('tg_ts88158');
    // 30 条:7 太短、8 没正文(收为「无标题 #8」且归入伪娘分类,不计入 st.n)、9 未成年(被硬过滤拦)→ 收 28
    ok(ts.length === 28, 'TS88158 收 28 条(含无标题 #8)', { n: ts.length, logs: logs.slice(-5) });
    ok(ts.every((r) => /^正片\$tg:\/\/TS88158\/\d+$/.test(r.play_url)), '库里存 tg://(不存签名地址)');
    ok(!ts.some((r) => ['7', '9'].includes(String(r.vod_id))), '太短 / 未成年 都不在库里');
    const t8 = ts.find((r) => String(r.vod_id) === '8');
    const w8 = t8 ? db.prepare('SELECT name, bucket, tags FROM adult_works WHERE wk=?').get(t8.wk) : null;
    ok(t8 && w8 && w8.name === '无标题 #8' && w8.bucket === 'trans' && /(^|,)trans(,|$)/.test(w8.tags),
        '无配文视频收为「无标题 #8」(消息号不被剥掉),并自动继承频道分类与标签(trans)', { t8, w8 });
    const t10 = ts.find((r) => String(r.vod_id) === '10');
    ok(t10 && t10.name === '伪娘博主小美 人妖 #10', '只有标签的帖子收进来,片名带消息号', t10 && t10.name);
    ok(ts.every((r) => /^https:\/\/relay\.example\.com\/t\/TS88158\//.test(r.pic)), '封面是中转地址');
    const meta = (k) => { const r = db.prepare('SELECT v FROM adult_meta WHERE k=?').get(k); return r ? JSON.parse(r.v) : null; };
    const st = meta('tg:tg_ts88158');
    ok(st && st.cur === 30 && st.n === 29 && st.minor === 1, '进度:拉到 30、有正文 29 条、未成年 1 条', st);
    // ntong_1:频道名命中 → 停用
    ok(meta('admin:tg-kill:tg_ntong_1') && rows('tg_ntong_1').length === 0, '频道名命中硬过滤 → 停用、一条不收', meta('admin:tg-kill:tg_ntong_1'));
    // AI538:第 2 页里 4 条未成年(就算本来太短不收)→ 停用,第 1 页收的也删掉
    ok(meta('admin:tg-kill:tg_ai538') && rows('tg_ai538').length === 0, '未成年 ≥2 条且 ≥2% → 停用并删掉已收的', { kill: meta('admin:tg-kill:tg_ai538'), n: rows('tg_ai538').length });
    ok(logs.some((l) => /AI538 已停用.*删掉已收的 100 条/.test(l)), '第 1 页收的 100 条被删', logs.filter((l) => /AI538/.test(l)));
    ok(!tg.sites().some((s) => s.key === 'tg_ai538' || s.key === 'tg_ntong_1'), '停用的频道不再出现在站点表');
    ok(logs.some((l) => /AI538 已停用/.test(l)), '停用写日志');
    // 作品页:TG 线路有播放地址(tg://),过了 3 天也有
    const wk = ts[0].wk;
    let w = await cat.work(wk);
    ok(w && w.sources && w.sources[0] && /tg:\/\/TS88158\//.test(w.sources[0].vod_play_url || ''), '作品页给 tg:// 地址', w && w.sources);
    now += 5 * 86400e3;
    w = await cat.work(wk);
    ok(w && w.sources[0] && /tg:\/\//.test(w.sources[0].vod_play_url || ''), '5 天后照样给(TG 不受 3 天限制)');
    // 第二轮:从 30 往后拉;新帖子进来
    relay.chans.TS88158.msgs.push({ id: 31, date: NOW, text: captions.good(31), dur: 800, mime: 'video/mp4', thumb: true });
    relay.calls.length = 0;
    await cat.tgKick();
    ok(relay.calls.some((c) => /ch=TS88158&after=30&/.test(c)), '第二轮从上次的进度往后拉', relay.calls);
    ok(!relay.calls.some((c) => /ch=AI538|ch=ntong_1/.test(c)), '停用的频道不再去拉', relay.calls);
    ok(rows('tg_ts88158').length === 29, '新帖子收进来');
    const sts = cat.tgStatus();
    ok(sts.length === 3 && sts.find((x) => x.ch === 'AI538').killed && sts.find((x) => x.ch === 'TS88158').cur === 31, 'tgStatus', sts);
    const sTs = sts.find((x) => x.ch === 'TS88158'), sAi = sts.find((x) => x.ch === 'AI538');
    ok(sTs.items === 29 && sAi.items === 0, '后台:收录数 = 库里还在的线路(停用的删光 = 0)', { ts: sTs.items, ai: sAi.items });
    ok(sTs.sk.short === 1 && !sTs.sk.notext && sTs.rej === 1 && sTs.cls === '伪娘' && !sTs.err && sTs.at > 0, '后台:累计 太短 / 入库被拦,配置的分类(纯无字已直接收录)', sTs);
    ok(/^未成年 \d+\/\d+$/.test(sAi.killed) && sAi.killedAt > 0, '后台:停用原因和时间', sAi);
    const info = await cat.tgInfo();
    ok(info.on === true && !info.problems.length && info.relay === 'https://relay.example.com' && !JSON.stringify(info).includes(SECRET), '后台:配置齐、给中转地址、不带密钥', info);
    ok(info.account && info.account.ok && info.account.usable === 1 && info.account.accounts.length === 2 && info.account.accounts[1].dead === 'SESSION_REVOKED', '后台:中转账号状态', info.account);
    const offInfo = await createCatalog({ db: new Database(':memory:'), getSites: () => [], adult, httpGet: async () => { throw new Error('x'); }, log: () => { }, env: {}, tg: TGL.createTg({ ADULT_TG_RELAY: 'https://relay.example.com' }), fetch: relay.fetch }).tgInfo();
    ok(offInfo.on === false && offInfo.problems.some((p) => /ADULT_TG_CHANNELS/.test(p)) && offInfo.problems.some((p) => /ADULT_TG_SECRET/.test(p)) && offInfo.account === null, '后台:没配齐说缺哪个', offInfo);
    // 用户 2026-11-24:TG 不强制审查级 filter → 干净的帖子能进推荐位(严格站的拦截规则照旧:上面未成年那条照样拦)
    ok(tg.sites().every((s) => s.strict === true && s.strictFloor === false), 'TG 站:strict 拦截照旧、strictFloor:false');
    const revs = db.prepare("SELECT COUNT(*) n FROM adult_items WHERE site='tg_ts88158' AND COALESCE(review,'') <> ''").get().n;
    ok(revs === 0, 'TG 干净帖子审查级为空(能进首页 / 相关 / 刷一刷 / 猜你喜欢)', revs);
    const wrev = db.prepare("SELECT COUNT(*) n FROM adult_works w WHERE w.wk IN (SELECT wk FROM adult_items WHERE site='tg_ts88158') AND COALESCE(w.review,'') <> ''").get().n;
    ok(wrev === 0, 'TG 作品审查级为空', wrev);
    // 收录规则升级(TGL.TG_RULES):已经读到头的频道从头再读一遍,计数重算(不翻倍)、线路不重复
    {
        const stOld = meta('tg:tg_ts88158');
        ok(stOld.rv === TGL.TG_RULES, '进度里记着收录规则版本', stOld);
        db.prepare('UPDATE adult_meta SET v=? WHERE k=?').run(JSON.stringify(Object.assign({}, stOld, { rv: 1 })), 'tg:tg_ts88158');
        relay.calls.length = 0;
        await cat.tgKick(true);
        const st2 = meta('tg:tg_ts88158');
        ok(relay.calls.some((c) => /ch=TS88158&after=0&/.test(c)) && st2.rv === TGL.TG_RULES && st2.cur === 31 && st2.n === stOld.n && st2.minor === stOld.minor, '规则升级:从头再读,计数重算不翻倍', { calls: relay.calls, st2, stOld });
        ok(rows('tg_ts88158').length === 29 && logs.some((l) => /TS88158:收录规则改到 v\d+,从头再读一遍/.test(l)), '规则升级:线路不重复、写日志');
        relay.calls.length = 0;
        await cat.tgKick(true);
        ok(relay.calls.some((c) => /ch=TS88158&after=31&/.test(c)), '升级完之后照常往后拉', relay.calls);
    }
    // 重启(新的 tg 实例):停用状态从库里读回来
    const tg2 = TGL.createTg(ENV);
    const cat2 = createCatalog({ db, getSites: () => tg2.sites(), adult, httpGet: async () => { throw new Error('x'); }, log: () => { }, env: {}, now: () => now, sleep: async () => { }, tg: tg2, fetch: relay.fetch });
    await cat2.tgKick();
    ok(!tg2.sites().some((s) => s.key === 'tg_ai538'), '重启后停用照旧');
    // 用户 2026-11-24:env 里频道分类标错了,改了重启 → 已收的要按新分类改过来(从头再读一遍,原地更新)
    {
        const restart = (chs) => {
            const t = TGL.createTg(Object.assign({}, ENV, { ADULT_TG_CHANNELS: chs }));
            const lg = [];
            return { lg, c: createCatalog({ db, getSites: () => t.sites(), adult, httpGet: async () => { throw new Error('x'); }, log: (m) => lg.push(m), env: {}, now: () => now, sleep: async () => { }, tg: t, fetch: relay.fetch }) };
        };
        const dropCfg = () => { const s = meta('tg:tg_ts88158'); delete s.cfgCls; db.prepare('UPDATE adult_meta SET v=? WHERE k=?').run(JSON.stringify(s), 'tg:tg_ts88158'); };
        const b0 = rows('tg_ts88158').map((r) => r.bucket);
        ok(meta('tg:tg_ts88158').cfgCls === '伪娘', '进度里记着配置的分类', meta('tg:tg_ts88158'));
        // 旧进度(没记 cfgCls)、分类没变 → 不重读
        dropCfg();
        relay.calls.length = 0;
        let r = restart('TS88158:伪娘:120');
        await r.c.tgKick(true);
        ok(relay.calls.some((c) => /ch=TS88158&after=31&/.test(c)) && meta('tg:tg_ts88158').cfgCls === '伪娘', '旧进度、分类没变:照常往后拉,补记分类', relay.calls);
        // 改分类 → 从头再读,已收的原地改分类 / 大类,条数不变
        relay.calls.length = 0;
        r = restart('TS88158:欧美:120');
        await r.c.tgKick(true);
        let ts2 = rows('tg_ts88158');
        ok(relay.calls.some((c) => /ch=TS88158&after=0&/.test(c)) && r.lg.some((l) => /TS88158:分类改成「欧美」,从头再读一遍/.test(l)), '改分类:从头再读、写日志', { calls: relay.calls, lg: r.lg });
        ok(ts2.length === 29 && ts2.every((x) => x.type_name === '欧美') && ts2.some((x, i) => x.bucket !== b0[i]), '改分类:已收的改成新分类和大类、不重复', ts2.map((x) => [x.type_name, x.bucket]).slice(0, 3));
        ok(meta('tg:tg_ts88158').cur === 31 && meta('tg:tg_ts88158').cfgCls === '欧美', '改分类:读完进度回到原处', meta('tg:tg_ts88158'));
        relay.calls.length = 0;
        await r.c.tgKick(true);
        ok(relay.calls.some((c) => /ch=TS88158&after=31&/.test(c)), '改完之后照常往后拉', relay.calls);
        // 用户 2026-11-24:一个频道多个分类词(日本 中文字幕)→ 大类按规则表先命中的、标签全要
        r = restart('TS88158:日本 中文字幕:120');
        await r.c.tgKick(true);
        ts2 = rows('tg_ts88158');
        const wtags = db.prepare(`SELECT tags FROM adult_works WHERE wk=?`).get(ts2[0].wk).tags || '';
        ok(ts2.length === 29 && ts2.every((x) => x.type_name === '日本+中文字幕' && x.bucket === 'jp_subbed') && /(^|,)subbed(,|$)/.test(wtags), '多分类词:日本·中文字幕大类 + 中字标签', { b: ts2.map((x) => [x.type_name, x.bucket]).slice(0, 2), wtags });
        // 部署前就改过(旧进度没记 cfgCls,库里分类名对不上)→ 也从头再读
        dropCfg();
        relay.calls.length = 0;
        r = restart('TS88158:伪娘:120');
        await r.c.tgKick(true);
        ts2 = rows('tg_ts88158');
        ok(relay.calls.some((c) => /ch=TS88158&after=0&/.test(c)) && ts2.every((x) => x.type_name === '伪娘') && ts2.map((x) => x.bucket).join() === b0.join(), '旧进度、库里分类对不上:从头再读改回来', ts2.map((x) => [x.type_name, x.bucket]).slice(0, 3));
    }

    // 用户 2026-11-24:新收录的帖子(3 天内、真进了库的)交给中转预做预览片;老帖子 / 太短 / 被硬过滤拦的不交;旧中转没有 /api/warm 不影响同步
    {
        ok(!relay.calls.some((c) => c.startsWith('/api/warm')), '老帖子(历史 / 重读)从来没交给中转预做');
        const nowS = Math.floor(now / 1000);
        relay.chans.TS88158.msgs.push(
            { id: 40, date: nowS - 3600, text: captions.good(40), dur: 800, mime: 'video/mp4', thumb: true, size: 1e8 + 40 },
            { id: 41, date: nowS - 3600, text: '#伪娘 酒店偷拍 隔壁情侣', dur: 800, mime: 'video/mp4', thumb: true, size: 1e8 + 41 },
            { id: 42, date: nowS - 3600, text: captions.good(42), dur: 30, mime: 'video/mp4', thumb: true, size: 1e8 + 42 },
            { id: 43, date: nowS - 5 * 86400, text: captions.good(43), dur: 800, mime: 'video/mp4', thumb: true, size: 1e8 + 43 },
            { id: 44, date: nowS - 60, text: captions.good(44), dur: 900, mime: 'video/mp4', thumb: true, size: 1e8 + 44 });
        relay.calls.length = 0;
        await cat2.tgKick(true);
        const wc = relay.calls.filter((c) => c.startsWith('/api/warm'));
        ok(wc.length === 1 && /^\/api\/warm\?ch=TS88158&ids=40,44$/.test(wc[0]), '只交 3 天内、真收进库的(偷拍被拦 / 太短 / 5 天前的不交)', relay.calls);
        ok(rows('tg_ts88158').some((r) => String(r.vod_id) === '43') && !rows('tg_ts88158').some((r) => String(r.vod_id) === '41'), '5 天前的照样收,只是不预做;偷拍的没进库');
        relay.flags.warm404 = true;
        relay.chans.TS88158.msgs.push({ id: 45, date: nowS - 60, text: captions.good(45), dur: 900, mime: 'video/mp4', thumb: true, size: 1e8 + 45 });
        relay.calls.length = 0;
        await cat2.tgKick(true);
        ok(relay.calls.some((c) => c.startsWith('/api/warm')) && meta('tg:tg_ts88158').cur === 45 && rows('tg_ts88158').some((r) => String(r.vod_id) === '45'), '中转是旧版本(/api/warm 404):同步照常', meta('tg:tg_ts88158'));
        relay.flags.warm404 = false;
    }

    // ---------- 7. 闸门:作品页 / 详情给签名地址 ----------
    const gate = createAdultGate({
        adult, allSites: () => tg2.sites(), tg: tg2, catalog: () => cat2, env: {},
        cache: { get: () => null, set: () => { } }, authConfigured: () => false, ownToken: () => false, isBanned: () => false,
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = relay.fetch;
    try {
        const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; } };
        await gate.detailGet({ query: { site_key: 'tg_ts88158', id: '5' } }, res);
        const d = res.body && res.body.list && res.body.list[0];
        ok(res.code === 200 && d && /^正片\$https:\/\/relay\.example\.com\/v\/TS88158\/5\?e=\d+&s=/.test(d.vod_play_url), '详情:签名播放地址', res);
        // 2026-11-24 线上:消息号正则漏了反斜杠(/^[1-9]d{0,11}$/)→ ≥10 的帖子详情全 404,起播慢一点重试就"线路无法播放"
        for (const id of ['12', '30']) {
            const r = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; } };
            await gate.detailGet({ query: { site_key: 'tg_ts88158', id } }, r);
            const dd = r.body && r.body.list && r.body.list[0];
            ok(r.code === 200 && dd && new RegExp('/v/TS88158/' + id + '\\?e=').test(dd.vod_play_url), '详情:两位数消息号也给签名地址 #' + id, r);
        }
        // 作品接口:TG 线路带 _pv(卡片预览片的签名地址)
        {
            const routes = {};
            gate.register(new Proxy({}, { get: (_, m) => (p, ...h) => { if (typeof p === 'string' && h.length) routes[String(m) + ' ' + p] = h[h.length - 1]; } }));
            const wr = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; } };
            await routes['get /api/catalog/work']({ query: { k: wk }, headers: {} }, wr);
            const src = wr.body && wr.body.sources && wr.body.sources.find((x) => x.site_key === 'tg_ts88158');
            ok(wr.code === 200 && src && /^https:\/\/relay\.example\.com\/p\/TS88158\/\d+\?e=\d+&s=[A-Za-z0-9_-]{24}$/.test(src._pv || ''), '作品接口:TG 线路带预览片地址 _pv', src && src._pv);
            const PVJ = require(path.join(ROOT, 'public/adult/preview.js'));
            ok(PVJ.pickLines(wr.body, { mse: false }).length === 1 && PVJ.pickLines(wr.body)[0].mp4 === src._pv, 'preview.js 认得这个 _pv(没有 MSE 也能用)');
        }
        const res2 = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; } };
        await gate.detailGet({ query: { site_key: 'tg_ts88158', id: '9' } }, res2);
        ok(res2.code === 404, '详情:未成年那条 404', res2);
        const res3 = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; } };
        await gate.detailGet({ query: { site_key: 'tg_ai538', id: '1' } }, res3);
        ok(res3.code === 404, '详情:停用的频道 404');
    } finally { globalThis.fetch = realFetch; }
    try { await cat.close(); await cat2.close(); } catch (_) { /* */ }
}

// ---------- 7b. 同一个文件 / 相似片名(用户 2026-11-25:同频道重发的都显示出来了;不同频道片名很像、时长一样的也该并) ----------
{
    const chans = {
        ChanAaa: {
            info: { title: '伪娘频道甲', about: '', members: 10, top: 9 }, msgs: [
                { id: 1, date: NOW, text: '#伪娘 黑丝伪娘小姐姐在酒店里被大屌猛操 射了好多', dur: 700, mime: 'video/mp4', thumb: true, size: 5e8 + 1 },
                { id: 2, date: NOW, text: '#伪娘 #人妖', dur: 700, mime: 'video/mp4', thumb: true, size: 0 },   // 重发的同一个文件(先当旧库:没有字节数)
                { id: 3, date: NOW, gid: 'g1', text: '#伪娘 两个美妖穿着女仆装一起被大屌猛操', dur: 650, mime: 'video/mp4', thumb: true, size: 3e8 + 3 },
                { id: 4, date: NOW, gid: 'g1', text: '#伪娘 两个美妖穿着女仆装一起被大屌猛操', dur: 660, mime: 'video/mp4', thumb: true, size: 3e8 + 4 },
                { id: 5, date: NOW, text: '#伪娘 男娘穿着白丝在沙发上被后入 叫得好大声', dur: 800, mime: 'video/mp4', thumb: true, size: 4e8 + 5 },
            ]
        },
        ChanBbb: {
            info: { title: '伪娘频道乙', about: '', members: 10, top: 13 }, msgs: [
                { id: 10, date: NOW, text: '#人妖 最新上传 黑丝美妖酒店被干 超爽', dur: 700, mime: 'video/mp4', thumb: true, size: 5e8 + 1 },        // = 甲 1 同一个文件
                { id: 11, date: NOW, text: '#人妖 男娘穿着白丝在沙发上被后入 叫得好大声 好爽', dur: 801, mime: 'video/mp4', thumb: true, size: 2e8 + 11 },   // ≈ 甲 5(重新上传)
                { id: 12, date: NOW, text: '#人妖 男娘穿着白丝在沙发上被后入 叫得好大声', dur: 900, mime: 'video/mp4', thumb: true, size: 2e8 + 12 },       // 片名一样、时长差太多
            ]
        },
    };
    const fetch = async (url, opts) => {
        const u = new URL(url);
        const json = (code, j) => ({ ok: code === 200, status: code, json: async () => j });
        if (((opts && opts.headers && opts.headers.authorization) || '') !== 'Bearer ' + SECRET) return json(401, {});
        if (u.pathname === '/api/warm') return json(200, { ok: true, queued: 0 });
        const c = chans[u.searchParams.get('ch')];
        if (!c) return json(404, { error: 'USERNAME_NOT_OCCUPIED' });
        const after = Number(u.searchParams.get('after')) || 0;
        const rows = c.msgs.filter((m) => m.id > after);
        return json(200, { ok: true, info: c.info, next: rows.length ? rows[rows.length - 1].id : after, done: true, items: rows });
    };
    const E = Object.assign({}, ENV, { ADULT_TG_CHANNELS: 'ChanAaa:伪娘:120, ChanBbb:伪娘:120' });
    const tg = TGL.createTg(E);
    const db = new Database(':memory:');
    const cat = createCatalog({ db, getSites: () => tg.sites(), adult, httpGet: async () => { throw new Error('x'); }, log: () => { }, env: {}, now: () => NOW * 1000, sleep: async () => { }, tg, fetch });
    await cat.tgKick();
    const items = (site) => db.prepare('SELECT vod_id, wk, fsz, dur FROM adult_items WHERE site=? ORDER BY CAST(vod_id AS INTEGER)').all(site);
    const ids = (site) => items(site).map((r) => Number(r.vod_id));
    const wkOf = (site, id) => (items(site).find((r) => Number(r.vod_id) === id) || {}).wk;
    const meta = (k) => { const r = db.prepare('SELECT v FROM adult_meta WHERE k=?').get(k); return r ? JSON.parse(r.v) : null; };
    const workName = (wk) => (db.prepare('SELECT name FROM adult_works WHERE wk=?').get(wk) || {}).name;
    ok(ids('tg_chanaaa').join() === '1,2,3,4,5' && items('tg_chanaaa')[0].fsz === 5e8 + 1, '甲:旧库样子(2 没有字节数)全收,字节数记下', items('tg_chanaaa'));
    ok(wkOf('tg_chanbbb', 10) === wkOf('tg_chanaaa', 1), '别的频道的同一个文件(片名完全不同)→ 并进同一部、多一条线路', [wkOf('tg_chanbbb', 10), wkOf('tg_chanaaa', 1)]);
    ok(wkOf('tg_chanbbb', 11) === wkOf('tg_chanaaa', 5), '别的频道片名很像、时长差 1 秒(大小不同)→ 并进同一部');
    ok(wkOf('tg_chanbbb', 12) !== wkOf('tg_chanaaa', 5), '片名一样但时长差太多 → 不并');
    ok(wkOf('tg_chanaaa', 3) !== wkOf('tg_chanaaa', 4), '相册里共用配文的不同视频照旧各是一部');
    ok(!/#\d+$/.test(workName(wkOf('tg_chanaaa', 3))) && !/#\d+$/.test(workName(wkOf('tg_chanaaa', 4))) && !/#\d+$/.test(workName(wkOf('tg_chanaaa', 2))), '作品名不带消息号', [workName(wkOf('tg_chanaaa', 3)), workName(wkOf('tg_chanaaa', 4)), workName(wkOf('tg_chanaaa', 2))]);
    // 旧库升级:旧作品名带着消息号、重发的那条当时没认出来 → 规则升级重读一遍:重发的删掉、名字去掉消息号
    db.prepare('UPDATE adult_works SET name=? WHERE wk=?').run('两个美妖穿着女仆装一起被大屌猛操 #4', wkOf('tg_chanaaa', 4));
    const dupWk = wkOf('tg_chanaaa', 2);
    chans.ChanAaa.msgs[1].size = 5e8 + 1;
    for (const k of ['tg:tg_chanaaa', 'tg:tg_chanbbb']) { const s = meta(k); s.rv = 2; db.prepare('UPDATE adult_meta SET v=? WHERE k=?').run(JSON.stringify(s), k); }
    await cat.tgKick(true);
    ok(ids('tg_chanaaa').join() === '1,3,4,5' && !db.prepare('SELECT 1 FROM adult_works WHERE wk=?').get(dupWk), '重读:同频道重发的那条删掉(作品也没了),留最早的', ids('tg_chanaaa'));
    ok(meta('tg:tg_chanaaa').sk.dup === 1 && meta('tg:tg_chanaaa').rej === 0, '后台:重复的记在「不收 · 重复发的」,不算被拦', meta('tg:tg_chanaaa'));
    ok(workName(wkOf('tg_chanaaa', 4)) === '两个美妖穿着女仆装一起被大屌猛操' || /^两个美妖穿着女仆装一起被大屌猛操 · \d+$/.test(workName(wkOf('tg_chanaaa', 4))), '旧作品名去掉消息号', workName(wkOf('tg_chanaaa', 4)));
    ok(ids('tg_chanbbb').join() === '10,11,12' && wkOf('tg_chanbbb', 10) === wkOf('tg_chanaaa', 1) && wkOf('tg_chanbbb', 11) === wkOf('tg_chanaaa', 5), '重读后跨频道的合并不变');
    // 同频道后来又发了一次:不收
    chans.ChanAaa.msgs.push({ id: 6, date: NOW, text: '#伪娘 重发 男娘白丝沙发后入', dur: 800, mime: 'video/mp4', thumb: true, size: 4e8 + 5 });
    await cat.tgKick(true);
    ok(ids('tg_chanaaa').join() === '1,3,4,5' && meta('tg:tg_chanaaa').sk.dup === 2, '后来再重发的同一个文件不收');
    // 同一个文件在别的频道的配文被硬过滤拦下 → 这个文件哪儿都不要(已收的删掉,以后再发也不收)
    chans.ChanBbb.msgs.push({ id: 13, date: NOW, text: '#伪娘 酒店偷拍 隔壁情侣', dur: 650, mime: 'video/mp4', thumb: true, size: 3e8 + 3 });
    await cat.tgKick(true);
    ok(ids('tg_chanaaa').join() === '1,4,5' && !ids('tg_chanbbb').includes(13) && db.prepare('SELECT 1 FROM adult_tg_block WHERE fp=?').get((3e8 + 3) + ':650'), '别的频道配文是偷拍 → 甲 3(同一个文件)也删掉', ids('tg_chanaaa'));
    chans.ChanAaa.msgs.push({ id: 7, date: NOW, text: '#伪娘 两个美妖女仆装 重新发一次', dur: 650, mime: 'video/mp4', thumb: true, size: 3e8 + 3 });
    await cat.tgKick(true);
    ok(!ids('tg_chanaaa').includes(7), '被拦过的文件以后再发也不收');
    try { await cat.close(); } catch (_) { /* */ }
}

// ---------- 7c. TG_RULES 4:同频道秒数略差重发 / AI 改写重发 / 单视频图文 gid / 跨频道 2~5s + 双视频相册配对 / v3→v4 升级 ----------
{
    const chans = {
        ChanOne: {
            info: { title: '伪娘频道一', about: '', members: 10, top: 30 }, msgs: [
                // 1 & 2: 同频道相似片名、重新压制(大小和分辨率都变了)、秒数差 4 秒 → 只留 #1
                { id: 1, date: NOW, text: '#伪娘 超美的陈雯雯姐妹双调爆操直男老板 完整记录', dur: 769, w: 1080, h: 1440, mime: 'video/mp4', thumb: true, size: 5e8 },
                { id: 2, date: NOW + 86400, text: '#伪娘 超美的陈雯雯姐妹双调爆操直男老板 完整记录', dur: 773, w: 720, h: 960, mime: 'video/mp4', thumb: true, size: 2.3e8 },
                // 3 & 4: 同频道裁剪 3 秒 + 同分辨率同码率 + 同标签 + AI 改写文案 + 单视频图文贴 gid(唯一)→ 都不带 #消息号,且 #4 被去重
                { id: 3, date: NOW, gid: 'solo3', text: '#人妖 #男娘 #药娘\n快来看这个极品骚货!纯情药娘被男娘大姐姐从后面死死顶住,那根大屌直接暴力扩肛,把屁眼和骚穴操得稀烂。看着这只贱狗被调教到雌堕,一边流口水一边求饶。', dur: 631, w: 1280, h: 720, mime: 'video/mp4', thumb: true, size: 340119000 },
                { id: 4, date: NOW + 172800, gid: 'solo4', text: '#药娘 #人妖 #男娘\n快来看看这个骚到没边的极品!药娘小贱货被男娘大姐姐从后方死死顶住,那根大屌直接暴力撕开屁眼,把骚穴操得稀烂。看着这只贱狗被调教到彻底雌堕,口水顺着嘴角流。', dur: 628, w: 1280, h: 720, mime: 'video/mp4', thumb: true, size: 338644000 },
                // 5: CBR 同分辨率同码率但内容与标签完全不同(dur 差 2 秒)→ 不能被 #3 误吞
                { id: 5, date: NOW + 200000, text: '#欧美 #熟女 #皮靴\n这欧美熟女大胸长腿穿着皮靴在客厅里给肌肉男口交深喉,口水流得满地都是,最后在沙发上各种姿势猛干到虚脱。', dur: 629, w: 1280, h: 720, mime: 'video/mp4', thumb: true, size: 339040000 },
                // 6 & 7: 纯引流套话片名(差 2 秒)→ 不能误并
                { id: 6, date: NOW, text: '#伪娘 所有完整版已上传会员频道', dur: 203, w: 1080, h: 1920, mime: 'video/mp4', thumb: true, size: 8e7 },
                { id: 7, date: NOW, text: '#伪娘 全部完整版已上传会员频道', dur: 205, w: 720, h: 1280, mime: 'video/mp4', thumb: true, size: 4e7 },
                // 8 & 9: 多视频相册(同 gid, 差 5 秒, 共用配文)→ 都保留且各是一部;再加 #10 同相册但差 99B(防 MD5 微调的同一文件)→ #10 被去重
                { id: 8, date: NOW, gid: 'alb1', text: '#伪娘 可爱猫耳男娘在卧室里穿着白丝展示身材和自慰合集', dur: 280, w: 720, h: 960, mime: 'video/mp4', thumb: true, size: 120000000 },
                { id: 9, date: NOW, gid: 'alb1', text: '#伪娘 可爱猫耳男娘在卧室里穿着白丝展示身材和自慰合集', dur: 285, w: 720, h: 960, mime: 'video/mp4', thumb: true, size: 121500000 },
                { id: 10, date: NOW, gid: 'alb1', text: '#伪娘 可爱猫耳男娘在卧室里穿着白丝展示身材和自慰合集', dur: 280, w: 720, h: 960, mime: 'video/mp4', thumb: true, size: 120000099 },
                // 11 & 12: 多视频相册同秒但差 1723B(不同 CBR 视频)→ 不能误并
                { id: 11, date: NOW, gid: 'alb2', text: '#fembabyth #伪娘', dur: 279, w: 720, h: 960, mime: 'video/mp4', thumb: true, size: 95000000 },
                { id: 12, date: NOW, gid: 'alb2', text: '#fembabyth #伪娘', dur: 279, w: 720, h: 960, mime: 'video/mp4', thumb: true, size: 95001723 },
                // 13 & 14: 双视频相册(用于测跨频道 ±5s 精准配对)
                { id: 13, date: NOW, gid: 'alb3', text: '#伪娘 #男娘 预览剪辑,伪娘SissySlut小瑜(小柴猫)最新视频完整版(2V,共45min)已更新至 频道. [共67V]', dur: 252, w: 1080, h: 1440, mime: 'video/mp4', thumb: true, size: 166000000 },
                { id: 14, date: NOW, gid: 'alb3', text: '#伪娘 #男娘 预览剪辑,伪娘SissySlut小瑜(小柴猫)最新视频完整版(2V,共45min)已更新至 频道. [共67V]', dur: 243, w: 1920, h: 1080, mime: 'video/mp4', thumb: true, size: 148000000 },
            ]
        },
        ChanTwo: {
            info: { title: '伪娘频道二', about: '', members: 10, top: 30 }, msgs: [
                // 21: 跨频道防 MD5 差 16B 同秒同分辨率 → 并进 ChanOne #11
                { id: 21, date: NOW, text: '#fembabyth #男娘', dur: 279, w: 720, h: 960, mime: 'video/mp4', thumb: true, size: 95000016 },
                // 22 & 23: 跨频道双视频相册(分别差 2s 和 1s)→ 精准一对一配对到 #13 和 #14,绝不交叉/全并到同一部
                { id: 22, date: NOW, gid: 'balb3', text: '#伪娘 #男娘 预览剪辑,SissySlut小瑜(小柴猫)最新视频完整版(2V,共45min)已更新至 频道. [共67V]', dur: 250, w: 1080, h: 1440, mime: 'video/mp4', thumb: true, size: 165000000 },
                { id: 23, date: NOW, gid: 'balb3', text: '#伪娘 #男娘 预览剪辑,SissySlut小瑜(小柴猫)最新视频完整版(2V,共45min)已更新至 频道. [共67V]', dur: 242, w: 1920, h: 1080, mime: 'video/mp4', thumb: true, size: 147000000 },
            ]
        },
    };
    const fetch = async (url, opts) => {
        const u = new URL(url);
        const json = (code, j) => ({ ok: code === 200, status: code, json: async () => j });
        if (((opts && opts.headers && opts.headers.authorization) || '') !== 'Bearer ' + SECRET) return json(401, {});
        if (u.pathname === '/api/warm') return json(200, { ok: true, queued: 0 });
        const c = chans[u.searchParams.get('ch')];
        const after = Number(u.searchParams.get('after')) || 0;
        const rows = c.msgs.filter((m) => m.id > after);
        return json(200, { ok: true, info: c.info, next: rows.length ? rows[rows.length - 1].id : after, done: true, items: rows });
    };
    const E = Object.assign({}, ENV, { ADULT_TG_CHANNELS: 'ChanOne:伪娘:120, ChanTwo:伪娘:120' });
    const tg = TGL.createTg(E);
    const db = new Database(':memory:');
    const cat = createCatalog({ db, getSites: () => tg.sites(), adult, httpGet: async () => { throw new Error('x'); }, log: () => { }, env: {}, now: () => NOW * 1000, sleep: async () => { }, tg, fetch });
    await cat.tgKick(true);
    const items = (site) => db.prepare('SELECT vod_id, wk, dur, fsz, res, tg_gid, name FROM adult_items WHERE site=? ORDER BY CAST(vod_id AS INTEGER)').all(site);
    const ids = (site) => items(site).map((r) => Number(r.vod_id));
    const rowOf = (site, id) => items(site).find((r) => Number(r.vod_id) === id);
    const meta = (k) => { const r = db.prepare('SELECT v FROM adult_meta WHERE k=?').get(k); return r ? JSON.parse(r.v) : null; };

    ok(ids('tg_chanone').join() === '1,3,5,6,7,8,9,11,12,13,14', '同频道去重:干掉 #2(秒差4s相似片名)、#4(裁剪3s+AI改写)、#10(同相册差99B),保留其余全部', ids('tg_chanone'));
    ok(meta('tg:tg_chanone').sk.dup === 3, '同频道去重全部记在 sk.dup', meta('tg:tg_chanone'));
    ok(rowOf('tg_chanone', 3).res === '1280x720' && rowOf('tg_chanone', 3).tg_gid === '' && !/#3$/.test(rowOf('tg_chanone', 3).name), '单视频图文 gid:记分辨率、不记相册组号、不加 #消息号', rowOf('tg_chanone', 3));
    ok(rowOf('tg_chanone', 8).tg_gid === 'alb1' && rowOf('tg_chanone', 9).tg_gid === 'alb1' && rowOf('tg_chanone', 8).wk !== rowOf('tg_chanone', 9).wk, '多视频相册:记相册组号且同相册不同视频不误并', [rowOf('tg_chanone', 8), rowOf('tg_chanone', 9)]);
    ok(rowOf('tg_chanone', 3).wk !== rowOf('tg_chanone', 5).wk, '同分辨率同码率 CBR 不同内容不误并');
    ok(rowOf('tg_chanone', 6).wk !== rowOf('tg_chanone', 7).wk, '纯引流套话片名不误并');
    ok(rowOf('tg_chanone', 11).wk !== rowOf('tg_chanone', 12).wk, '同相册差 1723B 的不同 CBR 视频不误并');
    ok(rowOf('tg_chantwo', 21).wk === rowOf('tg_chanone', 11).wk, '跨频道差 16B(防 MD5 微调)同秒同分辨率 → 并进同一部', [rowOf('tg_chantwo', 21), rowOf('tg_chanone', 11)]);
    ok(rowOf('tg_chantwo', 22).wk === rowOf('tg_chanone', 13).wk && rowOf('tg_chantwo', 23).wk === rowOf('tg_chanone', 14).wk && rowOf('tg_chanone', 13).wk !== rowOf('tg_chanone', 14).wk, '跨频道双视频相册(差 2s / 1s)精准一对一配对', [rowOf('tg_chantwo', 22).wk, rowOf('tg_chanone', 13).wk, rowOf('tg_chantwo', 23).wk, rowOf('tg_chanone', 14).wk]);

    // 模拟 v3→v4 升级 + 隐藏跟随:在库里塞入一条旧版 v3 没去重掉的重发(res=NULL, tg_gid='',且站长把它隐藏了),同时把相册行的 tg_gid 清空模拟旧库
    const db2 = new Database(':memory:');
    let hideRes = true;
    const fetchUp = async (url, opts) => {
        const u = new URL(url);
        const json = (code, j) => ({ ok: code === 200, status: code, json: async () => j });
        if (u.pathname === '/api/warm') return json(200, { ok: true, queued: 0 });
        const c = chans.ChanOne;
        const after = Number(u.searchParams.get('after')) || 0;
        let rows = c.msgs.filter((m) => [3, 4, 8, 9].includes(m.id) && m.id > after);
        if (hideRes) rows = rows.map((m) => Object.assign({}, m, { w: 0, h: 0 }));
        return json(200, { ok: true, info: c.info, next: rows.length ? rows[rows.length - 1].id : after, done: true, items: rows });
    };
    const tgUp = TGL.createTg(Object.assign({}, ENV, { ADULT_TG_CHANNELS: 'ChanOne:伪娘:120' }));
    const catUp = createCatalog({ db: db2, getSites: () => tgUp.sites(), adult, httpGet: async () => { throw new Error('x'); }, log: () => { }, env: {}, now: () => NOW * 1000, sleep: async () => { }, tg: tgUp, fetch: fetchUp });
    await catUp.tgKick(true);
    const dupRow = db2.prepare("SELECT wk FROM adult_items WHERE site='tg_chanone' AND vod_id='4'").get();
    const keepRow = db2.prepare("SELECT wk FROM adult_items WHERE site='tg_chanone' AND vod_id='3'").get();
    ok(!!dupRow && !!keepRow && dupRow.wk !== keepRow.wk, '升级前(无 res):重发 #4 和 #3 各是一部');
    await catUp.adminHide(dupRow.wk, true);
    db2.exec("UPDATE adult_items SET res = NULL, tg_gid = ''");
    const stUp = JSON.parse(db2.prepare("SELECT v FROM adult_meta WHERE k='tg:tg_chanone'").get().v);
    stUp.rv = 3;
    db2.prepare("UPDATE adult_meta SET v=? WHERE k='tg:tg_chanone'").run(JSON.stringify(stUp));
    hideRes = false;
    await catUp.tgKick(true);
    const upIds = db2.prepare("SELECT vod_id FROM adult_items WHERE site='tg_chanone' ORDER BY CAST(vod_id AS INTEGER)").all().map((r) => Number(r.vod_id));
    const hidFollow = !!db2.prepare('SELECT 1 FROM adult_hidden WHERE wk=?').get(keepRow.wk) && db2.prepare('SELECT hid FROM adult_works WHERE wk=?').get(keepRow.wk).hid === 1;
    ok(upIds.join() === '3,8,9', 'v3→v4 升级重读:旧库重发 #4 被删掉,旧相册兄弟 #8/#9 都活下来', upIds);
    ok(!db2.prepare('SELECT 1 FROM adult_works WHERE wk=?').get(dupRow.wk) && hidFollow, 'v3→v4 升级:重复作品删干净且隐藏跟着挪到留下的那部', { hidFollow });
    try { await cat.close(); await catUp.close(); } catch (_) { /* */ }
}

// ---------- 8. 中转:分块缓存淘汰 / 限流秒数 / 起一个真的中转(没账号)看鉴权 ----------
const relayDeps = fs.existsSync(path.join(ROOT, 'tg-relay/node_modules/telegram'));
if (!relayDeps) console.log('  (跳过中转部分:tg-relay 里还没 npm install)');
if (relayDeps) {
    const { ChunkCache, CHUNK } = require(path.join(ROOT, 'tg-relay/lib/media.js'));
    const { floodSeconds } = require(path.join(ROOT, 'tg-relay/lib/pool.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgr-'));
    const c = new ChunkCache(dir, 8 * CHUNK);
    c.init();
    const buf = Buffer.alloc(CHUNK, 1);
    for (let i = 0; i < 10; i++) await c.put('doc1', i, buf);
    ok(c.total <= 8 * CHUNK && !(await c.get('doc1', 0)) && !!(await c.get('doc1', 9)), '超上限先删最久没用的', c.stat());
    const c2 = new ChunkCache(dir, 8 * CHUNK);
    c2.init();
    ok(c2.idx.size === c.idx.size && c2.total === c.total, '重启后从磁盘认回已有的块');
    ok(new ChunkCache(dir, 20 * 1073741824).cap === 20 * 1073741824, '20GB 上限不被 32 位截坏');
    fs.rmSync(dir, { recursive: true, force: true });
    ok(floodSeconds({ seconds: 30 }) === 30, 'FloodWaitError.seconds');
    ok(floodSeconds({ errorMessage: 'FLOOD_PREMIUM_WAIT_7' }) === 7, 'FLOOD_PREMIUM_WAIT_X(非会员限速)');
    ok(floodSeconds({ errorMessage: 'FILE_REFERENCE_EXPIRED' }) === null, '别的错误不算限流');

    // login.js:验证码发到哪 / 换方式重发 / 绑邮箱 / 二步验证(假 Telegram,回的是 GramJS 真的 Api 对象)
    {
        const L = require(path.join(ROOT, 'tg-relay/login.js'));
        const { Api } = require(path.join(ROOT, 'tg-relay/node_modules/telegram'));
        ok(L.normalizePhone('+1 (984) 324-0703') === '+19843240703' && L.normalizePhone('0086 138 0000 0000') === '+8613800000000', '手机号去空格括号、00 当 +');
        ok(L.normalizePhone('13800000000') === null && L.normalizePhone('+12') === null, '不带国家码 / 太短不收');
        const SC = (type, hash, next, timeout) => new Api.auth.SentCode({ type, phoneCodeHash: hash, nextType: next, timeout });
        const dApp = L.describeSent(SC(new Api.auth.SentCodeTypeApp({ length: 5 }), 'h', new Api.auth.CodeTypeSms(), 30));
        ok(dApp.kind === 'SentCodeTypeApp' && /不是短信/.test(dApp.how) && /「Telegram」/.test(dApp.how) && dApp.next === '短信' && dApp.timeout === 30 && dApp.canUse, '发到 App:说清楚去哪看、下一种是短信', dApp);
        ok(!L.describeSent(SC(new Api.auth.SentCodeTypeFirebaseSms({}), 'h')).canUse, 'Firebase 短信标成收不到');
        ok(/fragment/.test(L.describeSent(SC(new Api.auth.SentCodeTypeFragmentSms({ url: 'https://fragment.com/x', length: 5 }), 'h')).how), 'Fragment 给链接');
        ok(/FLOOD|等 2 分钟/.test(L.zh({ errorMessage: 'FLOOD', seconds: 120 })) && /手机号不对/.test(L.zh({ errorMessage: 'PHONE_NUMBER_INVALID' })), '错误翻成中文');

        const rpc = (m) => Object.assign(new Error(m), { errorMessage: m });
        const run = async (inputs, handlers, pw) => {
            const calls = [];
            const logs = [];
            const client = {
                invoke: async (req) => { calls.push({ c: req.className, a: req }); const h = handlers[req.className]; if (!h) throw new Error('unexpected ' + req.className); return h(req, calls); },
                signInWithPassword: async (creds, p) => { calls.push({ c: 'password' }); const v = await p.password('hint'); if (v !== pw) throw rpc('PASSWORD_HASH_INVALID'); return { id: 'pw-user' }; },
            };
            const q = inputs.slice();
            const io = { ask: async (s) => { logs.push('? ' + s); return q.length ? q.shift() : 'q'; }, askHidden: async () => q.shift(), log: (s) => logs.push(s) };
            let user = null, err = null;
            try { user = await L.codeLogin(client, { apiId: 1, apiHash: 'x' }, io); } catch (e) { err = e; }
            return { user, err, calls, logs, left: q };
        };
        // A:先发到 App → r 换短信 → 输错 → 输对(带空格)→ 要二步验证
        const A = await run(['19843240703', '+1 984 324 0703', 'r', '11111', '12 345', 'secret'], {
            'auth.SendCode': () => SC(new Api.auth.SentCodeTypeApp({ length: 5 }), 'h1', new Api.auth.CodeTypeSms(), 0),
            'auth.ResendCode': (r) => (r.phoneCodeHash === 'h1' ? SC(new Api.auth.SentCodeTypeSms({ length: 5 }), 'h2', new Api.auth.CodeTypeCall(), 0) : null),
            'auth.SignIn': (r) => { if (r.phoneCodeHash !== 'h2') throw rpc('PHONE_CODE_HASH_EMPTY'); if (r.phoneCode !== '12345') throw rpc('PHONE_CODE_INVALID'); throw rpc('SESSION_PASSWORD_NEEDED'); },
        }, 'secret');
        ok(A.user && A.user.id === 'pw-user' && !A.left.length, 'App → 重发短信 → 输错再输 → 二步验证 → 登上', { err: A.err && A.err.message, calls: A.calls.map((c) => c.c), left: A.left });
        ok(A.calls[0].a.phoneNumber === '+19843240703', '没带 + 的号先被拦下,第二次的才发出去', A.calls[0].a.phoneNumber);
        ok(A.logs.some((s) => /不是短信/.test(s)) && A.logs.some((s) => /改用「短信」重发/.test(s)) && A.logs.some((s) => /验证码不对/.test(s)), '提示发到 App / 可改短信 / 输错', A.logs);
        // B:要先绑邮箱 → 邮箱验证 → 登录码发到邮箱 → 登上
        const B = await run(['+8613800000000', 'me@example.com', '777', '55555'], {
            'auth.SendCode': () => SC(new Api.auth.SentCodeTypeSetUpEmailRequired({}), 'h1'),
            'account.SendVerifyEmailCode': (r) => (r.purpose.phoneCodeHash === 'h1' && r.email === 'me@example.com' ? new Api.account.SentEmailCode({ emailPattern: 'm*@example.com', length: 3 }) : null),
            'account.VerifyEmail': (r) => (r.verification.code === '777' ? new Api.account.EmailVerifiedLogin({ email: 'me@example.com', sentCode: SC(new Api.auth.SentCodeTypeEmailCode({ emailPattern: 'm*@example.com', length: 5 }), 'h3') }) : null),
            'auth.SignIn': (r) => (r.phoneCodeHash === 'h3' && r.phoneCode === '55555' ? new Api.auth.Authorization({ user: { id: 'mail-user' } }) : null),
        });
        ok(B.user && B.user.id === 'mail-user', '要求绑邮箱 → 邮箱验证 → 邮箱收登录码 → 登上', { err: B.err && B.err.message, calls: B.calls.map((c) => c.c) });
        // C:号没注册
        const C = await run(['+12025550123', '12345'], {
            'auth.SendCode': () => SC(new Api.auth.SentCodeTypeSms({ length: 5 }), 'h1'),
            'auth.SignIn': () => new Api.auth.AuthorizationSignUpRequired({}),
        });
        ok(!C.user && C.err && /还没注册/.test(C.err.zh), '没注册的号说清楚', C.err && C.err.message);
        // D:发码就被限流
        const D = await run(['+12025550123'], { 'auth.SendCode': () => { throw Object.assign(rpc('FLOOD'), { seconds: 3600 }); } });
        ok(!D.user && D.err && /等 1 小时/.test(D.err.zh), '发码被限流给等待时间', D.err && D.err.zh);
        // E:重发时旧码过期 → 重新发
        const E = await run(['+12025550123', 'r', '24680'], {
            'auth.SendCode': (r, calls) => SC(new Api.auth.SentCodeTypeApp({ length: 5 }), 'h' + calls.length, new Api.auth.CodeTypeSms(), 0),
            'auth.ResendCode': () => { throw rpc('PHONE_CODE_EXPIRED'); },
            'auth.SignIn': (r) => (r.phoneCodeHash === 'h3' ? new Api.auth.Authorization({ user: { id: 'u3' } }) : (() => { throw rpc('PHONE_CODE_EXPIRED'); })()),
        });
        ok(E.user && E.user.id === 'u3', '重发时旧码过期就重新发码', { err: E.err && E.err.message, calls: E.calls.map((c) => c.c) });
    }

    // 预览片(tg-relay/lib/preview.js):挑段 / ffmpeg 参数;本机有 ffmpeg 就真做一个(源 moov 在文件尾、经带 Range 的 HTTP 读)
    {
        const PVR = require(path.join(ROOT, 'tg-relay/lib/preview.js'));
        const p6 = PVR.clipPlan(600), p60 = PVR.clipPlan(3600), p20 = PVR.clipPlan(20);
        ok(p6.length === 4 && p60.length === 5 && p20.length === 1 && PVR.clipPlan(3).length === 0, '挑段:10 分钟 4 段、1 小时 5 段、20 秒 1 段、3 秒不做', [p6, p60, p20]);
        ok(p6.every((c) => c.ss >= 48 && c.ss + c.t <= 600 - 36) && p60[0].ss >= 288, '掐头去尾', p6);
        const args = PVR.ffmpegArgs('http://127.0.0.1:1/v/x/1', p6, '/tmp/o.mp4');
        ok(args.filter((a) => a === '-i').length === 4 && args.includes('X-Relay-Preview: 1\r\n') && args.includes('+faststart') && args.includes('-an'), 'ffmpeg 参数:每段一个输入、带预览标记、faststart、不要声音');
        const { spawnSync } = await import('node:child_process');
        const hasFf = (() => { try { return spawnSync('ffmpeg', ['-hide_banner', '-version']).status === 0; } catch (_) { return false; } })();
        if (!hasFf) console.log('  (跳过预览片实做:本机没有 ffmpeg)');
        else {
            const http = await import('node:http');
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgpv-'));
            const src = path.join(tmp, 'src.mp4');
            spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-t', '90', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', src]);
            const size = fs.statSync(src).size;
            let reqs = 0, pvHdr = 0;
            const srv = http.createServer((req, res) => {
                reqs++; if (req.headers['x-relay-preview'] === '1') pvHdr++;
                const rg = req.headers.range ? RC.parseRange(req.headers.range, size) : null;
                const [a, b] = rg || [0, size - 1];
                res.writeHead(rg ? 206 : 200, Object.assign({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1 }, rg ? { 'Content-Range': 'bytes ' + a + '-' + b + '/' + size } : {}));
                const st = fs.createReadStream(src, { start: a, end: b }); st.pipe(res); res.on('close', () => st.destroy());
            });
            await new Promise((r) => srv.listen(0, '127.0.0.1', r));
            const warmed = [];
            const P = new PVR.Previews({ dir: path.join(tmp, 'pv'), capBytes: 64 * 1048576, meta: async (ch, id) => ({ dur: id === '2' ? 3 : 90, size }), srcUrl: () => 'http://127.0.0.1:' + srv.address().port + '/v/x/1', prefetch: (ch, id, meta, clips) => warmed.push(clips.length) });
            try {
                P.init();
                const [b1, b1b] = await Promise.all([P.get('TestCh', '1'), P.get('TestCh', '1')]);
                ok(b1 && b1.length > 2048 && b1.toString('latin1', 4, 8) === 'ftyp' && b1b.length === b1.length && P.stat().made === 1, '做出预览片(同时要两次只做一次)', P.stat());
                ok(b1.indexOf('moov') > 0 && b1.indexOf('moov') < b1.indexOf('mdat'), '预览片 moov 在前(faststart,浏览器拿到就能放)');
                ok(pvHdr > 0 && pvHdr === reqs && warmed[0] === 3, 'ffmpeg 的读都带预览标记;先预热各段', { reqs, pvHdr, warmed });
                const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', path.join(tmp, 'pv', 'testch_1.mp4')], { encoding: 'utf8' });
                if (probe.status === 0) { const j = JSON.parse(probe.stdout); ok(j.streams[0].height === 360 && Math.abs(Number(j.format.duration) - 7.5) < 0.5, '360p、3 段 × 2.5 秒', j); }
                const r0 = reqs;
                ok((await P.get('testch', '1')).length === b1.length && reqs === r0 && P.stat().hits >= 1, '第二次直接读磁盘(频道名不分大小写)');
                let e2 = null; try { await P.get('TestCh', '2'); } catch (e) { e2 = e; }
                ok(e2 && e2.pvCode === 'failed', '太短做不了 → failed', e2 && e2.message);
                let e3 = null; try { await P.get('TestCh', '2'); } catch (e) { e3 = e; }
                ok(e3 && e3.pvCode === 'failed' && P.stat().fails === 1, '做不了的记住,不反复做');
                const P2 = new PVR.Previews({ dir: path.join(tmp, 'pv'), capBytes: 64 * 1048576, meta: async () => ({ dur: 90, size }), srcUrl: () => 'x' });
                P2.init();
                ok(P2.idx.size === 1 && P2.total === b1.length, '重启后认回磁盘上的预览片');
                const P3 = new PVR.Previews({ dir: path.join(tmp, 'pv3'), ffmpeg: path.join(tmp, 'no-such-ffmpeg'), meta: async () => ({}), srcUrl: () => 'x' });
                P3.init();
                let e4 = null; try { await P3.get('TestCh', '1'); } catch (e) { e4 = e; }
                ok(!P3.ok && e4 && e4.pvCode === 'no-ffmpeg', '没装 ffmpeg → no-ffmpeg');
                ok(P3.warm('TestCh', ['1']).on === false, '没装 ffmpeg 不收后台预做');
                // 后台预做:已经有的不排、同一条不重复排;中转忙(canBg 假)先不做,闲了一个一个做
                let busy = true;
                P.canBg = () => !busy; P.bgGapMs = 0; P.bgWaitMs = 30;
                const w1 = P.warm('TestCh', ['1', '3', '3', '4']);
                ok(w1.on && w1.have === 1 && w1.queued === 2, '已经有的不排、重复的只排一次', w1);
                await new Promise((r) => setTimeout(r, 300));
                ok(P.stat().bg.made === 0 && P.stat().bg.queue === 2, '中转忙:先不做', P.stat().bg);
                busy = false;
                for (let i = 0; i < 100 && P.stat().bg.made < 2; i++) await new Promise((r) => setTimeout(r, 100));
                ok(P.stat().bg.made === 2 && P.stat().bg.queue === 0 && P.idx.has('testch_3.mp4') && P.idx.has('testch_4.mp4'), '闲了就一个一个做好', P.stat().bg);
                const P4 = new PVR.Previews({ dir: path.join(tmp, 'pv4'), bg: false, meta: async () => ({ dur: 90, size }), srcUrl: () => 'x' });
                P4.init();
                ok(P4.warm('TestCh', ['1']).on === false, 'RELAY_PREVIEW_WARM=0(bg:false)不收后台预做');
            } finally { srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
        }
    }

    // 长视频起播优化:moovPrefetchPlan(开头大 moov / 尾部 moov / 64 位 mdat / 超上限不乱预取) + withTimeout + 单片超时自动切健康账号
    {
        const MB = 1024 * 1024;
        const box32 = (type, sz) => { const b = Buffer.alloc(8); b.writeUInt32BE(sz, 0); b.write(type, 4, 'latin1'); return b; };
        const box64 = (type, sz) => { const b = Buffer.alloc(16); b.writeUInt32BE(1, 0); b.write(type, 4, 'latin1'); b.writeBigUInt64BE(BigInt(sz), 8); return b; };
        // ① faststart 开头 15.5MB moov(3GB 视频)
        const bFront = Buffer.concat([box32('ftyp', 32), Buffer.alloc(24), box32('moov', Math.round(15.5 * MB))]);
        const pFront = RC.moovPrefetchPlan(bFront, 3000 * MB, MB, 64);
        ok(pFront && pFront.pos === 'front' && pFront.from === 1 && pFront.to === 16, '开头 15.5MB moov → 并发预取第 1..16 块(含 mdat 首块)', pFront);
        // ② 开头小 moov(500KB,全在第 0 块里)→ 不必额外预取
        const bSmall = Buffer.concat([box32('ftyp', 32), Buffer.alloc(24), box32('moov', 500 * 1024)]);
        ok(RC.moovPrefetchPlan(bSmall, 500 * MB, MB, 64) === null, '开头小 moov(<1MB)不额外预取');
        // ③ 尾部 10MB moov(32 位 mdat)
        const bTail32 = Buffer.concat([box32('ftyp', 32), Buffer.alloc(24), box32('mdat', 100 * MB - 32)]);
        const pTail32 = RC.moovPrefetchPlan(bTail32, 110 * MB, MB, 64);
        ok(pTail32 && pTail32.pos === 'tail' && pTail32.from === 100 && pTail32.to === 109, '尾部 10MB moov → 预取最后 10 块', pTail32);
        // ④ 尾部 20MB moov(64 位 3.5GB mdat)
        const mdat64 = 3500 * MB - 32;
        const bTail64 = Buffer.concat([box32('ftyp', 32), Buffer.alloc(24), box64('mdat', mdat64)]);
        const pTail64 = RC.moovPrefetchPlan(bTail64, 3520 * MB, MB, 64);
        ok(pTail64 && pTail64.pos === 'tail' && pTail64.from === 3500 && pTail64.to === 3519, '64 位大 mdat 尾部 20MB moov → 预取最后 20 块', pTail64);
        // ⑤ 超出 64MB 上限的异常 moov 不失控预取
        const bHuge = Buffer.concat([box32('ftyp', 32), Buffer.alloc(24), box32('moov', 80 * MB)]);
        ok(RC.moovPrefetchPlan(bHuge, 3000 * MB, MB, 64) === null, '超过 64MB 上限的 moov 不预取');
        // ⑥ 片头 moov + 多 mdat 自动 4 字节流式合并修补(防 Chrome/ffmpeg 把几 GB 长片从头扫到尾)
        ok(RC.moovEndOf(bFront, 3000 * MB) === 32 + Math.round(15.5 * MB), 'moovEndOf:片头大 moov 算出精确结束偏移');
        ok(RC.moovEndOf(bTail32, 110 * MB) === -1, 'moovEndOf:尾部 moov 返回 -1');
        // 合成文件:ftyp(24) + moov(40) + free(16) + mdat(120) + mdat(200) + mdat(300) = 700 字节
        const synthMulti = Buffer.concat([
            box32('ftyp', 24), Buffer.alloc(16),
            box32('moov', 40), Buffer.alloc(32),
            box32('free', 16), Buffer.alloc(8),
            box32('mdat', 120), Buffer.alloc(112),
            box32('mdat', 200), Buffer.alloc(192),
            box32('mdat', 300), Buffer.alloc(292),
        ]);
        const readSynth = (buf) => async (off, len) => buf.subarray(off, off + len);
        const mp = await RC.detectMultiMdatPatch(readSynth(synthMulti), 64, synthMulti.length);
        ok(mp && mp.off === 80 && mp.bytes.readUInt32BE(0) === 700 - 80, '多 mdat(含 free 间隔)识别首个 mdat 并算出合并大小', mp);
        // 正常单一 mdat(ftyp + moov + 1 个 mdat 到 EOF)→ 不修补
        const synthSingle = Buffer.concat([box32('ftyp', 24), Buffer.alloc(16), box32('moov', 40), Buffer.alloc(32), box32('mdat', 500), Buffer.alloc(492)]);
        ok((await RC.detectMultiMdatPatch(readSynth(synthSingle), 64, synthSingle.length)) === null, '正常单一大 mdat 返回 null');
        // fMP4(moov → moof → mdat)→ 绝不误修补
        const synthFmp4 = Buffer.concat([box32('ftyp', 24), Buffer.alloc(16), box32('moov', 40), Buffer.alloc(32), box32('moof', 40), Buffer.alloc(32), box32('mdat', 200), Buffer.alloc(192)]);
        ok((await RC.detectMultiMdatPatch(readSynth(synthFmp4), 64, synthFmp4.length)) === null, 'fMP4(moov→moof→mdat)返回 null');
        // 理论 >4GB 多 mdat:32 位装不下时写 0(ISO BMFF 延伸至 EOF)
        const readHugeMulti = async (off) => (off === 64 ? box32('mdat', 300000) : off === 300064 ? box32('mdat', 80000) : null);
        const mpBig = await RC.detectMultiMdatPatch(readHugeMulti, 64, 5_000_000_000);
        ok(mpBig && mpBig.off === 64 && mpBig.bytes.readUInt32BE(0) === 0, '>4GB 多 mdat 用 size=0 兜底', mpBig);
        // applyBytePatch:未命中零拷贝、块内修补不改原缓冲、跨块边界精确切片
        const rawA = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), rawB = Buffer.from([9, 10, 11, 12, 13, 14, 15, 16]);
        const pCross = { off: 6, bytes: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]) };
        ok(RC.applyBytePatch(rawA, 100, pCross) === rawA, 'applyBytePatch 未重叠区间直接返回原缓冲');
        const outA = RC.applyBytePatch(rawA, 0, pCross), outB = RC.applyBytePatch(rawB, 8, pCross);
        ok(outA[6] === 0xaa && outA[7] === 0xbb && rawA[6] === 7 && outB[0] === 0xcc && outB[1] === 0xdd && outB[2] === 11, 'applyBytePatch 跨块边界精确覆盖且不污染原缓冲', { outA: [...outA], outB: [...outB] });
        // withTimeout:按时完成 / 超时立刻 ETIMEDOUT
        ok((await RC.withTimeout(Promise.resolve('ok'), 200)) === 'ok', 'withTimeout 正常返回');
        let te = null;
        try { await RC.withTimeout(new Promise(() => { }), 30, 'part-timeout'); } catch (e) { te = e; }
        ok(te && te.code === 'ETIMEDOUT' && te.message === 'part-timeout', 'withTimeout 超时报 ETIMEDOUT', te);

        // 单片下载超时自动故障转移到另一个健康账号,并软冷却卡死账号(单号时照常用不误报 503)
        const { Pool } = require(path.join(ROOT, 'tg-relay/lib/pool.js'));
        const { ChunkCache, Media, CHUNK } = require(path.join(ROOT, 'tg-relay/lib/media.js'));
        const { Api } = require(path.join(ROOT, 'tg-relay/node_modules/telegram'));
        const bigInt = require(path.join(ROOT, 'tg-relay/node_modules/big-integer'));
        const tmpF = fs.mkdtempSync(path.join(os.tmpdir(), 'tgfail-'));
        try {
            const p = new Pool({ apiId: 1, apiHash: 'x', dataDir: tmpF, rpcTimeoutMs: 120 });
            const doc = new Api.Document({
                id: bigInt(777), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: NOW,
                mimeType: 'video/mp4', size: bigInt(4096), dcId: 2,
                attributes: [new Api.DocumentAttributeVideo({ duration: 600, w: 1280, h: 720, supportsStreaming: true })],
            });
            const fakeMsg = { id: 1, media: { document: doc } };
            const payload = Buffer.alloc(4096, 0x5a);
            let a1Calls = 0, a2Calls = 0;
            const mkAcct = (name, hang) => ({
                name, ok: true, dead: '', floodUntil: 0, coolUntil: 0, active: 0, served: 0, errors: 0, lastErr: '', readAt: 0,
                msgs: new Map([['testch/1', { msg: fakeMsg, at: Date.now() }]]), ents: new Map(),
                client: {
                    getSender: async () => ({}),
                    invokeWithSender: async () => {
                        if (hang) { a1Calls++; return new Promise(() => { }); }
                        a2Calls++;
                        return new Api.upload.File({ type: new Api.storage.FileMp4(), mtime: NOW, bytes: payload });
                    },
                },
            });
            const a1 = mkAcct('a1', true), a2 = mkAcct('a2', false);
            p.accts.set('a1', a1); p.accts.set('a2', a2);
            const cc = new ChunkCache(path.join(tmpF, 'c'), 8 * CHUNK);
            cc.init();
            const md = new Media(p, cc, path.join(tmpF, 't'), { partTimeoutMs: 60 });
            const got = await md.chunk('TestCh', '1', { docId: '777', size: 4096 }, 0);
            ok(got.equals(payload) && a1Calls === 1 && a2Calls === 1 && a1.coolUntil > Date.now(), '卡死账号 60ms 超时立刻切到健康账号,并对卡死账号软冷却', { a1Calls, a2Calls, cool: a1.coolUntil });
            // 第二次挑账号应优先避开刚超时的 a1
            const picked = p._pick(new Set());
            ok(picked && picked.name === 'a2', '软冷却期内优先选健康账号 a2', picked && picked.name);
            // 仅剩这 1 个被软冷却的账号时照常选用(不误报 no-account)
            p.accts.delete('a2');
            ok(p._pick(new Set()) === a1, '单号部署即使在软冷却期内也照常选用(不白报 503)');
            await new Promise((r) => setTimeout(r, 50));
        } finally { fs.rmSync(tmpF, { recursive: true, force: true }); }
    }

    // 封面质量检测 + 三级补抓(tg-relay/lib/thumb.js + media.js):纯黑/纯白/单色识别、本地预览片、单视频同组配图、ffmpeg 跳片中抽帧、旧缓存升级、忙时 no-store
    {
        const TH = require(path.join(ROOT, 'tg-relay/lib/thumb.js'));
        ok(TH.isBlankLuma(TH.analyzeLuma(Buffer.alloc(1024, 2))), '全黑缓冲判为空白封面');
        ok(TH.isBlankLuma(TH.analyzeLuma(Buffer.alloc(1024, 252))), '全白缓冲判为空白封面');
        ok(TH.isBlankLuma(TH.analyzeLuma(Buffer.alloc(1024, 128))), '纯灰单色判为空白封面');
        const logoBlack = Buffer.alloc(1024, 1); logoBlack.fill(200, 0, 40);   // 96% 纯黑 + 角落 4% 小水印
        ok(TH.isBlankLuma(TH.analyzeLuma(logoBlack)), '96% 纯黑带角落水印判为空白封面');
        const scene = Buffer.alloc(1024); for (let i = 0; i < 1024; i++) scene[i] = 25 + (i * 37) % 160;
        ok(!TH.isBlankLuma(TH.analyzeLuma(scene)), '正常场景判为非空白');
        const dimScene = Buffer.alloc(1024); for (let i = 0; i < 1024; i++) dimScene[i] = 18 + (i * 19) % 75;
        ok(!TH.isBlankLuma(TH.analyzeLuma(dimScene)), '正常暗景(mean≈55,std≈22)不误杀');
        ok(TH.thumbTimestamps(10).length === 1 && TH.thumbTimestamps(60).length === 2 && TH.thumbTimestamps(7200)[0] === 420 && TH.thumbTimestamps(7200)[1] === 1200, '抓帧时间点规划', [TH.thumbTimestamps(60), TH.thumbTimestamps(7200)]);

        const { spawnSync } = await import('node:child_process');
        const hasFf = (() => { try { return spawnSync('ffmpeg', ['-hide_banner', '-version']).status === 0; } catch (_) { return false; } })();
        if (!hasFf) console.log('  (跳过封面抽帧实测:本机没有 ffmpeg)');
        else {
            const http = await import('node:http');
            const { Pool } = require(path.join(ROOT, 'tg-relay/lib/pool.js'));
            const { ChunkCache, Media, CHUNK } = require(path.join(ROOT, 'tg-relay/lib/media.js'));
            const { Api } = require(path.join(ROOT, 'tg-relay/node_modules/telegram'));
            const bigInt = require(path.join(ROOT, 'tg-relay/node_modules/big-integer'));
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgth-'));
            const mkJpg = (name, srcExpr) => {
                const f = path.join(tmp, name);
                spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', srcExpr, '-frames:v', '1', '-q:v', '4', f]);
                return fs.readFileSync(f);
            };
            const blackJpg = mkJpg('black.jpg', 'color=c=black:s=320x180:d=1');
            const whiteJpg = mkJpg('white.jpg', 'color=c=white:s=320x180:d=1');
            const grayJpg = mkJpg('gray.jpg', 'color=c=gray:s=320x180:d=1');
            const goodJpg = mkJpg('good.jpg', 'testsrc2=size=320x180:rate=1');
            // 造一段 24s MP4:前 5 秒纯黑片头 + 后 19 秒彩色 testsrc2(确保必须跳到片中才能抓到真封面)
            const srcMp4 = path.join(tmp, 'src.mp4');
            spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
                '-f', 'lavfi', '-i', 'color=c=black:s=480x270:r=25:d=5',
                '-f', 'lavfi', '-i', 'testsrc2=size=480x270:r=25:d=19',
                '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]',
                '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-movflags', '+faststart', srcMp4]);
            const pvMp4 = path.join(tmp, 'pv.mp4');
            spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=480x270:r=24:d=5', '-c:v', 'libx264', '-preset', 'ultrafast', pvMp4]);
            const size = fs.statSync(srcMp4).size;
            let vidReqs = 0;
            const srv = http.createServer((req, res) => {
                vidReqs++;
                const rg = req.headers.range ? RC.parseRange(req.headers.range, size) : null;
                const [a, b] = rg || [0, size - 1];
                res.writeHead(rg ? 206 : 200, Object.assign({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1 }, rg ? { 'Content-Range': 'bytes ' + a + '-' + b + '/' + size } : {}));
                const st = fs.createReadStream(srcMp4, { start: a, end: b }); st.pipe(res); res.on('close', () => st.destroy());
            });
            await new Promise((r) => srv.listen(0, '127.0.0.1', r));
            try {
                const warmLog = [];
                const previewMap = new Map();
                const te = new TH.ThumbExtractor({
                    par: 2, queueMax: 4,
                    meta: async () => ({ dur: 24, size }),
                    srcUrl: () => 'http://127.0.0.1:' + srv.address().port + '/v/TestCh/10',
                    previewFile: (ch, id) => previewMap.get(String(id)) || '',
                    prefetch: (ch, id, meta, ss) => warmLog.push({ id, ss }),
                });
                te.init();
                ok(te.ok, 'ThumbExtractor 检测到 ffmpeg');
                ok((await te.inspectJpeg(blackJpg)).blank === true, 'ffmpeg 判定纯黑 JPEG 为空白');
                ok((await te.inspectJpeg(whiteJpg)).blank === true, 'ffmpeg 判定纯白 JPEG 为空白');
                ok((await te.inspectJpeg(grayJpg)).blank === true, 'ffmpeg 判定纯灰 JPEG 为空白');
                ok((await te.inspectJpeg(goodJpg)).blank === false, 'ffmpeg 判定彩色 testsrc2 JPEG 为真实封面');

                const mkVidMsg = (id, opts) => {
                    opts = opts || {};
                    const thumbs = opts.noThumb ? [] : [new Api.PhotoSize({ type: 'm', w: 320, h: 180, size: 800 })];
                    const doc = new Api.Document({
                        id: bigInt(1000 + id), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: NOW,
                        mimeType: 'video/mp4', size: bigInt(size), dcId: 2, thumbs,
                        attributes: [new Api.DocumentAttributeVideo({ duration: 24, w: 480, h: 270, supportsStreaming: true })],
                    });
                    return { id, groupedId: opts.gid ? bigInt(opts.gid) : undefined, media: { document: doc }, _thumbBuf: opts.thumbBuf || blackJpg };
                };
                const mkPhotoMsg = (id, gid, buf) => ({
                    id, groupedId: bigInt(gid),
                    media: { photo: new Api.Photo({ id: bigInt(2000 + id), accessHash: bigInt(1), fileReference: Buffer.from('p'), date: NOW, dcId: 2, sizes: [new Api.PhotoSizeProgressive({ type: 'x', w: 800, h: 600, sizes: [buf.length] })] }) },
                    _photoBuf: buf,
                });
                const msgs = new Map([
                    [10, mkVidMsg(10, { thumbBuf: blackJpg })],                                      // 纯黑自带图 → Tier 3 抽帧
                    [11, mkVidMsg(11, { noThumb: true })],                                           // 无自带图 → Tier 3 抽帧
                    [12, mkVidMsg(12, { thumbBuf: goodJpg })],                                       // 旧 .jpg 好图升级
                    [13, mkVidMsg(13, { thumbBuf: whiteJpg })],                                      // 旧 .jpg 白图替换
                    [14, mkVidMsg(14, { thumbBuf: blackJpg })],                                      // 本地预览片 Tier 1
                    [20, mkPhotoMsg(20, 555, goodJpg)],                                              // 单视频组(20=图, 21=视频)
                    [21, mkVidMsg(21, { thumbBuf: blackJpg, gid: 555 })],
                    [30, mkPhotoMsg(30, 666, goodJpg)],                                              // 多视频相册(30=图, 31=视频1, 32=视频2)
                    [31, mkVidMsg(31, { thumbBuf: blackJpg, gid: 666 })],
                    [32, mkVidMsg(32, { thumbBuf: blackJpg, gid: 666 })],
                    [40, mkVidMsg(40, { thumbBuf: blackJpg })],                                      // 忙时退回 noStore
                ]);

                const pool = new Pool({ apiId: 1, apiHash: 'x', dataDir: tmp });
                const seenThumbArg = [];
                pool.accts.set('a1', {
                    name: 'a1', ok: true, dead: '', floodUntil: 0, coolUntil: 0, active: 0, served: 0, errors: 0, lastErr: '', readAt: 0,
                    msgs: new Map(), ents: new Map([['testch', { id: '1', hash: '1', title: 'Test' }]]),
                    client: {
                        getMessages: async (_peer, q) => (q.ids || []).map((x) => msgs.get(x) || null),
                        downloadMedia: async (m, o) => { if (o && o.thumb) seenThumbArg.push(o.thumb); return m._photoBuf || m._thumbBuf || null; },
                    },
                });
                const tDir = path.join(tmp, 'thumbs');
                const cc = new ChunkCache(path.join(tmp, 'cache'), 8 * CHUNK); cc.init();
                const media = new Media(pool, cc, tDir, { thumbs: te });

                // A: 纯黑自带图 → 跳片中抽帧(跳过 5s 黑屏片头)并写入 .v2.jpg
                const r10 = await media.thumb('TestCh', '10');
                ok(r10 && !r10.noStore && !(await te.inspectJpeg(r10.buf)).blank && fs.existsSync(path.join(tDir, 'testch_10.v2.jpg')), '纯黑自带图自动抽帧补真实封面并落盘 .v2.jpg', te.stat());
                ok(warmLog.some((w) => w.id === '10'), '抽帧前触发了预热', warmLog);
                const reqsAfter10 = vidReqs;
                const r10b = await media.thumb('TestCh', '10');
                ok(r10b.buf.equals(r10.buf) && vidReqs === reqsAfter10, '二次访问直接读 .v2.jpg(0 视频请求)');

                // B: 无自带缩略图(thumbs:[]) → 同样抽帧补真封面
                const r11 = await media.thumb('TestCh', '11');
                ok(r11 && !r11.noStore && !(await te.inspectJpeg(r11.buf)).blank && fs.existsSync(path.join(tDir, 'testch_11.v2.jpg')), '无自带缩略图的视频也能补出真实封面');

                // C: 磁盘旧 .jpg 是好图 → 直接改名升级 .v2.jpg(0 视频请求)
                fs.mkdirSync(tDir, { recursive: true });
                fs.writeFileSync(path.join(tDir, 'testch_12.jpg'), goodJpg);
                const reqsBefore12 = vidReqs;
                const r12 = await media.thumb('TestCh', '12');
                ok(r12 && !r12.noStore && r12.buf.equals(goodJpg) && vidReqs === reqsBefore12 && fs.existsSync(path.join(tDir, 'testch_12.v2.jpg')) && !fs.existsSync(path.join(tDir, 'testch_12.jpg')), '旧 .jpg 好图直接改名升级 .v2.jpg(0 视频请求)');

                // D: 磁盘旧 .jpg 是纯白图 → 自动重抽替换并清理旧 .jpg
                fs.writeFileSync(path.join(tDir, 'testch_13.jpg'), whiteJpg);
                const r13 = await media.thumb('TestCh', '13');
                ok(r13 && !r13.noStore && !(await te.inspectJpeg(r13.buf)).blank && fs.existsSync(path.join(tDir, 'testch_13.v2.jpg')) && !fs.existsSync(path.join(tDir, 'testch_13.jpg')), '旧 .jpg 纯白图自动替换并删旧缓存');

                // E: 本地已有预览片(Tier 1)→ 0 视频请求直接从预览片出图
                previewMap.set('14', pvMp4);
                const reqsBefore14 = vidReqs;
                const r14 = await media.thumb('TestCh', '14');
                ok(r14 && !r14.noStore && !(await te.inspectJpeg(r14.buf)).blank && vidReqs === reqsBefore14 && te.fromPv === 1, 'Tier 1:本地已有预览片时直接抽帧(0 视频请求)', te.stat());

                // F1: 单视频同组配图(Tier 2)→ 借用海报图(0 视频请求;且传字符串 type 兼容 GramJS PhotoSizeProgressive)
                const reqsBefore21 = vidReqs;
                const r21 = await media.thumb('TestCh', '21');
                ok(r21 && !r21.noStore && r21.buf.equals(goodJpg) && vidReqs === reqsBefore21 && te.fromSib === 1 && seenThumbArg.includes('x'), 'Tier 2:单视频图文组直接取同组海报(0 视频请求,传字符串 type 兼容 PhotoSizeProgressive)', { stat: te.stat(), seenThumbArg });

                // F2: 多视频相册(同组有 2 个视频)→ 不借用同组配图,改从自身视频抽帧
                const sibBefore31 = te.fromSib, reqsBefore31 = vidReqs;
                const r31 = await media.thumb('TestCh', '31');
                ok(r31 && !r31.noStore && !(await te.inspectJpeg(r31.buf)).blank && te.fromSib === sibBefore31 && vidReqs > reqsBefore31, '多视频相册不共用同组配图,改从各自视频抽帧', te.stat());

                // G: 并发队列满(transient busy)→ 退回旧图且 noStore:true,不落盘 .v2.jpg
                te.running = te.par; te.waiting = new Array(te.queueMax).fill(() => { });
                const r40 = await media.thumb('TestCh', '40');
                te.running = 0; te.waiting = [];
                ok(r40 && r40.noStore === true && r40.buf.equals(blackJpg) && !fs.existsSync(path.join(tDir, 'testch_40.v2.jpg')), '忙时退回旧图带 noStore 且不写入 .v2.jpg(下次自动重试)');
            } finally { srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
        }
    }

    const { spawn } = await import('node:child_process');
    const net = await import('node:net');
    const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tgr-data-'));
    const child = spawn(process.execPath, [path.join(ROOT, 'tg-relay/server.js')], {
        env: Object.assign({}, process.env, { RELAY_SECRET: SECRET, TG_API_ID: '1', TG_API_HASH: 'x', RELAY_PORT: String(port), RELAY_HOST: '127.0.0.1', RELAY_DATA: data, RELAY_CACHE_GB: '0.01' }),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const base = 'http://127.0.0.1:' + port;
    try {
        for (let i = 0; i < 50 && !/监听/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
        ok(/监听/.test(out), '中转起得来(没账号也起)', out);
        const h = await fetch(base + '/healthz');
        ok(h.status === 200 && (await h.text()) === 'ok', '/healthz');
        ok((await fetch(base + '/api/list?ch=TS88158')).status === 401, '/api/list 没密钥 401');
        ok((await fetch(base + '/api/health', { headers: { authorization: 'Bearer wrong-secret-xxxxxxxx' } })).status === 401, '密钥错 401');
        const hj = await (await fetch(base + '/api/health', { headers: { authorization: 'Bearer ' + SECRET } })).json();
        ok(hj.ok && hj.usable === 0 && Array.isArray(hj.accounts), '/api/health', hj);
        ok((await fetch(base + '/v/TS88158/5?e=' + (NOW + 99999999) + '&s=' + 'A'.repeat(24))).status === 403, '签名不对 403');
        const exp = Math.floor(Date.now() / 1000) + 600;
        const sig = RC.sign(SECRET, 'v', 'TS88158', 5, exp);
        const v = await fetch(base + '/v/TS88158/5?e=' + exp + '&s=' + sig, { method: 'HEAD' });
        ok(v.status === 503, '签名对、没可用账号 → 503', v.status);
        ok(v.headers.get('access-control-allow-origin') === '*', '视频带 CORS 头(测速 HEAD 要用)');
        ok((await fetch(base + '/t/TS88158/5.jpg?e=' + exp + '&s=' + sig)).status === 403, '视频签名拿去取封面 403');
        ok((await fetch(base + '/v/TS88158/5?e=' + (Math.floor(Date.now() / 1000) - 10) + '&s=' + RC.sign(SECRET, 'v', 'TS88158', 5, Math.floor(Date.now() / 1000) - 10))).status === 403, '过期 403');
        ok((await fetch(base + '/x/../../etc/passwd')).status === 404, '别的路径 404');
        // 预览片:签名种类 p;播放签名拿来不行;签名对 → 去做(没账号 → 503 / 本机没装 ffmpeg → 501)
        ok((await fetch(base + '/p/TS88158/5?e=' + exp + '&s=' + sig)).status === 403, '播放签名拿去取预览片 403');
        const pvr = await fetch(base + '/p/TS88158/5?e=' + exp + '&s=' + RC.sign(SECRET, 'p', 'TS88158', 5, exp));
        ok(pvr.status === 503 || pvr.status === 501, '预览片签名对 → 没账号 503(没 ffmpeg 501)', pvr.status);
        const hj2 = await (await fetch(base + '/api/health', { headers: { authorization: 'Bearer ' + SECRET } })).json();
        ok(hj2.previews && typeof hj2.previews.files === 'number' && typeof hj2.previews.ok === 'boolean' && hj2.previews.bg && typeof hj2.previews.bg.queue === 'number', '/api/health 带预览片状态(含后台预做)', hj2.previews);
        ok(hj2.thumbs && typeof hj2.thumbs.ok === 'boolean' && typeof hj2.thumbs.fromVid === 'number', '/api/health 带封面补抓状态', hj2.thumbs);
        ok((await fetch(base + '/api/warm?ch=TS88158&ids=5')).status === 401, '/api/warm 没密钥 401');
        const aw = await fetch(base + '/api/warm?ch=TS88158&ids=5,6', { headers: { authorization: 'Bearer ' + SECRET } });
        const awj = await aw.json();
        ok(aw.status === 200 && awj.ok === true && typeof awj.queued === 'number', '/api/warm 收下', awj);
        ok((await fetch(base + '/api/warm?ch=TS88158&ids=5,x', { headers: { authorization: 'Bearer ' + SECRET } })).status === 400 && (await fetch(base + '/api/warm?ch=TS88158&ids=' + Array.from({ length: 101 }, (_, i) => i + 1).join(','), { headers: { authorization: 'Bearer ' + SECRET } })).status === 400, '/api/warm 坏消息号 / 超过 100 个 400');
        // /api/msg 的消息号校验:两位数以上不能被当成坏输入(没账号 → 503,不是 400)
        const am = await fetch(base + '/api/msg?ch=TS88158&id=1243', { headers: { authorization: 'Bearer ' + SECRET } });
        ok(am.status === 503, '/api/msg 四位数消息号过校验(没账号 → 503,不是 400)', am.status);
        ok((await fetch(base + '/api/msg?ch=TS88158&id=12x', { headers: { authorization: 'Bearer ' + SECRET } })).status === 400, '/api/msg 坏消息号 400');
    } finally {
        child.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 300));
        fs.rmSync(data, { recursive: true, force: true });
    }
}

// ---------- 9. TG_RULES 6:跨页相册配文 + 前置文字/预览图贴继承 + 无标题跨频道隔离与同名文件自动升级标题 ----------
{
    // 9a. boundaryProbeIds & resolveListCaptions
    const normalPage = [
        { id: 10, date: NOW, message: '正常带字视频A', video: true },
        { id: 11, date: NOW + 5, message: '正常带字视频B', video: true },
    ];
    ok(RC.boundaryProbeIds(normalPage, false).length === 0, '普通页首尾均有自带配文 → 零额外探测请求');

    // 跨页相册:第 1 页末尾 #98 带配文,第 2 页开头 #101..#102 同 groupedId 无配文;第 2 页末尾 #200 同组配文在下一页 #202
    const page2 = [
        { id: 101, date: NOW, message: '', groupedId: 'G1', video: true },
        { id: 102, date: NOW, message: '', groupedId: 'G1', video: true },
        { id: 150, date: NOW + 60, message: '推特反差女神私拍合集 #网红 #反差', video: false },
        { id: 151, date: NOW + 63, message: '', video: true },
        { id: 152, date: NOW + 66, message: '', video: true },
        { id: 160, date: NOW + 120, message: '【单部精选】白丝女仆酒店调教', groupedId: 'P1', video: false },
        { id: 161, date: NOW + 120, message: '', groupedId: 'P1', video: false },
        { id: 162, date: NOW + 125, message: '', video: true },
        { id: 170, date: NOW + 200, message: '自带标题的独立视频', video: true },
        { id: 171, date: NOW + 205, message: '', video: true },
        { id: 180, date: NOW + 300, message: '🔥防失联备用频道 https://t.me/xxx @somebot', video: false },
        { id: 181, date: NOW + 305, message: '', video: true },
        { id: 190, date: NOW + 400, message: '早先发布的预告介绍贴 #人妻', video: false },
        { id: 195, date: NOW + 2000, message: '', replyTo: { replyToMsgId: 190 }, video: true },
        { id: 200, date: NOW + 2100, message: '', groupedId: 'G2', video: true },
    ];
    const pIds = RC.boundaryProbeIds(page2, false);
    ok(pIds.includes(98) && pIds.includes(202), '分页边界切开相册时自动探测前后相邻消息 ID', pIds);
    const extra = [
        { id: 98, date: NOW - 1, message: '跨页相册头配文 #伪娘', groupedId: 'G1', video: true },
        { id: 202, date: NOW + 2101, message: '跨页相册尾配文 #女同', groupedId: 'G2', video: true },
    ];
    const resMap = RC.resolveListCaptions(page2, extra);
    ok(resMap.get(101).text === '跨页相册头配文 #伪娘' && resMap.get(102).text === '跨页相册头配文 #伪娘' && resMap.get(200).text === '跨页相册尾配文 #女同',
        '跨页相册首尾双向均能找回同组配文', [resMap.get(101), resMap.get(200)]);
    ok(resMap.get(151).text.includes('推特反差女神') && resMap.get(152).text.includes('推特反差女神')
        && resMap.get(151).gid === 'p150' && resMap.get(152).gid === 'p150',
        '前置文字贴紧跟多条无配文视频:全部继承配文并赋合成组号 p150 防误当重发删掉', [resMap.get(151), resMap.get(152)]);
    ok(resMap.get(162).text === '【单部精选】白丝女仆酒店调教' && resMap.get(162).gid === '',
        '预览图相册(多图仅首图带字)紧跟单条无配文正片:顺延继承首图配文,单条不加合成组号', resMap.get(162));
    ok(resMap.get(171).text === '' && resMap.get(181).text === '',
        '前一条是自带配文的视频(#170)或纯引流广告贴(#180)时,绝不串标题给后面的无字视频', [resMap.get(171), resMap.get(181)]);
    ok(resMap.get(195).text === '早先发布的预告介绍贴 #人妻',
        '超时但明确通过 replyTo 回复前置介绍贴的视频也能继承配文', resMap.get(195));

    // 9b. 无标题跨频道不误并,同文件跨频道合并且有真实标题到来时自动升级作品名
    const envU = { ADULT_TG_RELAY: 'https://relay.example.com', ADULT_TG_SECRET: SECRET, ADULT_TG_CHANNELS: 'ChanU1:伪娘, ChanU2:伪娘' };
    const tgU = TGL.createTg(envU);
    const chU = {
        ChanU1: [
            { id: 88, date: NOW - 300, text: '', name: 'VID_20251201_01.mp4', dur: 500, w: 1280, h: 720, size: 111000000, mime: 'video/mp4', thumb: true },
            { id: 89, date: NOW - 200, text: '', name: '', dur: 620, w: 1920, h: 1080, size: 222000000, mime: 'video/mp4', thumb: true },
        ],
        ChanU2: [
            // 与 ChanU1 #88 同消息号、时长相近,但文件不同 → 必须独立成两部,绝不按「无标题 #88」合并
            { id: 88, date: NOW - 250, text: '', name: 'IMG_0088.MOV', dur: 502, w: 1280, h: 720, size: 155000000, mime: 'video/quicktime', thumb: true },
            // 与 ChanU1 #89 完全同一文件(字节数+时长一致),且 ChanU2 给了真实片名 → 合并成一部并把作品名从「无标题 #89」升级为真实片名
            { id: 305, date: NOW - 100, text: '黑丝伪娘酒店调教完整版 #伪娘', name: '', dur: 620, w: 1920, h: 1080, size: 222000000, mime: 'video/mp4', thumb: true },
        ],
    };
    const fetchU = async (url) => {
        const u = new URL(url);
        const ch = u.searchParams.get('ch');
        const after = Number(u.searchParams.get('after')) || 0;
        const list = (chU[ch] || []).filter((m) => m.id > after);
        return { ok: true, status: 200, json: async () => ({ ok: true, ch, info: { title: ch, about: '', members: 10, top: 400 }, next: list.length ? list[list.length - 1].id : after, done: true, items: list }) };
    };
    const dbU = new Database(':memory:');
    const catU = createCatalog({ db: dbU, getSites: () => tgU.sites(), adult, httpGet: async () => { throw new Error('x'); }, log: () => { }, env: {}, now: () => NOW * 1000, sleep: async () => { }, tg: tgU, fetch: fetchU });
    await catU.tgKick(true);
    const worksU = dbU.prepare('SELECT wk, name, n_sites, bucket FROM adult_works ORDER BY id').all();
    const w88s = worksU.filter((w) => /^无标题 #88/.test(w.name));
    const wMerged = worksU.find((w) => w.n_sites === 2);
    ok(worksU.length === 3 && w88s.length === 2 && w88s[0].wk !== w88s[1].wk,
        '两个频道各自的无字 #88 不会因同消息号误并成一部', worksU);
    ok(wMerged && wMerged.name === '黑丝伪娘酒店调教' && wMerged.bucket === 'trans',
        '先收了无标题 #89、后在别的频道收到同文件带真实标题时,自动合并并升级为真实片名', wMerged);
    await catU.close();
}

console.log(`\ntg-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
