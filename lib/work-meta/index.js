'use strict';
// 📖 播放页作品详情聚合(lib/work-meta):
//   给正在看的影视剧返回结构化信息(导演 / 编剧 / 主演 / 类型 / 地区 / 语言 / 上映 / 片长 / 又名 / 评分 / 海报)与最完整的中文剧情简介。
//
// 多源合并策略(快缓存优先,绝不拖慢起播):
//   1) 本地 SQLite seo_tmdb / seo_title / seo_cand(8万+ 作品 1ms 索引直查,绝不全表扫)
//   2) 资源站多线路详情聚合(同一部片各线路里的 vod_content / 导演 / 主演 / 地区 / 语言 / 豆瓣编号 / 豆瓣评分)
//   3) TMDB API 详情补齐(带 credits + alternative_titles + translations,zh-CN 缺简介时自动拾取 zh-TW / zh-HK)
//   4) 豆瓣条目详情(m.douban.com/rexxar/api/v2/{movie|tv}/{id}):仅在拿到资源站 vod_douban_id 时经全局 doubanGate 限速访问,
//      永久/长效缓存(30天);限速忙碌时不阻塞请求,后台补齐并返回 pending:true。
//   5) 简介择优:在豆瓣、TMDB(简/繁)、所有线路的清洗后简介中挑最丰富、完整的中文简介,避免“只有一句话”或广告前缀。
//   绝不编数据:拿不到的字段留空,由前端按需隐藏。

const { split, sameTitle } = require('../related');
const norm = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 120);
const hasHan = (s) => /\p{Script=Han}/u.test(String(s || ''));
const AREA = { CN: '中国大陆', HK: '中国香港', TW: '中国台湾', MO: '中国澳门', KR: '韩国', JP: '日本', US: '美国', GB: '英国', TH: '泰国', IN: '印度', FR: '法国',
    DE: '德国', CA: '加拿大', AU: '澳大利亚', ES: '西班牙', IT: '意大利', SG: '新加坡', MY: '马来西亚', RU: '俄罗斯', NZ: '新西兰', IE: '爱尔兰', SE: '瑞典', DK: '丹麦', BR: '巴西', MX: '墨西哥', TR: '土耳其', PH: '菲律宾', VN: '越南', ID: '印度尼西亚' };
const GENRE_ID = { 10759: '动作冒险', 10762: '儿童', 10763: '新闻', 10764: '真人秀', 10765: '科幻奇幻', 10766: '肥皂剧', 10767: '脱口秀', 10768: '战争政治' };
const GENRE_EN = {
    'action & adventure': '动作冒险', 'sci-fi & fantasy': '科幻奇幻', 'war & politics': '战争政治', kids: '儿童', news: '新闻', reality: '真人秀', soap: '肥皂剧', talk: '脱口秀',
    action: '动作', adventure: '冒险', animation: '动画', comedy: '喜剧', crime: '犯罪', documentary: '纪录', drama: '剧情', family: '家庭', fantasy: '奇幻', history: '历史',
    horror: '恐怖', music: '音乐', mystery: '悬疑', romance: '爱情', 'science fiction': '科幻', thriller: '惊悚', war: '战争', western: '西部', 'tv movie': '电视电影',
};
function genreNames(list) {
    const out = [];
    for (const g of Array.isArray(list) ? list : []) {
        if (!g) continue;
        const raw = String(g.name || '').trim();
        const v = GENRE_ID[Number(g.id)] || (hasHan(raw) ? raw : GENRE_EN[raw.toLowerCase()] || '');
        if (v && out.indexOf(v) < 0) out.push(v);
    }
    return out;
}

const DEF = Object.freeze({
    tmdbTtl: 14 * 86400,
    tmdbMissTtl: 86400,
    doubanTtl: 30 * 86400,
    doubanMissTtl: 3 * 86400,
    siteWaitMs: 2500,
    doubanWaitMs: 2200,
    maxDoubanJobs: 2,
});

