// [adult] 成人搜索补强(本地错字/同音/拼音纠错、目录模糊召回与相关性排序、实时搜索相关性闸门、安全策略)全量测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import http from 'node:http';
import express from 'express';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const adult = require('../lib/adult');
const AS = require('../lib/adult-search');
const REL = AS.relevance;
const { createCatalog } = require('../lib/site-catalog');
const gateLib = require('../lib/adult-gate');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) { pass++; return; }
    fail++;
    console.error('FAIL:', msg, extra !== undefined ? extra : '');
}

// =========================================================================
// 1. 纠错引擎(错字 / 同音 / 拼音 / 2字标签 / 多词 / 女优罗马字 / 番号保护 / 政策安全)
// =========================================================================
{
    const fixer = AS.createAdultFixer({
        adult,
        workers: false,
        mineMinCount: 2,
        actresses: [
            { name: 'Yui Hatano', n: 55 },
            { name: 'Yua Mikami', n: 50 },
            { name: 'Eimi Fukada', n: 45 },
        ],
        rows: [
            { name: '三上悠亚 绝顶高潮', n: 20 },
            { name: '三上悠亚 中文字幕', n: 15 },
            { name: '深田咏美 极品眼镜娘', n: 18 },
            { name: '深田咏美 痴女逆推', n: 12 },
            { name: '波多野结衣 经典合集', n: 22 },
            { name: '波多野结衣 人妻出轨', n: 10 },
            { name: '苍井空 经典无码', n: 25 },
            { name: '苍井空 青春回忆', n: 14 },
            { name: '黑丝美腿女教师', n: 10 },
            { name: '丝袜人妻温泉旅行', n: 8 },
            // 企图塞入违禁词: 绝不能进词典也不能被纠错出来
            { name: '幼女 违规测试标题', n: 60 },
            { name: '幼女 违规测试二', n: 60 },
        ],
    });
    fixer.start();

    const expectFix = async (q, wantTo, label) => {
        const r = await fixer.suggest(q);
        ok(r && r.to === wantTo, label || `${q} → ${wantTo}`, r);
    };
    const expectNull = async (q, label) => {
        const r = await fixer.suggest(q);
        ok(r === null, label || `${q} → null`, r);
    };

    await expectFix('三上悠雅', '三上悠亚', '同音错字: 三上悠雅 → 三上悠亚');
    await expectFix('深田咏梅', '深田咏美', '同音错字: 深田咏梅 → 深田咏美');
    await expectFix('波多野结一', '波多野结衣', '同音错字: 波多野结一 → 波多野结衣');
    await expectFix('仓井空', '苍井空', '首字同音错字: 仓井空 → 苍井空');

    await expectFix('heisi', '黑丝', '拼音: heisi → 黑丝');
    await expectFix('wuma', '无码', '4字拼音: wuma → 无码');
    await expectFix('juru', '巨乳', '4字拼音: juru → 巨乳');
    await expectFix('siwa', '丝袜', '4字拼音: siwa → 丝袜');
    await expectFix('weiniang', '伪娘', '拼音: weiniang → 伪娘');
    await expectFix('nvtong', '女同', '拼音: nvtong → 女同');
    await expectFix('renqi', '人妻', '拼音: renqi → 人妻');
    await expectFix('tanhua', '探花', '拼音: tanhua → 探花');
    await expectFix('sanshangyouya', '三上悠亚', '女优全拼: sanshangyouya → 三上悠亚');
    await expectFix('san shang you ya', '三上悠亚', '带空格拼音: san shang you ya → 三上悠亚');
    await expectFix('boduoyejieyi', '波多野结衣', '女优全拼: boduoyejieyi → 波多野结衣');
    await expectFix('shentianyongmei', '深田咏美', '女优全拼: shentianyongmei → 深田咏美');

    await expectFix('黑思', '黑丝', '2字标签同音错字: 黑思 → 黑丝');
    await expectFix('无马', '无码', '2字标签同音错字: 无马 → 无码');
    await expectFix('人其', '人妻', '2字标签同音错字: 人其 → 人妻');
    await expectFix('微娘', '伪娘', '2字标签同音错字: 微娘 → 伪娘');

    await expectFix('三上悠雅 无码', '三上悠亚 无码', '多词局部纠错: 三上悠雅 无码');
    await expectFix('heisi 伪娘', '黑丝 伪娘', '多词拼音纠错: heisi 伪娘');

    await expectFix('Yui Hatno', 'Yui Hatano', '罗马字女优拼写纠错: Yui Hatno');
    await expectFix('Hatno Yui', 'Yui Hatano', '罗马字女优姓名前后颠倒+拼写纠错');
    await expectFix('Yua Mikam', 'Yua Mikami', '罗马字女优拼写纠错: Yua Mikam');

    await expectNull('SSIS-001', '番号不做纠错: SSIS-001');
    await expectNull('FC2-123456', 'FC2 番号不做纠错');
    await expectNull('MD-0315', '国产番号不做纠错');
    await expectNull('milf', '英文词保护: milf');
    await expectNull('bdsm', '英文词保护: bdsm');
    await expectNull('anal', '英文词保护: anal');
    await expectNull('hentai', '英文词保护: hentai');
    await expectNull('lesbian', '英文词保护: lesbian');
    await expectNull('三上悠亚', '原词精确命中不纠错');
    await expectNull('幼女', '违禁词严格拦下不纠错');
    await expectNull('女童', '违禁词严格拦下(不纠错成女同)');
    await expectNull('younv', '违禁词拼音绝不产出违禁词');

    // 动态追加屏蔽词后立即生效
    adult.policy.setExtraBlock(['黑丝测试禁词']);
    fixer.setExtraBlock(['黑丝测试禁词']);
    await expectNull('黑丝测试禁词', '追加屏蔽词不纠错');
    adult.policy.setExtraBlock([]);
    fixer.setExtraBlock([]);
}

