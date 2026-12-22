'use strict';
// [adult] Telegram 频道当片源:视频经 tg-relay(单独部署在流量不限的服务器上)中转。
//
//   ADULT_TG_RELAY     中转地址,如 https://relay.example.com(不要套 Cloudflare 代理:CDN 条款不许大量转视频)
//   ADULT_TG_SECRET    和中转的 RELAY_SECRET 同一个值(≥16 位)
//   ADULT_TG_CHANNELS  频道表,逗号分隔:用户名[:分类名][:最短秒],如 TS88158:伪娘,ntong_1:女同,TBB18V
//                      分类名决定大类(伪娘/人妖 → 同性·跨性别);不写 = 用频道名本身判
//                      多个分类词用 + 连(日本+中文字幕;、和同一项里的空格也认):大类按规则表先命中的,标签全要
//   ADULT_TG_MIN_SEC   默认最短时长(秒,默认 180):短于它的不收(会员引流频道的预告片)
//
// 每个频道是一个"站"(key = tg_<用户名>,family = 'tg',strict 严格站、不搜索、不走 maccms 爬虫),由目录的 TG 同步
// (lib/site-catalog/tg-sync.js)按消息 id 往后拉,转成 maccms 形状的条目走同一套入库(硬过滤 / 合并 / 重扫都一样)。
//
// 不可配置的安全规则(和硬过滤同一口径,没有开关):
//   1. 配文提取顺序:本条配文 → 同相册(含跨页)/紧邻前置介绍贴配文(中转补齐) → 视频文件名(排除 VID_/IMG_/日期/纯数字/哈希等机器名);
//      所有提取到的文字与 #标签 一律走硬过滤并计入第 3 条的未成年比例。
//      若以上全无文字(纯无字裸视频):以「无标题 #<消息id>」收录、归入该频道配置的分类与标签,但不计入第 3 条的分母(防止无字贴稀释 2% 阈值)。
//   2. 频道名 / 简介命中硬过滤 → 整个频道停用并删掉已收的
//   3. 频道里命中"未成年"的帖子 ≥ 2 条且占有正文帖子的 2% 以上 → 整个频道停用并删掉已收的(停用记在 admin:tg-kill:*,目录重建也不丢)
//   命中的单条帖子照常被硬过滤拦下;被拦 / 不收的视频永远拿不到签名地址,中转也就不会去下载它。
const crypto = require('crypto');

const CH_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const SIG_LEN = 24;
const PLAY_TTL = 48 * 3600;          // 播放地址有效期(秒);按整点取整,同一小时内地址不变(浏览器缓存得住)
const THUMB_EXP = 4102444800;        // 2100-01-01:封面地址要存进目录,一直有效(签名照样挡住拿中转乱拉别的消息)
const MINOR_KILL = { hits: 2, ratio: 0.02 };
const MIN_TEXT = { cjk: 4, words: 3 };
// TG 收录规则版本:改了"收不收 / 片名怎么取"就 +1,已经读到头的频道会从头再读一遍(已收的照样更新,不会重复)
//   2(2026-11-24):只有 #标签 的帖子也收;相册里的帖子片名带消息号
//   3(2026-11-25):同一个文件(字节数 + 时长)同频道重发的只留最早一条、别的频道的并进同一部;片名不再取"【 】 编号"这种
//     (括号里的 #标签 算正文、跳过字段行 / 分隔线、带上编号);重读一遍把已收的重复条目删掉、文件大小补上
//   4(2026-12-02):同频道重发且秒数略差(≤10s)也去重(片名很像、同分辨率同码率+改写配文、防 MD5 微调字节数);
//     跨频道片名很像放宽到 ≤5s;单视频图文贴不再当相册加 #消息号;记录视频宽高(res)和相册组号(tg_gid)
//   5(2026-12-09):封面地址带 &v=2 刷新旧的黑屏缓存;无自带缩略图的视频(msg.thumb=false)也生成 /t/ 封面地址由中转抽帧补图
//   6(2026-12-22):视频文件名(msg.name)提取真实片名/番号并过硬过滤;中转补齐跨页相册与紧邻前置介绍贴配文;完全无文字的视频以「无标题 #消息号」按频道分类收录
const TG_RULES = 6;

