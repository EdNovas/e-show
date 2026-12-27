// 卡顿反馈提交前确认框测试：node scripts/feedback-stall-confirm-test.mjs
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log('  ✗ ' + msg); } };

// 提取 createApp 里的真实方法体
function extractMethod(name) {
    const re = new RegExp(`\\n {16}(async\\s+)?${name}\\s*\\(([^)]*)\\)\\s*\\{`);
    const m = re.exec(HTML);
    if (!m) throw new Error('找不到方法: ' + name);
    let i = m.index + m[0].length, depth = 1;
    let inStr = null, inLine = false, inBlock = false;
    for (; i < HTML.length && depth > 0; i++) {
        const c = HTML[i], n = HTML[i + 1];
        if (inLine) { if (c === '\n') inLine = false; continue; }
        if (inBlock) { if (c === '*' && n === '/') { inBlock = false; i++; } continue; }
        if (inStr) { if (c === '\\') { i++; continue; } if (c === inStr) inStr = null; continue; }
        if (c === '/' && n === '/') { inLine = true; i++; continue; }
        if (c === '/' && n === '*') { inBlock = true; i++; continue; }
        if (c === '\'' || c === '"' || c === '`') { inStr = c; continue; }
        if (c === '{') depth++;
        else if (c === '}') depth--;
    }
    return `${m[1] || ''}function ${name}(${m[2]}) {${HTML.slice(m.index + m[0].length, i - 1)}}`;
}

// 1. 模板 / 样式 / 快捷键接线检查
{
    const masks = HTML.match(/class="info-modal-overlay fb-confirm-mask"/g) || [];
    ok(masks.length === 1, 'fb-confirm-mask 模板只出现 1 次（没误插到其他弹窗）');
    ok(HTML.includes('v-if="fbCat === \'stall\'" class="fb-stall-tip"'), '选中卡顿时显示内联自查提示 .fb-stall-tip');
    ok(HTML.includes('@click="submitRequest()"'), '提交按钮显式传空参 submitRequest()，不把 DOM Event 当参数');
    ok(HTML.includes('role="alertdialog" aria-modal="true" aria-labelledby="fb-stall-confirm-title"'), '确认框带 alertdialog 无障碍属性');
    ok(HTML.includes('所有资源站都有问题') && HTML.includes('切换线路') && HTML.includes('自动选最快'), '确认框文案覆盖切换线路 / 自动选最快 / 所有资源站');
    ok(/fbStallConfirm:\s*false,/.test(HTML), 'data() 定义 fbStallConfirm: false');
    ok(/self\.showRequestModal && self\.fbStallConfirm/.test(HTML), '全局 Esc / 返回键优先关确认框');
}

// 2. 运行时行为测试
const METHOD_NAMES = [
    'openFeedback', 'fbSetKind', 'fbReady', '_fbAccountMail', '_fbAnonKey', '_fbAuth',
    'submitRequest', 'fbConfirmStallSubmit', 'fbGoSwitchLine', 'fbTryAutoFastest'
];
const methods = {};
for (const name of METHOD_NAMES) {
    methods[name] = vm.runInThisContext(`(${extractMethod(name)})`);
}

function makeVm(overrides = {}) {
    const calls = [];
    const alerts = [];
    const toasts = [];
    let scrolledTo = null;
    let promptedLogin = false;
    const store = new Map();

    globalThis.localStorage = {
        getItem: k => store.has(k) ? store.get(k) : null,
        setItem: (k, v) => store.set(k, String(v))
    };
    globalThis.alert = m => alerts.push(m);
    globalThis.fetch = async (url, opts) => {
        calls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
        return { json: async () => ({ ok: true, id: 99 }) };
    };
    globalThis.document = {
        querySelector: sel => sel === '[data-sec="lines"]'
            ? { scrollIntoView: opts => { scrolledTo = { sel, opts }; } }
            : null
    };

    const inst = Object.assign({
        requestsEnabled: true,
        feedbackOn: true,
        feedbackAnon: false,
        feedbackMail: true,
        syncToken: 'v2board_test_token',
        showRequestModal: true,
        showDetail: true,
        previewLocked: false,
        dgAnon: false,
        trial: { on: false },
        autoFastest: false,
        reqSubmitting: false,
        reqRefillFromId: null,
        reqKind: 'playback',
        fbCat: 'stall',
        fbStallConfirm: false,
        fbEmail: '',
        fbAccMail: 'a***@qq.com',
        fbOldMail: '',
        fbCtx: { title: '新聊斋', ep: '第05集', line: '爱奇艺' },
        reqForm: { name: '', aka: '', year: '', cast: '', note: '' },
        autoFastOn() { return !!this.autoFastest && !this.dgAnon && !(this.trial && this.trial.on); },
        toggleAutoFastest() {
            if (this.dgAnon) { promptedLogin = true; return; }
            this.autoFastest = !this.autoFastest;
        },
        _fbSnapshot() { return { title: '新聊斋' }; },
        loadMyRequests: async () => { },
        showMiniToast: m => toasts.push(m),
        promptLogin: () => { promptedLogin = true; },
        _pushAskQueue: () => { },
        $nextTick: fn => fn(),
    }, methods, overrides);

    return { inst, calls, alerts, toasts, getScrolled: () => scrolledTo, getPrompted: () => promptedLogin };
}