// =========================================================================
// 2. 相似度与相关性闸门单元验证
// =========================================================================
{
    ok(REL.homophoneSimilar('三上悠雅', 'ssis001三上悠亚的绝顶高潮') >= 0.9, '同音窗口相似度高分');
    ok(REL.homophoneSimilar('三上悠雅', '三上无关标题测试') < 0.6, '无关标题低分过滤');
    ok(REL.homophoneSimilar('yuihatano', 'hatanoyui', 'yui hatano', 'hatano yui') >= 0.9, '拉丁词序互换识别');

    // ignoresKeyword: 搜两个不同关键词吐同一批无关最新片 → 自动拦截
    REL._reset();
    const junk = Array.from({ length: 12 }, (_, i) => ({ vod_id: String(1000 + i), vod_name: '无关最新片_' + i }));
    const K1 = REL.keywords('深田咏美');
    const K2 = REL.keywords('波多野结衣');
    ok(REL.ignoresKeyword('spam_site', K1[0].n, junk) === false, 'ignoresKeyword 首次记录');
    ok(REL.ignoresKeyword('spam_site', K2[0].n, junk) === true, 'ignoresKeyword 第二次同批无关结果命中拦截');
    REL._reset();

    // 流式相关性闸门分档: 3 档立出, 2 档在强命中不足 3 站时 end() 释放, 0 档丢弃
    const K = REL.keywords('三上悠雅', { to: '三上悠亚' });
    const emitted = [];
    const g = REL.createLiveGate({ K, send: (a) => emitted.push(...a), setTimeout: () => null, clearTimeout: () => { } });
    g.push('s1', [
        { vod_id: '1', vod_name: 'SSIS-001 三上悠亚绝顶高潮', site_key: 's1' },       // 3 档(命中 fix.to)
        { vod_id: '2', vod_name: '完全无关的最新影片', site_key: 's1' },              // 0 档
    ]);
    ok(emitted.length === 1 && emitted[0].vod_id === '1' && emitted[0]._rel === 3, '实时闸门: 3 档立出、0 档不发', emitted);
    g.push('s2', [
        { vod_id: '3', vod_name: '三上悠呀特别版', site_key: 's2' },                  // 2 档(同音)
        { vod_id: '4', vod_name: '随机片', vod_content: '本片特邀三上悠亚客串', site_key: 's2' }, // 1 档(仅简介)
    ]);
    ok(emitted.length === 1, '有 3 档时 2/1 档先暂存');
    g.end();
    ok(emitted.some((x) => x.vod_id === '3' && x._rel === 2) && !emitted.some((x) => x.vod_id === '4'), '强命中<3站释放2档,已有结果不释放1档简介噪声', emitted);

    // 无 3/2 档时才释放 1 档简介兜底
    const emitted2 = [];
    const g2 = REL.createLiveGate({ K: REL.keywords('稀缺导演名'), send: (a) => emitted2.push(...a), setTimeout: () => null, clearTimeout: () => { } });
    g2.push('s1', [{ vod_id: '9', vod_name: '普通标题', vod_content: '由稀缺导演名执导', site_key: 's1' }]);
    g2.end();
    ok(emitted2.length === 1 && emitted2[0]._rel === 1, '无强命中时 1 档简介兜底生效', emitted2);
}