const SKIP_RE = /解说|预告|花絮/;
const JUNK_VAL_RE = /^(?:未知|内详|暂无|其他|其它|不详|无|null|undefined|n\/a|-+|_+)$/i;
const GENERIC_GENRE_RE = /^(?:电影|电视剧|连续剧|国产剧|内地剧|大陆剧|港剧|港台剧|香港剧|台剧|台湾剧|韩剧|韩国剧|日剧|日本剧|美剧|欧美剧|泰剧|泰国剧|海外剧|日韩剧|动漫|日本动漫|国产动漫|欧美动漫|港台动漫|海外动漫|综艺|大陆综艺|国产综艺|港台综艺|日韩综艺|欧美综艺|短剧|微短剧|爽文短剧|福利|伦理|高清|超清|蓝光|4K|HD|中字|国语|粤语|电影解说)$/i;

const LANG_MAP = {
    zh: '汉语普通话', cn: '粤语', cmn: '汉语普通话', yue: '粤语',
    en: '英语', ja: '日语', ko: '韩语', fr: '法语', de: '德语',
    es: '西班牙语', it: '意大利语', ru: '俄语', th: '泰语',
    hi: '印地语', pt: '葡萄牙语', ar: '阿拉伯语', vi: '越南语',
    id: '印尼语', ms: '马来语', tl: '菲律宾语', tr: '土耳其语',
    nl: '荷兰语', sv: '瑞典语', da: '丹麦语', no: '挪威语',
    fi: '芬兰语', pl: '波兰语', cs: '捷克语', uk: '乌克兰语',
    he: '希伯来语', fa: '波斯语', ta: '泰米尔语', te: '泰卢固语',
};

const nfkc = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\p{Cf}+/gu, '').trim();
const yearOf = (s) => { const m = /(?:19|20)\d{2}/.exec(String(s || '')); return m ? +m[0] : 0; };
const hanCount = (s) => (String(s || '').match(/\p{Script=Han}/gu) || []).length;

function decodeEntities(s) {
    return String(s || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&apos;|&#39;|&#039;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&ldquo;/gi, '“')
        .replace(/&rdquo;/gi, '”')
        .replace(/&lsquo;/gi, '‘')
        .replace(/&rsquo;/gi, '’')
        .replace(/&mdash;/gi, '—')
        .replace(/&hellip;/gi, '…')
        .replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return c >= 32 && c <= 0x10ffff ? String.fromCodePoint(c) : ''; })
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => { const c = parseInt(h, 16); return c >= 32 && c <= 0x10ffff ? String.fromCodePoint(c) : ''; });
}

// 清洗简介文本:去 HTML、解码实体、去常见资源站前后缀/水印/空洞文案
function cleanSynopsis(raw, title) {
    if (!raw) return '';
    let s = String(raw)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p\s*>/gi, '\n')
        .replace(/<[^>]*>/g, '');
    s = decodeEntities(s).replace(/\r\n?/g, '\n').replace(/\u3000+/g, ' ').replace(/[ \t]+/g, ' ');
    s = s.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
    s = s.replace(/^(?:剧情简介|电影简介|剧集简介|影片简介|内容简介|故事简介|故事梗概|剧情介绍|简介)\s*[:：]\s*/i, '');
    s = s.replace(/\s*(?:©\s*豆瓣|（豆瓣）|\(豆瓣\))\s*$/i, '');
    s = s.replace(/\s*(?:展开全部|收起)\s*$/i, '');
    s = s.replace(/(?:本片|该片|本剧|该剧)(?:由|在)[^。\n]{0,40}(?:在线观看|免费观看|高清完整版|资源网|影视|影院)[^。\n]{0,30}[。！!]?\s*$/i, '');
    s = s.trim();
    if (!s || s.length < 8) return '';
    if (/^(?:暂无|无简介|没有简介|暂无简介|暂无内容|待更新|更新中)/i.test(s)) return '';
    if (title && norm(s) === norm(title)) return '';
    return s.slice(0, 1800);
}

// 拆分演员 / 导演 / 类型 / 地区 / 又名等分隔串,去重、去无效占位
function splitList(raw, max = 12, dropGenericGenre = false) {
    const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[,，/、;；|]+/);
    const out = [], seen = new Set();
    for (const item of arr) {
        const t = nfkc(typeof item === 'object' && item ? (item.name || item.title || '') : item)
            .replace(/\s+/g, ' ')
            .trim();
        if (!t || t.length > 48 || JUNK_VAL_RE.test(t)) continue;
        if (dropGenericGenre && GENERIC_GENRE_RE.test(t)) continue;
        const k = t.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(t);
        if (out.length >= max) break;
    }
    return out;
}

