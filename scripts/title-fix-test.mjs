// 搜索纠错(lib/title-fix):打错字也搜得到。不联网:node scripts/title-fix-test.mjs
//   ① 线上真实搜不到的词(2026-12 日志)→ 该纠成哪部;② 不该纠的(片名库里本来就有 / 只是像);②b 按读音 + 正在播的优先 + 球赛不当候选(2026-12-25);
//   ②c 每个词都往下找,不看「搜不搜得到」(2026-12-25);③ 后台线程 + 片库读表;④ 网页 / 电视版接上了
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const core = require('../lib/title-fix/core');
const { createSimilar } = require('../lib/title-fix/similar');
let pass = 0, fail = 0;
const ok = (c, m, x) => { if (c) pass++; else { fail++; console.log('  ✗', m, x === undefined ? '' : JSON.stringify(x)); } };

// 小片名库:要找的那部 + 容易认错的(n = 几个站有)
const TITLES = [
    ['海贼王', 30], ['海贼王：狂热行动', 8], ['海盗战记', 5], ['冬城猎凶', 6], ['东城夜话', 2], ['天才眼镜狗', 9], ['完美的骗子', 4],
    ['综艺玩很大', 5], ['斗罗大陆2：绝世唐门', 12], ['斗罗大陆', 20], ['汪汪队立大功大电影3：勇闯恐龙岛', 3], ['汪汪队立大功', 15],
    ['在西虹市当外卖员', 2], ['西虹市首富', 14], ['琅琊榜之风起长林', 11], ['神探狄仁杰4', 7], ['神探狄仁杰', 9],
    ['辛普森一家 第三十七季', 3], ['喜人奇妙夜3', 6], ['喜人奇妙夜', 10], ['再婚皇后', 5], ['我们这一家', 4], ['妖神记 第一季', 6],
    ['青蛙王子历险记', 3], ['圆满之日', 2], ['逼我退赛开始', 2], ['皇家律师 第三季', 3], ['最高利益', 4], ['大明第一纨绔', 3],
    ['一次花开的时间', 2], ['女犯罪史【影视解说】', 9], ['星辰变 第四季', 8],
    ['花轿喜事', 10], ['花椒之味', 11], ['我的师姐是大佬', 3], ['外婆的新世界', 2], ['杀人鲸2', 3], ['湖南卫视跨年晚会', 4],
];
const F = core.createFixer(TITLES.map(([name, n]) => ({ name, n })));
const to = (kw, variants) => { const r = F.suggest(kw, variants); return r ? r.to : null; };

console.log('① 打错字 → 纠成哪部');
const CASES = [
    ['海贼玩', '海贼王', '同音字(3 个字只认片名开头)'],
    ['东城猎凶', '冬城猎凶', '同音字'],
    ['天才眼睛', '天才眼镜', '返回片名里对上的那一段,资源站搜它也能出「天才眼镜狗」'],
    ['完美骗子', '完美的骗子', '少打一个字'],
    ['綜藝玩很大', '综艺玩很大', '繁体'],
    ['斗罗大陆II绝世唐门', '斗罗大陆2：绝世唐门', 'ASCII 罗马数字'],
    ['斗罗大陆Ⅱ绝世唐门', '斗罗大陆2：绝世唐门', 'Unicode 罗马数字'],
    ['汪汪队 恐龙岛', '汪汪队立大功大电影3：勇闯恐龙岛', '用户打了空格的地方片名可以跳过一段'],
    ['xihongshi', '西虹市', '纯拼音'],
    ['fenqichanlin', '风起长林', '拼音省 g / h'],
    ['dong城猎凶', '冬城猎凶', '拼音和汉字混着打'],
    ['神探狄仁杰第四', '神探狄仁杰4', '「第四」在词尾也是季数'],
    ['辛普森37', '辛普森一家 第三十七季', '数字写法 + 停在「第37」上要带上「季」'],
    ['喜人奇妙夜第三季', null, '变体「喜人奇妙夜」片库里有 → 不纠(服务器本来就会搜它)', ['喜人奇妙夜']],
    ['再婚皇后韩剧', '再婚皇后', '后面带的杂词'],
    ['我们这一家国语', '我们这一家', '后面带的杂词'],
    ['妖神记第1季', '妖神记 第一季', '数字写法'],
    ['星辰变第嗣季', '星辰变 第四季', '数字的同音字'],
    ['花椒西施', '花轿喜事', '整个词读音一样(三个同音字)'],
    ['华娇喜事', '花轿喜事', '整个词读音一样(两个同音字)'],
    ['福南卫视跨年晚会', '湖南卫视跨年晚会', '模糊音 f/h'],
];
for (const [kw, want, why, variants] of CASES) {
    const got = to(kw, variants);
    ok(got === want, `${kw} → ${want}(${why})`, got);
}

