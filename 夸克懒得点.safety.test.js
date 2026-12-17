const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync(path.join(__dirname, '夸克懒得点.user.js'), 'utf8').replace(/\r\n/g, '\n');

function block(begin, end) {
  const a = source.indexOf(begin), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `missing ${begin}`);
  return source.slice(a, b);
}

test('重复保存弹窗把分享标题和时间按纯文本显示，不生成标题里的标签', () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  try {
    const context = vm.createContext({ document: dom.window.document, window: dom.window });
    vm.runInContext(block('  function showDuplicateOverlay(log, callback) {', '  // 日志中心：') + '\nglobalThis.show = showDuplicateOverlay;', context);
    const title = '<img src=x onerror="window.hacked=1"><script>window.hacked=1</script>片名';
    context.show({ time: '<b>2026-12-13 08:00:00</b>', title });
    const doc = dom.window.document;
    assert.equal(doc.querySelector('img, script, b'), null, '标题和时间不能变成页面元素');
    assert.ok(doc.body.textContent.includes(`文件标题: ${title}`), '标题原样显示');
    assert.ok(doc.body.textContent.includes('上次保存时间: <b>2026-12-13 08:00:00</b>'));
    assert.equal(dom.window.hacked, undefined);
  } finally { dom.window.close(); }
});

test('日志按时间字符串倒序排列，不依赖浏览器解析非 ISO 日期', () => {
  const context = vm.createContext({
    MAX_LOGS: 100, getEntrySite: (l) => l.site || 'pan.quark.cn', getLogKind: (l) => l.kind || 'save',
    // 模拟无法解析该格式的环境：任何日期都变成 Invalid Date。
    Date: function () { return new Date(NaN); }
  });
  vm.runInContext('globalThis.sync = {' + block('    normalizeLogs: function (logs) {', '\n  };\n') + '};', context);
  const logs = [
    { url: 'a', time: '2026-12-09 08:00:00' },
    { url: 'b', time: '2025-01-01 23:59:59' },
    { url: 'c' },
    { url: 'd', time: '2026-12-10 07:00:00' },
    { url: 'e', time: '2026-12-09 18:30:00' }
  ];
  assert.equal(context.sync.normalizeLogs(logs).map((l) => l.url).join(','), 'd,e,a,b,c');
});