// 和 tg-relay/lib/common.js 同一份(scripts/tg-test.mjs 核对)
function sign(secret, kind, ch, id, exp) {
    return crypto.createHmac('sha256', String(secret))
        .update('tgr1|' + kind + '|' + String(ch).toLowerCase() + '|' + id + '|' + exp)
        .digest('base64url').slice(0, SIG_LEN);
}

// 多个分类词:频道:日本+中文字幕(+ / 、 都行;同一项里空格隔开的非频道名词也算,"频道:日本 中文字幕" 不会把"中文字幕"丢了)。
//   整串一起按分类规则判:大类 = 规则表里先命中的那条(日本+中文字幕 → 日本·中文字幕),标签 = 所有命中的都要(伪娘+中文字幕 → 伪娘 + 中字)
const CLS_MAX = 60;
function parseChannels(raw, minSecDefault) {
    const out = [], seen = new Set();
    for (const entry of String(raw || '').split(/[,，;；\r\n]+/)) {
        let cur = null;   // 这一项里上一个频道:后面跟着的非频道名词并进它的分类
        for (const part of entry.split(/\s+/)) {
            if (!part) continue;
            // t.me 链接先剥掉(里面的 https: 会被当成分隔符)
            const bits = part.trim().replace(/^(?:https?:\/\/)?t\.me\/(?:s\/)?/i, '').split(/[:：]/).map((x) => x.trim());
            const ch = (bits[0] || '').replace(/^@/, '').replace(/[/?#].*$/, '');
            if (!CH_RE.test(ch)) {
                // 不是频道名:同一项里前面有带分类的频道 → 词接到它的分类后面、数字当它的最短秒("频道:日本 中文字幕:120")
                if (cur && cur.cls && /\p{L}/u.test(bits[0] || '')) {
                    for (const b of bits) {
                        if (/^\d{1,5}$/.test(b)) cur.minSec = Number(b);
                        else if (/\p{L}/u.test(b)) cur.cls = (cur.cls + '+' + b.replace(/[、]+/g, '+')).slice(0, CLS_MAX);
                    }
                }
                continue;
            }
            if (seen.has(ch.toLowerCase())) { cur = null; continue; }
            seen.add(ch.toLowerCase());
            let cls = '', minSec = minSecDefault;
            for (const b of bits.slice(1)) {
                if (/^\d{1,5}$/.test(b)) minSec = Number(b);
                else if (b) cls = b.replace(/[、]+/g, '+').slice(0, CLS_MAX);
            }
            cur = { ch, key: 'tg_' + ch.toLowerCase(), cls, minSec };
            out.push(cur);
        }
    }
    return out;
}

function config(env) {
    const e = env || process.env;
    const relay = String(e.ADULT_TG_RELAY || '').trim().replace(/\/+$/, '');
    const secret = String(e.ADULT_TG_SECRET || '');
    const minSec = /^\d{1,5}$/.test(String(e.ADULT_TG_MIN_SEC || '').trim()) ? Number(e.ADULT_TG_MIN_SEC) : 180;
    const channels = parseChannels(e.ADULT_TG_CHANNELS, minSec);
    const problems = [];
    if (!/^https?:\/\/[^/\s?#]+$/i.test(relay)) problems.push('ADULT_TG_RELAY 不是 http(s)://域名[:端口] 的形式');
    if (secret.length < 16) problems.push('ADULT_TG_SECRET 没设或少于 16 位');
    if (!channels.length) problems.push('ADULT_TG_CHANNELS 里没有有效的频道用户名');
    return { on: problems.length === 0, relay, secret, minSec, channels, problems };
}

// ---------- 配文整理 ----------
const HASHTAG_RE = /[#＃]([\p{L}\p{N}_]{1,30})/gu;
const LINK_RE = /(?:https?:\/\/|www\.)\S+|(?:t|telegram)\.me\/\S*|@[A-Za-z][A-Za-z0-9_]{3,}/giu;
const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}\u{20E3}]/gu;
// 引流话术:从这里往后整段丢(会员频道的帖子常是"简介……想看完整版点击加入会员……")
const PROMO_CUT_RE = /想看完整|完整版(?:请|点|在|见|看)|点(?:击|我)(?:加入|进入|订阅|下方|链接|观看)|加入(?:会员|频道|群)|解锁(?:全部|完整|更多)|更多(?:精彩|资源|视频)(?:请|点|在|加)|订阅(?:频道|本频道)|关注(?:频道|本频道)|投稿(?:请|联系|找)|商务合作|广告合作|防失联|备用频道|频道导航|福利群|VIP群|联系(?:客服|管理)/iu;
const PROMO_LINE_RE = /^(?:频道|群组|主频道|备用|投稿|商务|客服|导航|官方|联系|关注|订阅|会员|VIP|福利)(?:[\s:：]|$)/iu;

// 片名候选(heads,只用来取片名,不影响收不收 / 过滤看的正文):
//   · 括号里的 #标签 是正文(【#欧美女主调教私奴虐阳】→【欧美女主调教私奴虐阳】;去掉了就只剩"【 】");
//   · "字段:值" 行(编号:#OS… / 博主:#… / TAG:… / 简评:…)不当片名;标题 / 片名 / 影片名称 字段取它的值;
//   · 编号 / 番号 字段的值接在片名后面(同一系列的帖子开头一样,只有编号不同,不带上就按片名并成一部);
//   · 只有分隔线(───)/ 一两个字的行不当片名
const BR_TAG_RE = /([【\[(（「『〔])\s*[#＃]([\p{L}\p{N}_]{1,30})/gu;
const FIELD_RE = /^\s*[【\[]?\s*([^\s:：#＃【】\[\]]{1,6})\s*[】\]]?\s*[:：]\s*(.*)$/u;
const TITLE_FIELD = /^(?:标题|標題|片名|名称|名稱|影片名称|影片名稱|视频名称|視頻名稱|title)$/i;
const CODE_FIELD = /^(?:编号|編號|番号|番號|id|code|no)$/i;
// 只认这些字段名(别的"xx:"开头的行多半就是正文,如"伪娘:莹 国产人妖……")
const SKIP_FIELD = /^(?:女主|男主|主演|演员|演員|女优|女優|出品|厂商|廠商|片商|标签|標籤|tag|tags|博主|作者|up主|简评|簡評|简介|簡介|时长|時長|分类|分類|类型|類型|画质|畫質|大小|格式|日期|发布|發布|更新|出处|出處|来源|來源|整理来源|观感|觀感|国别|國別|感官)$/i;
// 一行里写了好几个字段("标题:xxx 简介:yyy 标签:")→ 片名只取到下一个字段名前
const INLINE_FIELD_CUT = /\s+(?:简介|簡介|标签|標籤|观感|觀感|简评|簡評|整理来源|来源|來源|出处|出處|tag|tags)\s*[:：]/i;
const letterN = (s) => (String(s).match(/[\p{L}\p{N}]/gu) || []).length;
const trimLine = (l) => l.replace(/[\s　]+/g, ' ').replace(/^[\s\-—_|·•.,，。:：!！?？~～*>─━═]+|[\s\-—_|·•,，:：*>─━═]+$/g, '').trim();

function cleanCaption(text) {
    const t = String(text || '').normalize('NFKC');
    const tags = [];
    for (const m of t.matchAll(HASHTAG_RE)) if (tags.indexOf(m[1]) < 0 && tags.length < 20) tags.push(m[1]);
    const lines = [], heads = [];
    let code = '';
    for (const raw of t.split(/\r?\n/)) {
        let l = raw.replace(LINK_RE, ' ').replace(HASHTAG_RE, ' ').replace(EMOJI_RE, ' ');
        let hl = raw.replace(LINK_RE, ' ').replace(BR_TAG_RE, '$1$2').replace(EMOJI_RE, ' ');
        const cut = l.search(PROMO_CUT_RE);
        const stop = cut >= 0;
        if (stop) l = l.slice(0, cut);
        l = trimLine(l);
        if (l && !PROMO_LINE_RE.test(l)) lines.push(l);
        // 片名候选
        const hcut = hl.search(PROMO_CUT_RE);
        if (hcut >= 0) hl = hl.slice(0, hcut);
        const fm = FIELD_RE.exec(hl);
        if (fm && CODE_FIELD.test(fm[1])) {
            const v = fm[2].replace(/[#＃]/g, ' ').trim().split(/\s+/)[0] || '';
            if (!code && /^[A-Za-z0-9][A-Za-z0-9-]{2,23}$/.test(v)) code = v;
        } else if (fm && TITLE_FIELD.test(fm[1])) {
            let v = fm[2];
            const ic = v.search(INLINE_FIELD_CUT);
            if (ic > 0) v = v.slice(0, ic);
            v = trimLine(v.replace(HASHTAG_RE, ' '));
            if (letterN(v) >= 2) heads.push(v);
        } else if (!fm || !SKIP_FIELD.test(fm[1])) {
            const v = trimLine(hl.replace(HASHTAG_RE, ' '));
            if (letterN(v) >= 2 && !PROMO_LINE_RE.test(v)) heads.push(v);
        }
        if (stop) break;   // 引流话术后面的一般全是频道链接 / 群号
    }
    const body = lines.join('\n');
    const cjk = (body.match(/[㐀-鿿぀-ヿ가-힯]/g) || []).length;
    const words = (body.match(/[A-Za-z]{2,}/g) || []).length;
    return { lines, heads, code, body, tags, cjk, words, meaningful: cjk >= MIN_TEXT.cjk || words >= MIN_TEXT.words };
}

// 带字的标签(纯数字 #2023 不算)
const tagWords = (c) => c.tags.filter((t) => /\p{L}/u.test(t));

// ---------- 视频文件名提取片名(排除相机/录屏/日期/哈希等机器文件名) ----------
const FILE_EXT_RE = /\.(?:mp4|m4v|mov|mkv|avi|webm|ts|flv|wmv|mpg|mpeg)$/i;
const MACHINE_NAME_RE = /^(?:IMG|VID|MOV|MVI|DSC|DSCN|DJI|GOPR|GP\d+|PXL|WA\d+|RPReplay(?:_Final)?|Screen[_\s-]*Recording|wx_camera|mmexport|video|document|media|clip|movie|output|export|render|temp|tmp|untitled|noname|new|test|sample|download|file|trim)(?:[_\s.-]+[\dA-Fa-f_().\s-]*|\d*)$/i;
const HASH_OR_CDN_RE = /^(?:v0[0-9a-f]{3}[0-9a-z]{16,}|[0-9a-f]{16,64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[\d_\s().+-]+)$/i;
const TG_FILE_BRAND_RE = /(?:TG|Telegram|电报|電報)\s*(?:频道|頻道|群组?|官方|搜|搜索)?(?=\s|$)/giu;
const DATE_NOISE_RE = /(?:\d{2,4}\s*年)?\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号號]?|\b20\d{2}[-./]\d{1,2}[-./]\d{1,2}\b|\b(?:19|20)\d{6}\b|星期[一二三四五六日天]|[\[(（]\s*\d{1,4}\s*[\])）]/gu;
const GENERIC_CJK_RE = /^(?:视频|視頻|高清|超清|完整版|无水印|無水印|免费|免費|新建|未命名|无标题|無標題|副本|拷贝|拷貝)+$/u;
const BAD_CODE_PREFIX_RE = /^(?:VID|IMG|MOV|MVI|DSC|DJI|PXL|MP4|AVC|H264|H265|X264|X265|HEVC|AAC|FPS|HDR|SDR|REC|OUT|TMP)$/i;
const FANHAO_ONLY_RE = /^(?:FC2[\s-]*(?:PPV[\s-]*)?\d{5,8}|HEYZO[\s-]*\d{4}|([A-Za-z]{2,6})-\d{2,5}(?:-[A-Za-z])?)$/i;

function cleanFileName(rawName) {
    let s = String(rawName || '').normalize('NFKC').trim();
    if (!s) return null;
    s = s.replace(/^.*[/\\]/, '').replace(FILE_EXT_RE, '').trim();
    if (!s || MACHINE_NAME_RE.test(s) || HASH_OR_CDN_RE.test(s)) return null;
    // 下划线转空格(保留 #标签 内部紧邻的词,如 "_#中文_TG频道@TBBAD" → " #中文 TG频道@TBBAD")
    const spaced = s.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!spaced || MACHINE_NAME_RE.test(spaced) || HASH_OR_CDN_RE.test(spaced)) return null;
    const cleaned = spaced.replace(LINK_RE, ' ').replace(TG_FILE_BRAND_RE, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned || MACHINE_NAME_RE.test(cleaned) || HASH_OR_CDN_RE.test(cleaned)) return null;
    // 纯番号文件名(如 SSIS-600.mp4 / FC2-PPV-4567890.mp4)
    const fm = FANHAO_ONLY_RE.exec(cleaned);
    if (fm && !(fm[1] && BAD_CODE_PREFIX_RE.test(fm[1]))) {
        const c = cleanCaption(cleaned);
        return Object.assign({}, c, { meaningful: true, heads: c.heads.length ? c.heads : [cleaned], lines: c.lines.length ? c.lines : [cleaned], body: c.body || cleaned });
    }
    const c = cleanCaption(cleaned);
    const stripped = c.body.replace(DATE_NOISE_RE, ' ').replace(/[^\p{L}]+/gu, ' ').trim();
    if (!stripped && !tagWords(c).length) return null;
    const cjkChars = (stripped.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).join('');
    if (cjkChars.length >= 2 && !GENERIC_CJK_RE.test(cjkChars)) {
        return c.meaningful ? c : Object.assign({}, c, { meaningful: true });
    }
    // 纯英文文件名:至少 3 个纯字母词(排除 x9f2a b71c2 这类乱码混合串)
    const alphaTokens = c.body.replace(DATE_NOISE_RE, ' ').trim().split(/\s+/).filter(Boolean);
    const pureWords = alphaTokens.filter((w) => /^[A-Za-z]{2,}$/.test(w));
    if (pureWords.length >= 3 && pureWords.length >= alphaTokens.length * 0.6) {
        return c.meaningful ? c : Object.assign({}, c, { meaningful: true });
    }
    if (tagWords(c).length > 0) return c;
    return null;
}
// 片名:有正文用正文第一行;只有标签 = 标签(+ 剩下的几个字,如 "109V");
//   只有标签,或者在相册里(一组几十个视频共用一条配文)→ 后面带消息号,不然几十个不同的视频片名一样、按片名并成一部
function titleOf(c, id, album) {
    let name;
    if (c.meaningful) {
        const hs = Array.isArray(c.heads) && c.heads.length ? c.heads : c.lines;
        name = String(hs[0] || '').replace(/^(?:标题|標題|片名|名称|名稱|视频名称|視頻名稱|title)\s*[:：]\s*/i, '');
        if (name.length < 6 && hs[1]) name = name + ' ' + hs[1];
        if (c.code && name.toUpperCase().indexOf(c.code.toUpperCase()) < 0) name = name.slice(0, 50).trim() + ' ' + c.code;
    } else {
        const rest = c.body.replace(/\s+/g, ' ').trim().slice(0, 20);
        name = tagWords(c).slice(0, 6).join(' ') + (rest ? ' · ' + rest : '');
    }
    name = name.slice(0, 70).trim();
    return (!c.meaningful || album) && id ? name + ' #' + id : name;
}
const hms = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(x).padStart(2, '0'); };
const PLAYABLE_MIME = /^video\/(?:mp4|quicktime)$/i;

// 中转 /api/list 的一条视频消息 → maccms 形状的条目(或不收的原因)。
//   counted = 有真实文字(配文或有效文件名,要算进频道的"未成年"比例,哪怕因为太短 / 格式不对本来就不收);
//   无文字也无有效文件名的纯无字视频:以「无标题 #<id>」收录并归入频道分类,但 counted=false(不稀释未成年比例分母)
//   opts.album:明确指出是不是多视频相册(tg-sync 按同组视频数判;缺省退回 !!msg.gid)
function toVod(cfg, chan, msg, className, opts) {
    if (!msg || !(msg.id > 0)) return { ok: false, counted: false, reason: 'tg:invalid' };
    const c0 = cleanCaption(msg.text);
    const fn = (!c0.meaningful && msg.name) ? cleanFileName(msg.name) : null;
    let c = c0;
    if (fn) {
        if (fn.meaningful) {
            const mergedTags = c0.tags.slice();
            for (const tg of fn.tags) if (mergedTags.indexOf(tg) < 0 && mergedTags.length < 20) mergedTags.push(tg);
            c = Object.assign({}, fn, { tags: mergedTags });
        } else if (!tagWords(c0).length && tagWords(fn).length) {
            c = fn;
        }
    }
    const hasText = c.meaningful || tagWords(c).length > 0;
    const id = String(msg.id);
    const year = msg.date ? new Date(msg.date * 1000).getUTCFullYear() : '';
    const album = opts && typeof opts.album === 'boolean' ? opts.album : !!msg.gid;
    const w = Math.round(Number(msg.w)), h = Math.round(Number(msg.h));
    const tgRes = Number.isFinite(w) && Number.isFinite(h) && w >= 16 && h >= 16 && w <= 16384 && h <= 16384 ? w + 'x' + h : '';
    const tgGid = album && msg.gid ? String(msg.gid).trim().slice(0, 32) : '';
    let reason = '';
    if (!PLAYABLE_MIME.test(String(msg.mime || '')) && !/\.(mp4|m4v|mov)$/i.test(String(msg.name || ''))) reason = 'tg:mime';
    else if (!(msg.dur >= chan.minSec)) reason = 'tg:short';
    if (!hasText && reason) return { ok: false, counted: false, reason };
    const vod = {
        vod_id: id, vod_name: hasText ? titleOf(c, id, album) : ('无标题 #' + id), vod_sub: '', vod_content: hasText ? c.body.slice(0, 1500) : '',
        vod_tag: hasText ? c.tags.join(',') : '', vod_class: hasText ? c.tags.join(',') : '',
        type_id: 1, type_name: className,
        // 就算 Telegram 没带缩略图(msg.thumb=false)也给 /t/ 地址:中转会自动用本地预览片 / 同组配图 / ffmpeg 抽帧补真实封面
        vod_pic: thumbUrl(cfg, chan.ch, id),
        vod_duration: hms(msg.dur), vod_time: msg.date || '', vod_year: year ? String(year) : '', vod_remarks: '',
        vod_play_from: 'tg', vod_play_url: '正片$tg://' + chan.ch + '/' + id,
        // 文件字节数 / 分辨率 / 多视频相册组号:去重与跨频道合并用(见 lib/site-catalog/tg-same.js)
        tg_fsize: Number(msg.size) > 0 && Number(msg.size) < 1e13 ? Math.floor(Number(msg.size)) : 0,
        tg_res: tgRes,
        tg_gid: tgGid,
    };
    if (!hasText) vod.tg_untitled = 1;
    return {
        ok: !reason, counted: hasText, reason: reason || undefined,
        vod,
        clean: c,
    };
}

// ---------- 地址 ----------
// &v=2:中转升级为"跳过纯黑/纯白自带缩略图、改取真实画面"后的缓存破除标记(中转验签只看 e 和 s,忽略额外查询参数)
function thumbUrl(cfg, ch, id) {
    return cfg.relay + '/t/' + ch + '/' + id + '.jpg?e=' + THUMB_EXP + '&s=' + sign(cfg.secret, 't', ch, id, THUMB_EXP) + '&v=2';
}
function playUrl(cfg, ch, id, nowSec) {
    const exp = Math.ceil(((nowSec || Math.floor(Date.now() / 1000)) + PLAY_TTL) / 3600) * 3600;
    return cfg.relay + '/v/' + ch + '/' + id + '?e=' + exp + '&s=' + sign(cfg.secret, 'v', ch, id, exp);
}
// 卡片预览片(中转用 ffmpeg 从视频里挑几段拼的 360p 静音小 MP4,见 tg-relay/lib/preview.js);有效期和播放地址一样
function previewUrl(cfg, ch, id, nowSec) {
    const exp = Math.ceil(((nowSec || Math.floor(Date.now() / 1000)) + PLAY_TTL) / 3600) * 3600;
    return cfg.relay + '/p/' + ch + '/' + id + '?e=' + exp + '&s=' + sign(cfg.secret, 'p', ch, id, exp);
}
// 线路的选集串里第一集 → 它的预览片地址(没有 tg:// 就 '')
function previewOf(cfg, playUrlStr, nowSec) {
    if (!cfg || !cfg.on || typeof playUrlStr !== 'string') return '';
    const m = /tg:\/\/([A-Za-z][A-Za-z0-9_]{3,31})\/([1-9]\d{0,11})/.exec(playUrlStr);
    return m ? previewUrl(cfg, m[1], m[2], nowSec) : '';
}
const TG_EP_RE = /tg:\/\/([A-Za-z][A-Za-z0-9_]{3,31})\/([1-9]\d{0,11})/g;
// 线路的 vod_play_url 里 tg://频道/id → 签名的中转地址(给到浏览器那一刻才签)
function signPlayUrls(cfg, playUrlStr, nowSec) {
    if (!cfg || !cfg.on || typeof playUrlStr !== 'string') return playUrlStr;
    return playUrlStr.replace(TG_EP_RE, (_, ch, id) => playUrl(cfg, ch, id, nowSec));
}

// 调中转的管理接口(/api/list、/api/msg;带密钥)
async function relayGet(cfg, path, opts) {
    const o = opts || {};
    const fetchFn = o.fetch || globalThis.fetch;
    const ac = new AbortController();
    const tm = setTimeout(() => ac.abort(), o.timeout || 30000);
    try {
        const r = await fetchFn(cfg.relay + path, { headers: { authorization: 'Bearer ' + cfg.secret, accept: 'application/json' }, signal: ac.signal });
        let j = null;
        try { j = await r.json(); } catch (_) { j = null; }
        if (!r.ok || !j || j.ok !== true) { const e = new Error('中转 ' + r.status + ' ' + ((j && j.error) || '')); e.status = r.status; throw e; }
        return j;
    } finally { clearTimeout(tm); }
}

// 频道名(站名):去掉表情和"|国产|91…"这类后缀
function siteName(title, ch) {
    const t = String(title || '').replace(EMOJI_RE, '').split(/[|｜]/)[0].replace(/\s+/g, ' ').trim().slice(0, 16);
    return 'TG·' + (t || ch);
}

function createTg(env) {
    let cfg = config(env);
    const titles = new Map();   // key -> 频道名(同步时更新)
    const killed = new Map();   // key -> 停用原因
    return {
        config: () => cfg,
        reload(e) { cfg = config(e || env); return cfg; },
        isTgSite: (s) => !!(s && (s.family === 'tg' || /^tg_/.test(String(s.key || '')))),
        // 目录 / 闸门用的站点表(停用的频道不出现 = 线路不出、目录重扫删光)
        sites() {
            if (!cfg.on) return [];
            return cfg.channels.filter((c) => !killed.has(c.key)).map((c) => ({
                key: c.key, name: siteName(titles.get(c.key), c.ch), api: cfg.relay + '/api/list?ch=' + c.ch,
                // strictFloor:false —— 严格站的拦截规则全照旧,只是不再强制审查级 filter(用户 2026-11-24:TG 作品也进首页 / 相关 / 刷一刷 / 猜你喜欢)
                family: 'tg', strict: true, strictFloor: false, codeTrust: false, crawl: false, search: false, backfill: false, crawlMode: 'batch',
            }));
        },
        setTitle(key, t) { if (t) titles.set(key, String(t)); },
        setKilled(key, why) { if (why) killed.set(key, String(why)); else killed.delete(key); },
        killedOf: (key) => killed.get(key) || '',
        signPlayUrls: (s, nowSec) => signPlayUrls(cfg, s, nowSec),
        previewOf: (s, nowSec) => previewOf(cfg, s, nowSec),
    };
}

module.exports = { createTg, config, parseChannels, cleanCaption, cleanFileName, toVod, titleOf, TG_RULES, sign, thumbUrl, playUrl, previewUrl, previewOf, signPlayUrls, siteName, hms, relayGet, MINOR_KILL, MIN_TEXT, PLAY_TTL, THUMB_EXP, CH_RE };
