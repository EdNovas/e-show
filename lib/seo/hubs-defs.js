'use strict';
// 🗂️ SEO 入口页(lib/seo/hubs.js 用)的口径表 + 纯函数:地区 × 类型、年份、类型(genre)、热播分都定在这里,单独一个文件方便测。
//   · 地区:按 TMDB 产地(剧集 origin_country、电影 production_countries —— trimDetail 已经按这个存在 countries 里,最多 4 个)。
//     只有一个产地 → 就是它;几个产地(合拍片)→ 原语言(lang)/ 原名的文字对得上那个地区的才算
//     (《巨齿鲨》产地 中国 + 美国、原语言英语 → 只算欧美电影;《卧虎藏龙》中国 + 香港 + 台湾 + 美国、原语言汉语 → 算国产 / 香港 / 台湾)
//   · 类型:按 TMDB genre id 认(剧集的组合类型 10759 / 10765 / 10768 在 zh-CN 下也常常是英文名,按 id 最稳),没 id 的按英文 / 中文名反查
//   · 热播分 = ln(1 + TMDB 热度) × 新近度 × 片源数系数(见 hotScore)
//   绝不编数据:拿不到就不算进去
const DAY = 86400e3;

// 产地码 → 页面上显示的地区名
const AREA = {
    CN: '中国大陆', HK: '中国香港', TW: '中国台湾', MO: '中国澳门', KR: '韩国', JP: '日本', US: '美国', GB: '英国', TH: '泰国', IN: '印度', FR: '法国',
    DE: '德国', CA: '加拿大', AU: '澳大利亚', ES: '西班牙', IT: '意大利', SG: '新加坡', MY: '马来西亚', RU: '俄罗斯', NZ: '新西兰', IE: '爱尔兰', SE: '瑞典',
    DK: '丹麦', BR: '巴西', MX: '墨西哥', TR: '土耳其', PH: '菲律宾', VN: '越南', ID: '印度尼西亚', NO: '挪威', NL: '荷兰', BE: '比利时', FI: '芬兰',
    AT: '奥地利', CH: '瑞士', PL: '波兰', PT: '葡萄牙', CZ: '捷克', HU: '匈牙利', IS: '冰岛', GR: '希腊', AR: '阿根廷', LU: '卢森堡',
};
// 「欧美」:欧洲 + 北美 + 澳新
const WEST = ['US', 'GB', 'FR', 'DE', 'CA', 'AU', 'ES', 'IT', 'NZ', 'IE', 'SE', 'DK', 'NO', 'NL', 'BE', 'FI', 'AT', 'CH', 'PL', 'PT', 'CZ', 'HU', 'IS', 'GR', 'LU'];
const WEST_SET = new Set(WEST);
const CAT_LABEL = { tv: '电视剧', movie: '电影', anime: '动漫', variety: '综艺' };
const CATS = ['tv', 'movie', 'anime', 'variety'];

