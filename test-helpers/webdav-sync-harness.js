// WebDAV 同步测试共用：从主脚本截取真实的同步代码，在独立上下文里模拟多台设备和一个 WebDAV 服务器。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '..', '夸克懒得点.user.js'), 'utf8').replace(/\r\n/g, '\n');

function block(begin, end) {
  const a = source.indexOf(begin), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `missing ${begin}`);
  return source.slice(a, b);
}
const SYNC_CODE = block('  const SYNC_EXCLUDED_KEYS =', '  function pullCloudWithSoftTimeout(') +
  '\nglobalThis.WebDAV = WebDAV; globalThis.CloudSync = CloudSync; globalThis.collectSyncValues = collectSyncValues;';
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// 内存里的 WebDAV 服务器：支持 ETag/If-Match，可在上传前插入其它设备的改动。
function makeServer() {
  const server = { text: null, version: 1, puts: 0, noEtag: false, beforePut: null, slowNextGet: 0 };
  server.data = () => (server.text === null ? null : JSON.parse(server.text));
  server.write = (data) => { server.text = JSON.stringify(data); server.version++; };
  server.handle = (opts) => {
    const etag = `"v${server.version}"`;
    const headers = server.noEtag ? 'content-type: application/json\r\n' : `content-type: application/json\r\nETag: ${etag}\r\n`;
    if (opts.method === 'GET') {
      if (server.text === null) return { status: 404, responseText: '', responseHeaders: '' };
      return { status: 200, responseText: server.text, responseHeaders: headers };
    }
    if (server.beforePut) { const hook = server.beforePut; server.beforePut = null; hook(); }
    const ifMatch = opts.headers && opts.headers['If-Match'];
    if (ifMatch && ifMatch !== `"v${server.version}"`) return { status: 412, responseText: '', responseHeaders: '' };
    // If-None-Match: * —— 文件已存在就拒绝（server.ignoreIfNoneMatch 模拟不支持该条件头的服务器）。
    const ifNoneMatch = opts.headers && opts.headers['If-None-Match'];
    if (ifNoneMatch === '*' && server.text !== null && !server.ignoreIfNoneMatch) return { status: 412, responseText: '', responseHeaders: '' };
    server.puts++;
    server.text = opts.data;
    server.version++;
    return { status: 201, responseText: '', responseHeaders: '' };
  };
  return server;
}

// options.noListValues：模拟没有 GM_listValues 的脚本管理器。
function makeDevice(server, initial, options) {
  const opts = options || {};
  const store = { webdav_config: { url: 'https://dav.example.test/qk/', user: 'u', pass: 'p' }, ...clone(initial || {}) };
  const timers = new Map();
  let timerId = 0;
  let reloads = 0;
  const context = vm.createContext({
    WEBDAV_CONF_KEY: 'webdav_config', STORAGE_KEY: 'blocked_users_v2', WARNING_KEY: 'warning_users_v2', LOG_KEY: 'auto_save_logs',
    SYNC_AUDIT_KEY: 'sync_audit_logs', AUTO_SAVE_ENABLED_KEY: 'auto_save_enabled', FEATURE_OPTIONS_KEY: 'qk_feature_options',
    RPC_FAILURE_KEY: 'rpc_failure_records_v1',
    SITE_LABELS: opts.siteLabels || { 'pan.quark.cn': '夸克', 'pan.baidu.com': '百度' },
    CLOUD_FILE_NAME: 'quark_script_data.json', MAX_LOGS: 3000, MAX_RPC_FAILURES: 500, MAX_SYNC_AUDITS: 120,
    GM_getValue: (key, fallback) => (Object.prototype.hasOwnProperty.call(store, key) ? clone(store[key]) : fallback),
    GM_setValue: (key, value) => { store[key] = clone(value); },
    GM_deleteValue: (key) => { delete store[key]; },
    ...(opts.noListValues ? {} : { GM_listValues: () => Object.keys(store) }),
    GM_xmlhttpRequest: (req) => {
      // slowNextGet：下一次读取在发出时就拿到云端当时的内容，但过一会儿才返回，模拟慢网络。
      if (req.method === 'GET' && server.slowNextGet) {
        const delay = server.slowNextGet;
        server.slowNextGet = 0;
        const response = server.handle(req);
        setTimeout(() => req.onload(response), delay);
        return;
      }
      setImmediate(() => req.onload(server.handle(req)));
    },
    RpcHelper: { reloadSettings() { reloads++; } },
    getEntrySite: (entry) => (entry && entry.site) || 'pan.quark.cn',
    getLogKind: (entry) => (entry && entry.kind) || 'save',
    computeStringHash: (text) => `h:${text}`,
    formatTime: () => '2026-12-13 08:00:00',
    setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; },
    clearTimeout: (id) => { timers.delete(id); },
    console: { log() {}, warn() {}, error() {} }
  });
  vm.runInContext(SYNC_CODE, context);
  vm.runInContext('Date.now = () => globalThis.__now || 1;', context);
  return {
    store,
    context,
    get reloads() { return reloads; },
    at(ms) { context.__now = ms; return this; },
    // 模拟界面上的改动：写存储，然后像脚本里一样调用 WebDAV.push()。
    change(key, value) {
      if (value === undefined) delete store[key]; else store[key] = clone(value);
      context.WebDAV.push();
    },
    sync() { return new Promise((resolve) => context.CloudSync.runSync(resolve)); },
    collect() { return clone(context.collectSyncValues()); },
    async flushTimers() {
      const pending = [...timers.values()];
      timers.clear();
      pending.forEach((fn) => fn());
      await context.CloudSync.chain;
    },
    names(key) { return (store[key] || []).map((u) => u.name).sort().join(','); }
  };
}

module.exports = { source, block, clone, makeServer, makeDevice };
