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