// ---------- 地区 × 类型(/list/<slug>)----------
//   slug 固定 <地区>-<分类>;name = H1 / 链接文字,long = 标题 / 简介里的全称,cc = 算进来的产地码
//   分类 anime 的(动漫)剧集和动画电影都算;其余分类只有对应的类型(tv → 剧集、movie → 电影、variety → 剧集)
const REGION_HUBS = [
    { slug: 'cn-tv', name: '国产剧', long: '国产电视剧', cat: 'tv', cc: ['CN'] },
    { slug: 'kr-tv', name: '韩剧', long: '韩国电视剧', cat: 'tv', cc: ['KR'] },
    { slug: 'us-tv', name: '美剧', long: '美国电视剧', cat: 'tv', cc: ['US'] },
    { slug: 'jp-tv', name: '日剧', long: '日本电视剧', cat: 'tv', cc: ['JP'] },
    { slug: 'hk-tv', name: '港剧', long: '香港电视剧', cat: 'tv', cc: ['HK'] },
    { slug: 'tw-tv', name: '台剧', long: '台湾电视剧', cat: 'tv', cc: ['TW'] },
    { slug: 'th-tv', name: '泰剧', long: '泰国电视剧', cat: 'tv', cc: ['TH'] },
    { slug: 'gb-tv', name: '英剧', long: '英国电视剧', cat: 'tv', cc: ['GB'] },
    { slug: 'cn-anime', name: '国产动漫', long: '国产动漫', cat: 'anime', cc: ['CN'] },
    { slug: 'jp-anime', name: '日本动漫', long: '日本动漫', cat: 'anime', cc: ['JP'] },
    { slug: 'us-anime', name: '欧美动漫', long: '欧美动漫', cat: 'anime', cc: WEST },
    { slug: 'cn-movie', name: '国产电影', long: '国产电影', cat: 'movie', cc: ['CN'] },
    { slug: 'us-movie', name: '欧美电影', long: '欧美电影', cat: 'movie', cc: WEST },
    { slug: 'kr-movie', name: '韩国电影', long: '韩国电影', cat: 'movie', cc: ['KR'] },
    { slug: 'jp-movie', name: '日本电影', long: '日本电影', cat: 'movie', cc: ['JP'] },
    { slug: 'hk-movie', name: '香港电影', long: '香港电影', cat: 'movie', cc: ['HK'] },
    { slug: 'tw-movie', name: '台湾电影', long: '台湾电影', cat: 'movie', cc: ['TW'] },
    { slug: 'th-movie', name: '泰国电影', long: '泰国电影', cat: 'movie', cc: ['TH'] },
    { slug: 'in-movie', name: '印度电影', long: '印度电影', cat: 'movie', cc: ['IN'] },
    { slug: 'cn-variety', name: '大陆综艺', long: '大陆综艺节目', cat: 'variety', cc: ['CN'] },
    { slug: 'kr-variety', name: '韩国综艺', long: '韩国综艺节目', cat: 'variety', cc: ['KR'] },
];
// 首页 / 页脚的入口顺序(热播榜之后)
const NAV_ORDER = ['cn-tv', 'kr-tv', 'us-tv', 'jp-tv', 'hk-tv', 'tw-tv', 'th-tv', 'gb-tv', 'cn-anime', 'jp-anime', 'cn-movie', 'us-movie', 'kr-movie', 'jp-movie', 'hk-movie', 'cn-variety', 'kr-variety'];

// ---------- TMDB 类型 ----------
const GENRE_ZH = {
    28: '动作', 12: '冒险', 16: '动画', 35: '喜剧', 80: '犯罪', 99: '纪录', 18: '剧情', 10751: '家庭', 14: '奇幻', 36: '历史', 27: '恐怖', 10402: '音乐',
    9648: '悬疑', 10749: '爱情', 878: '科幻', 10770: '电视电影', 53: '惊悚', 10752: '战争', 37: '西部',
    10759: '动作冒险', 10762: '儿童', 10763: '新闻', 10764: '真人秀', 10765: '科幻奇幻', 10766: '肥皂剧', 10767: '脱口秀', 10768: '战争政治',
};
const GENRE_EN = {
    'action & adventure': 10759, 'sci-fi & fantasy': 10765, 'war & politics': 10768, kids: 10762, news: 10763, reality: 10764, soap: 10766, talk: 10767,
    action: 28, adventure: 12, animation: 16, comedy: 35, crime: 80, documentary: 99, drama: 18, family: 10751, fantasy: 14, history: 36, horror: 27,
    music: 10402, mystery: 9648, romance: 10749, 'science fiction': 878, thriller: 53, war: 10752, western: 37, 'tv movie': 10770,
};
const GENRE_BY_ZH = {};
for (const k of Object.keys(GENRE_ZH)) GENRE_BY_ZH[GENRE_ZH[k]] = Number(k);
Object.assign(GENRE_BY_ZH, { 纪录片: 99, 动作与冒险: 10759, 'Sci-Fi & Fantasy': 10765 });

