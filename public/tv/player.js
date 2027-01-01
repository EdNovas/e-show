/* E视界 电视版 · 播放器(画面 + 按键;地址怎么来、去广告、出错换线在 TV.play,见 play.js)
 * 遥控器:
 *   OK 暂停 / 继续 · ←→ 快退 / 快进:连按或按住会累加,越久越快(10 秒 → 30 秒 → 60 秒),屏幕上先显示目标时间,松手 0.6 秒后才真跳
 *   ↓ 控制栏【上一集】【下一集】【选集】【线路】【倍速】【片头】,焦点在哪个就在下面显示它的内容;
 *     在【选集】【线路】上按 OK、或在它们的内容里再按 ↓ = 铺满屏幕全部展开(ui.js epPanel / linePanel) · 菜单键 直接展开选集
 *   ↑ 看片名 / 进度 / 时间 · 频道键 / 上下一曲键 = 上 / 下一集
 *   返回:先取消快进预览 / 收起控制栏,再按退出播放(回到详情页)
 * params: { work, line(线路下标), ep(集下标), at(从第几秒开始) }
 */
(function () {
    'use strict';
    var TV = window.TV;
    var SPEEDS = [0.75, 1, 1.25, 1.5, 2];
    // 开放访问没登录:同一集真播满 30 秒记一次「没登录播放」(站长后台「开放 / SEO」看搜索引擎带来的人看没看);打开页面期间每集只发一次
    var guestPinged = {};
    // <dg-daily-core>
    // ⏳ 开放访问没登录:每天免费看 N 分钟(/api/config 的 anon_daily_min)。网页和电视版逐字同一段(ES5),scripts/anon-daily-test.mjs 直接测。
    //   · 只算画面真正往前走的时间:一拍最多算「流逝时间 × 倍速 + 0.2 秒」,暂停 / 缓冲 / 拖进度条跳过去的不算
    //   · 按本机、按浏览器时区的自然日;几个标签页同时开着各自只把「自己新看的秒数」加到本机记录上(不互相覆盖)
    //   · 时间到时在看的那一集(用户 2026-12-21 定的):剩不到 30 分钟 → 可以看完,那一段不算时长(grace);还剩更多 → 当场停下来(stop)。
    //     位置记在 at 里,登录后 / 邀请加了时长 / 刷新后从那里接着放。之后开播别的集 / 别的剧要登录
    var DgDaily = (function () {
        var KEY = 'donggua_anon_daily', TAIL = 1800;
        function str(s) { return typeof s === 'string' ? s.slice(0, 400) : ''; }
        function pad(n) { return (n < 10 ? '0' : '') + n; }
        function day(now) { var d = new Date(now); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
        // 本机记录 → { d, used(秒), grace(可以看完的那一集的键), w5, w1(提醒过没有), stop(停在半路的那一集的键), at(grace / stop 那一集放到哪,同网页 _posNow 的 { t, c, s }) };不是今天的从 0 开始
        function read(raw, now) {
            var o = null, d = day(now);
            try { o = JSON.parse(raw); } catch (e) { o = null; }
            if (!o || typeof o !== 'object' || o.d !== d) return { d: d, used: 0, grace: '', w5: 0, w1: 0, stop: '', at: null };
            var u = +o.used, p = o.at;
            return { d: d, used: u > 0 && u < 864000 ? u : 0, grace: str(o.grace), w5: o.w5 ? 1 : 0, w1: o.w1 ? 1 : 0, stop: str(o.stop),
                at: p && +p.t > 0 && +p.c >= 0 ? { t: +p.t, c: +p.c, s: str(p.s) } : null };
        }
        // 这一拍算几秒:adv = 画面往前走了几秒,dtMs = 离上一拍过了多久(后台标签页定时器可能很久才跑一次,最多按 70 秒算),rate = 倍速
        function step(adv, dtMs, rate) {
            if (!(adv > 0) || !(dtMs > 0)) return 0;
            var cap = Math.min(dtMs, 70000) / 1000 * Math.max(1, +rate || 1) + 0.2;
            return Math.min(adv, cap);
        }
        // 把 sec 秒加到记录上(到上限为止)。remain = 在看的这一集还剩多少秒(不知道 = NaN,当成可以看完)。返回:
        //   'w5'(剩 5 分钟)、'w1'(剩 1 分钟)、'over'(用完了,这一集剩不到 30 分钟 → 记成 grace)、'stop'(用完了,这一集还剩更多)、
        //   'back'(可以看完的那一集又从前面放起来了,往回拖多给 5 分钟)。后两个每次都返回,页面连着 3 秒都是才动手
        function add(st, sec, limitSec, epKey, remain) {
            var ev = [], k = String(epKey || ''), mine = !!st.grace && st.grace === k, r = isFinite(remain) ? +remain : 0;
            if (!(limitSec > 0) || !(sec > 0) || (mine && r <= TAIL + 300)) return ev;
            if (st.used < limitSec) {
                st.used = Math.min(limitSec, st.used + sec);
                if (!st.w5 && limitSec > 600 && st.used >= limitSec - 300 && st.used < limitSec - 60) { st.w5 = 1; ev.push('w5'); }
                if (!st.w1 && limitSec > 120 && st.used >= limitSec - 60 && st.used < limitSec) { st.w1 = 1; st.w5 = 1; ev.push('w1'); }
                if (st.used < limitSec) return ev;
                st.w5 = 1; st.w1 = 1;
            }
            if (mine) ev.push('back');
            else if (r > TAIL) ev.push('stop');
            else { st.grace = k; ev.push('over'); }
            return ev;
        }
        // 照这样放下去,时间到的时候在看的这一集会不会被停下来(剩 5 分钟 / 1 分钟时先说一声)
        function willStop(st, limitSec, epKey, remain) {
            return !(st.grace && st.grace === String(epKey || '')) && isFinite(remain) && remain - left(st, limitSec) > TAIL;
        }
        // 这一集停在半路 / 看到哪了(没有 = null)
        function spot(st, epKey) { var k = String(epKey || ''); return k && (st.stop === k || st.grace === k) ? st.at : null; }
        // 新开播的这一集能不能放:没限 / 还有时间 / 正是时间到时可以看完的那一集(重开、换线路、刷新都算同一集)
        function canStart(st, limitSec, epKey) {
            if (!(limitSec > 0) || st.used < limitSec) return true;
            return !!st.grace && st.grace === String(epKey || '');
        }
        function left(st, limitSec) { return Math.max(0, limitSec - st.used); }
        // 「哪一集」:剧名 + 集号(第05集 / EP5 / 05 都认成第 5 集,日期式按日期,上 / 下 / 加更这类后缀分开;规则同网页 _epMatchKey),
        //   换线路后集名写法不同也对得上;只有一集的(电影)按剧算。网页和电视版同一个本机记录,键要一样
        function epKey(title, epName, single) {
            var t = String(title || '').replace(/^\s+|\s+$/g, '').toLowerCase();
            if (single) return t + '|*';
            var s = String(epName || '').replace(/^\s+|\s+$/g, ''), core = '', m;
            m = s.match(/(?:^|\D)((?:19|20)\d{2})[-.\/]?(\d{2})[-.\/]?(\d{2})(?=\D|$)/);
            if (m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31) core = m[1] + m[2] + m[3];
            if (!core) {
                m = s.match(/第\s*0*(\d+)\s*[集话話期]/) || s.match(/(?:^|[^a-z0-9])ep\.?\s*0*(\d+)/i) || s.match(/^0*(\d+)$/);
                if (m) core = 'N' + parseInt(m[1], 10);
            }
            if (!core) return t + '|T' + s.toLowerCase().replace(/\s+/g, '');
            var suf = '', rest = s.replace(/(?:19|20)?\d{2,8}/g, ''), re = /(上|中|下|加更|纯享|先导|特辑|彩蛋|花絮|预告|回顾|集结篇|plus)/g;
            while ((m = re.exec(rest))) suf += m[1];
            return t + '|' + core + '|' + suf.toLowerCase();
        }
        // 存盘:重读本机记录(别的标签页可能也加过),只把自己这段时间新看的 pending 秒加上去;提醒标记取并集,grace / stop / at 三样一起以自己的为准
        function commit(raw, now, pending, mine) {
            var st = read(raw, now);
            if (mine && mine.d === st.d) {
                st.used += Math.max(0, +pending || 0);
                if (mine.w5) st.w5 = 1;
                if (mine.w1) st.w1 = 1;
                if (mine.grace || mine.stop) { st.grace = mine.grace; st.stop = mine.stop; st.at = mine.at; }
            }
            return st;
        }
        function fmtLeft(sec) {
            var m = Math.ceil(Math.max(0, sec) / 60);
            return m >= 60 ? (Math.floor(m / 60) + ' 小时' + (m % 60 ? ' ' + (m % 60) + ' 分钟' : '')) : (m + ' 分钟');
        }
        function limitText(limitSec) { return fmtLeft(limitSec); }
        // 倒计时「42:13」(分钟可以过 60:「89:59」)
        function clock(sec) { var s = Math.ceil(Math.max(0, sec)); return Math.floor(s / 60) + ':' + pad(s % 60); }
        return { KEY: KEY, day: day, read: read, step: step, add: add, willStop: willStop, spot: spot, canStart: canStart, left: left, epKey: epKey, commit: commit, fmtLeft: fmtLeft, limitText: limitText, clock: clock };
    })();
    // </dg-daily-core>

    TV.screen('player', function (params) {
        var work = params.work;
        var lineIdx = params.line || 0, epIdx = params.ep || 0;
        var el = TV.el(
            '<div class="ply">' +
            '<video class="ply-v" preload="auto" playsinline webkit-playsinline x5-playsinline></video>' +
            '<div class="ply-wait"><span class="spin"></span><span class="ply-wait-t">正在连接</span></div>' +
            '<div class="ply-top"><div class="ply-ttl"></div><div class="ply-daily"></div><div class="ply-clock"></div></div>' +
            '<div class="ply-bot">' +
            '  <div class="ply-seek"><span class="ply-cur">0:00</span><div class="ply-bar"><i class="ply-buf"></i><i class="ply-pos"></i><b class="ply-dot"></b></div><span class="ply-dur">--:--</span></div>' +
            '  <div class="ply-hint">OK 暂停 · ←→ 快退快进(按住更快)· ' + (TV.noBackKey ? '↓ 选集 / 线路 / 退出播放' : '↓ 选集 / 线路 / 倍速 · 返回 退出') + '</div>' +
            '</div>' +
            '<div class="ply-jump"></div>' +
            '<div class="ply-big"></div>' +
            '<div class="ply-msg"></div>' +
            '</div>');
        var v = TV.$('.ply-v', el), waitEl = TV.$('.ply-wait', el), waitT = TV.$('.ply-wait-t', el);
        var msgEl = TV.$('.ply-msg', el), bigEl = TV.$('.ply-big', el), jumpEl = TV.$('.ply-jump', el);
        var curEl = TV.$('.ply-cur', el), durEl = TV.$('.ply-dur', el), posEl = TV.$('.ply-pos', el), bufEl = TV.$('.ply-buf', el), dotEl = TV.$('.ply-dot', el);
        var ttlEl = TV.$('.ply-ttl', el), clockEl = TV.$('.ply-clock', el);
        var session = null, panel = null, nextCard = null;
        var osdT = 0, seekTarget = -1, seekT = 0, seekSeqAt = 0, seekLastAt = 0, saveT = 0, clockT = 0, msgT = 0, nextT = 0;
        var destroyed = false, rate = 1, started = false, quitting = false, lineSeq = 0, halted = false;
        var skipDeadOnce = !!params.autoLine;   // 只管第一次开播;之后换集 / 换线 / 重试都按用户眼前这条来

        function line() { return work.lines[lineIdx]; }
        function isGuest() { return !!(TV.api && TV.api.isGuest && TV.api.isGuest()); }
        // 开放访问没登录:放到登录后能去掉插播的线路时提示一次(每条线路一次);看完一集提示一次登录能多设备接着看
        var adHinted = {}, endHinted = false;
        function guestAdHint() {
            try {
                var l = line();
                if (!l || adHinted['$' + l.key] || !(TV.api.adNeedsLogin && TV.api.adNeedsLogin(l))) return;
                adHinted['$' + l.key] = 1;
                msg('这条线路有插播广告 · VPN 用户自动跳过,在「我的」里登录', 6000);
            } catch (e) { }
        }
        function guestEndHint() {
            if (endHinted || !isGuest()) return;
            endHinted = true;
            msg((epIdx + 1 >= eps().length ? '全部播完了 · ' : '') + '登录后记住看到第几分钟，手机电视接着看', 6000);
        }
        // 只认自然往前走的进度(暂停、拖动、卡住、往回都不算);换集 / 换线路重新计
        var pingKey = '', pingCt = 0, pingAcc = 0;
        function guestPing() {
            try {
                if (!isGuest()) return;
                var e = eps()[epIdx], epName = e ? e.name : '', key = '$' + work.title + '|' + epName;
                var c = v.currentTime || 0;
                if (key !== pingKey) { pingKey = key; pingCt = c; pingAcc = 0; return; }
                var d = c - pingCt;
                pingCt = c;
                if (v.paused || !(d > 0) || d > 3) return;
                // 访客记录(站长后台「访客」):每一小段真播的秒数都记到这一集上,不受下面「30 秒只发一次」的限制
                if (window.dgVisit) { try { window.dgVisit.tick(work.title, epName, d, 0); } catch (x1) { } }
                if (guestPinged.hasOwnProperty(key)) return;
                pingAcc += d;
                if (pingAcc < 30) return;
                guestPinged[key] = 1;
                TV.http('/api/stats/anon-play', { method: 'POST', body: {}, noAuth: true, timeout: 10000 }).then(null, function () { });
            } catch (x) { }
        }
        // 开放访问没登录:倍速是登录福利 —— 控制栏【倍速】只问一下要不要登录(TV.openLogin,登录完回到这里接着放),倍速一直是 1
        function askRateLogin() {
            if (panel) panel.close();
            TV.confirm('登录后可以倍速播放', '登录完回到这里接着放', '去登录', function () {
                if (!TV.openLogin) return;
                TV.openLogin(function () {
                    if (destroyed) return;
                    msg('登录好了 · 按 ↓ 到【倍速】调速', 4000);
                    try { var p = v.play(); if (p && p.catch) p.catch(function () { }); } catch (e) { }
                });
            });
            if (window.dgVisit) { try { window.dgVisit.prompt('speed'); } catch (e) { } }   // 访客记录:因为倍速问过登录
        }
        // ---------- 开放访问没登录:每天免费看 N 分钟(DgDaily,和网页同一套、同一个本机记录;服务器 /api/config 的 anon_daily_min) ----------
        //   只算画面真正往前走的时间;信息栏(↑ / 暂停时出来的顶栏)里一直显示还剩多少,剩 5 分钟 / 1 分钟 / 用完各提示一次;
        //   时间到时在看的那一集剩不到 30 分钟 → 看完为止(不算时长);还剩更多 / 之后换集、开别的剧 → 暂停、盖「今天的免费时间用完了」卡片,登录后从那里接着放
        var dailyEl = TV.$('.ply-daily', el);
        var dLim = 0, dSt = null, dPend = 0, dAt = 0, dCt = -1, dSrc = '', dSaved = 0, dTimer = 0, dDone = '', dFar = 0;
        var dBlocked = false, dWant = null, dCardL = null, dGoing = false;
        function dLimit() {
            var c = TV.api && TV.api.cfg, m = c ? +c.anon_daily_min || 0 : 0;
            return (m > 0 && isGuest()) ? Math.round(m) * 60 : 0;
        }
        function dKey(i) { var list = eps(), e = list[i]; return DgDaily.epKey(work.title, e ? e.name : '', list.length <= 1); }
        // 存本机:重读(网页版 / 别的页面可能也在看),只把这段时间新看的秒数加上去
        function dSave() {
            if (!dSt) return;
            dSaved = TV.now();
            try {
                var st = DgDaily.commit(localStorage.getItem(DgDaily.KEY), TV.now(), dPend, dSt);
                localStorage.setItem(DgDaily.KEY, JSON.stringify(st));
                dPend = 0; dSt = st;
            } catch (e) { }   // 存不了:只在这次打开里接着算
        }
        // 改记录里的几项,马上存(清掉的也要写进去:dSave 只往上加)
        function dPut(o) {
            dSave();
            for (var k in o) dSt[k] = o[k];
            try { localStorage.setItem(DgDaily.KEY, JSON.stringify(dSt)); } catch (e) { }
        }
        // 现在放到哪(同网页 _posNow:t 原时间,c 去掉前面已知的插播,s 哪条线路)
        function dPos() {
            var t = (session && session.time && session.time()) || v.currentTime || 0;
            return { t: t, c: Math.max(0, t - adsNow()), s: (line() || {}).key || '' };
        }
        // 这一集是停在半路 / 可以看完的 → 从哪接着放(正片秒数;不是 = 0)
        function dSpot(i) { var p = dLim && dSt ? DgDaily.spot(dSt, dKey(i)) : null; return p ? Math.floor(p.c) : 0; }
        function dShow() {
            if (!dailyEl) return;
            if (!dLim || !dSt) { if (dailyEl.className !== 'ply-daily') dailyEl.className = 'ply-daily'; return; }
            var left = DgDaily.left(dSt, dLim);
            var txt = left > 0 ? '免费还剩 ' + DgDaily.clock(left) : '今天的免费时间用完了';
            if (dailyEl.textContent !== txt) dailyEl.textContent = txt;
            var cls = 'ply-daily on' + (left <= 300 ? ' warn' : '');
            if (dailyEl.className !== cls) dailyEl.className = cls;
        }
        // soon = 照这样放下去,时间到的时候这一集会被停下来
        function dTip(k, soon) {
            var t = k === 'w5' || k === 'w1' ? '今天的免费时间还剩 ' + k.charAt(1) + ' 分钟' + (soon ? '，到时会暂停' : '') + ' · 在「我的」里登录不限时'
                : k === 'over' ? '今天的免费时间用完了 · 剩下的可以看完' : k === 'back' ? '免费时间用完了，回到刚才的地方接着看' : '';
            if (!t) return;
            msg(t, 8000);
            showOsd(8000);
        }
        function dStop() { clearInterval(dTimer); dTimer = 0; dLim = 0; dBlocked = false; dShow(); }
        // 拦下:记住要开的那一集(登录后从它开始),暂停,出卡片。mid = 看到一半停下来的(登录后就地接着放)
        function dBlock(i, at, mid) {
            dWant = mid ? null : { i: i, at: at };
            if (dBlocked) return;
            dBlocked = true;
            dSave();
            try { v.pause(); } catch (e) { }
            waitEl.style.display = 'none';
            setTimeout(dCard, 0);   // 播放页刚打开时等它显示出来再盖(不然焦点被页面抢走)
        }
        // 开播这一集之前问:今天用完了、又不是时间到时可以看完的那一集 → 拦下(返回 true)
        function dGate(i, at) {
            if (!dLim || !dSt) return false;
            if (!isGuest()) { dStop(); return false; }
            if (DgDaily.canStart(dSt, dLim, dKey(i))) return false;
            dBlock(i, at || dSpot(i));
            return true;
        }
        // 一集放完:今天已经用完 → 这一集到头了(不能再从头放),下一集要登录。返回 true = 用完了(不出「即将播放下一集」)
        function dEnded() {
            if (!dLim || !dSt || !isGuest()) return false;
            var k = dKey(epIdx);
            if (dSt.grace === k) dPut({ grace: '', at: null });
            else dSave();
            if (DgDaily.left(dSt, dLim) > 0) return false;
            dDone = k;
            dBlock(epIdx + 1 < eps().length ? epIdx + 1 : epIdx, 0);
            return true;
        }
        // 卡片:去登录 / 退出播放;返回键 = 退出播放。登录页上按返回回来 → 下一拍(dTick)再盖上
        function dCard() {
            if (destroyed || !dBlocked || dCardL || dGoing) return;
            var c = TV.current && TV.current();
            if (c && c.name !== 'player') return;
            if (panel) panel.close();
            closeNext();
            var card = TV.el('<div class="mnu"><div class="mnu-box cfm"><div class="mnu-t">今天的免费时间用完了</div>' +
                '<div class="cfm-x">没登录每天免费看 ' + TV.esc(DgDaily.limitText(dLim)) + ' · 登录后不限时，从' + (dWant ? '这一集' : '这里') + '接着看</div>' +
                '<div class="cfm-b"><div class="btn pri f" data-first data-v="1">去登录</div><div class="btn f" data-v="0">退出播放</div></div></div></div>');
            var L = dCardL = TV.layer(card, { onClose: function () {
                if (dCardL === L) dCardL = null;
                if (destroyed || !dBlocked || dGoing) return;
                TV.whenSettled(function () { if (!destroyed && dBlocked && !dGoing) TV.back(); });
            } });
            TV.on(card, 'tvok', function (e) {
                if (destroyed || e.target.getAttribute('data-v') !== '1') { L.close(); return; }
                dGoing = true;
                L.close();
                TV.whenSettled(function () { dGoing = false; if (!destroyed) dLogin(); });
            });
            if (window.dgVisit) { try { window.dgVisit.prompt('daily'); } catch (e) { } }   // 访客记录:因为每天免费时间用完问过登录
        }
        function dLogin() {
            if (!TV.openLogin) return;
            TV.openLogin(function () {
                if (destroyed || isGuest()) return;
                var w = dWant;
                dWant = null;
                dStop();
                msg('登录好了 · 不限时', 3000);
                if (w) gotoEp(w.i, w.at);
                else { try { var p = v.play(); if (p && p.catch) p.catch(function () { }); } catch (e) { } }
            });
        }
        // 每秒一次:画面往前走了多少算多少(一拍最多「流逝时间 × 倍速」,DgDaily.step);每 5 秒存一次本机
        function dTick() {
            if (destroyed || !dLim || !dSt) return;
            if (!isGuest()) { dStop(); return; }   // 别处登录了
            var now = TV.now(), dt = now - dAt;
            dAt = now;
            if (dSt.d !== DgDaily.day(now)) {   // 过了零点:新的一天从 0 算
                dSave();
                if (dSt.d !== DgDaily.day(now)) { dSt = DgDaily.read('', now); dPend = 0; }
                dDone = '';
            }
            var src = String(v.currentSrc || v.src || '');
            if (src !== dSrc) { dSrc = src; dCt = -1; }   // 换集 / 换线路:这一拍只记起点
            var ct = +v.currentTime || 0, adv = dCt >= 0 ? ct - dCt : 0;
            dCt = ct;
            dShow();
            var playing = !v.paused && !v.ended && v.readyState >= 2;
            if (dBlocked) { if (playing) { try { v.pause(); } catch (e) { } } dCard(); return; }
            if (!playing) return;
            var k = dKey(epIdx);
            if (dDone && dDone === k && !DgDaily.canStart(dSt, dLim, k)) { dBlock(epIdx, 0); return; }   // 看完了的那一集又放起来
            var sec = DgDaily.step(adv, dt, v.playbackRate);
            if (!(sec > 0)) return;
            var remain = v.duration - ct, u0 = dSt.used, soon = DgDaily.willStop(dSt, dLim, k, remain), act = '';
            var ev = DgDaily.add(dSt, sec, dLim, k, remain);
            dPend += dSt.used - u0;
            for (var i = 0; i < ev.length; i++) { if (ev[i] === 'stop' || ev[i] === 'back') act = ev[i]; else dTip(ev[i], soon); }
            if (!act && dSt.grace === k) { dSt.stop = ''; dSt.at = dPos(); }   // 可以看完的那一段:记着放到哪,重开从这里接着
            dShow();
            if (ev.length || now - dSaved > 5000) dSave();
            // stop / back 连着 3 秒都是才动手:换线路刚接上时会先从 0 秒放一下
            dFar = act ? dFar + sec : 0;
            if (dFar < 3) return;
            dFar = 0;
            var to = act === 'back' ? dSpot(epIdx) : 0;
            if (!to) { dPut({ grace: '', stop: k, at: dPos() }); dBlock(epIdx, 0, true); return; }
            if (session) session.seek(to); else v.currentTime = to;
            dTip('back');
        }
        function dInit() {
            dLim = dLimit();
            if (!dLim) { dShow(); return; }
            dSt = DgDaily.read(TV.store.raw(DgDaily.KEY), TV.now());
            if (dSt.used > dLim) {   // 以前记得比现在的上限多(时长改短了):按用完算
                dSt.used = dLim;
                try { localStorage.setItem(DgDaily.KEY, JSON.stringify(dSt)); } catch (e) { }
            }
            dAt = TV.now(); dSaved = dAt;
            dTimer = setInterval(dTick, 1000);
            dShow();
        }
        // 别的路子改了倍速(盒子自带的播放菜单之类):没登录一律拉回 1
        TV.on(v, 'ratechange', function () {
            if (!isGuest() || v.playbackRate === 1) return;
            try { v.playbackRate = 1; } catch (e) { }
            rate = 1;
        });
        function eps() { var l = line(); return (l && l.eps) || []; }
        function title() { var e = eps()[epIdx]; return work.title + (eps().length > 1 && e ? '  ' + e.name : ''); }
        function showOsd(ms) {
            el.classList.add('osd');
            clearTimeout(osdT);
            if (!panel && (!v.paused || ms)) osdT = setTimeout(function () { if (!panel && !v.paused && seekTarget < 0) el.classList.remove('osd'); }, ms || 4000);
        }
        function hideOsd() { clearTimeout(osdT); el.classList.remove('osd'); }
        function msg(t, ms) { msgEl.textContent = t; msgEl.classList.add('show'); clearTimeout(msgT); msgT = setTimeout(function () { msgEl.classList.remove('show'); }, ms || 2600); }
        function big(icon) { bigEl.textContent = icon; bigEl.classList.add('show'); setTimeout(function () { bigEl.classList.remove('show'); }, 600); }
        // 进度条上显示清单时间(hls.js 连着播会把时间轴拉长,看到电影后段多十几到三十秒;见 play.js clockWatch)。拖动 / 快进快退的 seekTarget 仍是播放时间,只换算显示
        function lt(t) { try { return session && session.listTime ? session.listTime(t) : t; } catch (e) { return t; } }
        function tick() {
            var d = v.duration, c = seekTarget >= 0 ? seekTarget : v.currentTime;
            var ok = isFinite(d) && d > 0;
            if (ok && session && session.listDur) { try { d = session.listDur(d); } catch (e) { } }
            c = lt(c);
            durEl.textContent = ok ? TV.fmtTime(d) : '--:--';
            curEl.textContent = TV.fmtTime(c);
            var p = ok ? Math.max(0, Math.min(1, c / d)) : 0;
            posEl.style.width = (p * 100) + '%';
            dotEl.style.left = (p * 100) + '%';
            try { if (ok && v.buffered.length) bufEl.style.width = Math.min(100, lt(v.buffered.end(v.buffered.length - 1)) / d * 100) + '%'; } catch (e) { }
        }
        function clock() { var d = new Date(); clockEl.textContent = TV.pad2(d.getHours()) + ':' + TV.pad2(d.getMinutes()); }

        // ---------- 开播 ----------
        // ads = at 前面已知的插播秒数(这条线路自己加的;会话换到别的线路时要扣掉,见 play.js adsNow)
        function start(at, ads) {
            if (session) { session.destroy(); session = null; }
            if (epIdx !== barEp) { barEp = epIdx; bufEl.style.width = '0%'; tick(); }   // 换了集:进度条、时间还是上一集的,先归零(只换线路不动)
            started = false; halted = false;
            closeNext();
            ttlEl.textContent = title();
            waitEl.style.display = ''; waitT.textContent = '正在连接';
            var skipDead = skipDeadOnce; skipDeadOnce = false;
            session = TV.play.open(v, {
                work: work, line: line(), lineIdx: lineIdx, ep: epIdx, at: at || 0, ads: ads || 0, skipDead: skipDead, speeds: SPEEDS,
                onStatus: function (t) { if (!destroyed) waitT.textContent = t; },
                onTip: function (t) { if (!destroyed) msg(t, 8000); },   // 卡着又没处换线:说一句(网速跟不上倍速 / 网速慢)
                onSwitchLine: function (idx, why, newEp) {
                    if (destroyed) return;
                    lineIdx = idx;
                    if (newEp >= 0) epIdx = newEp;          // 同一集在别的线路上下标可能不一样
                    ttlEl.textContent = title();
                    msg(why || ('换到线路「' + line().name + '」'), 4000);
                },
                onStarted: function () { if (destroyed) return; started = true; waitEl.style.display = 'none'; guestAdHint(); },
                onFail: function (why) { if (destroyed) return; halted = true; waitEl.style.display = 'none'; failBox(why); },
                onSkip: function (info) { if (!destroyed && info && info.text) msg(info.text, info.done ? 2600 : 4000); }
            });
            try { TV.api.markWatching(work, lineIdx, epIdx); } catch (e) { }
        }
        function failBox(why) {
            var items = [];
            TV.each(work.lines, function (l, i) { if (i !== lineIdx) items.push({ label: '换线路:' + l.name, sub: [l.tag, l.res, hdLocked(l) ? '会员' : ''].filter(Boolean).join(' · '), line: i }); });
            if (items.length > 6) { items.length = 6; items.unshift({ label: '展开全部 ' + work.lines.length + ' 条线路', all: true }); }
            items.unshift({ label: '重试这条线路', retry: true });
            items.push({ label: '退出播放', quit: true });
            TV.menu('播放失败' + (why ? ':' + why : ''), items, function (it) {
                if (it.quit) TV.back();
                else if (it.all) openLines(function () { if (!destroyed && halted) failBox(why); });
                else if (it.retry) start((session && session.time && session.time()) || v.currentTime || params.at || 0, adsNow());
                else switchLine(it.line);
            }, { wide: true });
        }
        var barEp = -1;   // 进度条上是第几集的
        function adsNow() { return (session && session.ads && session.ads()) || 0; }
        // 开放访问没登录:2K / 4K 线路是登录福利(TV.api.hdLocked)
        function hdLocked(l) { return !!(TV.api && TV.api.hdLocked && TV.api.hdLocked(l)); }
        function switchLine(i) {
            // 2K / 4K 线路:问要不要登录,留在现在的线路;登录好了再换过去
            if (hdLocked(work.lines[i])) { if (TV.hdAsk) TV.hdAsk(function () { if (!destroyed) switchLine(i); }, work.lines[i]); return; }
            manualLine = true;   // 这一部手动选过线路:换集时不再自动换到更快的(gotoEp)
            if (TV.api.setPrefLine) TV.api.setPrefLine(work.lines[i]);
            var oldName = eps()[epIdx] ? eps()[epIdx].name : '';
            // 位置用会话记的(还没播起来 / 失败菜单里换线路时 currentTime 已经是 0,src 被清掉了)
            //   扣掉前面的插播:那是原来那条线路自己加的,不扣的话新线路会多跳这么长
            var at = Math.max(0, ((session && session.time && session.time()) || v.currentTime || 0) - adsNow());
            var L = work.lines[i], my = ++lineSeq;
            save(false);
            waitEl.style.display = ''; waitT.textContent = '正在切换线路';
            // 新线路的集数读完才真换:读的这段时间(最多 20 秒)旧线路照常播,进度也照旧记在旧线路上
            TV.api.loadEps(L).then(function (list) {
                if (destroyed || my !== lineSeq) return;
                if (list && list.length) L.eps = list;
                var leps = L.eps || [];
                if (!leps.length || (oldName && leps.length > 1 && TV.api.hasEp(L, oldName) === false)) {
                    // 读不到集数 / 这条线路没有这一集:留在原来的线路,别悄悄换成别的集
                    if (started) waitEl.style.display = 'none';
                    if (halted) { failBox(leps.length ? '「' + L.name + '」没有' + oldName : '这条线路读不到集数'); return; }
                    msg(leps.length ? '「' + L.name + '」没有' + oldName + ',换一条试试' : '「' + L.name + '」读不到集数,换一条试试', 4000);
                    return;
                }
                lineIdx = i;
                var j = TV.api.matchEp(L, oldName, epIdx);
                epIdx = j >= 0 ? j : 0;
                start(at);
            });
        }

        TV.on(v, 'playing', function () {
            started = true; waitEl.style.display = 'none'; showOsd(2500);
            // 换集 / 换线路是新的播放会话,换地址时内核把倍速重置回 1:补回用户选的(控制栏上还写着它)
            if (rate !== 1 && v.playbackRate !== rate && !isGuest()) { try { v.playbackRate = rate; } catch (e) { } }
        });
        TV.on(v, 'waiting', function () { if (started) { waitEl.style.display = ''; waitT.textContent = '缓冲中'; } });
        TV.on(v, 'pause', function () { if (!destroyed) showOsd(); });
        TV.on(v, 'timeupdate', function () { if (seekTarget < 0) tick(); if (!v.paused && v.readyState >= 3) waitEl.style.display = 'none'; guestPing(); });
        TV.on(v, 'durationchange', tick);
        TV.on(v, 'ended', function () { save(true); if (dEnded()) return; askNext(); guestEndHint(); });   // 今天的免费时间用完了:不出「即将播放」,盖登录卡片

        // ---------- 快进快退:按"这一串按了多久"加速(有的遥控器按住不连发,只能靠连按),松手 0.6 秒后才 seek ----------
        function seekBy(dir) {
            var d = v.duration;
            if (!(d > 0) || !isFinite(d)) return;
            var now = TV.now();
            if (seekTarget < 0 || now - seekLastAt > 900) { seekTarget = seekTarget < 0 ? v.currentTime : seekTarget; seekSeqAt = now; }
            seekLastAt = now;
            var held = now - seekSeqAt;
            var step = held < 1500 ? 10 : held < 4000 ? 30 : held < 8000 ? 60 : (d > 5400 ? 180 : 90);
            seekTarget = Math.max(0, Math.min(d - 3, seekTarget + dir * step));
            var delta = seekTarget - v.currentTime;
            var dl = d; if (session && session.listDur) { try { dl = session.listDur(d); } catch (e) { } }   // 目标 / 总长按清单时间显示(同 tick)
            jumpEl.innerHTML = '<b>' + (delta >= 0 ? '+' : '−') + TV.fmtTime(Math.abs(delta)) + '</b>  ' + TV.fmtTime(lt(seekTarget)) + ' / ' + TV.fmtTime(dl);
            jumpEl.classList.add('show');
            el.classList.add('seeking');
            showOsd(6000);
            tick();
            clearTimeout(seekT);
            seekT = setTimeout(commitSeek, 650);
        }
        function cancelSeek() { clearTimeout(seekT); seekTarget = -1; el.classList.remove('seeking'); jumpEl.classList.remove('show'); tick(); }
        function commitSeek() {
            if (seekTarget < 0) return;
            var t = seekTarget;
            cancelSeek();
            if (session) session.seek(t); else v.currentTime = t;
            showOsd(2500);
        }
        function togglePlay() {
            if (seekTarget >= 0) { commitSeek(); return; }
            if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () { }); big('▶'); showOsd(2000); }
            else { v.pause(); big('❚❚'); showOsd(); }
        }

        // ---------- 换集 ----------
        var manualLine = false;
        function gotoEp(i, at) {
            if (i < 0 || i >= eps().length) return false;
            if (dGate(i, at)) return true;   // 没登录、今天的免费时间用完了:不换集,出登录卡片
            save(false);
            // 开着自动选最快、这一部没手动选过线路:现在这条勉强跟得上、另一条有这一集且测过够快 → 下一集在它上面放(TV.api.fasterLine)
            var nm = eps()[i].name, fl = (!manualLine && TV.api.fasterLine) ? TV.api.fasterLine(work, lineIdx, nm) : -1;
            if (fl >= 0 && work.lines[fl].eps && work.lines[fl].eps.length) {
                var j = TV.api.matchEp(work.lines[fl], nm, i);
                if (j >= 0) {
                    msg('换到更快的线路「' + work.lines[fl].name + '」', 4000);
                    lineIdx = fl; epIdx = j;
                    startEpAt(at, nm);   // 上次的位置按原来那条线路的集名存的
                    return true;
                }
            }
            epIdx = i;
            startEpAt(at, nm);
            return true;
        }
        // 开播现在这条线路的这一集(nm 集名):at 没给 → 上次看到的位置(单集与否按这条线路算,同 saveProgress,别让 api 去猜)
        function startEpAt(at, nm) {
            if (at != null) { start(at); return; }
            var r = TV.api.resumeOn(work, nm, eps().length === 1, line());
            start(r.at, r.ads);
        }
        function nextEp() {
            if (epIdx + 1 < eps().length) { msg('下一集:' + eps()[epIdx + 1].name); gotoEp(epIdx + 1, 0); return true; }
            msg('已经是最后一集了');
            return false;
        }
        function prevEp() {
            if (epIdx > 0) { msg('上一集:' + eps()[epIdx - 1].name); gotoEp(epIdx - 1, 0); return true; }
            msg('已经是第一集了');
            return false;
        }
        // 一集放完:5 秒倒计时卡片,OK 立刻播、返回取消
        function askNext() {
            if (epIdx + 1 >= eps().length) { msg('全部播完了', 5000); showOsd(8000); return; }
            var n = 5, nm = eps()[epIdx + 1].name;
            var card = TV.el('<div class="mnu"><div class="mnu-box cfm"><div class="mnu-t">即将播放 ' + TV.esc(nm) + '</div><div class="cfm-x nx-n">5 秒后自动播放</div>' +
                '<div class="cfm-b"><div class="btn pri f" data-first data-v="1">立即播放</div><div class="btn f" data-v="0">取消</div></div></div></div>');
            nextCard = TV.layer(card, { onClose: function () { clearInterval(nextT); nextCard = null; } });
            nextT = setInterval(function () {
                n--;
                var x = TV.$('.nx-n', card); if (x) x.textContent = n + ' 秒后自动播放';
                if (n <= 0) { clearInterval(nextT); if (nextCard) { nextCard.close(); setTimeout(nextEp, 0); } }
            }, 1000);
            TV.on(card, 'tvok', function (e) { var go = e.target.getAttribute('data-v') === '1'; if (nextCard) nextCard.close(); if (go) setTimeout(nextEp, 0); });
        }
        function closeNext() { clearInterval(nextT); if (nextCard) nextCard.close(); }

        // 线路块里的内容:名字 · 分级 · 分辨率 · 视频速度 · 会员
        function lineChip(l) {
            return TV.esc(l.name) +
                (l.tag ? '<span class="tg ' + (l.tagCls || '') + '">' + TV.esc(l.tag) + '</span>' : '') + (l.res ? '<small>' + TV.esc(l.res) + '</small>' : '') +
                (TV.api.speedText && TV.api.speedText(l) ? '<small class="' + (TV.api.speedClass ? TV.api.speedClass(l) : '') + '">' + TV.esc(TV.api.speedText(l)) + '</small>' : (l.segNa ? '<small class="spd-na">视频测不通</small>' : '')) +
                (hdLocked(l) ? '<span class="tg vip">会员</span>' : '');
        }
        var lineSpeedUpd = null;
        // 放起来以后在后台给其余线路测视频速度(TV.api.segBackground,让着播放;规则见 play.js segBgGate,和网页版同一条)。
        //   在播的那条不测;session 每次开播都换,这里随时问当前的
        var segBg = (TV.api.segBackground && work.lines.length > 1) ? TV.api.segBackground(work.lines, {
            gate: function (warmOnly) { return !!session && !!session.bgGate && session.bgGate(warmOnly); },
            keep: function () { return !!session && !!session.bgKeep && session.bgKeep(); },
            busy: function () { return (session && session.bgBusy) ? session.bgBusy() : 0; },
            skip: function (l) { return l === line(); },
            onLine: function (l) { if (lineSpeedUpd) lineSpeedUpd(work.lines.indexOf(l)); }
        }) : null;

        // ---------- 全部展开(铺满屏幕) ----------
        function openEps() {
            var list = eps(), l0 = line();
            if (list.length < 2) return false;
            TV.ui.epPanel({
                eps: list, cur: epIdx, title: work.title,
                onPick: function (i) {
                    if (destroyed) return;
                    var j = line() === l0 ? i : TV.api.matchEp(line(), list[i].name, -1);   // 展开着的时候自动换了线路:按集名认
                    if (j < 0) { msg('「' + line().name + '」没有' + list[i].name); return; }
                    if (j !== epIdx) gotoEp(j);
                },
                onClose: function () { if (!destroyed) showOsd(2500); }
            });
            return true;
        }
        function openLines(onCancel) {
            TV.ui.linePanel({
                lines: work.lines, cur: lineIdx,
                onPick: function (i) { if (destroyed) return; if (i !== lineIdx) switchLine(i); else if (onCancel) onCancel(); },
                onClose: function (picked) { if (destroyed) return; showOsd(2500); if (!picked && onCancel) TV.whenSettled(onCancel); }
            });
        }

        // ---------- 控制栏(底部):上面一排按钮,下面是焦点所在按钮的内容 ----------
        function openPanel(focusWhat) {
            if (panel) return;
            var hasEps = eps().length > 1;
            var acts = [];
            if (hasEps) { acts.push(['prev', '⏮ 上一集']); acts.push(['next', '下一集 ⏭']); acts.push(['eps', '选集']); }
            if (work.lines.length > 1) acts.push(['lines', '线路']);
            acts.push(['speed', '倍速' + (rate !== 1 ? ' ' + rate + 'x' : '')]);
            acts.push(['skip', '片头片尾']);
            if (TV.noBackKey) acts.push(['quit', '退出播放']);   // 旧版 App 返回键用不了(见 core.js TV.noBackKey)
            var h ='<div class="pnl"><div class="pnl-tabs" data-fg="ptabs">';
            TV.each(acts, function (a) { h += '<div class="pnl-tab f" data-t="' + a[0] + '">' + a[1] + '</div>'; });
            h += '<span class="pnl-tip"></span></div><div class="pnl-body sx" data-fg="pbody"></div></div>';
            var p = TV.el(h), body = TV.$('.pnl-body', p), tip = TV.$('.pnl-tip', p), shown = '';
            function expand(t) { panel.close(); if (t === 'lines') openLines(); else openEps(); }
            function fill(t) {
                if (t === 'prev' || t === 'next') t = hasEps ? 'eps' : 'speed';
                if (t === shown) return;
                shown = t;
                var b = '';
                if (t === 'eps') TV.each(eps(), function (e, i) { b += '<div class="chip f' + (i === epIdx ? ' on' : '') + '" data-ep="' + i + '">' + TV.esc(e.name) + '</div>'; });
                else if (t === 'lines') TV.each(work.lines, function (l, i) {
                    b += '<div class="chip f' + (i === lineIdx ? ' on' : '') + '" data-line="' + i + '">' + lineChip(l) + '</div>';
                });
                else if (t === 'speed' && isGuest()) b += '<div class="chip f" data-ratelogin="1">倍速播放:登录后可用</div>';   // 开放访问没登录:倍速是登录福利(OK = 问要不要登录)
                else if (t === 'speed') TV.each(SPEEDS, function (s) { b += '<div class="chip f' + (s === rate ? ' on' : '') + '" data-rate="' + s + '">' + (s === 1 ? '正常' : s + 'x') + '</div>'; });
                else if (t === 'skip') {
                    var on = TV.store.get('tv_skip_intro', true) !== false;
                    if (isGuest()) b += '<div class="chip f" data-skiplogin="1">自动跳过片头:登录后开启</div>';
                    else b += '<div class="chip f' + (on ? ' on' : '') + '" data-skip="1">自动跳过片头:' + (on ? '开' : '关') + '</div>';
                    b += '<div class="chip f" data-skipnow="1">快进 90 秒</div>';
                }
                else if (t === 'quit') b += '<div class="chip">按 OK 退出播放</div>';
                body.innerHTML = b;
                tip.textContent = t === 'eps' ? '再按 ↓ 展开全部 ' + eps().length + ' 集' : t === 'lines' ? '再按 ↓ 展开全部 ' + work.lines.length + ' 条线路' : '';
                body.scrollLeft = 0;
                var on0 = TV.$('.chip.on', body);
                if (on0) TV.reveal(on0);
            }
            // 后台视频测速测出一条:线路这一页开着就只改那一块的内容(块本身不换,遥控器焦点不丢)
            lineSpeedUpd = function (i) {
                if (shown !== 'lines' || i < 0) return;
                var c = TV.$('[data-line="' + i + '"]', body);
                if (!c) return;
                c.innerHTML = lineChip(work.lines[i]);
                if (c.classList.contains('fo') && TV.reveal) TV.reveal(c);   // 焦点块变宽了:还在可见范围里
            };
            el.classList.add('osd', 'pnl-on');
            clearTimeout(osdT);
            panel = TV.layer(p, { onClose: function () { panel = null; lineSpeedUpd = null; el.classList.remove('pnl-on'); showOsd(2500); } });
            panel.el.classList.add('pnl-l');
            var first = TV.$('[data-t="' + (focusWhat === 'eps' && hasEps ? 'eps' : hasEps ? 'next' : 'speed') + '"]', p) || TV.$('.pnl-tab', p);
            fill(first.getAttribute('data-t'));
            if (focusWhat === 'eps' && hasEps) { var c = TV.$('.chip.on', body) || TV.$('.chip', body); TV.focus(c || first); }
            else TV.focus(first);
            TV.on(p, 'tvfocus', function (e) { var t = e.target.getAttribute('data-t'); if (t) fill(t); });
            // 选集 / 线路那一条里再按 ↓(下面没有东西了)= 全部展开
            TV.on(p, 'tvedge', function (e) { if (e.detail && e.detail.dir === 'down' && body.contains(e.target) && (shown === 'eps' || shown === 'lines')) expand(shown); });
            TV.on(p, 'tvok', function (e) {
                var x = e.target, t = x.getAttribute('data-t');
                if (t === 'prev') { panel.close(); prevEp(); return; }
                if (t === 'next') { panel.close(); nextEp(); return; }
                if (t === 'quit') { quitting = true; panel.close(); TV.back(); return; }   // 关控制栏 + 退出播放:两次后退排队(TV.back);quitting 让 onBack 别只收起控制栏
                if (t === 'eps' || t === 'lines') { expand(t); return; }
                if (t === 'speed' && isGuest()) { askRateLogin(); return; }
                if (t) { var f = TV.$('.chip.on', body) || TV.$('.chip', body); if (f) TV.focus(f); return; }
                if (x.hasAttribute('data-ep')) { var ei = +x.getAttribute('data-ep'); panel.close(); if (ei !== epIdx) gotoEp(ei); return; }
                if (x.hasAttribute('data-line')) { var li = +x.getAttribute('data-line'); panel.close(); if (li !== lineIdx) switchLine(li); return; }
                if (x.hasAttribute('data-ratelogin') || (x.hasAttribute('data-rate') && isGuest())) { askRateLogin(); return; }
                if (x.hasAttribute('data-rate')) { rate = +x.getAttribute('data-rate'); try { v.defaultPlaybackRate = rate; } catch (e) { } v.playbackRate = rate; shown = ''; fill('speed'); TV.focus(TV.$('.chip.on', body)); msg('倍速 ' + (rate === 1 ? '正常' : rate + 'x')); return; }
                if (x.hasAttribute('data-skiplogin')) { msg('登录后自动跳过片头片尾 · 在「我的」里登录', 4000); return; }
                if (x.hasAttribute('data-skip')) { TV.store.set('tv_skip_intro', !(TV.store.get('tv_skip_intro', true) !== false)); shown = ''; fill('skip'); TV.focus(TV.$('.chip', body)); return; }
                if (x.hasAttribute('data-skipnow')) { panel.close(); var to = Math.min((v.duration || 1e9) - 3, v.currentTime + 90); if (session) session.seek(to); else v.currentTime = to; return; }
            });
        }

        // ---------- 历史 ----------
        function save(ended) {
            var d = v.duration;
            if (!d || !isFinite(d) || !started) return;
            var t = v.currentTime, ads = adsNow();
            // 按清单时间存(hls.js 连着播会把时间轴拉长,网页同一口径;见 play.js clockWatch)
            if (session && session.listTime) { try { t = session.listTime(t); d = session.listDur(d); } catch (e) { } }
            try { TV.api.saveProgress(work, lineIdx, epIdx, ended ? d : t, d, ads); } catch (e) { TV.log('save', e); }
        }

        dInit();
        if (dGate(epIdx, params.at || 0)) ttlEl.textContent = title();   // 今天的免费时间用完了:不开播,盖登录卡片
        else start(params.at || dSpot(epIdx), params.ads);
        clock();
        clockT = setInterval(clock, 15000);
        saveT = setInterval(function () { if (!v.paused) save(false); }, 15000);
        // 切到后台 / 关屏也存一下
        function onVis() { if (document.hidden) { save(false); try { TV.api.flushHistory(); } catch (e) { } } }
        TV.on(document, 'visibilitychange', onVis);

        return {
            el: el,
            onBack: function () {
                if (quitting) return false;
                if (seekTarget >= 0) { cancelSeek(); return true; }
                if (el.classList.contains('osd') && !v.paused) { hideOsd(); return true; }
                return false;
            },
            onKey: function (k) {
                var n = k.name;
                if (n === 'ok' || n === 'playpause') { togglePlay(); return true; }
                if (n === 'play') { if (v.paused) togglePlay(); return true; }
                if (n === 'pause') { if (!v.paused) togglePlay(); return true; }
                if (n === 'left' || n === 'rew') { seekBy(-1); return true; }
                if (n === 'right' || n === 'ff') {
                    // 正处在片头 / 片尾提示的区间:第一下 ▶▶ = 跳过片头 / 下一集(提示里就是这么说的)
                    if (seekTarget < 0 && session && session.skipIntroNow) {
                        var r = session.skipIntroNow();
                        if (r === 'outro') { if (!nextEp()) seekBy(1); return true; }
                        if (r) { msg(r === 'bump' ? '已跳过开头的贴片' : '已跳过片头'); return true; }
                    }
                    seekBy(1);
                    return true;
                }
                if (n === 'down') { if (seekTarget >= 0) commitSeek(); openPanel(); return true; }
                if (n === 'menu') { if (!openEps()) openPanel(); return true; }
                if (n === 'up') { showOsd(5000); return true; }
                if (n === 'next' || n === 'chdown') { nextEp(); return true; }
                if (n === 'prev' || n === 'chup') { prevEp(); return true; }
                return false;
            },
            onHide: function () { save(false); try { v.pause(); } catch (e) { } },
            destroy: function () {
                destroyed = true;
                save(false);
                document.removeEventListener('visibilitychange', onVis, false);
                clearInterval(clockT); clearInterval(saveT); clearTimeout(osdT); clearTimeout(seekT); clearTimeout(msgT); clearInterval(nextT);
                clearInterval(dTimer); dSave();
                if (segBg) { segBg.stop(); segBg = null; }
                if (session) { session.destroy(); session = null; }
                try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { }
                try { TV.api.flushHistory(); } catch (e) { }
            }
        };
    });
})();
