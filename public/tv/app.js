/* E视界 电视版 · 启动
 * 读配置 → 看登录 → 首页(没登录先出登录页;服务器开了开放访问 OPEN_ACCESS 就直接进首页,登录在「我的」里,见 TV.openLogin);?play=片名 直接进详情;?tv=1 记住"以后都用电视版"。
 * 卡片点开的统一入口也在这里:TV.openItem / TV.openWork / TV.resume
 */
(function () {
    'use strict';
    var TV = window.TV;

    // 打开一部片一律直接开播(autoplay):搜索结果 / 首页各排 / 追剧 / 继续观看 / ?play= 都一样;返回键回到详情页挑集数、换线路
    // 搜索还在继续时 Work 会被原地更新,详情页拿一份快照(线路下标才不会变)
    TV.openWork = function (work) { TV.go('detail', { work: TV.api.snapshotWork ? TV.api.snapshotWork(work) : work, autoplay: true }); };
    TV.resume = function (card) {
        if (card && card.hist) TV.go('detail', { hist: card.hist, autoplay: true });
        else TV.openItem(card);
    };
    TV.openItem = function (it) {
        if (!it) return;
        if (it.kind === 'hist' && it.hist) { TV.resume(it); return; }
        if (it.kind === 'work' && it.work) { TV.openWork(it.work); return; }
        if (it.kind === 'fav' && it.fav) { TV.go('detail', { fav: it.fav, title: it.title, poster: it.poster, autoplay: true }); return; }
        TV.go('detail', { title: it.title, year: it.year, poster: it.poster, original: it.original, media: it.media, autoplay: true });
    };

    function param(k) {
        var m = new RegExp('[?&]' + k + '=([^&#]*)').exec(location.search);
        if (!m) return '';
        try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (e) { return m[1]; }
    }

    // 旧版 App(返回键用不了,见 core.js TV.noBackKey):下载页上已经是修好的版本(1.1.195 起)才提示去装 —— 没传上去之前不提
    function oldAppNote() {
        if (!TV.noBackKey) return;
        TV.http('/api/app/latest', { noAuth: true, timeout: 8000 }).then(function (d) {
            var m = d && d.enabled && /(\d+)\.(\d+)\.(\d+)/.exec(String(d.version || ''));
            if (!m || (+m[1]) * 1e6 + (+m[2]) * 1e3 + (+m[3]) < 1001195) return;
            TV.toast('这个版本的 App 遥控器返回键不起作用 · 新版在 ' + location.host + '/app(要先卸载旧版再装)', 9000);
        }, function () { });
    }

    function startHome() {
        TV.boot('home');
        TV.started = true;
        setTimeout(oldAppNote, 3000);
        var play = param('play');
        if (play) setTimeout(function () { TV.go('detail', { title: play, autoplay: true }); }, 50);
        // 后台:v2board 令牌重新登记(服务器重启后要)、拉账号里的观看记录、追剧
        setTimeout(function () {
            try { TV.api.revalidateOnce(); } catch (e) { }
            try { if (TV.api.pullHistory) TV.api.pullHistory(); } catch (e) { }
            try { if (TV.api.refreshFavorites) TV.api.refreshFavorites(); } catch (e) { }
        }, 1200);
    }
    function startLogin(info) {
        TV.boot('login', {
            qr: !!info.qrLogin,
            v2b: info.v2board !== false,
            onDone: function () {
                TV.reset('home');
                setTimeout(function () {
                    try { if (TV.api.pullHistory) TV.api.pullHistory(); } catch (e) { }
                    try { if (TV.api.refreshFavorites) TV.api.refreshFavorites(); } catch (e) { }
                }, 800);
            }
        });
        TV.started = true;
    }

    // 开放访问(不登录也能看):「我的」/ 追剧按钮里的「登录」走这里 —— 叠一层登录页,登好了退回原来那一层再 after()
    TV.openLogin = function (after) {
        var c = TV.current();
        if (c && c.name === 'login') return;
        var info = TV.authInfo || {};
        TV.go('login', {
            open: true, qr: !!info.qrLogin, v2b: info.v2board !== false,
            onDone: function () {
                TV.back();
                TV.whenSettled(function () { if (after) { try { after(); } catch (e) { TV.log('after login', e); } } });
                setTimeout(function () {
                    try { if (TV.api.pullHistory) TV.api.pullHistory(); } catch (e) { }
                    try { if (TV.api.refreshFavorites) TV.api.refreshFavorites(); } catch (e) { }
                }, 800);
            }
        });
    };
    // 开放访问没登录:选到 2K / 4K 线路(TV.api.hdLocked)→ 问要不要登录,不换线;登录好了 after()(详情页 / 播放器再换过去)
    //   line:选的那条线路 —— 是站点锁着的(TV.api.siteLocked,站长排在前面那几个资源站以外的)换一句话
    TV.hdAsk = function (after, line) {
        var site = !!(line && TV.api && TV.api.siteLocked && TV.api.siteLocked(line));
        TV.confirm(site ? '登录看全部线路(含 4K)' : '登录看 2K / 4K 高清线路', site ? '没登录只能看部分线路的 1080P 及以下' : '没登录也能看 1080P 及以下的线路', '去登录', function () { if (TV.openLogin) TV.openLogin(after); });
        if (window.dgVisit) { try { window.dgVisit.prompt('hd'); } catch (e) { } }   // 访客记录(站长后台「访客」):因为 2K / 4K 问过登录
    };
    // 开放访问下登录失效(复核不过 / 套餐到期 / 注册送的会员到期 = text):提示一声,接着以未登录身份看
    function loggedOutNote(expired, text) {
        TV.toast(text ? text : expired ? 'VPN 套餐到期了，续费后影视会员自动恢复' : '登录已失效,先以未登录身份接着看 · 可以在「我的」重新登录', 5000);
    }

    function start() {
        if (param('tv') === '1') TV.store.set('force_tv_mode', '1');
        var bootEl = document.getElementById('tv-boot');
        TV.api.init().then(null, function () { }).then(function () {
            return TV.api.authCheck();
        }).then(function (info) {
            if (bootEl && bootEl.parentNode) bootEl.parentNode.removeChild(bootEl);
            TV.authInfo = info || {};
            if (info && info.need) startLogin(info); else startHome();
            if (info && info.loggedOut) loggedOutNote(info.expired, info.trialEnded);
        }, function (e) {
            // 检查登录本身失败(很少见):有令牌就先进,没有就出登录页
            if (bootEl && bootEl.parentNode) bootEl.parentNode.removeChild(bootEl);
            if (TV.api.token() || (TV.api.openAccess && TV.api.openAccess())) startHome(); else startLogin({ qrLogin: true });
            TV.log('authCheck failed', e);
        });
    }
    TV.on(window, 'tv:logout', function (e) {
        // 开放访问:登录失效只是少了登录福利 —— 提示一声接着以未登录身份看,不打断正在放的片子、不跳登录页
        var d = (e && e.detail) || {};
        if (TV.api.openAccess && TV.api.openAccess()) { loggedOutNote(!!d.expired, d.trialEnded ? d.message : ''); return; }
        TV.toast('登录已失效,请重新登录', 3500);
        TV.api.authCheck().then(function (info) {
            TV.reset('login', { qr: !!(info && info.qrLogin), v2b: !(info && info.v2board === false), onDone: function () { TV.reset('home'); } });
        }, function () { TV.reset('login', { qr: true, onDone: function () { TV.reset('home'); } }); });
    });

    try { start(); } catch (e) { if (window.__tvBootErr) window.__tvBootErr(e && e.message); }
})();