// ---------- 类型 × 分类(/genre/<slug>)----------
//   ids = 算进来的 TMDB genre id;cat = 分类;type 只在动画电影上用(分类 anime 里的电影 + 任何带「动画」的电影)
const GENRE_HUBS = [
    { slug: 'juqing-tv', name: '剧情剧', short: '剧情', long: '剧情电视剧', cat: 'tv', ids: [18] },
    { slug: 'xuanyi-tv', name: '悬疑剧', short: '悬疑', long: '悬疑电视剧', cat: 'tv', ids: [9648] },
    { slug: 'fanzui-tv', name: '犯罪剧', short: '犯罪', long: '犯罪电视剧', cat: 'tv', ids: [80] },
    { slug: 'xiju-tv', name: '喜剧', short: '喜剧', long: '喜剧电视剧', cat: 'tv', ids: [35] },
    { slug: 'kehuan-tv', name: '科幻剧', short: '科幻', long: '科幻奇幻电视剧', cat: 'tv', ids: [10765, 878, 14] },
    { slug: 'dongzuo-tv', name: '动作剧', short: '动作', long: '动作冒险电视剧', cat: 'tv', ids: [10759, 28, 12] },
    { slug: 'jiating-tv', name: '家庭剧', short: '家庭', long: '家庭电视剧', cat: 'tv', ids: [10751] },
    { slug: 'zhanzheng-tv', name: '战争剧', short: '战争', long: '战争电视剧', cat: 'tv', ids: [10768, 10752] },
    { slug: 'juqing-movie', name: '剧情电影', short: '剧情', long: '剧情片', cat: 'movie', ids: [18] },
    { slug: 'dongzuo-movie', name: '动作电影', short: '动作', long: '动作片', cat: 'movie', ids: [28] },
    { slug: 'xiju-movie', name: '喜剧电影', short: '喜剧', long: '喜剧片', cat: 'movie', ids: [35] },
    { slug: 'aiqing-movie', name: '爱情电影', short: '爱情', long: '爱情片', cat: 'movie', ids: [10749] },
    { slug: 'kehuan-movie', name: '科幻电影', short: '科幻', long: '科幻片', cat: 'movie', ids: [878] },
    { slug: 'kongbu-movie', name: '恐怖电影', short: '恐怖', long: '恐怖片', cat: 'movie', ids: [27] },
    { slug: 'jingsong-movie', name: '惊悚电影', short: '惊悚', long: '惊悚片', cat: 'movie', ids: [53] },
    { slug: 'xuanyi-movie', name: '悬疑电影', short: '悬疑', long: '悬疑片', cat: 'movie', ids: [9648] },
    { slug: 'fanzui-movie', name: '犯罪电影', short: '犯罪', long: '犯罪片', cat: 'movie', ids: [80] },
    { slug: 'zhanzheng-movie', name: '战争电影', short: '战争', long: '战争片', cat: 'movie', ids: [10752] },
    { slug: 'qihuan-movie', name: '奇幻电影', short: '奇幻', long: '奇幻片', cat: 'movie', ids: [14] },
    { slug: 'maoxian-movie', name: '冒险电影', short: '冒险', long: '冒险片', cat: 'movie', ids: [12] },
    { slug: 'lishi-movie', name: '历史电影', short: '历史', long: '历史片', cat: 'movie', ids: [36] },
    { slug: 'jiating-movie', name: '家庭电影', short: '家庭', long: '家庭片', cat: 'movie', ids: [10751] },
    { slug: 'jilu-movie', name: '纪录片', short: '纪录', long: '纪录片', cat: 'movie', ids: [99] },
    { slug: 'donghua-movie', name: '动画电影', short: '动画', long: '动画电影', cat: 'anime', type: 'movie', ids: [16] },
];
// 热播榜:总榜 + 四个分类 + 每个地区 × 类型(/top/<slug>)
const TOP_CATS = ['tv', 'movie', 'anime', 'variety'];

if (REGION_HUBS.length > 32 || GENRE_HUBS.length > 32) throw new Error('hubs-defs: 入口页超过 32 个,位掩码放不下');
const REGION_BY_SLUG = new Map(REGION_HUBS.map((h, i) => [h.slug, Object.assign({ bit: i }, h)]));
const GENRE_BY_SLUG = new Map(GENRE_HUBS.map((h, i) => [h.slug, Object.assign({ bit: i }, h)]));