console.log('② 不该纠的');
const NEG = [
    ['海贼王', '片名库里本来就有'],
    ['海贼', '本来就是片名的一段(LIKE 搜得到)'],
    ['满星之日', '不许随便扔掉查询里的字(≠ 圆满之日)'],
    ['比赛开始', '短词只许错一处(≠ 逼我退赛开始)'],
    ['次第花开', '「第」不挨着数字就不是季数,不能当多打的字扔掉'],
    ['仔仔历险记', '从片名中间开始对的,第一个字得一模一样(≠ 青蛙王子历险记)'],
    ['皇家律师 第一季', '季数对不上不许换(≠ 第三季)'],
    ['天高利益', '4 个字以内不许整字换掉(≠ 最高利益);至高利益 首字母对得上,给'],
    ['大梁第一纨绔', '7 个字以内不许整字换掉(≠ 大明第一纨绔)'],
    ['女犯罪史', '解说视频不算那部片'],
    ['SILO', '全大写的英文不当拼音'],
    ['ab', '太短'],
    ['我的世界', '整词同音的短词要对上整个片名(≠ 我的师姐是大佬)'],
    ['地心世界', '整词同音从片名中间开始的第一个字要一样(≠ 外婆的新世界)'],
    ['鲨人警儿', '整词同音里数字只认一模一样(≠ 杀人鲸2)'],
];
for (const [kw, why] of NEG) { const r = F.suggest(kw); ok(r === null, `${kw} 不纠(${why})`, r); }
{
    const r = F.suggest('东城猎凶');
    ok(r && r.how === 'fuzzy' && r.title === '冬城猎凶' && r.cost > 0, '返回 how / title / cost', r);
    const s = F.suggest('綜藝玩很大');
    ok(s && s.how === 'same' && s.cost === 0, '繁简不同 = same', s);
    const h = F.suggest('花椒西施');
    ok(h && h.how === 'sound' && h.cost === 0.9, '整词同音 = sound', h);
    const p = F.suggest('xihongshi');
    ok(p && p.how === 'pinyin', '拼音 = pinyin', p);
}
{
    // 同样像的几部取站多的那部
    const G = core.createFixer([{ name: '琉璃美人煞', n: 12 }, { name: '琉璃美人沙', n: 1 }]);
    const r = G.suggest('琉璃美人杀');
    ok(r && r.to === '琉璃美人煞', '一样像的取站多的', r);
}
{
    // 归一:零宽字符 / 全角 / 大小写
    ok(core.simpleNorm('​我真没想重生啊·动态漫​') === '我真没想重生啊动态漫', 'simpleNorm 去零宽字符');
    ok(core.prep('第三十七季').s === '第37季' && core.prep('斗罗大陆Ⅱ').s === '斗罗大陆2', 'prep 数字写法');
}
{
    // 速度:20 万片名的库里一次查询要在几十毫秒内(这里只用小库测接口,不测速)
    ok(typeof F.size === 'number' && F.size === TITLES.length - 1, 'size 不算解说视频', F.size);
}