// =========================================================================
// 3. 目录 SQLite(FTS5 adult_fts + adult_fts2)模糊召回、相关性排序与 suggest/lookup 集成
// =========================================================================
{
    const db = new Database(':memory:');
    const sites = [
        { key: 's1', name: '站1', api: 'https://s1.test/api', active: true, search: true, crawl: true, classless: true },
        { key: 's2', name: '站2', api: 'https://s2.test/api', active: true, search: true, crawl: true, classless: true },
        { key: 's3', name: '站3', api: 'https://s3.test/api', active: true, search: true, crawl: true, classless: true },
    ];
    const cat = createCatalog({ db, getSites: () => sites, adult, log: () => { }, opts: { rowMin: 1, hotMin: 99 } });
    // 入库一批样本(刻意让无关泛匹配作品有更多站点,检验相关性排序压过纯线路数排序)
    const now = Date.now();
    const baseItem = (id, name, type_name = '国产自拍') => ({
        vod_id: id, vod_name: name, type_id: 1, type_name,
        vod_pic: `https://img.test/${id}.jpg`, vod_play_from: 'm3u8', vod_play_url: `正片$https://cdn.test/${id}.m3u8`,
        vod_duration: '45:00', vod_time: new Date(now).toISOString(),
    });
    await cat.ingestSearchItems('s1', [
        baseItem('10', '星海之约', '国产传媒'),                                       // 精确命中(仅1站)
        baseItem('11', '星海之约特别花絮记录', '国产传媒'),                           // 前缀命中
        baseItem('12', '某超长合集里带星海之约四个字的杂片', '国产传媒'),              // 中间子串(3站)
        baseItem('20', '三上悠亚极品黑丝中文字幕', '日本中字'),
        baseItem('21', '三上悠亚温泉旅行日记', '日本有码'),
        baseItem('30', '伪娘黑丝大长腿诱惑', '伪娘'),
        baseItem('31', 'SaiminSheisidouHentai-Pornhub', '动漫里番'),                  // 含子串 heisi 但嵌在拉丁词中间
        baseItem('32', '黑丝诱惑白旗袍美女', '国产自拍'),
        baseItem('40', 'SSIS-001 三上悠亚出道新作', '日本有码'),
        baseItem('41', 'SSIS-002 其他作品测试', '日本有码'),
    ]);
    await cat.ingestSearchItems('s2', [
        baseItem('12', '某超长合集里带星海之约四个字的杂片', '国产传媒'),
        baseItem('20', '三上悠亚极品黑丝中文字幕', '日本中字'),
        baseItem('30', '伪娘黑丝大长腿诱惑', '伪娘'),
    ]);
    await cat.ingestSearchItems('s3', [
        baseItem('12', '某超长合集里带星海之约四个字的杂片', '国产传媒'),
    ]);
    await cat.flush();
    cat.rebuild();

    // 3a. 相关性排序: 精确片名(1站) > 前缀(1站) > 中间子串(3站)
    const lkExact = await cat.lookup('星海之约', { limit: 5 });
    ok(lkExact.length === 3 && lkExact[0].name === '星海之约' && lkExact[1].name === '星海之约特别花絮记录',
        '目录相关性排序: 精确片名优先于更多站点的中间子串', lkExact.map((x) => [x.name, x.n_sites]));

    // 3b. 无 fixer 时的 adult_fts2 模糊 2-gram 召回: 「三上悠雅」无精确子串,自动通过 adult_fts2 找回「三上悠亚」
    const lkFuzzy = await cat.lookup('三上悠雅', { limit: 5 });
    ok(lkFuzzy.length >= 2 && lkFuzzy.every((x) => x.name.includes('三上悠亚')),
        'adult_fts2 零迁移模糊召回: 错字「三上悠雅」直接找回「三上悠亚」作品', lkFuzzy.map((x) => x.name));

    // 3c. 番号查询仍严格: 查 SSIS-001 绝不混入 SSIS-002
    const lkCode = await cat.lookup('SSIS-001', { limit: 5 });
    ok(lkCode.length === 1 && lkCode[0].code === 'SSIS-001', '番号查询保持严格精确', lkCode);

    // 3d. 挂载 adultFixer 后: suggest 支持拼音(heisi/weiniang)与错字(三上悠雅)并返回 fix + alias + items
    const fixer = AS.createAdultFixer({ db, adult, workers: false, mineMinCount: 2 });
    fixer.start();
    cat.setFixer(fixer);

    const sgPy = await cat.suggest('weiniang');
    ok(sgPy.kind === 'alias' && sgPy.alias && sgPy.alias.tag === 'trans' && sgPy.fix && sgPy.fix.to === '伪娘' && sgPy.items.length >= 1,
        'suggest 拼音「weiniang」→ 返回 fix「伪娘」+ 伪娘 alias + 匹配卡片', sgPy);

    const sgHeisi = await cat.suggest('heisi');
    ok(sgHeisi.fix && sgHeisi.fix.to === '黑丝' && sgHeisi.items.length >= 1 && sgHeisi.items[0].name.includes('黑丝'),
        'suggest 拼音「heisi」→ 中文「黑丝」排在嵌含 heisi 的拉丁词前面', sgHeisi.items.map((x) => x.name));

    const sgTypo = await cat.suggest('三上悠雅');
    ok(sgTypo.fix && sgTypo.fix.to === '三上悠亚' && sgTypo.items.some((x) => x.name.includes('三上悠亚')),
        'suggest 错字「三上悠雅」→ 返回 fix「三上悠亚」+ 匹配卡片', sgTypo);

    const sgBlock = await cat.suggest('女童');
    ok(sgBlock.kind === 'blocked' && !sgBlock.fix && sgBlock.items.length === 0,
        'suggest 违禁词「女童」→ blocked 且无 fix', sgBlock);

    await cat.close();
    db.close();
}