// ---------- 地区 ----------
const HAN = /\p{Script=Han}/u, HANGUL = /\p{Script=Hangul}/u, KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u, THAI = /\p{Script=Thai}/u,
    LATIN = /\p{Script=Latin}/u, DEVA = /[\p{Script=Devanagari}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Malayalam}\p{Script=Kannada}\p{Script=Bengali}]/u;
// 原语言(ISO 639-1,TMDB 的粤语是 'cn')对得上这个产地吗:true / false / null(说不准,看原名)
function langFits(cc, lang) {
    const l = String(lang || '').toLowerCase();
    if (!/^[a-z]{2}$/.test(l)) return null;
    if (cc === 'CN' || cc === 'TW' || cc === 'SG') return l === 'zh' || l === 'cn';
    if (cc === 'HK' || cc === 'MO') return l === 'cn' || l === 'zh';
    if (cc === 'KR') return l === 'ko';
    if (cc === 'JP') return l === 'ja';
    if (cc === 'TH') return l === 'th';
    if (cc === 'IN') return ['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu', 'ur'].indexOf(l) >= 0;
    if (WEST_SET.has(cc)) return ['zh', 'cn', 'ko', 'ja', 'th', 'hi', 'ta', 'te', 'ml', 'kn', 'bn', 'vi', 'id', 'ms', 'tl', 'ar', 'fa', 'tr', 'ru', 'uk'].indexOf(l) < 0;
    return null;
}
// 原名的文字对得上这个产地吗(不知道原名 → 不拦)
function scriptFits(cc, orig) {
    const s = String(orig || '');
    if (!s.trim()) return true;
    if (cc === 'CN' || cc === 'HK' || cc === 'TW' || cc === 'MO' || cc === 'SG') return HAN.test(s) && !KANA.test(s) && !HANGUL.test(s);
    if (cc === 'KR') return HANGUL.test(s);
    if (cc === 'JP') return KANA.test(s) || (HAN.test(s) && !HANGUL.test(s));
    if (cc === 'TH') return THAI.test(s);
    if (cc === 'IN') return DEVA.test(s) || LATIN.test(s);
    if (WEST_SET.has(cc)) return LATIN.test(s) && !HAN.test(s) && !HANGUL.test(s) && !KANA.test(s) && !THAI.test(s);
    return true;
}
// 产地码列表 → 算进地区入口的产地码(≤ 3 个;单一产地原样)
function regionsOf(countries, orig, lang) {
    const list = [];
    for (const c of Array.isArray(countries) ? countries : []) {
        if (typeof c === 'string' && /^[A-Z]{2}$/.test(c) && list.indexOf(c) < 0) list.push(c);
        if (list.length >= 4) break;
    }
    if (list.length <= 1) return list;
    const ok = list.filter((c) => { const f = langFits(c, lang); return f === null ? scriptFits(c, orig) : f; });
    return (ok.length ? ok : list.slice(0, 1)).slice(0, 3);
}
const parseList = (s) => String(s || '').split(',').filter(Boolean);
// 这一部算进哪些地区入口(位掩码,REGION_HUBS 的下标)
function regionMask(type, cat, regions) {
    const rs = Array.isArray(regions) ? regions : parseList(regions);
    let m = 0;
    REGION_HUBS.forEach((h, i) => {
        if (h.cat !== cat) return;
        if (cat === 'tv' || cat === 'variety') { if (type !== 'tv') return; } else if (cat === 'movie' && type !== 'movie') return;
        if (rs.some((c) => h.cc.indexOf(c) >= 0)) m |= (1 << i);
    });
    return m >>> 0;
}

