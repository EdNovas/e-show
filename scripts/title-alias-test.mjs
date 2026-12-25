// 按别名 / 按相似度搜(lib/title-alias + lib/title-fix/similar)。不联网:node scripts/title-alias-test.mjs
//   ① 又名拆开 ② 该再搜哪些名字(2026-12-21 求片反馈里搜不到的那几部 + 线上真实搜索词)③ 收又名:挑站 / 断点 / 增量 / 坏页
//   ④ 后台线程从片库读又名(片名索引是空的 / 只有两三个站时也能用)⑤ 相关度:短的又名只认片名就是它的 ⑥ 服务器 / 网页 / 电视版接上了
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const core = require('../lib/title-fix/core');
const { createSimilar, splitAlias } = require('../lib/title-fix/similar');
let pass = 0, fail = 0;
const ok = (c, m, x) => { if (c) pass++; else { fail++; console.log('  ✗', m, x === undefined ? '' : JSON.stringify(x)); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, a);

console.log('① 又名拆开');
eq(splitAlias('Weak Hero Class 1 / 弱美男英雄 / 弱小英雄'), ['Weak Hero Class 1', '弱美男英雄', '弱小英雄'], '斜杠');
eq(splitAlias('亲爱的占卜师,My Magic Prophecy,คำทำนายที่ร่ายรัก').slice(1), ['亲爱的占卜师', 'My Magic Prophecy', 'คำทำนายที่ร่ายรัก'], '逗号');
ok(splitAlias('你好，李焕英 / Hi, Mom').includes('你好，李焕英'), '片名自己带逗号的,整段也留着');
eq(splitAlias('爱在黎明破晓时(台) / 谍报暗线（港/台）'), ['爱在黎明破晓时', '谍报暗线'], '哪里的叫法去掉');
eq(splitAlias('暂无'), [], '占位词不要'); eq(splitAlias(''), [], '空'); eq(splitAlias(null), [], 'null');

// 小片库:n = 几个站有;又名照资源站的写法
const TITLES = [
    ['我的魔法预言', 13], ['我的占卜师男友', 2], ['你却爱着一个他', 12], ['古乐风华录', 8], ['相亲结婚日语', 3], ['我会永远保护你', 12],
    ['我们的蓝调', 13], ['我们的蓝调时光 我們的藍調時光', 1], ['学生会也有洞！', 12], ['致命游戏', 12], ['恶之花', 9], ['活着', 13], ['只有爱能让我生存', 13],
    ['攻略我的女上司', 13], ['她的私信', 4], ['分手的决心', 12], ['欢迎来龙餐馆', 10], ['喜人奇妙夜', 13], ['喜人奇妙夜3', 11], ['海贼王', 13], ['海贼王女', 9],
    ['亲密', 12], ['亲密敌人', 12], ['三生三世十里桃花', 13], ['郭富山', 1], ['庆余年', 13], ['庆余年 第二季', 12], ['冬城猎凶', 6], ['疯狂的石头', 13], ['疯狂的麦咭', 9], ['亲爱的，热爱的', 13], ['朝九晚五', 6], ['消失的裂痕', 2], ['三八佳人', 9],
    ['短剧甲', 2], ['短剧乙', 2], ['短剧丙', 2], ['短剧丁', 2], ['短剧戊', 2], ['短剧己', 2], ['短剧庚', 2], ['某某预告片合集', 3],
    // 填一些常见字,让「的 / 我 / 爱」这类字的分量像真片库一样轻
    ...Array.from({ length: 400 }, (_, i) => ['我的爱人的故事' + String.fromCharCode(0x5200 + i * 7) + String.fromCharCode(0x6200 + i * 5), 1]),
];
const ALIASES = [
    ['我的魔法预言', 'คำทำนายที่ร่ายรัก,亲爱的占卜师,天定言情,My Magic Prophecy'], ['我的占卜师男友', '亲爱占卜师'], ['我们的蓝调', '我们的蓝调时光 / Our Blues'],
    ['我会永远保护你', '情敌保护令 / I Will Always Save You'], ['学生会也有洞！', '脑洞学生会 / 学生会也有洞'], ['致命游戏', '死亡万花筒 / The Spirealm'], ['恶之花', '邪恶之花 / Flower of Evil'],
    ['疯狂的石头', '疯狂的宝石'], ['疯狂的麦咭', '疯狂的石头'], ['三八佳人', '朝九晚五'], ['只有爱能让我生存', '活着'], ['攻略我的女上司', '她的私心交易'], ['亲密', 'CLOSe'],
    ...['甲', '乙', '丙', '丁', '戊', '己', '庚'].map((x) => ['短剧' + x, '都市热播短剧']),
];
const F = core.createFixer(TITLES.map(([name, n]) => ({ name, n })));
const S = createSimilar({ base: F.tables, aliases: ALIASES.map(([name, sub]) => ({ name, sub })) });
const find = (kw, forms, full) => S.find(kw, forms || [], full !== false, F.suggest);
const got = (kw, forms, full) => { const r = find(kw, forms, full); return r ? r.how + ':' + r.list.map((x) => x.name).join('|') : null; };

console.log('② 该再搜哪些名字');
eq(got('亲爱的占卜师'), 'alias:我的魔法预言', '求片 #36:首页叫《亲爱的占卜师》,资源站叫《我的魔法预言》');
eq(got('亲爱的占卜师', [], false), 'alias:我的魔法预言', '没登录:又名也给');
eq(got('亲愛的占卜師'), 'alias:我的魔法预言', '繁体');
eq(got('天定的言情', ['My Magic Prophecy']), 'alias:我的魔法预言', '首页卡片带来的原名也是又名');
eq(got('天定的言情', [], false), 'alias:我的魔法预言', '又名里没有「的」、搜的时候多打了一个(没登录也给)');
eq(got('疯狂石头', [], false), 'alias:疯狂的石头', '少个「的」:先认片名,不被别的片填错的又名带走(没登录也给)');
eq(got('亲爱热爱', [], false), 'alias:亲爱的，热爱的', '少两个「的」'); eq(got('朝九晚五之', [], false), 'alias:朝九晚五', '多一个「之」,而它又是别的片的又名');
eq(got('消失的裂痕', [], false), null, '本来就是一部片(只有 2 个站有):不说「它在资源站叫它自己」'); eq(got('消失裂痕', [], false), 'alias:消失的裂痕', '少个「的」');
eq(got('疯狂宝石', [], false), 'alias:疯狂的石头', '又名里有「的」、搜的时候少打了'); eq(got('天定言语', [], false), null, '没登录:错一个字的不猜');
ok(/^similar:你却爱着一个他/.test(got('你却爱着那个他') || ''), '求片 #34:记错一个词', got('你却爱着那个他'));
eq(got('你却爱着那个他', [], false), null, '没登录:不猜');
ok(/古乐风华录/.test(got('古月风华录') || ''), '求片 #24:错一个字', got('古月风华录'));
ok(/^similar:我的占卜师男友|^similar:我的魔法预言/.test(got('亲爱占卜师们') || ''), '多一个字也找得到', got('亲爱占卜师们'));
ok(/我会永远保护你/.test(got('情敌保护') || ''), '又名只打了一半', got('情敌保护'));
eq(got('我们的蓝调时光'), 'alias:我们的蓝调', '只有 1 个站叫这个名字,别的站都叫《我们的蓝调》');
eq(got('脑洞学生会'), 'alias:学生会也有洞！', '又名'); eq(got('邪恶之花'), 'alias:恶之花', '又名'); eq(got('死亡万花筒'), 'alias:致命游戏', '又名');
ok(/分手的决心/.test(got('分手的决定') || '') && /欢迎来龙餐馆/.test(got('欢迎来龙餐厅') || ''), '错一个字的长片名', [got('分手的决定'), got('欢迎来龙餐厅')]);
ok(/攻略我的女上司/.test(got('她的私心') || '') && /她的私信/.test(got('她的私心') || ''), '又名打了一半 + 也像打错字:两个都给', got('她的私心'));
eq(got('活着'), null, '本来就有 13 个站的片名:不拿别的片的又名添乱');
eq(got('庆余年'), null, '搜得到的不动'); eq(got('庆余年第3季', ['庆余年']), null, '去掉季数搜得到的不动');
eq(got('都市热播短剧'), null, '挂在一大堆片上的又名是杂词');
eq(got('东城猎凶'), 'sound:冬城猎凶'.replace('sound', (find('东城猎凶') || {}).how), '打错字的老路照旧');
eq(got('郭富城'), null, '三个字的人名不硬凑'); eq(got('顶级差距'), null, '真没有的就没有'); eq(got('预告片合集大全'), null, '预告不算');
ok(find('你却爱着那个他').list.every((x) => x.score === undefined || x.score >= 0.7) && S.similar('的的的的的').length === 0, '分数不够的不给');
eq(S.support('庆余年') >= 4 && S.support('顶级差距'), 0, 'support:几个站有');
{
    // 2026-12-25:搜得到的词也看有没有读音一样的另一部;不相干的不凑数。[片名, 几个站有, 最近几个站更新过]
    const L2 = [
        ['后会有期', 12, 0], ['后会无期', 13, 0], ['后会友期', 15, 15], ['复仇者联盟', 13, 0], ['复仇者联盟5', 14, 14], ['父愁者联盟', 12, 0], ['异人之下', 12, 0], ['一人之下', 13, 0], ['天使之尘', 1, 0], ['天使之城', 13, 0], ['食神', 13, 0], ['死神', 13, 9], ['活着', 13, 0],
        ['行骗天下', 8, 0], ['反骗天下', 12, 0], ['权力的游戏第一季', 13, 0], ['权力的游戏第三季', 13, 0], ['真正的权力的游戏', 2, 0], ['七王国的骑士第一季', 12, 0], ['出租车', 12, 0], ['美丽笨女人', 9, 0], ['父母的愿望', 9, 0], ['目击者约瑟芬', 9, 0],
        ['我的魔法预言', 13, 0], ['千面珍宝金', 5, 0], ['寒阳风起春山境', 13, 2], ['哆啦A梦第二季', 12, 0], ['喜人奇妙夜', 12, 0], ['喜人奇妙夜3', 15, 15], ['被遗忘的爱', 12, 0], ['失焦命案：被遗忘的女童', 5, 0], ['无声的回响.', 9, 0], ['换身遇爱', 7, 0],
        ...Array.from({ length: 400 }, (_, i) => ['我的爱人的故事' + String.fromCharCode(0x5200 + i * 7) + String.fromCharCode(0x6200 + i * 5), 1, 0]),
    ];
    const A2 = [['我的魔法预言', '亲爱的占卜师'], ['千面珍宝金', '写珍集'], ['寒阳风起春山境', '春山境'], ['哆啦A梦第二季', '机器猫'], ['七王国的骑士第一季', '权力的游戏前传剧']];
    const F2 = core.createFixer(L2.map(([name, n, h]) => ({ name, n, h }))), S2 = createSimilar({ base: F2.tables, aliases: A2.map(([name, sub]) => ({ name, sub })) });
    const run = (kw, forms, full) => S2.find(kw, forms || [], full !== false, F2.suggest, F2.twins);
    const say = (kw, forms, full) => { const r = run(kw, forms, full); return r ? r.how + (r.quiet ? '(静)' : '') + ':' + r.list.map((x) => x.name + (x.via ? '〔' + x.via + '〕' : '')).join('|') : null; };
    eq(say('后会有期'), 'twin:后会友期', '搜「后会有期」也给正在播的《后会友期》'); eq(say('后会有'), 'twin:后会友期', '只打了三个字'); eq(say('后会有期第二季', ['后会有期']), 'twin:后会友期', '带季数的看去掉季数的');
    eq(say('后会友期'), null, '搜的就是正在播的那部:没打错,不加'); eq(say('后会有期', [], false), null, '电视版点卡片只要又名:不加');
    eq(say('异人之下'), 'twin(静):一人之下', '都是老片、只差一个字:一起搜,不提示'); eq(say('复仇者联盟'), null, '差两个字的老片不加(≠ 父愁者联盟)'); eq(say('父愁者联盟'), 'twin:复仇者联盟', '反过来:正在上映的那部给');
    eq(say('天使之尘'), 'twin:天使之城', '只有 1 个站有的词:只差前后鼻音 / 平翘舌的也给'); eq(say('行骗天下'), null, 'x-f 这种不算近音'); eq(say('食神'), null, '两个字的不找(≠ 死神)');
    eq(say('后会期'), 'similar:后会友期|后会无期|后会有期', '少打一个字、几部一样像:都给,正在播的在前');
    eq(say('权力的游戏山'), 'similar:权力的游戏', '后面多打了字:就是前面那部,不带季数'); eq(say('权利的游戏'), 'fuzzy:权力的游戏', '不拿又名多几个字的《七王国的骑士》凑数'); eq(say('出租车女孩'), null, '三个字的片名后面多两个字:不是它');
    eq(say('我的占卜师'), 'similar:我的魔法预言〔亲爱的占卜师〕', '靠又名认出来的带上又名(界面要写明)'); eq(say('写真集'), null, '又名只是同音、只有三个字的不算(≠ 写珍集)'); eq(say('春山镜'), 'similar:寒阳风起春山境〔春山境〕', '片名里就有那个又名的算');
    eq(say('日本女人'), null, '≠ 美丽笨女人'); eq(say('继母的愿望'), null, '≠ 父母的愿望'); eq(say('目击者约瑟夫'), 'similar:目击者约瑟芬', '最后一个字记错'); eq(say('换身遇着爱'), 'fuzzy:换身遇爱', '中间多打一个「着」'); eq(say('换身遇见爱'), 'similar:换身遇爱', '中间多打一个字');
    ok(!/被遗忘的爱/.test(say('被遗忘的女儿') || ''), '最后两个字都对不上的不给', say('被遗忘的女儿')); eq(say('机器猫'), 'alias:哆啦A梦〔机器猫〕', '又名没写第几季,片名也不带'); eq(say('无声的回响f'), 'similar:无声的回响', '片名末尾的句号去掉再搜'); eq(say('喜剧奇妙夜'), 'similar:喜人奇妙夜', '去掉季数,三季都搜得到');
}
ok(S._weight('的') < S._weight('占') / 2, '「的」的分量比「占」轻得多', [S._weight('的'), S._weight('占')]);

console.log('③ 收又名');
{
    const { createTitleAlias } = require('../lib/title-alias');
    const mk = (names, o = {}) => { const s = Object.assign({ list: names.map((n, i) => ({ vod_id: i + 1, vod_name: n[0], vod_sub: n[1] })), recent: [], calls: [], bad: new Set(), per: 100, total: 0 }, o); s.handle = (p) => { s.calls.push(p.toString()); const pg = +p.get('pg'); if (s.down || s.bad.has(pg)) throw new Error('timeout'); if (s.cut && s.cut[pg]-- > 0) return JSON.stringify({ code: 1, page: pg, pagecount: 1, total: 0, list: [] }); const src = p.get('h') ? s.recent : s.list, per = Math.min(+p.get('pagesize'), s.per); return JSON.stringify({ code: 1, page: pg, pagecount: Math.max(1, Math.ceil((s.fake || src.length) / per)), total: s.total || src.length, list: src.slice((pg - 1) * per, pg * per) }); }; return s; };
    const many = (n, share, tag) => Array.from({ length: n }, (_, i) => [tag + '片' + i, i % 100 < share ? tag + '又叫' + i : tag + '片' + i]);
    const H = { ff: mk(many(950, 60, '飞')), a1: mk(many(900, 50, '甲')), a2: mk(many(900, 50, '甲')), b: mk(many(800, 40, '乙')), c: mk(many(700, 5, '丙')), d: mk(many(900, 70, '丁'), { per: 20 }) };
    const SITES = [['c', 'c'], ['a1', 'a1'], ['a2', 'a2'], ['ffzy', 'ff'], ['b', 'b'], ['d', 'd']].map(([key, h]) => ({ key, name: '站' + key, api: 'https://' + h + '.test/api.php/provide/vod' }));
    const httpGet = async (u) => { const x = new URL(u); return H[x.host.split('.')[0]].handle(x.searchParams); };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'talias-')), dbFile = path.join(dir, 't.db');
    let T = 1.8e12, told = 0;
    const O = (o = {}) => Object.assign({ dbFile, sites: () => SITES, httpGet, now: () => T, onUpdate: () => told++, opts: { pageGapMs: 0, pagesPerTick: 4, minAliases: 100, probesPerTick: 10, updateRows: 300, updateGapMs: 0, sitesMax: 3 } }, o);
    let ta = createTitleAlias(O());
    await ta.tick();
    eq(ta.status().sites.map((s) => s.key).sort(), ['a1', 'b', 'ffzy'], '先用认得的(非凡),再按又名多少挑:镜像只留一个,又名少的、一页给不到 50 部的不要');
    ok(ta.status().sites.every((s) => s.pg === 5 && !s.done) && ta.status().n > 0 && told >= 1, '一轮翻几页,记下翻到哪;攒够一批就叫查找线程重读', [ta.status().sites, told]);
    ta.stop();
    H.b.calls.length = 0;
    ta = createTitleAlias(O());   // 重启接着翻
    await ta.tick();
    ok(/pg=4/.test(H.b.calls[0]) && !H.b.calls.some((c) => /pg=1(&|$)/.test(c)), '重启从断点接着翻', H.b.calls);
    for (let i = 0; i < 3; i++) { T += 60e3; await ta.tick(); }
    const st = ta.status();
    ok(st.sites.every((s) => s.done), '翻完了', st.sites); eq(st.sites.find((s) => s.key === 'ffzy').n, 590, '只存有别的名字的(和片名一样的不存)');
    const Database = require('better-sqlite3'), db = new Database(dbFile);
    eq(db.prepare("SELECT name, sub FROM ta_alias WHERE site = 'ffzy' AND vod_id = '3'").get(), { name: '飞片2', sub: '飞又叫2' }, '存的是片名 + 又名原文');
    // 增量
    const before = H.ff.calls.length; T += 3600e3; await ta.tick(); eq(H.ff.calls.length, before, '6 小时内不再翻');
    H.ff.recent = [{ vod_id: 9001, vod_name: '新片', vod_sub: '新片的又名' }]; T += 6 * 3600e3; told = 0; await ta.tick();
    ok(/h=\d+/.test(H.ff.calls[H.ff.calls.length - 1]) && db.prepare("SELECT 1 FROM ta_alias WHERE site = 'ffzy' AND vod_id = '9001'").get(), '之后只收新片', H.ff.calls.slice(-1));
    // 新片一轮翻不完(整站重新传过一遍):下一轮接着翻,不是每轮都从第 1 页来
    H.ff.recent = Array.from({ length: 950 }, (_, i) => ({ vod_id: 20000 + i, vod_name: '补' + i, vod_sub: '补的又名' + i })); T += 7 * 3600e3; H.ff.calls.length = 0;
    for (let i = 0; i < 3; i++) { await ta.tick(); T += 60e3; }
    eq(H.ff.calls.map((c) => +/pg=(\d+)/.exec(c)[1]), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], '新片多:几轮接着翻完'); eq(new Set(H.ff.calls.map((c) => /h=(\d+)/.exec(c)[1])).size, 1, '几轮用同一个 h');
    H.ff.calls.length = 0; await ta.tick(); eq(H.ff.calls.length, 0, '翻完了就等下一个 6 小时');
    // 坏页:连着失败 3 次就跳过
    SITES.push({ key: 'czzy', name: '厂长', api: 'https://cz.test/api.php/provide/vod' }); H.cz = mk(many(350, 50, '厂')); H.cz.bad.add(2);
    const only = createTitleAlias(O({ only: ['czzy'] }));
    for (let i = 0; i < 8; i++) { await only.tick(); T += 3700e3; }
    const cz = only.status().sites; eq(cz.map((s) => s.key), ['czzy'], 'ALIAS_SITES 指定的站:别的不用');
    ok(cz[0].done && cz[0].n === 150, '有一页怎么都拿不到 → 跳过它,后面的照收', cz[0]);
    // 翻到一半突然说「没有了 / 一共 1 页」(2026-12-22 上线当天的如意):当这一页失败,过会儿接着翻,不能当成翻完
    const one = (key, h, o) => createTitleAlias(Object.assign(O({ dbFile: path.join(dir, key + '.db'), sites: () => [{ key, name: key, api: 'https://' + h + '.test/x' }], only: [key] }), o));
    H.cu = mk(many(650, 50, '断'), { cut: { 3: 1 } });
    const cu = one('cut1', 'cu'); await cu.tick();
    ok(!cu.status().sites[0].done && cu.status().sites[0].pages === 7 && cu.status().sites[0].err, '翻到第 3 页突然说一共 1 页:不算翻完,记着原来的总页数', cu.status().sites);
    H.cu.calls.length = 0; T += 60e3; await cu.tick(); eq(H.cu.calls.length, 0, '先歇一会儿'); for (let i = 0; i < 3; i++) { T += 130e3; await cu.tick(); }
    ok(cu.status().sites[0].done && cu.status().sites[0].n === 350 && !cu.status().sites[0].err, '过会儿接着翻,一部不少', cu.status().sites); cu.stop();
    H.cv = mk(many(250, 50, '空'), { cut: { 1: 1 } }); const cv = one('cut2', 'cv'); await cv.tick();
    ok(!cv.status().sites[0].done, '第 1 页就是空的:也不算翻完'); for (let i = 0; i < 2; i++) { T += 130e3; await cv.tick(); } ok(cv.status().sites[0].done && cv.status().sites[0].n === 150, '过会儿就好了', cv.status().sites); cv.stop();
    H.cw = mk(many(900, 50, '少')); const cw = one('cut3', 'cw'); await cw.tick(); H.cw.list = H.cw.list.slice(0, 150);
    for (let i = 0; i < 2; i++) { T += 3700e3; await cw.tick(); } ok(!cw.status().sites[0].done, '头两次先等等', cw.status().sites);
    T += 3700e3; await cw.tick(); ok(cw.status().sites[0].done && cw.status().sites[0].pages <= 2, '连着 3 次、第 1 页也说只有这么点 → 真的变少了,收工', cw.status().sites); cw.stop();
    // 快翻完了才误报(同一天的如意:927 页翻到第 902 页):一样不能当成翻完
    const big = { pageGapMs: 0, pagesPerTick: 60 };
    H.cy = mk(many(4000, 50, '尾'), { cut: { 37: 1 } }); const cy = one('cut5', 'cy', { opts: big }); await cy.tick();
    ok(!cy.status().sites[0].done, '40 页翻到第 37 页说没有了:不算翻完', cy.status().sites);
    for (let i = 0; i < 2; i++) { T += 130e3; await cy.tick(); } ok(cy.status().sites[0].done && cy.status().sites[0].n === 2000 && cy.status().sites[0].pages === 40, '过会儿接着翻完,一部不少', cy.status().sites); cy.stop();
    H.cz2 = mk(many(4000, 50, '虚')); H.cz2.list.length = 3500; H.cz2.fake = 4000; const cz2 = one('cut6', 'cz2', { opts: big }); await cz2.tick();
    ok(!cz2.status().sites[0].done, '总页数是虚的(后 5 页全空):头两次先等等', cz2.status().sites); for (let i = 0; i < 2; i++) { T += 3700e3; await cz2.tick(); }
    ok(cz2.status().sites[0].done && cz2.status().sites[0].n === 1750, '第 3 次最后一页也是空的 → 收工,不一页一页耗', cz2.status().sites); cz2.stop();
    H.cq = mk(many(4000, 50, '删')); const cq = one('cut7', 'cq', { opts: big }), hq = H.cq.handle; H.cq.handle = (p) => { if (+p.get('pg') === 30) H.cq.list.length = 3850; return hq(p); }; await cq.tick();
    ok(cq.status().sites[0].done, '翻的时候删掉一百多部、少了一页:照常收工,不用等', cq.status().sites); cq.stop();
    H.cx = mk(many(350, 50, '闲')); const cx = one('cut4', 'cx'); await cx.tick(); T += 7 * 3600e3; for (let i = 0; i < 6; i++) { await cx.tick(); T += 3700e3; }
    H.cx.calls.length = 0; T += 60e3; await cx.tick(); ok(H.cx.calls.length <= 1 && cx.status().sites[0].done, '6 小时里一部新的都没有的站:试几次就等下一轮,不会没完没了', H.cx.calls); cx.stop();
    // 换接口地址 = 重来;整站挂了不抛错
    SITES[SITES.length - 1].api = 'https://cz.test/api2.php'; H.cz.down = true; await only.tick(); eq(only.status().n, 0, '换了接口地址 → 清掉重收;站挂了不抛错');
    eq(db.prepare("SELECT COUNT(*) AS c FROM ta_alias WHERE site = 'czzy'").get().c, 0, '旧的又名真删了'); ok(db.prepare("SELECT COUNT(*) AS c FROM ta_alias WHERE site = 'ffzy'").get().c > 1400, '别的站的不动');
    // 默认用 3 个:非凡 + 魔都 + 如意,够了就不去试别的站
    const f2 = path.join(dir, 't2.db'), S2 = [['b', 'b'], ['rycj', 'a1'], ['moduzy', 'c'], ['ffzy', 'ff']].map(([key, h]) => ({ key, name: key, api: 'https://' + h + '.test/x' })); for (const k of ['b', 'c']) H[k].calls.length = 0;
    const two = createTitleAlias({ dbFile: f2, sites: () => S2, httpGet, now: () => T, opts: { pageGapMs: 0, pagesPerTick: 1 } }); await two.tick();
    eq([two.status().sites.map((s) => s.key).sort(), H.b.calls.length], [['ffzy', 'moduzy', 'rycj'], 0], '默认:非凡 + 魔都 + 如意'); two.stop();
    only.stop(); ta.stop();

    console.log('④ 后台线程:片名 + 又名一起读');
    db.exec('CREATE TABLE ti_titles (site TEXT NOT NULL, vod_id TEXT NOT NULL, name TEXT NOT NULL, norm TEXT NOT NULL, tname TEXT NOT NULL DEFAULT \'\', t INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site, vod_id)) WITHOUT ROWID');
    const ins = db.prepare('INSERT INTO ti_titles (site, vod_id, name, norm) VALUES (?, ?, ?, ?)'); let id = 0;
    db.transaction(() => { for (const [name, n] of TITLES) for (let k = 0; k < n; k++) ins.run('s' + k, String(++id), name, core.simpleNorm(name)); })();
    const { createTitleFix } = require('../lib/title-fix');
    const tf = createTitleFix({ dbFile, opts: { startDelayMs: 0, minRows: 1, timeoutMs: 3000 } });
    const wait = async (f) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 40)); return f(); };
    tf.start(); await wait(() => tf.status().ready);
    ok((await tf.find('你却爱着那个他', [])).list[0].name === '你却爱着一个他', '线程里找相近的');
    eq(await tf.find('亲爱的占卜师', [], { full: false }), null, '又名还没收到');
    const pa = db.prepare('INSERT INTO ta_alias (site, vod_id, name, sub) VALUES (?, ?, ?, ?)'); ALIASES.forEach(([n, s], i) => pa.run('x', String(i), n, s)); db.close();
    const at = tf.status().builtAt; await new Promise((r) => setTimeout(r, 5)); tf.reload(); await wait(() => tf.status().builtAt !== at);
    const r = await tf.find('亲爱的占卜师', [], { full: false });
    ok(r && r.how === 'alias' && r.list[0].name === '我的魔法预言' && tf.status().aliases > 5, '收到以后重读就有', [r, tf.status()]);
    eq(await tf.find('你却爱着那个他', [], { full: false }), null, 'full:false 只给又名(和带相近的不共用缓存)');
    ok((await tf.suggest('东城猎凶', [])).to === '冬城猎凶', '只纠错的老接口照旧');
    tf.stop();

    // 自己部署的站点表不一样:没有「关了搜索」的站(片名索引是空的)/ 只有两三个
    const mkDb = (file, titles) => {
        const d = new Database(file);
        d.exec('CREATE TABLE ti_titles (site TEXT NOT NULL, vod_id TEXT NOT NULL, name TEXT NOT NULL, norm TEXT NOT NULL, tname TEXT NOT NULL DEFAULT \'\', t INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site, vod_id)) WITHOUT ROWID; CREATE TABLE ta_alias (site TEXT NOT NULL, vod_id TEXT NOT NULL, name TEXT NOT NULL, sub TEXT NOT NULL, PRIMARY KEY (site, vod_id)) WITHOUT ROWID');
        const a = d.prepare('INSERT INTO ti_titles (site, vod_id, name, norm) VALUES (?, ?, ?, ?)'), b = d.prepare('INSERT INTO ta_alias (site, vod_id, name, sub) VALUES (?, ?, ?, ?)');
        d.transaction(() => { let k = 0; for (const [name, n] of titles) for (let s = 0; s < n; s++) a.run('s' + s, String(++k), name, core.simpleNorm(name)); ALIASES.forEach(([n, s], i) => b.run('x', String(i), n, s)); })();
        d.close();
    };
    const open = async (file, minRows) => { const t = createTitleFix({ dbFile: file, opts: { startDelayMs: 0, minRows, timeoutMs: 3000 } }); t.start(); await wait(() => t.status().ready); return t; };
    mkDb(path.join(dir, 'none.db'), []); mkDb(path.join(dir, 'two.db'), TITLES.map(([name, n]) => [name, Math.min(2, n)]));
    const t0 = await open(path.join(dir, 'none.db'), 10), t2 = await open(path.join(dir, 'two.db'), 10), nm = (x) => x ? x.how + ':' + x.list.map((y) => y.name).join('|') : null;
    eq([nm(await t0.find('亲爱的占卜师', [])), nm(await t0.find('死亡万花筒', []))], ['alias:我的魔法预言', 'alias:致命游戏'], '片名索引是空的:光靠又名库也认得别名');
    eq([await t0.find('你却爱着那个他', []), await t0.find('东城猎凶', []), await t0.suggest('东城猎凶', []), await t0.find('疯狂的石头', [])], [null, null, null, null], '…片名不全,不纠错也不找相近的;本来就有的片不动');
    eq([nm(await t2.find('活着', [])), nm(await t2.find('亲爱的占卜师', []))], [null, 'alias:我的魔法预言'], '只索引了两个站:它们有的片就算「到处都有」,不拿别的片的又名添乱');
    ok(/^similar:你却爱着一个他/.test(nm(await t2.find('你却爱着那个他', [])) || ''), '…相近的照样找');
    t0.stop(); t2.stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* Windows 上线程可能还占着文件 */ }
}