// =========================================================================
// 4. AdultGate HTTP 端到端: SSE event: fix + &fix=0 + ignoresKeyword + /api/catalog/suggest
// =========================================================================
{
    REL._reset();
    const calls = [];
    const spamItems = Array.from({ length: 12 }, (_, i) => ({
        vod_id: 'spam_' + i, vod_name: '完全无关的最新上架_' + i, type_id: 1, type_name: '国产自拍',
        vod_pic: 'https://img.test/s.jpg', vod_play_from: 'm3u8', vod_play_url: '正片$https://cdn.test/s.m3u8',
    }));
    const sites = [
        { key: 'good', name: '好站', api: 'https://good.test/api', active: true, search: true, classless: true },
        { key: 'spam', name: '乱吐站', api: 'https://spam.test/api', active: true, search: true, classless: true },
    ];
    const fixer = AS.createAdultFixer({
        adult, workers: false, mineMinCount: 2,
        rows: [
            { name: '三上悠亚 绝顶高潮', n: 20 },
            { name: '三上悠亚 中文字幕', n: 15 },
        ],
    });
    fixer.start();

    const gate = gateLib.createAdultGate({
        adult,
        allSites: () => sites,
        fixer: () => fixer,
        authConfigured: () => false,
        ownToken: () => false,
        isBanned: () => false,
        fetchJson: async (site, url) => {
            calls.push({ site: site.key, url });
            const wd = decodeURIComponent((/[?&]wd=([^&]*)/.exec(url) || ['', ''])[1]);
            if (site.key === 'spam') return { list: spamItems };
            if (wd.includes('三上悠亚')) {
                return {
                    list: [
                        { vod_id: 'g1', vod_name: 'SSIS-100 三上悠亚经典合集', type_id: 1, type_name: '日本中字', vod_pic: 'https://img.test/g1.jpg', vod_play_from: 'm3u8', vod_play_url: '正片$https://cdn.test/g1.m3u8' },
                        { vod_id: 'g_bad', vod_name: '幼女 违规三上悠亚', type_id: 1, type_name: '日本中字', vod_pic: 'https://img.test/bad.jpg', vod_play_from: 'm3u8', vod_play_url: '正片$https://cdn.test/bad.m3u8' },
                    ],
                };
            }
            return { list: [] };
        },
        catalog: () => ({
            suggest: async (q) => ({
                kind: 'text', alias: null, exact: null,
                items: [{ wk: 't:1', name: '三上悠亚经典合集', pic: 'https://img.test/1.jpg', bucket: 'jp_subbed', n_sites: 2 }],
                fix: { from: q, to: '三上悠亚', title: '三上悠亚', how: 'fuzzy' },
            }),
        }),
        log: () => { },
    });

    const app = express();
    gate.register(app);
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const req = (path) => new Promise((resolve, reject) => {
        http.get({ hostname: '127.0.0.1', port, path, headers: { 'x-dg-age': '1' } }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });

    // 4a. SSE 搜错字「三上悠雅」→ 发出 event: fix 且自动用「三上悠亚」拉到合法结果,违禁词条仍被硬拦
    const sse = await req('/api/search?wd=' + encodeURIComponent('三上悠雅') + '&stream=true');
    ok(sse.status === 200 && sse.body.includes('event: fix') && sse.body.includes('"to":"三上悠亚"'),
        'SSE 搜错字发出 event: fix', sse.body.slice(0, 400));
    ok(sse.body.includes('SSIS-100 三上悠亚经典合集') && !sse.body.includes('g_bad') && !sse.body.includes('spam_0'),
        'SSE 纠错返回合法结果、硬拦违禁条目、丢弃无关乱吐站', sse.body.slice(0, 500));

    // 4b. &fix=0 关闭纠错 → 不发 event: fix, 只搜原词
    const sseNoFix = await req('/api/search?wd=' + encodeURIComponent('三上悠雅') + '&stream=true&fix=0');
    ok(sseNoFix.status === 200 && !sseNoFix.body.includes('event: fix') && !sseNoFix.body.includes('SSIS-100'),
        'SSE 带 fix=0 时只搜原词、不发 event: fix', sseNoFix.body.slice(0, 300));

    // 4c. 违禁查询不打任何上游、不发 event: fix
    const callsBefore = calls.length;
    const sseBlk = await req('/api/search?wd=' + encodeURIComponent('女童') + '&stream=true');
    ok(sseBlk.status === 200 && !sseBlk.body.includes('event: fix') && calls.length === callsBefore,
        '违禁查询 0 上游请求且不发 fix');

    // 4d. /api/catalog/suggest 出口保留安全 fix 字段
    const sgRes = await req('/api/catalog/suggest?q=' + encodeURIComponent('三上悠雅'));
    const sgJson = JSON.parse(sgRes.body);
    ok(sgJson.fix && sgJson.fix.to === '三上悠亚' && sgJson.items.length === 1,
        '/api/catalog/suggest 出口保留校验后的 fix 字段', sgJson);

    await new Promise((r) => srv.close(r));
}

// =========================================================================
// 5. 前端集成检查(adult.js + index.html + sw.js)
// =========================================================================
{
    const html = fs.readFileSync('public/index.html', 'utf8');
    const ajs = fs.readFileSync('public/adult/adult.js', 'utf8');
    const sw = fs.readFileSync('public/sw.js', 'utf8');
    ok(html.includes('adult/adult.js?v=38'), 'index.html 升到 adult.js?v=38');
    ok(sw.includes("const ADULT_REV = '-adult42'"), 'sw.js 同步升到 -adult42');
    ok(html.includes('v-if="searchFix" class="dg-sfix"') && html.includes("addEventListener('fix'") && html.includes('searchNoFix()'),
        'index.html 具备纠错横幅、SSE fix 监听与只搜原词按钮');
    ok(html.includes("r.t === 'fix'") && ajs.includes("t: 'fix'") && ajs.includes('d.fix'),
        '下拉联想支持智能纠错提示行');
}

console.log(`adult-search-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