// ---------- 类型 ----------
// TMDB genres [{id, name}] → 认得的 genre id(去重,最多 6 个)
function genreIds(list) {
    const out = [];
    for (const g of Array.isArray(list) ? list : []) {
        if (!g) continue;
        let id = Number(g.id) || 0;
        if (!GENRE_ZH[id]) {
            const raw = String(g.name || '').trim();
            id = GENRE_EN[raw.toLowerCase()] || GENRE_BY_ZH[raw] || 0;
        }
        if (id && out.indexOf(id) < 0) out.push(id);
        if (out.length >= 6) break;
    }
    return out;
}
const genreNames = (ids) => (Array.isArray(ids) ? ids : []).map((id) => GENRE_ZH[id]).filter(Boolean);
function genreMask(type, cat, gids) {
    const ids = (Array.isArray(gids) ? gids : parseList(gids)).map(Number);
    let m = 0;
    GENRE_HUBS.forEach((h, i) => {
        if (h.type === 'movie') {   // 动画电影:分类 anime 的电影,或者带「动画」的电影
            if (type !== 'movie' || !(cat === 'anime' || ids.indexOf(16) >= 0)) return;
            m |= (1 << i);
            return;
        }
        if (h.cat !== cat) return;
        if ((cat === 'tv' && type !== 'tv') || (cat === 'movie' && type !== 'movie')) return;
        if (h.ids.some((x) => ids.indexOf(x) >= 0)) m |= (1 << i);
    });
    return m >>> 0;
}

// ---------- 热播分 ----------
//   ln(1 + TMDB 热度)            热度没缓存到的按 0.5 算(排在有热度的后面,不会排没)
//   × 新近度 0.3 + 0.7 × 0.5^(距资源站最近一次更新的天数 / 21)   刚更新 = 1,三周前 = 0.65,很久以前 → 0.3
//   × 片源数 1 + 0.15 × (几个资源站有 − 1)                        最多算 10 个站(= 2.35)
const HOT_HALF_DAYS = 21;
function hotScore(pop, t, sites, nowMs) {
    const p = Number(pop) > 0 ? Number(pop) : 0.5;
    const age = Math.max(0, (nowMs - (Number(t) || 0)) / DAY);
    const rec = 0.3 + 0.7 * Math.pow(0.5, age / HOT_HALF_DAYS);
    const s = Math.min(10, Math.max(1, Number(sites) || 1));
    return Math.log(1 + p) * rec * (1 + 0.15 * (s - 1));
}
const HOT_BASIS = '按 TMDB 热度 × 新近度（距最近一次更新每 21 天减半）× 片源数量综合排序';

// ---------- 演员 ----------
// 繁体常见字(人名里多):又名里有简体的就别挑繁体那个
const TRAD_RE = /[張陳劉楊黃趙吳週孫馬郭羅鄭謝許韓馮鄧蕭葉蘇呂盧鍾譚陸賈韋鄒閆龍賀顧龔萬錢嚴湯偉華麗紅軍國東傑濤輝強鵬飛剛興學書藝寧慶樂愛韻嬌曉靜豔瑩穎鳳夢雲雅歡寶貝鈴蓮瑋婷儀鴻銘錦潔瑤詩齊]/;
// 角色名:有中文才显示「饰 X」;只有英文 / 拼音的不显示,配音的写「配音」
function roleText(role) {
    const r0 = String(role || '').trim();
    if (!r0) return '';
    const voice = /\((?:voice|配音)\)/i.test(r0);
    const r = r0.replace(/\s*\((?:voice|配音|uncredited|archive footage|singing voice)\)\s*/gi, ' ').replace(/\s+/g, ' ').trim();
    if (r && HAN.test(r)) return '饰 ' + r;
    return voice ? '配音' : '';
}
// 演员页上显示的名字:TMDB 简体译名 → 主名是中文 → 片库演职员表里的中文名 → 又名里的中文名(先挑不像繁体的)→ 片库里的名字 → TMDB 主名
function personName(v, castName) {
    const p = v || {};
    if (HAN.test(p.zh || '')) return p.zh;
    if (HAN.test(p.name || '')) return p.name;
    if (HAN.test(castName || '')) return castName;
    const aka = (Array.isArray(p.aka) ? p.aka : []).filter((x) => HAN.test(x));
    const simp = aka.find((x) => !TRAD_RE.test(x));
    if (simp || aka[0]) return simp || aka[0];
    return castName || p.name || '';
}

module.exports = {
    AREA, WEST, CAT_LABEL, CATS, REGION_HUBS, GENRE_HUBS, NAV_ORDER, TOP_CATS, GENRE_ZH, REGION_BY_SLUG, GENRE_BY_SLUG,
    langFits, scriptFits, regionsOf, regionMask, genreIds, genreNames, genreMask, hotScore, HOT_BASIS, HOT_HALF_DAYS, roleText, personName, parseList,
};
