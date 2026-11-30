const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync(path.join(__dirname, '夸克懒得点.user.js'), 'utf8');

function block(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}

function ucHarness(reply, pathname = '/list') {
  const requests = [];
  const context = vm.createContext({
    location: { pathname }, UC_PC_UA: 'ua', UC_CH_UA: 'ch',
    getPageWindow: () => ({ document: { cookie: 'a=b' } }),
    GM_xmlhttpRequest: (options) => { requests.push(options); options.onload({ status: 200, responseText: JSON.stringify(reply) }); }
  });
  vm.runInContext(block('      async function ucGetDownloadUrls(', '      async function ucCheckAnonymousLink(') +
    '\nglobalThis.run = ucGetDownloadUrls;', context);
  return { run: (batch) => context.run(batch), requests };
}

const GUEST_REPLY = { code: 31001, status: 401, message: 'require login [pc web guest only allows single image]' };

test('UC 游客 31001 单图限制提示登录，不显示原始接口错误', async () => {
  const h = ucHarness(GUEST_REPLY);
  await assert.rejects(h.run([{ fid: 'f1' }]), (error) => {
    assert.match(error.message, /需要登录/);
    assert.match(error.message, /31001/);
    assert.doesNotMatch(error.message, /pc web guest/);
    return true;
  });
  assert.equal(h.requests.length, 1, '不重复请求或换接口重试');
});

test('UC 23018 超出游客大小提示登录，其它错误保留原信息', async () => {
  await assert.rejects(ucHarness({ code: 23018, message: 'x' }).run([{ fid: 'f1' }]), /需要登录.*23018/);
  await assert.rejects(ucHarness({ code: 41000, message: 'other' }).run([{ fid: 'f1' }]), /UC 接口 41000：other/);
});

test('UC 成功取链仍返回 fid 到地址映射', async () => {
  const map = await ucHarness({ code: 0, data: [{ fid: 'f1', download_url: 'https://dl.example.test/1' }] }).run([{ fid: 'f1' }]);
  assert.equal(map.get('f1'), 'https://dl.example.test/1');
});

function ucPageHarness(url, { reply = GUEST_REPLY, cookie = '', enabled = true, blockPopup = false, dismissed = false } = {}) {
  const dom = new JSDOM('<body></body>', { url });
  const { window } = dom;
  if (cookie) window.document.cookie = cookie;
  if (dismissed) window.sessionStorage.setItem('qk_uc_login_popup_dismissed', '1');
  const actions = [], opened = [], timers = new Map(), toasts = [];
  let nextTimer = 1;
  const w = window.location;
  const loc = { get origin() { return w.origin; }, get href() { return w.href; }, get pathname() { return w.pathname; },
    assign: (u) => actions.push(`assign:${u}`), reload: () => actions.push('reload') };
  const fakeWindow = {
    open(u, name, features) {
      if (blockPopup) return null;
      const popup = { url: u, name, features, closed: false, focused: 0, scrolled: 0, modalReady: false,
        close() { this.closed = true; }, focus() { this.focused++; } };
      popup.document = { querySelector: (sel) => sel === '.login-component-modal' && popup.modalReady
        ? { scrollIntoView: (opts) => { assert.equal(JSON.stringify(opts), '{"block":"center","inline":"center"}'); popup.scrolled++; } } : null };
      opened.push(popup); return popup;
    }
  };
  const context = vm.createContext({
    location: loc, document: window.document, sessionStorage: window.sessionStorage, window: fakeWindow,
    screen: { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080 }, Math, encodeURIComponent,
    setInterval: (fn) => { const id = nextTimer++; timers.set(id, fn); return id; }, clearInterval: (id) => timers.delete(id),
    SITE_HOST: 'drive.uc.cn', featureEnabled: (key) => key === 'ucLoginPopup' ? enabled : true,
    UC_PC_UA: 'ua', UC_CH_UA: 'ch', getPageWindow: () => window, safeSegment: (x) => x,
    notifyToast: (m) => toasts.push(m),
    GM_xmlhttpRequest: (options) => options.onload({ status: 200, responseText: JSON.stringify(reply) })
  });
  vm.runInContext(block('  // ===== UC 分享页登录', '  // UC 分享详情接口返回分享者信息时') +
    block('      async function ucGetDownloadUrls(', '      async function ucCheckAnonymousLink(') +
    '\nconst adapter = {' + block('          async getLinks(idents) {\n            let map;', '          options: (ident) => ({ out: safeSegment(ident.file_name)') +
    '};\nglobalThis.getLinks = (x) => adapter.getLinks(x); globalThis.install = installUcLoginPopup;' +
    '\nasync function ucCheckAnonymousLink() { return true; }', context);
  const loaded = new Promise((resolve) => window.document.readyState === 'loading'
    ? window.document.addEventListener('DOMContentLoaded', resolve, { once: true }) : resolve());
  return { dom, window, actions, opened, toasts, context, timers,
    // 脚本 document-start 运行：在 loading 阶段安装，等待 DOMContentLoaded 后再断言。
    install: async () => { context.install(); await loaded; },
    tick: () => [...timers.values()].forEach((fn) => fn()),
    prompt: () => window.document.getElementById('qk-uc-login-prompt'),
    button: (label) => [...(window.document.getElementById('qk-uc-login-prompt')?.querySelectorAll('button') || [])].find((b) => b.textContent === label),
    click: (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) };
}