console.log('②b 按读音找:正在播的优先,球赛 / 番号不当候选');
{
    // [片名, 几个站有, 最近几个站更新过, 分类]
    const LIB = [
        ['后会有期', 12, 0], ['后会无期', 13, 0], ['后会友期', 15, 15, '大陆综艺'], ['越狱', 13, 0], ['越狱第二季', 12, 0], ['乐园', 9, 0], ['月与你的故事', 12, 4], ['牧神记', 15, 15], ['暮色相拥', 13, 0], ['暮色正浓', 13, 0],
        ['树下惊魂', 13, 0], ['苏小姐，劫个婚', 15, 8], ['苏小姐，你的马甲太多了', 15, 8], ['换乘恋爱', 10, 0], ['欢迎来龙餐馆', 15, 1], ['欢迎来到农家乐', 12, 0], ['欢迎来到地狱', 12, 0], ['狂飙', 15, 0], ['监视', 13, 0], ['琅琊榜', 13, 0], ['狼牙棒', 6, 0],
        ['以她之名', 12, 0], ['以他人之名', 12, 5], ['猎物', 11, 0], ['诱惑岛 第四季', 6, 0], ['诱惑岛 第六季', 6, 0], ['亲爱的X', 13, 0], ['夏日女孩', 9, 0], ['古乐风华录', 15, 15], ['武动乾坤', 13, 0], ['舞：动', 13, 0],
        ['中甲 丹东腾跃vs石家庄功夫', 6, 6, '足球'], ['丹东腾越', 6, 6, '足球赛事'], ['1月12日 NBA常规赛 湖人VS勇士', 9, 9, '篮球'], ['REBDB-822 温泉之旅', 3, 0, '写真'], ['死神来了预告片合集', 3, 0], ['死亡预告', 9, 0], ['色情帝国的崩塌', 3, 0], ['双轨', 12, 0], ['雄狗', 2, 0], ['一人之下天尊归来', 13, 9], ['一人之下', 12, 0], ['异人之下', 12, 0],
    ];
    const G = core.createFixer(LIB.map(([name, n, h, t]) => ({ name, n, h, t: t || '国产剧' })));
    const all = (kw, v) => { const r = G.suggest(kw, v); return r ? [r.to, ...r.more].join('|') : null; };
    for (const [kw, want, why] of [
        ['后会又期', '后会友期|后会有期', '两部都同音:正在播的在前,另一部也给'], ['后悔有期', '后会友期|后会有期', '同上'], ['狼牙榜', '狼牙棒|琅琊榜', '差一个同音字的、整词同音的都给'], ['以他之名', '以她之名|以他人之名', '一样像的几部都给'],
        ['yueyu', '越狱', '打完整的拼音:真有一部叫这个的优先'], ['shuxia', '树下', '一个音不差的先给(≠ 苏小姐)'], ['mushe', '牧神', '没打完的拼音:正在播的'], ['wudong', '武动|舞：动', '一个音不差的几部都给,站一样多的先给字中间没有标点的'], ['houhuiyouqi', '后会友期|后会有期', '拼音:正在播的在前,另一部也给'],
        ['狂标', '狂飙', '两个字的同音字(片库里没有「狂标」)'], ['死亡玉告', '死亡预告', '片名里就有「预告」的不算预告片'], ['后会友期网络大电影', '后会友期', '后面带的杂词'], ['综艺后会友期', '后会友期', '前面带的杂词'], ['猎物韩剧', '猎物', '真有一部叫这个的'], ['诱惑岛 第二', '诱惑岛', '季数没打完、也没有那一季的:不给成别的季'],
        ['欢迎来到龙', '欢迎来龙', '多打一个「到」(≠ 欢迎来到农家乐)'], ["欢迎来到long'can'guan", '欢迎来龙餐馆', '后半截是拼音'], ['古月风花', '古乐风华', '正在播的只打了前几个字,整词同音'], ['古月feng', '古乐风', '不常用的读音也认(乐 = yue)'],
    ]) { const r = all(kw); ok(r === want, `${kw} → ${want}(${why})`, r); }
    for (const [kw, why] of [
        ['shuang', '只有一个音的拼音不拆'], ['xiong', '同上'], ['dong teng', '球赛不当候选'], ['丹东腾月', '球赛不当候选'], ['湖人vs勇土', '球赛不当候选'], ['温泉之履', '写真番号不当候选'], ['死神来了预告片合辑', '预告片不当候选'], ['换身恋爱', '两边都要是常用读音(乘 = sheng 不算)'], ['夏日如', '三个字的近音要整个片名'],
        ['色情短剧', '类别词去掉后只剩两个字、又没有一部叫这个的'], ['亲爱的x', '小写的罗马数字也是原词,搜得到'], ['僵视', '两个字的近音不认(≠ 监视)'],
    ]) { const r = all(kw); ok(r === null, `${kw} 不纠(${why})`, r); }
    const tw = (kw) => G.twins(kw).map((v) => v.name + (v.near ? '~' : '')).join('|');
    ok(tw('后会有期') === '后会友期' && tw('后会友期') === '后会有期' && tw('后会有') === '后会友期' && tw('异人之下') === '一人之下' && tw('监视') === '' && tw('越狱') === '', 'twins:整个片名读音一样;正在播的可以只打前几个字;两个字的不找', [tw('后会有期'), tw('后会友期'), tw('后会有')]);
    ok(core.readings().get('行')[0] === 'xing' && core.readings().get('乐').includes('yue') && core.soundStep('jin', 'jing') === 1 && core.soundStep('zen', 'cheng') === 9 && core.soundStep('zen', 'zheng') === 2, '常用读音放最前;容易混的地方一处算一步');
}