function mergeUnique(lists, max = 12, excludeSet = null) {
    const out = [], seen = new Set(excludeSet || []);
    for (const list of lists) {
        for (const item of Array.isArray(list) ? list : []) {
            const t = nfkc(item);
            if (!t || JUNK_VAL_RE.test(t)) continue;
            const k = norm(t) || t.toLowerCase();
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(t);
            if (out.length >= max) return out;
        }
    }
    return out;
}

// 简介择优:优先选信息量最丰富的中文简介(豆瓣略加权,TMDB 略加权,资源站长简介可胜过一句话简介)
function pickSynopsis(candidates, title) {
    const cleaned = [];
    for (const c of candidates) {
        if (!c || !c.text) continue;
        const text = cleanSynopsis(c.text, title);
        if (!text) continue;
        const han = hanCount(text);
        const trunc = /(?:\.\.\.|……|…)$/.test(text) && han < 90;
        cleaned.push({ src: c.src || '', text, han, len: text.length, trunc });
    }
    if (!cleaned.length) return { text: '', src: '' };
    const zh = cleaned.filter((x) => x.han >= 12);
    const pool = zh.length ? zh : cleaned;
    const bonus = (src) => (src === 'douban' ? 25 : src === 'tmdb' ? 15 : 0);
    const score = (x) => (zh.length ? x.han : x.len) + bonus(x.src) - (x.trunc ? 45 : 0);
    pool.sort((a, b) => score(b) - score(a));
    return { text: pool[0].text, src: pool[0].src };
}

function fmtScore(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1 || n > 10) return 0;
    return Math.round(n * 10) / 10;
}

function fmtRuntime(mins, type, nEpisodes) {
    const m = Number(mins);
    if (m > 0 && m < 1000) {
        if (type === 'tv') return nEpisodes > 0 ? `单集 ${m} 分钟 · 共 ${nEpisodes} 集` : `单集 ${m} 分钟`;
        return `${m} 分钟`;
    }
    if (type === 'tv' && nEpisodes > 0) return `共 ${nEpisodes} 集`;
    return '';
}

function normalizeDuration(raw) {
    const s = nfkc(raw);
    if (!s || JUNK_VAL_RE.test(s)) return '';
    if (/^\d+$/.test(s)) {
        const n = parseInt(s, 10);
        return n > 0 && n < 1000 ? `${n} 分钟` : '';
    }
    return s.slice(0, 40);
}