(async () => {
    // 2.1 卡顿首次点提交 → 弹确认框、不发请求
    {
        const { inst, calls } = makeVm();
        await inst.submitRequest();
        ok(inst.fbStallConfirm === true && calls.length === 0 && !inst.reqSubmitting, '卡顿首次提交弹出确认框且不发请求');
    }

    // 2.2 即使传入 Event 对象（非 strict true）也必须拦住弹确认框
    {
        const { inst, calls } = makeVm();
        await inst.submitRequest({ type: 'click', target: {} });
        ok(inst.fbStallConfirm === true && calls.length === 0, '传入伪造 MouseEvent 不会绕过确认框');
    }

    // 2.3 点击「确认所有资源站都不行，继续提交」→ 真正提交
    {
        const { inst, calls, toasts } = makeVm();
        await inst.submitRequest();
        ok(inst.fbStallConfirm === true, '先进入确认态');
        await inst.fbConfirmStallSubmit();
        ok(inst.fbStallConfirm === false && calls.length === 1 && calls[0].body.category === 'stall' && calls[0].body.kind === 'playback',
            '确认后发出 /api/requests 且 category=stall');
        ok(toasts.some(t => /收到了/.test(t)), '提交成功后弹出 toast');
    }

    // 2.4 非卡顿的播放问题（如 fail / danmaku）直接提交，不弹确认框
    {
        const { inst, calls } = makeVm({ fbCat: 'fail' });
        await inst.submitRequest();
        ok(inst.fbStallConfirm === false && calls.length === 1 && calls[0].body.category === 'fail',
            '播不了(fail)不弹卡顿确认框，直接提交');
    }

    // 2.5 求片 / 其他建议直接提交，不弹确认框
    {
        const { inst, calls } = makeVm({ reqKind: 'request', fbCat: 'stall', reqForm: { name: '沙丘', aka: '', year: '', cast: '', note: '' } });
        await inst.submitRequest();
        ok(inst.fbStallConfirm === false && calls.length === 1 && calls[0].body.kind === 'request',
            '求片直接提交，不受 fbCat 影响');
    }

    // 2.6 need_info 补充信息重提时，不再重复拦卡顿确认框
    {
        const { inst, calls } = makeVm({ reqRefillFromId: 53 });
        await inst.submitRequest();
        ok(inst.fbStallConfirm === false && calls.some(c => c.url === '/api/requests' && c.body.refill === 53),
            '补充信息重提时不重复弹卡顿确认框');
    }

    // 2.7 邮箱格式错误先拦截，不弹确认框
    {
        const { inst, calls, alerts } = makeVm({ fbAccMail: '', fbEmail: 'bad-email' });
        await inst.submitRequest();
        ok(inst.fbStallConfirm === false && calls.length === 0 && alerts.length === 1,
            '邮箱格式错误直接提示，不弹确认框');
    }

    // 2.8 未登录且不许匿名先去登录，不弹确认框
    {
        const { inst, calls, getPrompted } = makeVm({ syncToken: '', feedbackAnon: false });
        await inst.submitRequest();
        ok(inst.fbStallConfirm === false && inst.showRequestModal === false && getPrompted() && calls.length === 0,
            '未登录直接引去登录，不弹确认框');
    }

    // 2.9 播放页点击「先去切换线路试试」→ 关反馈弹窗并滚到线路区
    {
        const { inst, getScrolled } = makeVm({ fbStallConfirm: true, showDetail: true, previewLocked: false });
        inst.fbGoSwitchLine();
        ok(!inst.fbStallConfirm && !inst.showRequestModal && getScrolled() && getScrolled().sel === '[data-sec="lines"]',
            '播放页点去切换线路：关闭弹窗并滚动到 [data-sec="lines"]');
    }

    // 2.10 非播放页点击「返回再试试」→ 只关确认框、保留外层弹窗
    {
        const { inst, getScrolled } = makeVm({ fbStallConfirm: true, showDetail: false });
        inst.fbGoSwitchLine();
        ok(!inst.fbStallConfirm && inst.showRequestModal && !getScrolled(),
            '非播放页点返回：只关确认框，不误关外层反馈窗');
    }

    // 2.11 会员点击「开启自动选最快」→ 开启、关窗、toast、滚到线路区
    {
        const { inst, toasts, getScrolled } = makeVm({ fbStallConfirm: true, autoFastest: false });
        inst.fbTryAutoFastest();
        ok(inst.autoFastest === true && !inst.fbStallConfirm && !inst.showRequestModal, '一键开启自动选最快并关闭弹窗');
        ok(toasts.some(t => /自动选最快/.test(t)) && getScrolled()?.sel === '[data-sec="lines"]', '开启后给提示并滚动到线路区');
    }

    // 2.12 游客点击「开启自动选最快」→ 走登录引导，不误报已开启
    {
        const { inst, toasts, getPrompted } = makeVm({ fbStallConfirm: true, dgAnon: true, autoFastest: false });
        inst.fbTryAutoFastest();
        ok(getPrompted() && !inst.autoFastest && toasts.length === 0 && !inst.showRequestModal, '游客点开启自动选最快触发登录引导且不误弹已开启');
    }

    // 2.13 openFeedback / fbSetKind 清理确认框状态
    {
        const { inst } = makeVm({ fbStallConfirm: true });
        inst.fbSetKind('other');
        ok(inst.fbStallConfirm === false, 'fbSetKind 重置 fbStallConfirm');
        inst.fbStallConfirm = true;
        inst.openFeedback('playback');
        ok(inst.fbStallConfirm === false, 'openFeedback 重置 fbStallConfirm');
    }

    console.log(`\n${fail ? '✗' : '✓'} ${pass} 通过, ${fail} 失败`);
    process.exit(fail ? 1 : 0);
})();