console.log('②c 每个词都往下找,不看「搜不搜得到」(用户:「我们就不应该把任何词当作能被搜到的词」)');
{
    const LIB = [
        ['后会有期', 12, 0], ['后会无期', 13, 0], ['后会友期', 15, 15, '大陆综艺'], ['毛雪汪', 14, 12, '大陆综艺'], ['一盆毛血旺，砸出个老公', 3, 1, '短剧'], ['莲花楼', 14, 0], ['狂飙', 15, 0], ['海贼王', 15, 15, '日本动漫'], ['庆余年', 13, 0], ['庆余年第二季', 13, 0],
        ['冒险王', 13, 0], ['买下我', 12, 0], ['霸王花', 12, 0], ['疯狂动物城', 14, 0], ['疯狂动物城2', 14, 14], ['疯狂的石头', 13, 0], ['蜘蛛侠', 13, 0], ['蜘蛛侠：英雄归来', 13, 0], ['光与影', 13, 0], ['甄嬛传', 13, 0], ['哈利·波特与魔法石', 13, 0], ['哈利·波特与密室', 13, 0], ['哈利·波特与火焰杯', 13, 0],
        ['诛仙', 13, 0], ['长安异事录', 9, 9], ['功夫', 15, 0], ['工夫', 5, 0], ['小心', 9, 0], ['蜡笔小新', 15, 15, '日本动漫'], ['庆余年之帝王业', 6, 0], ['谷雨', 13, 0], ['埃及艳后 Egyptian', 5, 0], ['有盼头', 13, 13], ['顾医生', 9, 0], ['复仇', 12, 0],
        ...Array.from({ length: 400 }, (_, i) => ['我的爱人的故事' + String.fromCharCode(0x5200 + i * 7) + String.fromCharCode(0x6200 + i * 5), 1, 0]),
    ];
    const G = core.createFixer(LIB.map(([name, n, h, t]) => ({ name, n, h, t: t || '国产剧' }))), S = createSimilar({ base: G.tables, aliases: [] });
    const say = (kw, forms) => { const r = S.find(kw, forms || [], true, G.suggest, G.twins, G); return r ? r.how + (r.quiet ? '(静)' : '') + (r.found ? '+' : '') + ':' + r.list.map((x) => x.name).join('|') : null; };
    ok(JSON.stringify(G.standing('毛血旺')) === '{"n":0,"h":0,"mid":3}' && G.standing('毛雪汪').n === 14 && G.standing('砸出个老公').n === 3, 'standing:只夹在别的片名中间的不算片名;片名开头 / 标点后面那一段才算', [G.standing('毛血旺'), G.standing('砸出个老公')]);
    for (const [kw, want, why, forms] of [
        ['毛血旺', 'sound+:毛雪汪', '只夹在《一盆毛血旺，砸出个老公》中间:照样找;+ = 原词也搜得出东西'], ['毛血旺综艺', 'sound:毛雪汪', '后面带杂词的也是'], ['毛血旺 第二季', 'sound+:毛雪汪', '带季数的', ['毛血旺']], ['毛血旺第3期', 'sound:毛雪汪', '带第几期的'], ['毛血旺 芒果', 'sound:毛雪汪', '后面带平台名'],
        ['吼汇由期', 'sound:后会友期|后会有期', '四个字全是同音字'], ['好会有期', 'similar:后会友期|后会有期', '一个字光是首字母一样(h)'], ['后会永期', 'similar:后会友期|后会有期|后会无期', '一个字光是首字母一样(y)'], ['莲花路', 'fuzzy:莲花楼', '三个字的,不是第一个字'], ['后有会期', 'similar:后会有期|后会友期', '相邻两个字打反了'],
        ['hhyq', 'initials:后会友期|后会有期', '首字母:正在播的在前'], ['HHYQ', 'initials:后会友期|后会有期', '大写的首字母'], ['后会yq', 'initials:后会友期|后会有期', '前半截打字、后半截首字母'], ['mxw', 'initials:毛雪汪|冒险王|买下我', '三个字母的'], ['hlbt', 'initials:哈利·波特', '只打了片名开头:好几部都这么开头的,给那几个字'],
        ['zhizhuxio', 'pinyin:蜘蛛侠', '全拼里漏了一个字母'], ['houhuiyoiqi', 'pinyin:后会友期|后会有期', '全拼里按错一个字母'], ['maoxuewan', 'pinyin:毛雪汪', '前后鼻音打反'], ['guyu', 'pinyin:谷雨', '四个字母的全拼:正好是一整个片名'],
        ['疯狂动物世界2', 'similar:疯狂动物城', '到处都有的片放宽一档'], ['长安诡事录', 'similar:长安异事录', '正在播的:错一个不相干的字'],
        ['动漫 海贼玩', 'fuzzy:海贼王', '前面带类别词'], ['电视剧 狂标', 'sound:狂飙', '类别词 + 两个字的'], ['霸王花 叶子楣', 'noise:霸王花', '片名 + 演员:一截一截找'], ['成毅 莲花路', 'fuzzy:莲花楼', '演员 + 打错的片名'], ['杜琪峰  复仇', 'noise:复仇', '两个字的那截得到处都有'], ['后会有期第2期', 'twin:后会友期', '带第几期的,读音一样的那部也给', ['后会有期']],
        ['YPT', 'initials+:有盼头', '只夹在 Egyptian 中间的不算片名'], ['后会有期', 'twin:后会友期', '自己就是片名的:读音一样、正在播的那部也给'],
    ]) { const r = say(kw, forms); ok(r === want, `${kw} → ${want}(${why})`, r); }
    for (const [kw, why, forms] of [
        ['后会友期', '自己就是正在播的那部'], ['庆余年', '到处都有,没有读音一样的'], ['高圆圆', '首字母和《光与影》一样:汉字光靠首字母的只许一个字'], ['周星驰', '首字母和《甄嬛传》一样'], ['鬼医生', '三个字的第一个字不能只有首字母一样(≠ 顾医生)'], ['小新', '两个字、夹在别的片名里的不猜(≠ 小心)'], ['shen', '拼得出来的不当首字母'], ['www', '一串一样的字母'],
        ['功夫', '两个字的不找读音一样的另一部(≠ 工夫)'], ['最新电影', '只有类别词'], ['在一个没有后会的世界里 功夫', '占得太少的那截不算'], ['庆余年 第二季', '服务器已经一起搜了', ['庆余年']],
    ]) { const r = say(kw, forms); ok(r === null, `${kw} 不给(${why})`, r); }
}

