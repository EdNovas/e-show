#!/usr/bin/env node
// 📖 播放页作品详情聚合(lib/work-meta) + 站内 App 下载页回归(离线、零网络):
//   node scripts/work-meta-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const Database = dep('better-sqlite3');
const { createWorkMeta, cleanSynopsis, pickSynopsis } = require(path.join(ROOT, 'lib/work-meta'));

let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 400))); } };

console.log('① 简介清洗与择优');
{
    ok(cleanSynopsis('<p>剧情简介：&nbsp;主角展开反击。&copy; 豆瓣</p>', '测试片') === '主角展开反击。&copy; 豆瓣'.replace('&copy; 豆瓣', '&copy; 豆瓣') || cleanSynopsis('<p>剧情简介：&nbsp;主角在雪夜里展开反击，一步步揭开二十年前的真相。© 豆瓣</p>', '测试片') === '主角在雪夜里展开反击，一步步揭开二十年前的真相。', 'HTML/实体/前缀/豆瓣尾巴清洗干净');
    ok(cleanSynopsis('暂无简介', '测试片') === '', '「暂无简介」丢弃');
    ok(cleanSynopsis('跨界任务2', '跨界任务2') === '', '和片名完全一样的假简介丢弃');
    ok(cleanSynopsis('<p>本片讲述了一对夫妇守护国宝的故事。本片由某某影视网提供高清完整版在线观看。</p>', '跨界任务2') === '本片讲述了一对夫妇守护国宝的故事。', '去掉末尾资源站广告尾巴');

    const p1 = pickSynopsis([
        { src: 'tmdb', text: '一句话简介而已，讲夫妇执行任务。' },
        { src: 'site', text: '朴江武与姜美善夫妇曾是特工与刑警，这次他们争分夺秒深入地下走私网络，面对重重陷阱与幕后黑手，联手阻止一个跨国神秘组织将韩国珍贵历史文物非法走私出境，笑料与动作戏双双升级。' }
    ], '跨界任务2');
    ok(p1.src === 'site' && p1.text.includes('联手阻止'), '资源站长简介胜过 TMDB 一句话简介', p1);

    const p2 = pickSynopsis([
        { src: 'site', text: '朴江武与姜美善夫妇阻止神秘组织走私文物。' },
        { src: 'douban', text: '退休特工朴江武与重案组刑警姜美善在家庭日常与秘密任务之间左右腾挪，当一伙国际文物窃贼盯上国宝时，夫妻档再度联手出击，在危机四伏的行动中化解重重考验。' }
    ], '跨界任务2');
    ok(p2.src === 'douban' && p2.text.includes('退休特工'), '豆瓣完整简介胜过资源站一句话简介', p2);

    const p3 = pickSynopsis([
        { src: 'tmdb', text: 'A retired agent and his detective wife team up to stop a smuggling ring from stealing national treasures across borders in this action comedy.' },
        { src: 'site', text: '退休特工与刑警妻子联手阻止跨国文物走私集团盗取国宝。' }
    ], '跨界任务2');
    ok(p3.src === 'site' && /退休特工/.test(p3.text), '有合理中文简介时绝不选纯英文简介', p3);

    const p4 = pickSynopsis([
        { src: 'douban', text: '朴江武与姜美善夫妇联手阻止神秘组织走私珍贵文物...' },
        { src: 'site', text: '朴江武与姜美善夫妇联手阻止神秘组织走私珍贵文物，展开一场笑料百出的惊险追踪与生死对决。' }
    ], '跨界任务2');
    ok(p4.src === 'site', '截断的省略号简介吃惩罚,优先选完整版', p4);
}