const SHARE_URL = 'https://drive.uc.cn/s/d36c56c3703f4?public=1#/list/share';
const SHARE_FILE = [{ fid: 'f1', file_name: 'a.mkv', share_fid_token: 't1', stoken: 's1' }];

test('UC 分享页未登录时自动小窗打开官方登录页，登录成功后关闭小窗并刷新分享页', async () => {
  const h = ucPageHarness(SHARE_URL, { cookie: '__chkey=ck1' });
  try {
    await h.install();
    assert.equal(h.opened.length, 1, '进入分享页即打开登录小窗');
    const popup = h.opened[0];
    assert.equal(popup.url, 'https://drive.uc.cn/?chkey=ck1#/user/login');
    assert.match(popup.features, /popup=yes/);
    assert.match(h.prompt().textContent, /登录小窗/);
    h.tick();
    assert.deepEqual(h.actions, [], '未登录前不刷新');
    assert.equal(popup.scrolled, 0, '登录框未渲染时不滚动');
    popup.modalReady = true;
    h.tick(); h.tick();
    assert.equal(popup.scrolled, 1, '官方登录框渲染后滚入小窗可视区一次');
    h.window.document.cookie = '__kp=k1';
    h.tick();
    assert.equal(popup.closed, true, '登录后关闭小窗');
    assert.deepEqual(h.actions, ['reload'], '只刷新当前分享页，不跳走');
    assert.equal(h.timers.size, 0, '停止轮询');
  } finally { h.dom.window.close(); }
});

test('UC 未登录即关闭小窗：停止轮询、本标签不再自动弹出，提示条按钮可重新打开小窗', async () => {
  const h = ucPageHarness(SHARE_URL);
  try {
    await h.install();
    assert.equal(h.opened[0].url, 'https://drive.uc.cn/#/user/login', '无 __chkey 时不带 chkey');
    h.opened[0].close();
    h.tick();
    assert.equal(h.timers.size, 0);
    assert.deepEqual(h.actions, []);
    assert.equal(h.window.sessionStorage.getItem('qk_uc_login_popup_dismissed'), '1');
    assert.ok(h.button('小窗登录'), '保留手动入口');
    const again = ucPageHarness(SHARE_URL, { dismissed: true });
    try {
      await again.install();
      assert.equal(again.opened.length, 0, '同标签刷新后不再自动弹出');
      assert.ok(again.button('小窗登录'));
    } finally { again.dom.window.close(); }
    h.click(h.button('小窗登录'));
    assert.equal(h.opened.length, 2, '手动点击重新打开');
    h.click(h.button('小窗登录'));
    assert.equal(h.opened.length, 2, '小窗未关闭时只聚焦不重复打开');
    assert.equal(h.opened[1].focused, 1);
  } finally { h.dom.window.close(); }
});

test('UC 自动弹窗被浏览器拦截时退回提示条，点击仍被拦截给出明确提示', async () => {
  const h = ucPageHarness(SHARE_URL, { blockPopup: true });
  try {
    await h.install();
    assert.equal(h.opened.length, 0);
    assert.ok(h.button('小窗登录'));
    h.click(h.button('小窗登录'));
    assert.match(h.toasts.join('\n'), /拦截了登录小窗/);
    assert.deepEqual(h.actions, []);
  } finally { h.dom.window.close(); }
});

test('UC 已登录、关闭开关或非分享页时不弹小窗', async () => {
  for (const [url, opts] of [[SHARE_URL, { cookie: '__kp=k1' }], [SHARE_URL, { enabled: false }],
    ['https://drive.uc.cn/list#/list/all', {}]]) {
    const h = ucPageHarness(url, opts);
    try {
      await h.install();
      assert.equal(h.opened.length, 0, `${url} ${JSON.stringify(opts)}`);
      assert.equal(h.prompt(), null);
    } finally { h.dom.window.close(); }
  }
});

test('UC 取链 31001 时显示登录提示；已登录仍被拒则按钮仅刷新；其它错误/非分享页不提示', async () => {
  const guest = ucPageHarness(SHARE_URL, { enabled: false });
  const stale = ucPageHarness(SHARE_URL, { cookie: '__kp=k1' });
  const other = ucPageHarness(SHARE_URL, { reply: { code: 41000, message: 'other' } });
  const list = ucPageHarness('https://drive.uc.cn/list#/list/all');
  try {
    await assert.rejects(guest.context.getLinks(SHARE_FILE), /需要登录/);
    await assert.rejects(guest.context.getLinks(SHARE_FILE));
    assert.equal(guest.window.document.querySelectorAll('#qk-uc-login-prompt').length, 1, '重复失败只保留一个提示');
    guest.click(guest.button('小窗登录'));
    assert.equal(guest.opened.length, 1);
    guest.click(guest.button('×'));
    assert.equal(guest.prompt(), null);

    await assert.rejects(stale.context.getLinks(SHARE_FILE), /需要登录/);
    stale.click(stale.button('刷新页面'));
    assert.deepEqual(stale.actions, ['reload']);
    assert.equal(stale.opened.length, 0);

    await assert.rejects(other.context.getLinks(SHARE_FILE), /41000/);
    assert.equal(other.prompt(), null);
    await assert.rejects(list.context.getLinks([{ fid: 'f1', file_name: 'a.mkv' }]), /需要登录/);
    assert.equal(list.prompt(), null);
  } finally { [guest, stale, other, list].forEach((h) => h.dom.window.close()); }
});
