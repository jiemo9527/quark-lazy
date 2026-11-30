const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '夸克懒得点.user.js'), 'utf8');
function block(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const AUTHORIZE = 'https://openapi.baidu.com/oauth/2.0/authorize';
// 令牌刻意包含字母 s，覆盖旧正则把 \s 写成 \\s（排除字母 s）导致截断的问题。
const FRESH = '121.fresh0token0s0value.YsXs-test';
function harness({ stored = {}, filemetas, authorize }) {
  const calls = [];
  const opened = [];
  const context = vm.createContext({ URL, JSON, Promise, Set, Number, Error,
    getPageWindow: () => ({ open: (url) => opened.push(url), document: { querySelector: () => null } }),
    GM_getValue: (key, fallback) => stored[key] ?? fallback,
    GM_setValue: (key, value) => { stored[key] = value; },
    GM_xmlhttpRequest(options) {
      calls.push(options.url);
      Promise.resolve().then(() => {
        if (options.url.startsWith(AUTHORIZE)) return options.onload(authorize());
        const url = new URL(options.url);
        const fsid = JSON.parse(url.searchParams.get('fsids'))[0];
        const data = filemetas(url.searchParams.get('access_token'), fsid);
        options.onload({ status: 200, responseText: JSON.stringify(data) });
      });
    } });
  vm.runInContext(block('      function baiduSelectedFiles()', '      const UC_PC_UA =') +
    '\nglobalThis.getLinks = baiduGetLinks; globalThis.oauth = baiduOauthToken;', context);
  return { context, calls, opened, stored };
}
const ok = (fsid) => ({ errno: 0, list: [{ fs_id: fsid, dlink: `https://d.pcs.baidu.com/file/${fsid}?fid=x` }] });
const silentGrant = (token = FRESH) => () => ({ finalUrl: `https://openapi.baidu.com/oauth/2.0/login_success#expires_in=2592000&access_token=${token}&scope=basic+netdisk`, responseHeaders: '' });

test('静默授权完整保存含字母 s 的 access_token', async () => {
  const h = harness({ authorize: silentGrant(), filemetas: () => ({}) });
  assert.equal(await h.context.oauth(), FRESH);
  assert.equal(h.stored.baidu_access_token, FRESH);
  assert.equal(h.opened.length, 0);
});

for (const [errno, errmsg] of [[-6, 'Invalid Bduss'], [9019, 'need verify'], [20016, 'nas access token expired']]) {
  test(`授权过期（${errno}）时静默续期一次并用新令牌重试`, async () => {
    const h = harness({ stored: { baidu_access_token: 'expired' }, authorize: silentGrant(),
      filemetas: (token, fsid) => (token === FRESH ? ok(fsid) : { errno, errmsg }) });
    const links = await h.context.getLinks([{ fs_id: 1 }, { fs_id: 2 }]);
    assert.deepEqual(links.map((x) => x.error), [undefined, undefined]);
    assert.ok(links.every((x, i) => new URL(x.link).searchParams.get('access_token') === FRESH && x.link.includes(`/${i + 1}?`)));
    assert.equal(h.stored.baidu_access_token, FRESH);
    assert.equal(h.calls.filter((u) => u.startsWith(AUTHORIZE)).length, 1, '并发失败共享一次续期');
    assert.equal(h.opened.length, 0, '后台取链不自动打开授权页');
  });
}

test('续期后仍 9019 只重试一次并提示官方验证', async () => {
  const h = harness({ stored: { baidu_access_token: 'expired' }, authorize: silentGrant(),
    filemetas: () => ({ errno: 9019, errmsg: 'need verify' }) });
  const [got] = await h.context.getLinks([{ fs_id: 1 }]);
  assert.match(got.error, /9019.*官方验证/);
  assert.equal(h.calls.length, 3);
});

test('无法静默续期时清除失效令牌并提示重新点击授权，不弹窗', async () => {
  const h = harness({ stored: { baidu_access_token: 'expired' },
    authorize: () => ({ finalUrl: `${AUTHORIZE}?client_id=x`, responseHeaders: '' }),
    filemetas: () => ({ errno: -6, errmsg: 'Invalid Bduss' }) });
  const [got] = await h.context.getLinks([{ fs_id: 1 }]);
  assert.match(got.error, /重新授权/);
  assert.equal(h.stored.baidu_access_token, '');
  assert.equal(h.opened.length, 0);
  assert.equal(await h.context.oauth().catch((e) => e.message), '请在新标签页明确授权百度网盘，授权后再次点击 RPC发送');
  assert.equal(h.opened.length, 1, '用户再次点击 RPC 发送时才打开授权页');
});

test('非授权错误不触发续期', async () => {
  const h = harness({ stored: { baidu_access_token: 'valid' }, authorize: silentGrant(),
    filemetas: (token, fsid) => (fsid === 1 ? ok(1) : { errno: 2, errmsg: 'param error' }) });
  const links = await h.context.getLinks([{ fs_id: 1 }, { fs_id: 2 }]);
  assert.ok(links[0].link);
  assert.match(links[1].error, /百度接口 2：param error/);
  assert.equal(h.calls.filter((u) => u.startsWith(AUTHORIZE)).length, 0);
  assert.equal(h.stored.baidu_access_token, 'valid');
});