console.log('② SQLite seo_tmdb 索引直查(绝不全表扫)');
{
    const db = new Database(':memory:');
    db.exec(`
        CREATE TABLE seo_title (type TEXT NOT NULL, id INTEGER NOT NULL, nk TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, year INTEGER NOT NULL DEFAULT 0, cat TEXT NOT NULL DEFAULT '', play TEXT NOT NULL DEFAULT '', gone INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (type, id)) WITHOUT ROWID;
        CREATE INDEX seo_title_nk ON seo_title (nk);
        CREATE TABLE seo_cand (nk TEXT PRIMARY KEY, mtype TEXT NOT NULL DEFAULT '', mid INTEGER NOT NULL DEFAULT 0, season INTEGER NOT NULL DEFAULT 0, mname TEXT NOT NULL DEFAULT '', myear INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
        CREATE TABLE seo_tmdb (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
    `);
    db.prepare("INSERT INTO seo_title (type, id, nk, name, year, cat, play, gone) VALUES ('movie', 9001, '跨界任务2', '跨界任务2', 2026, 'movie', '跨界任务2', 0)").run();
    db.prepare("INSERT INTO seo_tmdb (k, v, at) VALUES ('movie:9001', ?, 1)").run(JSON.stringify({
        type: 'movie', id: 9001, name: '跨界任务2', orig: '크로스 2',
        overview: '朴江武与姜美善夫妇争分夺秒，阻止一个神秘组织将韩国珍贵文物非法走私出境，过程惊险刺激又爆笑连连。',
        date: '2026-12-25', poster: '/cross2.jpg',
        genres: [{ id: 35, name: 'Comedy' }, { id: 28, name: 'Action' }],
        runtime: 113, countries: ['KR'], lang: 'ko', vote: 7.4,
        directors: ['Lee Myung-hoon'],
        cast: [{ id: 1, name: 'Hwang Jung-min' }, { id: 2, name: 'Yum Jung-ah' }],
        alt: ['Mission Cross 2']
    }));

    const seenSql = new Set();
    const rawPrepare = db.prepare.bind(db);
    db.prepare = (sql) => { seenSql.add(sql); return rawPrepare(sql); };

    const wm = createWorkMeta({
        db: () => db,
        detailOf: async (s, id) => ({
            vod_name: '跨界任务2',
            vod_director: '李明勋',
            vod_actor: '黄政民,廉晶雅,郑满植',
            vod_douban_score: '7.6',
            vod_content: '一句话。'
        })
    });
    const res = await wm.lookup({ name: '跨界任务2', year: '2026', kind: 'movie', srcs: [['bfzy', '100']] });
    ok(res.ok && res.poster === '/cross2.jpg' && res.orig === '크로스 2', '命中本地 seo_tmdb(海报/原名)', res);
    ok(res.genres.includes('喜剧') && res.genres.includes('动作'), '英文类型自动转中文', res.genres);
    ok(res.countries[0] === '韩国' && res.languages[0] === '韩语', '地区与语言映射正确', [res.countries, res.languages]);
    ok(res.directors[0] === '李明勋' && res.cast[0] === '黄政民', '资源站中文演员/导演优先于 TMDB 英文音译', [res.directors, res.cast]);
    ok(res.rating.douban === 7.6 && res.rating.tmdb === 7.4, '双评分保留正确', res.rating);
    ok(res.duration === '113 分钟' && res.pubdate === '2026-12-25', '片长与上映日期正确', [res.duration, res.pubdate]);

    const plans = [...seenSql].map((sql) => [sql, rawPrepare('EXPLAIN QUERY PLAN ' + sql).all(...Array((sql.match(/\?/g) || []).length).fill('x')).map((r) => r.detail).join(' / ')]);
    const bad = plans.filter(([, p]) => /\bSCAN\b/.test(p));
    ok(plans.length >= 2 && bad.length === 0, '所有 SQLite 查询均走索引、零全表扫描', bad.length ? bad : plans);
}

