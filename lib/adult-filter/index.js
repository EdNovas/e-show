'use strict';
// 🔞 搜索结果里的成人内容过滤(server.js / api/index.js 共用)。「设置 → 过滤成人内容」开着(默认)时用;关掉时前端带 ?nsfw=1。
//
// 为什么不能只看片名(2026-12 实测):
//   · 成人站的片名有一半很平常(「医院夜班太辛苦,找个…」「驻日美国大兵夜班回到…」),光看片名漏一大半;
//   · 正经片名里也有「无码 / 做爱 / 人妻 / 女优 / 探花」(我的23岁之无码青春、不做爱情傻子、仿生人妻子、千年女优),按这些词拦会误伤。
// 所以看三样:
//   ① 整个资源站是不是成人站(分类表 + 最新 20 条片名,一天看一次)→ 是就整站不显示。db.json 里给这个站写 "adult": true / false 可以指定
//   ② 这一条的分类名:福利 / 海外抖音 / 网红主播 / 里番 / 无码 …(露骨)→ 不显示;
//      伦理 / 三级 / 理论片 / 擦边 / 两性(擦边)→ 先扣下,别的站把同名同年的片放在普通分类里(《人间中毒》在「剧情片」)才放出来
//   ③ 片名里有露骨的词 → 不显示。词表拿 22 万条普通分类的片名核过,一条都不误中的才收(scripts/adult-filter-test.mjs)
// 偷拍 / 迷奸 / 私密视频泄露 / 未成年 / 换脸 这几类,开关关掉也不给。
//
// levelOf(item)                 → 0 普通 / 1 擦边 / 2 露骨(只看这一条)
// judgeSite(classes, titles)    → true 成人站 / false 不是 / null 看不出来
// createSiteBook({ get, log })  → { ready(site, ms) → Promise<true / false / null 不知道>, isAdult(site) }
// createGate({ send, show, match }) → { push(siteKey, items, 成人站?), end() → 拦了几条 }   send(siteKey, items) 可能分多次;match(it):只数和搜的词对得上的
// filter(list, { show, isAdult }) → 一次性过滤(list 里的条目要有 site_key)

let toHans = (s) => s;
try { toHans = require('../title-fix/hans').toHans; } catch (e) { /* 没有简繁表:繁体的分类名 / 片名认不全,简体照常 */ }

const base = (s) => {
    let t = String(s == null ? '' : s);
    try { t = t.normalize('NFKC'); } catch (e) { /* 坏字符:原样 */ }
    return toHans(t.replace(/\p{Cf}+/gu, '')).toLowerCase();
};
const squeeze = (s) => s.replace(/[\s\p{P}\p{S}]+/gu, '');

// ② 分类名。露骨的
const PORN_CLASS = new RegExp([
    '福利', '海外抖音', '抖阴', '主播', '写真', '热舞', '套图', '美女', '里番', '肉番', '禁漫', '18禁', 'r18', '十八禁',
    '色情', '情色', '成人', '黄剧', '黄片', '无码', '有码', '自拍', '偷拍', '偷窥', '盗摄', '街拍', '私拍',
    '乱伦', '强奸', '强暴', '暴力侵犯', '强制侵犯', '迷奸', '群交', '多人多p', '口交', '颜射', '中出', '潮吹', '喷水', '自慰', '凌辱', '调教', '虐待', '淫', '兽交', '人兽', '高潮',
    '性爱', '性感', '性交', '性癖', '性视界', '重口', '激情', '诱惑', '反差', '母狗', '绿帽', '换妻', '约炮', '约拍', '嫖', '会所', '技师', '痴汉', '野战', '露出',
    '人妻', '熟女', '少妇', '女优', '萝莉', '丝袜', '巨乳', '美乳', '情趣', '制服(?:诱惑|丝袜|扮演)', '人妖', '伪娘', '探花', '换脸', '裸聊',
    '黑料', '吃瓜', '网曝', '网爆', '网黄', '门事件', '传媒', '麻豆', '(?<!\\d)91(?!\\d)', '天美', '精东', '皇家华人', '糖心', '杏吧', '玩偶姐姐', '东京热', '一本道',
    'swag', 'onlyfans', 'porn', 'fc2', 'heyzo', '(?<![a-z])av(?![a-z])', '(?<![a-z])sm(?![a-z])',
].join('|'));
// 擦边的(正经电影也常被放进来)
const SOFT_CLASS = /伦理|三级|理论|两性|擦边|限制级|情欲|风月/;
// 普通分类,只在认成人站时数个数:真人影视的正经站都有一二十个;动漫 / 短剧成人站也常有几个(3D动漫、AI短剧)
const CORE_CLASS = /(?:动作|喜剧|爱情|科幻|恐怖|剧情|战争|悬疑|犯罪|奇幻|灾难|惊悚|历史|古装|家庭|西部|冒险|武侠|纪录|记录)片|(?:国产|大陆|内地|香港|港|港台|港澳|台湾|台|韩国|韩|日本|日|日韩|欧美|美|泰国|泰|马泰|海外)剧|综艺|电影|电视剧|连续剧/;
const SIDE_CLASS = /动漫|动画|番剧|短剧|漫剧|体育|足球|篮球|演唱会|音乐/;

