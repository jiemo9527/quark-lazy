const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const script = fs.readFileSync(path.join(__dirname, '夸克懒得点.user.js'), 'utf8');
const prefix = 'magnet:?xt=urn:btih:';
const hash = 'abcdef0123'.repeat(4);

function setup(t, pathname = '/mv/VExO') {
  // /mv/VExO 的列表结构，仅用测试哈希；捕获导航，不启动外部客户端。
  const dom = new JSDOM(`<div id="down"><div class="down-link"><table class="bit_list"><tbody>
    <tr><td><a class="svg-tf" href="/bt/first" target="_blank"><svg><use href="#icon"></use></svg>资源</a></td>
    <td><a href="${prefix}${hash}&amp;dn=test">磁力</a> · <a href="/dbt/first/test">种子</a> · <a href="https://example.org/">离线</a></td></tr>
  </tbody></table></div></div>`);
  t.after(() => dom.window.close());
  const { document, MouseEvent, Event } = dom.window;
  const navigations = [];
  const location = new URL(pathname, 'https://www.教父.com');
  location.assign = url => navigations.push(url);
  const window = { location, addEventListener() {} };
  window.top = window.self = window;
  vm.runInNewContext(script, { location, window, document, URL, URLSearchParams, console,
    GM_getValue: (_key, fallback) => fallback });
  document.dispatchEvent(new Event('DOMContentLoaded'));
  function click(element, options = {}) {
    let cancelled;
    element.addEventListener('click', event => {
      cancelled = event.defaultPrevented;
      event.preventDefault();
    }, { once: true });
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...options }));
    return cancelled;
  }
  return { document, location, click, navigations };
}

test('教父：点击标题图标直达子页同款磁力地址，原返回按钮仍可用', t => {
  const { document, location, click, navigations } = setup(t);
  assert.equal(click(document.querySelector('use')), true);
  assert.deepEqual(navigations, [prefix + hash.toUpperCase()]);
  assert.equal(document.querySelectorAll('#qk-jiaofu-return').length, 1);
  document.getElementById('qk-jiaofu-return').click();
  assert.equal(location.href, 'https://pan.quark.cn/list#/list/all');
});

test('教父：动态新增的资源只取本行磁力，缺失或格式不对时保留详情', t => {
  const { document, click, navigations } = setup(t);
  const body = document.querySelector('tbody');
  const row = body.appendChild(body.rows[0].cloneNode(true));
  const title = row.querySelector('a');
  title.href = '/bt/second';
  const magnet = row.querySelector('a[href^="magnet:"]');
  magnet.href = prefix + 'b'.repeat(40);
  assert.equal(click(title), true);
  magnet.href += '1';
  assert.equal(click(title), false);
  magnet.remove();
  assert.equal(click(title), false);
  assert.deepEqual(navigations, [prefix + 'B'.repeat(40)]);
});

test('教父：直接打开剧集页或切换到其他分类时按磁力表格识别资源', t => {
  const { document, location, click, navigations } = setup(t, '/tv/946Z');
  assert.equal(click(document.querySelector('td a')), true);
  location.pathname = '/other/example';
  assert.equal(click(document.querySelector('use')), true);
  assert.deepEqual(navigations, [prefix + hash.toUpperCase(), prefix + hash.toUpperCase()]);
});

test('教父：保留组合键、中键、其他操作和磁力列表外的原始链接', t => {
  const { document, location, click, navigations } = setup(t);
  const title = document.querySelector('td a');
  for (const options of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    assert.equal(click(title, options), false);
  }
  for (const link of document.querySelectorAll('td:nth-child(2) a')) assert.equal(click(link), false);
  location.pathname = '/bt/first';
  const outside = document.querySelector('#down').appendChild(title.cloneNode(true));
  assert.equal(click(outside), false);
  document.body.append(document.querySelector('table'));
  assert.equal(click(title), false);
  assert.deepEqual(navigations, []);
});