console.log('③ 后台线程:从片库(title-index.db)读表');
{
    let Database = null;
    try { Database = require('better-sqlite3'); } catch (e) { console.log('  (没装 better-sqlite3,跳过)'); }
    if (Database) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfix-'));
        const dbFile = path.join(dir, 'title-index.db');
        const db = new Database(dbFile);
        db.exec(`CREATE TABLE ti_titles (site TEXT NOT NULL, vod_id TEXT NOT NULL, name TEXT NOT NULL, norm TEXT NOT NULL, tname TEXT NOT NULL DEFAULT '', t INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site, vod_id)) WITHOUT ROWID;`);
        const ins = db.prepare('INSERT INTO ti_titles (site, vod_id, name, norm, tname, t) VALUES (?, ?, ?, ?, ?, ?)'), DAY = 864e5;
        const norm = (s) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
        let id = 0;
        for (const [name, n] of TITLES) for (let k = 0; k < Math.min(n, 3); k++) ins.run('s' + k, String(++id), name, norm(name), /解说/.test(name) ? '影视解说' : '剧集', Date.now() - 400 * DAY);
        for (let k = 0; k < 5; k++) { ins.run('s' + k, String(++id), '后会有期', norm('后会有期'), '剧情片', Date.now() - 400 * DAY); ins.run('s' + k, String(++id), '后会友期', norm('后会友期'), '大陆综艺', Date.now() - 2 * DAY); }
        db.close();
        const { createTitleFix } = require('../lib/title-fix');
        let on = true;
        const tf = createTitleFix({ dbFile, enabled: () => on, opts: { startDelayMs: 0, minRows: 1, timeoutMs: 3000 } });
        ok((await tf.suggest('东城猎凶')) === null, '线程起来之前 → null(照常搜)');
        tf.start();
        const t0 = Date.now();
        while (!tf.status().ready && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 50));
        ok(tf.status().ready && tf.status().size > 20, '建好表', tf.status());
        const r = await tf.suggest('东城猎凶', []);
        ok(r && r.to === '冬城猎凶', '线程里纠错', r);
        ok((await tf.suggest('东城猎凶', [])) === r, '同一个词第二次走缓存');
        ok((await tf.suggest('海贼王', [])) === null, '片库里有的不纠');
        const tw = await tf.find('后会有期', [], { full: true });
        ok(tw && tw.how === 'twin' && tw.list[0].name === '后会友期' && !tw.quiet, '片库的更新时间读进来了:搜「后会有期」也给正在播的《后会友期》', tw);
        const ini = await tf.find('hhyq', [], { full: true });
        ok(ini && ini.how === 'initials' && ini.list.map((x) => x.name).join('|') === '后会友期|后会有期', '线程里首字母也认', ini);
        ok((await tf.find('后会友期', [], { full: true })) === null && (await tf.find('后会有期', [], { full: false })) === null, '搜的就是正在播的那部 / 电视版只要又名的:不加');
        on = false;
        ok((await tf.suggest('东城猎凶', [])) === null, 'TITLE_FIX_DISABLE → null');
        tf.stop();
        // 库文件不存在:线程报 fail,不崩,suggest 一直 null
        const tf2 = createTitleFix({ dbFile: path.join(dir, 'nope.db'), opts: { startDelayMs: 0, timeoutMs: 500 } });
        tf2.start();
        await new Promise((r) => setTimeout(r, 1500));
        ok(!tf2.status().ready && tf2.status().error, '没有片库:不崩,不纠', tf2.status());
        ok((await tf2.suggest('东城猎凶', [])) === null, '没有片库 → null');
        tf2.stop();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* Windows 上 worker 可能还占着文件 */ }
    }
}