// ③ 片名里露骨的词(去掉空格标点以后找)
const PORN_TITLE = new RegExp([
    '内射(?![击手箭程线门频])', '爆操', '猛操', '狂操', '操逼', '操翻', '操哭', '挨操', '肏', '抽插', '肉棒', '鸡巴', '骚逼', '骚穴', '嫩穴', '小穴', '蜜穴', '美穴', '潮吹', '口爆', '颜射', '肛交', '阴唇', '射精', '精液', '吞精',
    '约炮', '约操', '轮奸', '迷奸', '盗摄', '痴汉', '乱交', '群交', '凌辱', '裸聊', '乱伦', '骚货', '骚妇', '发骚', '淫荡', '淫妻', '淫乱', '爆乳', '奶头', '乳头', '叫床', '打飞机',
    '无码(?:中字|中文|破解|流出|高清|影片|视频)', '(?:高清|中文|国产|日本|亚洲|欧美)无码', '泄密流出',
    '麻豆传媒', '蜜桃传媒', '天美传媒', '精东影业', '皇家华人', '糖心vlog', '国产自拍', '福利姬', '抖阴', '一本道', '东京热', 'heyzo',
].join('|'));
const PORN_MARK = /[[(【（]\s*(?:无码|有码)[^\])】）]{0,6}[\])】）]|(?<![a-z])fc2(?:[-\s]?ppv|-?\d{6,8})/;   // [无码] [有码高清] FC2-PPV-1234567;带着空格找(「巴黎FC 2026…」不是)

// 只有「这个站是不是成人站」才用的宽词表:正经站最新的 20 条里顶多一两条沾边,成人站大半都是
const LOOSE_TITLE = /无码|有码|人妻|熟女|少妇|巨乳|大奶|奶子|美乳|淫|骚|逼|屄|穴|操|干到|插|射|高潮|自慰|做爱|性爱|性感|性奴|女优|探花|处女|调教|丝袜|黑丝|白丝|制服|诱惑|偷情|出轨|偷拍|自拍|强奸|乱伦|裸|露出|口交|潮喷|喷水|绿帽|反差|母狗|主播|嫩|舔|湿|啪啪|约炮|萝莉|学妹|美臀|翘臀|肉丝|小姐姐|网红|泄密|流出|传媒|麻豆|\bav\b|\b[a-z]{2,6}-?(?!(?:19|20)\d\d\b)\d{3,5}\b/;

// 开关关掉也不给的
const HARD = /偷拍|偷窥|偷录|盗摄|盗撮|针孔|监控|摄像头|隐藏镜头|迷奸|迷晕|迷药|下药|昏迷|睡奸|捡尸|泄密|泄露|泄漏|外泄|流出|门事件|黑料|网爆|网曝|未成年|幼女|幼齿|萝莉|小学生|初中|高中|中学生|学生妹|人兽|兽交|换脸/;

const memo = new Map();   // 分类名 → 档次(一共就几百种,搜一次却有几百条)
function classLevel(name) {
    const raw = String(name == null ? '' : name);
    if (!raw) return 0;
    let l = memo.get(raw);
    if (l === undefined) {
        const t = base(raw).replace(/\s+/g, '');
        l = PORN_CLASS.test(t) ? 2 : SOFT_CLASS.test(t) ? 1 : 0;
        if (memo.size > 3000) memo.clear();
        memo.set(raw, l);
    }
    return l;
}
function titleLevel(name) {
    const t = base(name);
    return PORN_TITLE.test(squeeze(t)) || PORN_MARK.test(t) ? 2 : 0;
}
const levelOf = (it) => Math.max(classLevel(it.type_name), titleLevel(it.vod_name));
const isHard = (it) => HARD.test(squeeze(base(it.vod_name))) || HARD.test(base(it.type_name));

function judgeSite(classes, titles) {
    let porn = 0, soft = 0, core = 0, side = 0;
    for (const c of classes || []) {
        const l = classLevel(c), t = base(c);
        if (l === 2) porn++;
        else if (l === 1) soft++;
        else if (CORE_CLASS.test(t)) core++;
        else if (SIDE_CLASS.test(t)) side++;
    }
    if (core >= 5) return false;                                   // 正经站,就算里面夹了几个福利分类
    if (porn >= 2 && porn > core + side) return true;
    if (core + side && !porn && !soft) return false;               // 只做动漫 / 短剧 / 体育的站
    // 没有分类表 / 只有「伦理片 教程」这种:看最新的片名(实测:正经站 0%,成人站 55% 以上)
    const t = (titles || []).filter(Boolean);
    if (t.length < 8) return core + side ? false : null;
    return t.filter((x) => LOOSE_TITLE.test(base(x))).length >= t.length * 0.35;
}