function createWorkMeta(o) {
    const opts = Object.assign({}, DEF, (o && o.opts) || {});
    const log = o.log || (() => { });
    const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const dbOf = typeof o.db === 'function' ? o.db : (() => o.db || null);
    const gate = o.gate || null;
    const cacheGet = o.cacheGet || (() => null);
    const cacheSet = o.cacheSet || (() => { });

    // 1) 本地 SQLite seo_title / seo_cand / seo_tmdb 索引直查(绝不全表扫)
    function lookupSeoTmdb(name, year, kind) {
        const db = dbOf();
        if (!db) return null;
        const sp = split(name);
        const wantNk = norm(sp.raw || name);
        const cleanNk = norm(sp.clean || name);
        if (!wantNk && !cleanNk) return null;
        const wantType = kind === 'movie' ? 'movie' : (kind === 'tv' || kind === 'anime' || kind === 'variety') ? 'tv' : '';
        try {
            const cands = [];
            const seen = new Set();
            const addCand = (type, id, y, nm) => {
                if (!type || !(id > 0)) return;
                const k = type + ':' + id;
                if (seen.has(k)) return;
                seen.add(k);
                cands.push({ type, id, year: Number(y) || 0, name: nm || '' });
            };
            const qTitle = db.prepare('SELECT type, id, name, year FROM seo_title WHERE nk = ? AND gone = 0 LIMIT 8');
            for (const k of wantNk === cleanNk ? [wantNk] : [cleanNk, wantNk]) {
                if (!k) continue;
                for (const r of qTitle.all(k)) addCand(r.type, r.id, r.year, r.name);
            }
            if (!cands.length) {
                const qCand = db.prepare('SELECT mtype, mid, mname, myear FROM seo_cand WHERE nk = ? AND mid > 0');
                for (const k of wantNk === cleanNk ? [wantNk] : [cleanNk, wantNk]) {
                    if (!k) continue;
                    const r = qCand.get(k);
                    if (r) addCand(r.mtype, r.mid, r.myear, r.mname);
                }
            }
            if (!cands.length) return null;
            // 年份 / 类型严格校验:宁可漏掉,绝不把同名另一部片套上来
            const valid = cands.filter((c) => {
                if (year && c.year) {
                    if (c.type === 'movie') return Math.abs(c.year - year) <= 1;
                    return sp.season > 1 ? c.year <= year + 1 : Math.abs(c.year - year) <= 2;
                }
                return true;
            });
            if (!valid.length) return null;
            valid.sort((a, b) => {
                const ta = wantType && a.type === wantType ? 1 : 0;
                const tb = wantType && b.type === wantType ? 1 : 0;
                if (ta !== tb) return tb - ta;
                const ga = year && a.year ? Math.abs(a.year - year) : 99;
                const gb = year && b.year ? Math.abs(b.year - year) : 99;
                return ga - gb;
            });
            // 没给年份且有多部不同作品同名、类型又无法唯一区分 → 不强认
            if (!year && valid.length > 1 && (!wantType || valid.filter((c) => c.type === wantType).length > 1)) return null;
            const pick = valid[0];
            const row = db.prepare('SELECT v FROM seo_tmdb WHERE k = ?').get(pick.type + ':' + pick.id);
            if (!row || !row.v) return null;
            const d = JSON.parse(row.v);
            return normalizeTmdbLocal(pick.type, d);
        } catch (e) {
            // 新库还没建 seo_* 表时静默回退
            return null;
        }
    }

    function normalizeTmdbLocal(type, d) {
        if (!d || typeof d !== 'object') return null;
        const countries = (Array.isArray(d.countries) ? d.countries : []).map((c) => AREA[c] || '').filter(Boolean);
        const lang = LANG_MAP[String(d.lang || '').toLowerCase()] || '';
        const cast = (Array.isArray(d.cast) ? d.cast : []).map((c) => (typeof c === 'string' ? c : c && c.name)).filter(Boolean);
        return {
            type,
            id: Number(d.id) || 0,
            title: nfkc(d.name),
            orig: nfkc(d.orig),
            year: yearOf(d.date),
            pubdate: String(d.date || '').slice(0, 10),
            poster: typeof d.poster === 'string' && d.poster.startsWith('/') ? d.poster : '',
            genres: genreNames(d.genres),
            countries,
            languages: lang ? [lang] : [],
            runtime: Number(d.runtime) || 0,
            nSeasons: Number(d.nSeasons) || 0,
            nEpisodes: Number(d.nEpisodes) || 0,
            directors: splitList(d.directors, 5),
            writers: splitList(d.writers, 5),
            cast: splitList(cast, 12),
            aka: splitList(d.alt, 6),
            score: fmtScore(d.vote),
            overview: nfkc(d.overview),
        };
    }

    // 2) Live TMDB API 补齐(带 credits + alternative_titles + translations,支持抓编剧与 zh-TW/zh-HK 简介)
    async function fetchTmdbLive(name, year, kind, known) {
        if (!o.tmdbGet) return null;
        const sp = split(name);
        const key = known && known.type && known.id
            ? `wmt:2:${known.type}:${known.id}`
            : `wmt:2:${kind || 'any'}:${norm(sp.clean || name)}:${year || ''}`;
        const hit = cacheGet(key);
        if (hit) return hit.miss ? null : hit;

        try {
            let type = known && known.type ? known.type : '';
            let id = known && known.id ? known.id : 0;
            if (!id) {
                const order = kind === 'movie' ? ['movie', 'tv'] : kind ? ['tv', 'movie'] : ['movie', 'tv'];
                for (const t of order) {
                    const qName = t === 'movie' ? sp.clean : sp.raw;
                    const sr = await o.tmdbGet('/search/' + t, { query: qName, language: 'zh-CN' });
                    const list = ((sr && sr.results) || []).filter((x) => x && !x.adult);
                    const matched = list.filter((x) => {
                        const tt = nfkc(x.title || x.name), to = nfkc(x.original_title || x.original_name);
                        const titleOk = t === 'movie'
                            ? (sameTitle(tt, name) || sameTitle(to, name))
                            : (split(tt).base === sp.base || split(to).base === sp.base);
                        if (!titleOk) return false;
                        const y = yearOf(x.release_date || x.first_air_date);
                        if (!year || !y) return true;
                        return t === 'movie' ? Math.abs(y - year) <= 1 : (sp.season > 1 ? y <= year + 1 : Math.abs(y - year) <= 2);
                    });
                    if (matched.length) {
                        const pick = matched.find((x) => x.poster_path) || matched[0];
                        type = t; id = Number(pick.id) || 0;
                        break;
                    }
                }
            }
            if (!id || !type) {
                cacheSet(key, { miss: 1 }, opts.tmdbMissTtl);
                return null;
            }
            const d = await o.tmdbGet('/' + type + '/' + id, {
                language: 'zh-CN',
                append_to_response: 'credits,alternative_titles,translations',
            });
            if (!d || !d.id) {
                cacheSet(key, { miss: 1 }, opts.tmdbMissTtl);
                return null;
            }
            const credits = d.credits || {};
            const crew = Array.isArray(credits.crew) ? credits.crew : [];
            const dirs = type === 'movie'
                ? crew.filter((c) => c && c.job === 'Director').map((c) => c.name)
                : (Array.isArray(d.created_by) && d.created_by.length
                    ? d.created_by.map((c) => c && c.name)
                    : crew.filter((c) => c && c.job === 'Director').map((c) => c.name));
            const writers = crew
                .filter((c) => c && (c.job === 'Screenplay' || c.job === 'Writer' || c.job === 'Story' || c.department === 'Writing'))
                .map((c) => c.name);
            const cast = (Array.isArray(credits.cast) ? credits.cast : []).slice(0, 15).map((c) => c && c.name);
            const ccList = type === 'tv' && Array.isArray(d.origin_country) && d.origin_country.length
                ? d.origin_country
                : (Array.isArray(d.production_countries) ? d.production_countries.map((c) => c && c.iso_3166_1) : []);
            const countries = ccList.map((c) => AREA[c] || '').filter(Boolean);
            const langs = [];
            if (Array.isArray(d.spoken_languages)) {
                for (const l of d.spoken_languages) {
                    const cn = LANG_MAP[String((l && l.iso_639_1) || '').toLowerCase()];
                    if (cn && langs.indexOf(cn) < 0) langs.push(cn);
                }
            }
            if (!langs.length && d.original_language && LANG_MAP[d.original_language]) langs.push(LANG_MAP[d.original_language]);

            // 又名:只留中港台及原语区/英语的别名,免得塞进几十种小语种译名
            const altRaw = (d.alternative_titles && (d.alternative_titles.titles || d.alternative_titles.results)) || [];
            const altKeep = new Set(['CN', 'HK', 'TW', 'SG', 'US', 'GB', 'KR', 'JP', '']);
            const aka = altRaw
                .filter((x) => x && x.title && altKeep.has(String(x.iso_3166_1 || '').toUpperCase()))
                .map((x) => x.title);

            // 简介:优先 zh-CN;若为空或太短(<30字),从同一次请求返回的 translations 里挑 zh-TW / zh-HK / zh-SG 最长的中文简介
            let overview = nfkc(d.overview);
            const trs = (d.translations && Array.isArray(d.translations.translations)) ? d.translations.translations : [];
            if (hanCount(overview) < 30 && trs.length) {
                const zhTr = trs
                    .filter((t) => t && t.iso_639_1 === 'zh' && t.data && t.data.overview)
                    .map((t) => nfkc(t.data.overview))
                    .sort((a, b) => hanCount(b) - hanCount(a));
                if (zhTr.length && hanCount(zhTr[0]) > hanCount(overview)) overview = zhTr[0];
            }
            if (!overview && trs.length) {
                const enTr = trs.find((t) => t && t.iso_639_1 === 'en' && t.data && t.data.overview);
                if (enTr) overview = nfkc(enTr.data.overview);
            }

            const normOut = {
                type,
                id: Number(d.id),
                title: nfkc(d.title || d.name),
                orig: nfkc(d.original_title || d.original_name),
                year: yearOf(d.release_date || d.first_air_date),
                pubdate: String(d.release_date || d.first_air_date || '').slice(0, 10),
                poster: typeof d.poster_path === 'string' && d.poster_path.startsWith('/') ? d.poster_path : '',
                genres: genreNames(d.genres),
                countries,
                languages: langs,
                runtime: Number(d.runtime) || (Array.isArray(d.episode_run_time) && Number(d.episode_run_time[0])) || 0,
                nSeasons: Number(d.number_of_seasons) || 0,
                nEpisodes: Number(d.number_of_episodes) || 0,
                directors: splitList(dirs, 5),
                writers: splitList(writers, 5),
                cast: splitList(cast, 12),
                aka: splitList(aka, 6),
                score: fmtScore(d.vote_average),
                overview,
            };
            cacheSet(key, normOut, opts.tmdbTtl);
            return normOut;
        } catch (e) {
            return null;
        }
    }

    // 3) 资源站多线路详情聚合:提取豆瓣编号(多数表决)、豆瓣评分、全部清洗后的中文简介和元数据
    async function gatherSites(srcs, name) {
        const out = {
            doubanId: '',
            doubanScore: 0,
            contents: [],
            directors: [],
            writers: [],
            cast: [],
            genres: [],
            countries: [],
            languages: [],
            pubdate: '',
            duration: '',
            aka: [],
            year: 0,
            remarks: '',
        };
        if (!o.detailOf || !Array.isArray(srcs) || !srcs.length) return out;
        const tasks = srcs.slice(0, 5).map(async ([site, vid]) => {
            try {
                const d = await Promise.race([
                    Promise.resolve(o.detailOf(site, vid)),
                    sleep(opts.siteWaitMs).then(() => null),
                ]);
                if (!d || typeof d !== 'object') return null;
                if (d.vod_name && !sameTitle(d.vod_name, name)) return null;
                return d;
            } catch (e) {
                return null;
            }
        });
        const rows = (await Promise.all(tasks)).filter(Boolean);
        const idCount = {};
        for (const d of rows) {
            const dbId = String(d.vod_douban_id || '').trim();
            if (/^[1-9]\d{4,9}$/.test(dbId)) {
                idCount[dbId] = (idCount[dbId] || 0) + 1;
                if (!out.doubanId || idCount[dbId] > idCount[out.doubanId]) out.doubanId = dbId;
            }
            const sc = fmtScore(d.vod_douban_score || d.vod_score);
            if (sc > 0 && !out.doubanScore) out.doubanScore = sc;
            if (d.vod_content) out.contents.push(String(d.vod_content));
            if (d.vod_blurb && d.vod_blurb !== d.vod_content) out.contents.push(String(d.vod_blurb));
            if (d.vod_director) out.directors.push(...splitList(d.vod_director, 5));
            if (d.vod_writer) out.writers.push(...splitList(d.vod_writer, 5));
            if (d.vod_actor) out.cast.push(...splitList(d.vod_actor, 12));
            if (d.vod_class) out.genres.push(...splitList(d.vod_class, 6, true));
            if (d.vod_area) out.countries.push(...splitList(d.vod_area, 4));
            if (d.vod_lang) out.languages.push(...splitList(d.vod_lang, 4));
            if (d.vod_sub) out.aka.push(...splitList(d.vod_sub, 6));
            if (!out.pubdate && d.vod_pubdate && /\d{4}/.test(String(d.vod_pubdate))) out.pubdate = nfkc(d.vod_pubdate).slice(0, 32);
            if (!out.duration && d.vod_duration) out.duration = normalizeDuration(d.vod_duration);
            if (!out.year && d.vod_year) out.year = yearOf(d.vod_year);
            if (!out.remarks && d.vod_remarks) out.remarks = nfkc(d.vod_remarks).slice(0, 32);
        }
        out.directors = splitList(out.directors, 5);
        out.writers = splitList(out.writers, 5);
        out.cast = splitList(out.cast, 12);
        out.genres = splitList(out.genres, 6, true);
        out.countries = splitList(out.countries, 4);
        out.languages = splitList(out.languages, 4);
        out.aka = splitList(out.aka, 6);
        return out;
    }

    // 4) 豆瓣条目详情(仅走全局 doubanGate + 30 天缓存;限速忙时不阻塞,后台补)
    const dbJobs = new Map();
    function parseDoubanSubject(d) {
        if (!d || typeof d !== 'object' || !d.title) return null;
        const pub = Array.isArray(d.pubdate) && d.pubdate.length ? nfkc(d.pubdate[0]).slice(0, 40) : '';
        const dur = Array.isArray(d.durations) && d.durations.length ? nfkc(d.durations[0]).slice(0, 40) : '';
        const epCount = Number(d.episodes_count) || 0;
        return {
            id: String(d.id || ''),
            type: d.type === 'tv' ? 'tv' : 'movie',
            title: nfkc(d.title),
            orig: nfkc(d.original_title),
            year: yearOf(d.year || pub),
            pubdate: pub,
            duration: dur || (epCount > 0 ? `共 ${epCount} 集` : ''),
            genres: splitList(d.genres, 6, true),
            countries: splitList(d.countries, 4),
            languages: splitList(d.languages, 4),
            aka: splitList(d.aka, 6),
            directors: splitList(d.directors, 5),
            cast: splitList(d.actors, 12),
            score: fmtScore(d.rating && d.rating.value),
            overview: nfkc(d.intro),
        };
    }

    function doubanJob(id, kind) {
        if (dbJobs.has(id)) return dbJobs.get(id);
        const key = 'wmdb:1:' + id;
        const job = (async () => {
            try {
                const order = kind === 'movie' ? ['movie', 'tv'] : ['tv', 'movie'];
                let got = null;
                for (const t of order) {
                    try {
                        const raw = await gate.get(`${t}/${id}`);
                        got = parseDoubanSubject(raw);
                        if (got) break;
                    } catch (e) {
                        if (e && e.code === 'notfound') continue;
                        throw e;
                    }
                }
                if (got) {
                    cacheSet(key, got, opts.doubanTtl);
                    return got;
                }
                cacheSet(key, { miss: 1 }, opts.doubanMissTtl);
                return null;
            } catch (e) {
                log('douban subject fetch skipped:', id, e && e.message);
                return null;
            } finally {
                dbJobs.delete(id);
            }
        })();
        dbJobs.set(id, job);
        return job;
    }

    function pickPeople(dbList, siteList, tmList, max) {
        if (dbList && dbList.length) return dbList.slice(0, max);
        // 资源站若带中文人名,优先于 TMDB 英文音译名(韩剧/日剧/国产剧体验好很多)
        const siteHasHan = Array.isArray(siteList) && siteList.some(hasHan);
        const tmHasHan = Array.isArray(tmList) && tmList.some(hasHan);
        if (siteHasHan && !tmHasHan) return siteList.slice(0, max);
        if (tmList && tmList.length) return tmList.slice(0, max);
        return (siteList || []).slice(0, max);
    }

    async function lookup(q) {
        const name = nfkc(q && q.name).slice(0, 80);
        const year = yearOf(q && q.year);
        const kind = /^(movie|tv|anime|variety|short)$/.test(String(q && q.kind)) ? q.kind : '';
        const srcs = Array.isArray(q && q.srcs) ? q.srcs.slice(0, 5) : [];
        if (!norm(name)) return { ok: false };

        const skipExternal = kind === 'short' || SKIP_RE.test(name);

        // 并行:①本地 SQLite seo_tmdb 索引直查(同步 <1ms) + ②资源站多线路详情聚合
        const localTmdb = skipExternal ? null : lookupSeoTmdb(name, year, kind);
        const siteData = await gatherSites(srcs, name);
        const effYear = year || siteData.year || (localTmdb && localTmdb.year) || 0;

        // 判断是否需要 Live TMDB(本地没命中,或本地缺简介/编剧且配置了 TMDB)
        let tmdb = localTmdb;
        const needLiveTmdb = !skipExternal && o.tmdbGet && (
            !localTmdb ||
            hanCount(localTmdb.overview) < 40 ||
            !(localTmdb.writers && localTmdb.writers.length)
        );
        if (needLiveTmdb) {
            const live = await fetchTmdbLive(name, effYear, kind, localTmdb);
            if (live) {
                tmdb = localTmdb ? Object.assign({}, localTmdb, live, {
                    overview: hanCount(live.overview) >= hanCount(localTmdb.overview) ? live.overview : localTmdb.overview,
                    writers: (live.writers && live.writers.length) ? live.writers : localTmdb.writers,
                }) : live;
            }
        }

        // 豆瓣条目详情(仅在拿到资源站 vod_douban_id 且未跳过外源时)
        let douban = null;
        let pending = false;
        const dbId = !skipExternal ? siteData.doubanId : '';
        if (dbId && gate) {
            const cachedDb = cacheGet('wmdb:1:' + dbId);
            if (cachedDb) {
                if (!cachedDb.miss) douban = cachedDb;
            } else {
                const preSyn = pickSynopsis([
                    { src: 'tmdb', text: tmdb && tmdb.overview },
                    ...siteData.contents.map((t) => ({ src: 'site', text: t })),
                ], name);
                const wantDouban = hanCount(preSyn.text) < 100 || !(tmdb && tmdb.cast && tmdb.cast.some(hasHan));
                if (wantDouban) {
                    const ready = typeof gate.ready === 'function' ? gate.ready(1, false) : true;
                    if (ready && dbJobs.size < opts.maxDoubanJobs) {
                        const job = doubanJob(dbId, kind);
                        const got = await Promise.race([job, sleep(opts.doubanWaitMs).then(() => null)]);
                        if (got) douban = got;
                        else if (dbJobs.has(dbId)) pending = true;
                    } else if (dbJobs.has(dbId)) {
                        pending = true;
                    } else if (dbJobs.size < opts.maxDoubanJobs && (!gate.status || !gate.status().paused)) {
                        doubanJob(dbId, kind);
                        pending = true;
                    }
                }
            }
        }

        // 简介择优
        const syn = pickSynopsis([
            { src: 'douban', text: douban && douban.overview },
            { src: 'tmdb', text: tmdb && tmdb.overview },
            ...siteData.contents.map((t) => ({ src: 'site', text: t })),
        ], name);

        const title = (douban && douban.title) || (tmdb && tmdb.title) || name;
        const origRaw = (douban && douban.orig) || (tmdb && tmdb.orig) || '';
        const orig = origRaw && norm(origRaw) !== norm(title) ? origRaw : '';
        const outYear = (douban && douban.year) || (tmdb && tmdb.year) || effYear || 0;

        const excludeAka = new Set([norm(title), norm(orig), norm(name)].filter(Boolean));
        const aka = mergeUnique([douban && douban.aka, tmdb && tmdb.aka, siteData.aka], 5, excludeAka);
        const genres = mergeUnique([douban && douban.genres, tmdb && tmdb.genres, siteData.genres], 6);
        const countries = mergeUnique([douban && douban.countries, tmdb && tmdb.countries, siteData.countries], 4);
        const languages = mergeUnique([douban && douban.languages, tmdb && tmdb.languages, siteData.languages], 4);
        const directors = pickPeople(douban && douban.directors, siteData.directors, tmdb && tmdb.directors, 5);
        const writers = mergeUnique([tmdb && tmdb.writers, siteData.writers], 5);
        const cast = pickPeople(douban && douban.cast, siteData.cast, tmdb && tmdb.cast, 12);

        const pubdate = (douban && douban.pubdate) || (tmdb && tmdb.pubdate) || siteData.pubdate || '';
        const duration = (douban && douban.duration)
            || (tmdb && fmtRuntime(tmdb.runtime, tmdb.type, tmdb.nEpisodes))
            || siteData.duration || '';
        const doubanScore = (douban && douban.score) || siteData.doubanScore || 0;
        const tmdbScore = (tmdb && tmdb.score) || 0;
        const poster = (tmdb && tmdb.poster) || '';

        const out = {
            ok: true,
            title,
            orig,
            year: outYear,
            poster,
            rating: { douban: doubanScore, tmdb: tmdbScore },
            directors,
            writers,
            cast,
            genres,
            countries,
            languages,
            pubdate,
            duration,
            aka,
            remarks: siteData.remarks || '',
            overview: syn.text,
            overviewSrc: syn.src,
            doubanId: dbId || '',
        };
        if (pending) out.pending = true;
        return out;
    }

    return { lookup, _cleanSynopsis: cleanSynopsis, _pickSynopsis: pickSynopsis, _lookupSeoTmdb: lookupSeoTmdb };
}

module.exports = { createWorkMeta, cleanSynopsis, pickSynopsis, splitList };
