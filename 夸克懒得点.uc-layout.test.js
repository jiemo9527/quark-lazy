const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync(path.join(__dirname, '夸克懒得点.user.js'), 'utf8').replace(/\r\n/g, '\n');

function mountUc(html) {
  const a = source.indexOf('        if (ON_UC) {\n          // 分享页头部');
  const b = source.indexOf('        let targetParent = null;', a);
  assert.ok(a >= 0 && b > a, 'UC 分享页独立行挂载分支存在');
  const dom = new JSDOM(html, { url: 'https://drive.uc.cn/s/d36c56c3703f4?public=1#/list/share' });
  const { document } = dom.window;
  const container = document.createElement('div');
  container.id = 'qk-rpc-container';
  let synced = 0, counted = 0;
  const context = vm.createContext({ document, container, ON_UC: true, ON_123PAN: false,
    syncUIState: () => synced++, updateQuarkSelectionCount: () => counted++ });
  const mounted = vm.runInContext(`(() => { ${source.slice(a, b)} return false; })`, context);
  return { dom, document, container, mount: () => mounted(), get synced() { return synced; }, get counted() { return counted; } };
}

const SHARE = '<div class="share-detail-content"><div class="share-content"><div class="share-info">'
  + '<div class="user-info-wrap"></div><div class="file-info-wrap"><div class="file-info_l"></div>'
  + '<div class="file-info-share-buttom"><div class="share-downloa"></div><div class="file-info_r"></div></div></div>'
  + '</div><div class="share-header"></div></div></div>';

test('UC 分享页把 RPC 按钮组放在文件信息下方独立一行，不挤进下载/保存按钮栏', () => {
  const h = mountUc(SHARE);
  try {
    assert.equal(h.mount(), undefined);
    const row = h.document.querySelector('.qk-rpc-uc-row');
    assert.ok(row, '创建独立行');
    assert.equal(h.container.parentElement, row);
    assert.equal(row.previousElementSibling, h.document.querySelector('.file-info-wrap'));
    assert.equal(row.parentElement, h.document.querySelector('.share-info'));
    assert.equal(h.document.querySelector('.file-info-share-buttom').contains(h.container), false, '不得插入原按钮栏');
    assert.equal(h.synced, 1);
    assert.equal(h.counted, 1, '保留已勾选计数刷新');
  } finally { h.dom.window.close(); }
});

test('UC 分享页重复挂载及文件信息重绘后只保留一行', () => {
  const h = mountUc(SHARE);
  try {
    h.mount(); h.mount();
    const old = h.document.querySelector('.file-info-wrap');
    const fresh = old.cloneNode(true);
    old.replaceWith(fresh);
    h.mount();
    const rows = h.document.querySelectorAll('.qk-rpc-uc-row');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].previousElementSibling, fresh);
    assert.equal(h.container.parentElement, rows[0]);
  } finally { h.dom.window.close(); }
});

test('UC 网盘列表页没有分享信息栏时交回原挂载逻辑', () => {
  const h = mountUc('<div class="btn-operate"><div class="btn-main"></div></div>');
  try {
    assert.equal(h.mount(), false);
    assert.equal(h.document.querySelector('.qk-rpc-uc-row'), null);
    assert.equal(h.synced, 0);
  } finally { h.dom.window.close(); }
});

test('UC 独立行样式放开官方固定高度，旧选择器不再插入分享按钮栏', () => {
  assert.ok(source.includes('.qk-rpc-uc-row {'), '独立行样式存在');
  assert.ok(source.includes('.share-detail-content .share-info:has(> .qk-rpc-uc-row) { height:auto !important; }'), '放开 116px 固定高度');
  assert.equal(source.includes("'.btn-operate .btn-main, .file-info-share-buttom, .btn-operate'"), false);
});