console.log('④ 网页 / 电视版 / 服务器接上了');
{
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const gen = new Function(server.slice(server.indexOf('function generateSearchKeywords('), server.indexOf('\n}', server.indexOf('function generateSearchKeywords(')) + 2) + '; return generateSearchKeywords;')();
    ok(gen('后会有期第2期').includes('后会有期') && gen('奔跑吧第十二期').includes('奔跑吧') && gen('名侦探柯南第100集').includes('名侦探柯南') && gen('庆余年第二季').includes('庆余年') && gen('下一集').length === 1, 'server.js:第几期 / 第几集也去掉再搜一遍', gen('后会有期第2期'));
    ok(/req\.query\.fix === '1'/.test(server) && /event: fix\\n/.test(server), 'server.js:?fix=1 才纠,发 event: fix');
    ok(/searchKeywords\.splice\(1, 0/.test(server), 'server.js:纠出来的词插在原词后面一起搜');
    ok(/envFlag\('TITLE_FIX_DISABLE'\)/.test(server), 'server.js:TITLE_FIX_DISABLE 走 envFlag');
    const page = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
    ok(page.includes("url += '&fix=1'") && page.includes("addEventListener('fix'") && page.includes('searchNoFix'), '网页:带 fix=1、接 fix 事件、有「只搜原词」');
    ok(/if \(!f\.quiet\) fix = \{/.test(server) && /aka: fix\.aka/.test(server) && page.includes("searchFix.how === 'twin'") && page.includes('searchFix.aka[i]'), '服务器 + 网页:读音一样的另一部(twin)有自己的说法,quiet 的不提示,相近片名注明又名');
    ok(/found: f\.found \? 1 : 0/.test(server) && /found: fix\.found/.test(server) && page.includes('found: !!f.found') && /searchFix\.found \|\| searchFix\.how === 'twin' \? '也搜了'/.test(page) && page.includes("searchFix.how === 'initials' ? '首字母"), '服务器 + 网页:原词自己也搜得出东西的写「也搜了」,首字母有自己的说法');
    ok(/own = \(f && !f\.quiet && f\.list \|\| \[\]\)/.test(server) && /tvSugMerge\(iq && iq\.length \? \[iq, own\] : \[own, so\], 12\)/.test(server), '电视版联想:加上自己片库里读音 / 首字母对得上的');
    const fill = page.slice(page.indexOf('this._fillEs = new EventSource'), page.indexOf('this._fillEs = new EventSource') + 200);
    ok(fill && !fill.includes('fix=1'), '网页:后台按片名补线路(_srcFill)不纠错');
    const tvApi = fs.readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8');
    const tvSearch = fs.readFileSync(path.join(ROOT, 'public/tv/search.js'), 'utf8');
    ok(tvApi.includes("(opt.fix ? '&fix=' + (opt.fix === 'alias' ? 'alias' : '1') : '')") && tvApi.includes("addEventListener('fix'"), '电视版 api:opt.fix / onFix');
    ok(tvSearch.includes('fix: !noFix') && tvSearch.includes("data-op=\"nofix\""), '电视版搜索页:提示 + 只搜原词');
    ok(tvApi.includes('aka: isArr(f.aka)') && tvSearch.includes("fixInfo.how === 'twin'") && tvApi.includes('found: f.found ? 1 : 0') && tvSearch.includes('fixInfo.found ||') && tvSearch.includes("'首字母找到'"), '电视版:twin / 首字母 / 「也搜了」的说法、又名');
}

console.log(`\n${fail ? '❌' : '✅'} ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