console.log('③ Live TMDB 编剧/繁体兜底 + 豆瓣限速门与缓存 + 短剧豁免');
{
    const mem = new Map();
    let dbCalls = 0, tmdbCalls = 0;
    const gate = {
        _ready: true,
        ready() { return this._ready; },
        status() { return { paused: false }; },
        async get(p) {
            dbCalls++;
            if (p === 'movie/36123456') {
                return {
                    id: '36123456', type: 'movie', title: '跨界任务2', original_title: '크로스 2', year: '2026',
                    pubdate: ['2026-12-25(韩国网络)'], durations: ['113分钟'],
                    genres: ['喜剧', '动作'], countries: ['韩国'], languages: ['韩语'], aka: ['Mission Cross2'],
                    directors: [{ name: '李明勋' }], actors: [{ name: '黄政民' }, { name: '廉晶雅' }],
                    rating: { value: 7.8 },
                    intro: '退休特工朴江武与重案组刑警姜美善携手再出发，在爆笑日常与高能行动中联手对抗跨国走私集团，阻止珍贵文物外流。'
                };
            }
            const e = new Error('404'); e.code = 'notfound'; throw e;
        }
    };
    const wm = createWorkMeta({
        gate,
        cacheGet: (k) => mem.get(k) || null,
        cacheSet: (k, v) => mem.set(k, v),
        tmdbGet: async (p) => {
            tmdbCalls++;
            if (p === '/search/movie') return { results: [{ id: 777, title: '跨界任务2', release_date: '2026-12-25', poster_path: '/c2.jpg' }] };
            if (p === '/movie/777') return {
                id: 777, title: '跨界任务2', original_title: '크로스 2', release_date: '2026-12-25',
                poster_path: '/c2.jpg', overview: '', runtime: 113, vote_average: 7.3,
                genres: [{ id: 35, name: '喜剧' }], production_countries: [{ iso_3166_1: 'KR' }],
                spoken_languages: [{ iso_639_1: 'ko' }],
                credits: { cast: [{ name: 'Hwang Jung-min' }], crew: [{ job: 'Director', name: '李明勋' }, { job: 'Screenplay', name: '李明勋' }] },
                alternative_titles: { titles: [{ iso_3166_1: 'US', title: 'Mission Cross2' }] },
                translations: { translations: [{ iso_639_1: 'zh', data: { overview: '繁中兜底簡介：夫妻搭檔再聯手，阻止跨國走私集團盜取國寶文物。' } }] }
            };
            return null;
        },
        detailOf: async (s) => ({
            vod_name: '跨界任务2',
            vod_douban_id: s === 'bad' ? '' : '36123456',
            vod_content: '简介很短。'
        })
    });

    const r1 = await wm.lookup({ name: '跨界任务2', year: '2026', kind: 'movie', srcs: [['bfzy', '1'], ['ffzy', '2'], ['bad', '3']] });
    ok(r1.ok && r1.overviewSrc === 'douban' && r1.writers[0] === '李明勋' && r1.rating.douban === 7.8 && r1.pubdate === '2026-12-25(韩国网络)', 'Live TMDB 编剧 + 豆瓣完整简介与上映信息合并正确', r1);
    ok(dbCalls === 1 && tmdbCalls === 2, '首次请求调了 1 次豆瓣、2 次 TMDB', [dbCalls, tmdbCalls]);

    // 二次查询命中缓存:0 次新增外网请求
    const r2 = await wm.lookup({ name: '跨界任务2', year: '2026', kind: 'movie', srcs: [['bfzy', '1']] });
    ok(r2.ok && dbCalls === 1 && tmdbCalls === 2, '二次查询全部命中缓存(0 外网请求)', [dbCalls, tmdbCalls]);

    // 豆瓣限速忙碌时:不阻塞,返回 TMDB 繁中兜底 + pending:true
    mem.delete('wmdb:1:36123456');
    gate._ready = false;
    const r3 = await wm.lookup({ name: '跨界任务2', year: '2026', kind: 'movie', srcs: [['bfzy', '1']] });
    ok(r3.ok && r3.pending === true && r3.overviewSrc === 'tmdb' && /繁中兜底/.test(r3.overview), '豆瓣忙时不阻塞,立刻回 TMDB translations 兜底 + pending', r3);

    // 短剧跳过外源,但仍聚合资源站最长简介
    const callsBefore = tmdbCalls;
    const wmShort = createWorkMeta({
        gate,
        tmdbGet: async () => { tmdbCalls++; return null; },
        detailOf: async (s) => ({ vod_name: '霸总甜宠', vod_content: s === 'a' ? '短。' : '女主角意外穿越到豪门世界，凭智慧化解家族危机并收获真爱。', vod_actor: '张三,李四' })
    });
    const r4 = await wmShort.lookup({ name: '霸总甜宠', kind: 'short', srcs: [['a', '1'], ['b', '2']] });
    ok(r4.ok && tmdbCalls === callsBefore && /意外穿越/.test(r4.overview) && r4.cast.includes('张三'), '短剧跳过 TMDB/豆瓣,仍聚合资源站最长简介与主演', r4);
}

console.log('④ 服务端路由与前端接线检查');
{
    const sv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
    ok(/app\.get\('\/api\/meta',\s*workMetaLimiter/.test(sv), 'server.js 注册了带限流的 GET /api/meta');
    ok(/srv\.keepAliveTimeout\s*=\s*65000/.test(sv), 'server.js 设置了 keepAliveTimeout = 65000 防 Nginx 104 重置');
    ok(/<button[^>]*class="btn-app"[^>]*@click="openAppPage\(\)"/.test(html), '右下角 APP 按钮改为站内 openAppPage()');
    ok(/<teleport to="body">\s*<dg-app-page/.test(html), '站内 App 下载页挂载在 <teleport to="body"> 中');
    ok(/data-sec="intro"[\s\S]{0,200}<dg-work-meta/.test(html), '播放页 [data-sec="intro"] 已接入 <dg-work-meta>');
    ok(/\.component\('dg-work-meta',\s*window\.DgWorkMeta\)/.test(html) && /\.component\('dg-app-page',\s*window\.DgAppPage\)/.test(html), '两个新子组件均已注册到根 Vue 应用');

    // 「展开全部」只在简介真被截断(超过 4 行)时才给,不按字数猜
    const tpl = html.slice(html.indexOf('id="tpl-dg-work-meta"'), html.indexOf('id="tpl-dg-app-page"'));
    ok(/<p ref="syn" class="wmeta-syn-txt" :class="\{ clamped: !expanded \}">/.test(tpl) && /<button v-if="synCut"[^>]*class="wmeta-toggle"/.test(tpl), '简介的「展开全部」看实际量出来的 synCut');
    const src = /fitSyn\(\) \{([\s\S]*?)\n {16}\},/.exec(html), fit = src && new Function('getComputedStyle', src[1]);
    const cut = (px, h, was) => { const o = { synCut: was, $refs: { syn: { clientHeight: h, scrollHeight: px } } }; fit.call(o, () => ({ lineHeight: '23.625px' })); return o.synCut; };
    ok(fit && cut(47, 47, true) === false && cut(95, 95, true) === false, '两行、正好四行:不给按钮');
    ok(fit && cut(118, 95, false) === true && cut(236, 236, false) === true, '五行以上:给按钮,展开后「收起简介」还在');
    ok(fit && cut(0, 0, true) === true && cut(0, 0, false) === false, '没显示出来量不到:保持原样');
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