// 每个站一天看一次。没看过的:搜它的同时去看,它的结果等看完再发(最多 ms 毫秒;只有服务器启动后头一次搜会等)。
// 看不成(站挂了 / 没分类也没片名)就是不知道:半小时后后台再试,不再让人等
function createSiteBook(o) {
    const TTL = o.ttlMs || 24 * 3600e3, RETRY = o.retryMs || 1800e3, now = o.now || Date.now;
    const book = new Map();   // 站 key|接口 → { adult, at, p }
    const idOf = (site) => site.key + '|' + site.api;
    const set = (site) => typeof site.adult === 'boolean';
    function look(site) {
        let e = book.get(idOf(site));
        if (!e) book.set(idOf(site), e = { adult: null, at: 0, p: null, tried: false });
        if (e.p || now() - e.at < (e.adult === null ? RETRY : TTL)) return e;
        e.at = now();
        e.p = Promise.resolve().then(() => o.get(site)).then((d) => {
            const list = d && Array.isArray(d.list) ? d.list : [];
            const r = judgeSite((d && Array.isArray(d.class) ? d.class : []).map((c) => c && c.type_name), list.map((x) => x && x.vod_name));
            if (r !== null) {
                if (r && !e.adult && o.log) o.log(`${site.name || site.key} 是成人站,「过滤成人内容」开着时不搜它(判错了在 db.json 给它加 "adult": false)`);
                e.adult = r;
            }
        }).catch(() => { /* 这次没看成:以前看过的结论照用 */ }).then(() => { e.p = null; e.tried = true; return e.adult; });
        return e;
    }
    const isAdult = (site) => (set(site) ? site.adult : (book.get(idOf(site)) || {}).adult === true);
    async function ready(site, ms) {
        if (set(site)) return site.adult;
        const e = look(site);
        if (e.tried || !e.p) return e.adult;   // 看过的(到期了也先用旧的,后台再看)
        let t;
        const r = await Promise.race([e.p, new Promise((ok) => { t = setTimeout(() => ok(null), ms || 8000); })]);
        clearTimeout(t);
        return r;
    }
    return { ready, isAdult };
}

const yearOf = (it) => { const m = /(?:19|20)\d\d/.exec(String(it.vod_year || '')); return m ? Number(m[0]) : 0; };
const sameYear = (a, b) => !a || !b || Math.abs(a - b) <= 1;

function createGate(o) {
    const clean = new Map(), held = new Map();   // 归一片名 → 普通分类里的年份 / 扣下的 [siteKey, 条目]
    let dropped = 0;
    const drop = (it) => { if (!o.match || o.match(it)) dropped++; };
    function push(siteKey, items, adultSite) {
        const out = [];
        // 不知道是不是成人站,但这一批一大半都露骨 → 整批当成人站的(接口不给分类表的那种)
        if (adultSite === null && items && items.length >= 4 && items.filter((it) => levelOf(it) === 2).length * 2 >= items.length) adultSite = true;
        for (const it of items || []) {
            const l = adultSite ? 2 : levelOf(it);
            if (o.show) { if (l === 2 && isHard(it)) drop(it); else out.push(it); continue; }
            if (l === 2) { drop(it); continue; }
            const k = squeeze(base(it.vod_name)), y = yearOf(it);
            if (l === 1) {
                if ((clean.get(k) || []).some((c) => sameYear(c, y))) out.push(it);
                else held.set(k, (held.get(k) || []).concat([[siteKey, it]]));
                continue;
            }
            out.push(it);
            if (!clean.has(k)) clean.set(k, []);
            if (!clean.get(k).includes(y)) clean.get(k).push(y);
            const h = held.get(k);
            if (h) {
                const free = h.filter((x) => sameYear(yearOf(x[1]), y)), keep = h.filter((x) => !sameYear(yearOf(x[1]), y));
                if (keep.length) held.set(k, keep); else held.delete(k);
                for (const [s, x] of free) { if (s === siteKey) out.push(x); else o.send(s, [x]); }
            }
        }
        if (out.length) o.send(siteKey, out);
    }
    // 到现在为止没给看的有几条(还没搜完也能问:扣着的先算上)
    function count() {
        let n = dropped;
        for (const h of held.values()) n += h.filter((x) => !o.match || o.match(x[1])).length;
        return n;
    }
    function end() {
        for (const h of held.values()) h.forEach((x) => drop(x[1]));
        held.clear();
        return dropped;
    }
    return { push, count, end };
}

function filter(list, o) {
    const by = new Map(), out = [];
    for (const it of list) { if (!by.has(it.site_key)) by.set(it.site_key, []); by.get(it.site_key).push(it); }
    const g = createGate({ show: o && o.show, send: (k, a) => { out.push(...a); } });
    for (const [k, a] of by) g.push(k, a, o && o.isAdult ? o.isAdult(k) : false);
    g.end();
    return out;
}

module.exports = { classLevel, titleLevel, levelOf, isHard, judgeSite, createSiteBook, createGate, filter };