console.log('⑤ 相关度:又名很短的,片名得就是它');
{
    const R = require('../lib/search-relevance');
    const it = (n) => ({ vod_id: n, vod_name: n, site_key: 'a' });
    const run = (exact) => { R._reset(); const K = R.keywords('CLOSe', ['亲密', '你却爱着一个他']); if (exact) R.exactOnly(K, ['亲密', '你却爱着一个他']); return R.filter(['亲密', '亲密第二季', '亲密2023', '亲密敌人', '亲密关系', '你却爱着一个他国语版花絮'].map(it), K).map((x) => x.vod_name); };
    eq(run(true), ['亲密', '亲密第二季', '亲密2023', '你却爱着一个他国语版花絮'], '「亲密」不带出「亲密XX」;长片名照样认包含');
    eq(run(false).length, 6, '不是又名来的词照旧');
}

console.log('⑥ 接上了');
{
    const rd = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
    const sv = rd('server.js'), pg = rd('public/index.html'), ta = rd('public/tv/api.js'), ts = rd('public/tv/search.js');
    ok(/titleFix\.find\(keyword, searchKeywords\.slice\(1\), \{ full: req\.query\.fix === '1' \}\)/.test(sv), 'server.js:?fix=alias 只按又名');
    const sr = sv.slice(sv.indexOf("app.get('/api/search'"), sv.indexOf("app.post('/api/search'"));
    // 配了访问密码 = 整站要密码,页面都带着令牌;不带令牌的只有直接调接口的
    ok(sr.length > 5000 && /if \(titleFix && smartSearch && !lite && \(req\.query\.fix === '1' \|\| req\.query\.fix === 'alias'\)\)/.test(sr), '配了访问密码时,不带令牌直接调接口的不找又名 / 相近的');
    ok(/envFlag\('TITLE_ALIAS_DISABLE'\)/.test(sv) && /onUpdate: \(\) => titleFix\.reload\(\)/.test(sv) && /relevance\.exactOnly\(relK, fixExact\)/.test(sv) && /f\.quiet \|\| \/\^\(\?:alias\|similar\|initials\)\$\/\.test\(f\.how\)/.test(sv), 'server.js:开关 / 重读 / 短又名');
    ok(/names: fix\.names/.test(sv) && /searchFix\.how === 'alias'/.test(pg) && /在资源站叫/.test(pg) && /this\.searchFix \? this\.searchFix\.names : \[\]/.test(pg), '网页:提示和排序用上全部名字');
    ok(/this\._originalFor === this\.keyword/.test(pg) && /this\._originalFor = name/.test(pg), '网页:卡片的原名只给那张卡的片名用,打别的词不带');
    ok(/fix: 'alias'/.test(ta) && /pickAka/.test(ta) && /在资源站叫/.test(ts), '电视版:点首页卡片按又名打开;搜索页有提示');
}
console.log(`\n${fail ? '❌' : '✅'} title-alias-test: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
