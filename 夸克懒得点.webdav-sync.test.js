const test = require('node:test');
const assert = require('node:assert/strict');
const { source, makeServer, makeDevice } = require('./test-helpers/webdav-sync-harness.js');

const user = (name) => ({ name, hash: `hash-${name}`, site: 'pan.quark.cn' });

test('一台设备删掉的名单和日志，同步后其它设备也删掉，同时新增的条目都保留', async () => {
  const server = makeServer();
  const a = makeDevice(server, {
    blocked_users_v2: [user('x'), user('y')],
    auto_save_logs: [{ url: 'https://pan.quark.cn/s/1', time: '2026-12-01 10:00:00', title: 'one' },
      { url: 'https://pan.quark.cn/s/2', time: '2026-12-02 10:00:00', title: 'two' }]
  });
  const b = makeDevice(server);
  assert.equal((await a.sync()).ok, true);
  assert.equal((await b.sync()).ok, true);
  assert.equal(b.names('blocked_users_v2'), 'x,y');
  assert.equal(b.store.auto_save_logs.length, 2);

  b.change('blocked_users_v2', b.store.blocked_users_v2.filter((u) => u.name !== 'x'));
  b.change('auto_save_logs', b.store.auto_save_logs.filter((l) => l.title !== 'one'));
  a.change('blocked_users_v2', [...a.store.blocked_users_v2, user('z')]);
  assert.equal((await b.sync()).ok, true);
  assert.equal((await a.sync()).ok, true);
  assert.equal(a.names('blocked_users_v2'), 'y,z', '别的设备删掉的 x 不再回来，本机新加的 z 保留');
  assert.equal(a.store.auto_save_logs.map((l) => l.title).join(','), 'two');
  assert.equal((await b.sync()).ok, true);
  assert.equal(b.names('blocked_users_v2'), 'y,z');
  assert.equal(server.data().blocked.map((u) => u.name).sort().join(','), 'y,z', '旧版本读取的字段也是合并后的结果');
});

test('同一条记录本机删除、另一端修改时保留本机删除，仍接收其它新增项', async () => {
  const server = makeServer();
  const account = { site: '115.com', sharerId: '123', name: 'old', hash: 'fixture' };
  const log = { url: 'test', title: 'item', time: '2026-12-01 10:00:00' };
  const a = makeDevice(server, { blocked_users_v2: [account], auto_save_logs: [log] });
  const b = makeDevice(server);
  await a.sync();
  await b.sync();
  a.change('blocked_users_v2', []);
  a.change('auto_save_logs', []);
  b.change('blocked_users_v2', [{ ...account, name: 'renamed' }, user('new')]);
  b.change('auto_save_logs', [{ ...log, note: 'changed' }]);
  assert.equal((await b.sync()).ok, true);
  assert.equal(server.data().logs[0].note, 'changed');
  assert.equal((await a.sync()).ok, true);
  assert.equal(a.names('blocked_users_v2'), 'new');
  assert.deepEqual(a.store.auto_save_logs, []);
  assert.equal((await b.sync()).ok, true);
  assert.equal(b.names('blocked_users_v2'), 'new');
  assert.deepEqual(b.store.auto_save_logs, []);
});

test('开关和设置两边都改过时，按最后修改时间取较新的一边，只有一边改的项直接同步', async () => {
  const server = makeServer();
  const a = makeDevice(server, { qk_feature_options: { mode: 'one', sound: true }, quark_social_token: 't0' }).at(1);
  const b = makeDevice(server).at(1);
  await a.sync();
  await b.sync();
  assert.equal(b.store.qk_feature_options.mode, 'one');

  a.at(10).change('qk_feature_options', { ...a.store.qk_feature_options, mode: 'two' });
  b.at(20).change('qk_feature_options', { ...b.store.qk_feature_options, mode: 'three', sound: false });
  b.at(25).change('quark_social_token', 'tb');
  a.at(30).change('quark_social_token', 'ta');
  await a.sync();
  await b.sync();
  await a.sync();
  assert.equal(a.store.qk_feature_options.mode, 'three', 'B 改得更晚');
  assert.equal(a.store.qk_feature_options.sound, false, '只有 B 改的子项直接同步');
  assert.equal(b.store.quark_social_token, 'ta', 'A 的令牌改得更晚');
  assert.equal(a.store.quark_social_token, 'ta');
  assert.equal(server.data().schema, 4);
  assert.equal(server.data().times['qk_feature_options#mode'], 20);

  // 一边删掉的设置，其它设备也删掉。
  a.at(40).change('quark_social_token', undefined);
  await a.sync();
  await b.sync();
  assert.equal('quark_social_token' in b.store, false);
});

test('几秒内的多次改动合成一次上传，只跟本机有关的设置不被其它设备改动', async () => {
  const server = makeServer();
  const a = makeDevice(server, { 'rpc_active_v1:pan.quark.cn': { rpcId: 'a' } });
  const b = makeDevice(server, { 'rpc_active_v1:pan.quark.cn': { rpcId: 'b' } });
  a.change('blocked_users_v2', [user('x')]);
  a.change('warning_users_v2', [user('w')]);
  a.change('blocked_users_v2', [user('x'), user('y')]);
  assert.equal(server.puts, 0, '改动先等几秒');
  await a.flushTimers();
  assert.equal(server.puts, 1);
  assert.equal(server.data().blocked.length, 2);
  await b.sync();
  assert.equal(b.store['rpc_active_v1:pan.quark.cn'].rpcId, 'b');
  assert.equal(b.names('warning_users_v2'), 'w');
  const putsBefore = server.puts;
  assert.equal((await a.sync()).reason, 'up-to-date', '没有差别时不重复上传');
  assert.equal(server.puts, putsBefore);
});

test('上传时云端刚被其它设备改过：版本号对不上就重新合并再传，不丢对方的改动', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('x')] });
  await a.sync();
  a.change('blocked_users_v2', [user('x'), user('mine')]);
  server.beforePut = () => {
    const data = server.data();
    data.values.blocked_users_v2 = [...data.values.blocked_users_v2, user('theirs')];
    data.blocked = data.values.blocked_users_v2;
    server.write(data);
  };
  const result = await a.sync();
  assert.equal(result.ok, true);
  assert.equal(server.data().blocked.map((u) => u.name).sort().join(','), 'mine,theirs,x');
  assert.equal(a.names('blocked_users_v2'), 'mine,theirs,x');
});

// 两端使用相同 ETag，确保不能靠服务器偶然返回 412 来避免覆盖。
function switchingDevice() {
  const old = makeServer(), next = makeServer(), trace = [];
  old.write({ values: { blocked_users_v2: [user('old')] } });
  next.write({ values: { blocked_users_v2: [user('new')] } });
  const a = makeDevice({ handle(req) {
    const target = req.url.includes('/next/') ? next : old;
    trace.push(`${req.method} ${target === next ? 'new' : 'old'}`);
    return target.handle(req);
  } }, { blocked_users_v2: [user('local')] });
  const switchToNew = () => a.context.WebDAV.setConfig({ ...a.store.webdav_config, url: 'https://dav.example.test/next/' });
  return { a, old, next, trace, switchToNew };
}

test('旧地址读取中切换：丢弃旧响应，先读取新地址，再合并本机数据上传', async () => {
  const { a, old, next, trace, switchToNew } = switchingDevice();
  const handle = old.handle;
  old.handle = req => {
    const response = handle(req);
    switchToNew();
    return response;
  };
  const callbacks = [];
  const result = await new Promise(resolve => a.context.CloudSync.runSync(resolve, () => {
    callbacks.push(a.names('blocked_users_v2'));
  }));
  assert.equal(result.ok, true);
  assert.deepEqual(trace, ['GET old', 'GET new', 'PUT new']);
  assert.deepEqual(callbacks, ['local,new']);
  assert.equal(old.puts, 0);
  assert.deepEqual(next.data().blocked.map(item => item.name).sort(), ['local', 'new']);
  assert.equal(a.store.qk_sync_state_v1.baseRev, next.data().rev);
});

test('同地址改账号时不使用旧账号的删除基准，重新合并名单和设置', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('local')], qk_feature_options: { mode: 'local' } });
  await a.sync();
  await a.sync();
  const calls = [];
  const handle = server.handle;
  server.handle = req => {
    calls.push(`${req.method} ${req.user}`);
    const response = handle(req);
    if (calls.length === 1) {
      a.context.WebDAV.setConfig({ ...a.store.webdav_config, user: 'other' });
      server.write({ values: { blocked_users_v2: [user('new')], qk_feature_options: { mode: 'new' } } });
    }
    return response;
  };
  assert.equal((await a.sync()).ok, true);
  assert.deepEqual(calls, ['GET u', 'GET other', 'PUT other']);
  assert.equal(a.names('blocked_users_v2'), 'local,new');
  assert.equal(a.store.qk_feature_options.mode, 'new');
  assert.equal(server.data().values.webdav_config, undefined);
});

test('保存新配置主动中止挂起请求，即使没有 onabort 也能继续，新结果不受迟到响应影响', async () => {
  const { a, trace, switchToNew } = switchingDevice();
  const send = a.context.GM_xmlhttpRequest;
  let pending, aborted = 0;
  a.context.GM_xmlhttpRequest = req => {
    if (pending) return send(req);
    pending = req;
    return { abort() { aborted++; } };
  };
  const syncing = a.sync();
  await new Promise(resolve => setImmediate(resolve));
  a.context.WebDAV.setConfig({ ...a.store.webdav_config });
  assert.equal(aborted, 0, '重复保存相同设置不中断');
  switchToNew();
  assert.equal(aborted, 1);
  assert.equal((await syncing).ok, true);
  pending.onload({ status: 200, responseText: JSON.stringify({ blocked: [user('stale')] }) });
  assert.deepEqual(trace, ['GET new', 'PUT new']);
  assert.equal(a.names('blocked_users_v2'), 'local,new');
});

test('旧 PUT 已送出后切换：不把旧成功当成新端成功，新端鉴权失败不写入', async () => {
  const { a, old, next, trace } = switchingDevice();
  // 模拟另一标签页更改配置，本页没有收到主动取消通知。
  old.beforePut = () => { a.store.webdav_config.url = 'https://dav.example.test/next/'; };
  const handle = next.handle;
  next.handle = () => ({ status: 401 });
  const result = await a.sync();
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.deepEqual(trace, ['GET old', 'PUT old', 'GET new']);
  assert.equal(old.puts, 1);
  assert.equal(a.store.qk_sync_state_v1.baseRev, null);
  assert.equal(a.store.qk_sync_state_v1.dirty, true);
  next.handle = handle;
  assert.equal((await a.sync()).ok, true);
  assert.deepEqual(next.data().blocked.map(item => item.name).sort(), ['local', 'new', 'old']);
});

test('无 ETag 二次读取时换地址，不将旧数据直接写入新端', async () => {
  const { a, old, next, trace, switchToNew } = switchingDevice();
  old.noEtag = true;
  const handle = old.handle;
  old.handle = req => {
    if (trace.length === 2) switchToNew();
    return handle(req);
  };
  assert.equal((await a.sync()).ok, true);
  assert.deepEqual(trace, ['GET old', 'GET old', 'GET new', 'PUT new']);
  assert.deepEqual(next.data().blocked.map(item => item.name).sort(), ['local', 'new', 'old']);
});

test('合并期间换地址，新目标读取失败不能提前向拉取方报告成功', async () => {
  const { a, next, trace, switchToNew } = switchingDevice();
  const save = a.context.GM_setValue;
  a.context.GM_setValue = (key, value) => {
    save(key, value);
    if (key === 'blocked_users_v2') switchToNew();
  };
  next.handle = () => ({ status: 403 });
  const results = [];
  const final = await new Promise(resolve => a.context.CloudSync.runSync(resolve, r => results.push(r.status)));
  assert.equal(final.status, 403);
  assert.deepEqual(results, [403]);
  assert.deepEqual(trace, ['GET old', 'GET new']);
});

test('合并回调中更换地址只回调一次，清空配置则不再上传', async () => {
  for (const clear of [false, true]) {
    const { a, trace, switchToNew } = switchingDevice();
    let count = 0;
    const result = await new Promise(resolve => a.context.CloudSync.runSync(resolve, () => {
      count++;
      if (clear) a.context.WebDAV.setConfig({ url: '', user: '', pass: '' });
      else switchToNew();
    }));
    assert.equal(count, 1);
    assert.equal(result.ok, !clear);
    assert.deepEqual(trace, clear ? ['GET old'] : ['GET old', 'GET new', 'PUT new']);
  }
});

test('仅更新密码也须重读，旧请求即使失败也不阻断新配置', async () => {
  const { a, old, trace } = switchingDevice();
  const handle = old.handle;
  const usedNew = [];
  old.handle = req => {
    usedNew.push(req.password === 'replacement');
    if (trace.length > 1) return handle(req);
    a.store.webdav_config.pass = 'replacement';
    return { status: 401 };
  };
  assert.equal((await a.sync()).ok, true);
  assert.deepEqual(trace, ['GET old', 'GET old', 'PUT old']);
  assert.deepEqual(usedNew, [false, true, true]);
  assert.ok(!old.text.includes('replacement'));
  assert.ok(!JSON.stringify(a.store.qk_sync_state_v1).includes('replacement'));
});

for (const phase of ['GET', 'PUT']) {
  test(`另一个标签页在 ${phase} 期间切走又切回，仍须重读，不能采信旧结果`, async () => {
    const { a, old, trace } = switchingDevice();
    const tab = makeDevice(old);
    tab.context.GM_getValue = a.context.GM_getValue;
    tab.context.GM_setValue = a.context.GM_setValue;
    const handle = old.handle;
    let switched = false;
    old.handle = req => {
      const response = handle(req);
      if (!switched && req.method === phase) {
        switched = true;
        const config = tab.context.WebDAV.getConfig();
        tab.context.WebDAV.setConfig({ ...config, pass: 'temporary' });
        tab.context.WebDAV.setConfig(config);
        old.write({ values: { blocked_users_v2: [user('concurrent')] } });
      }
      return response;
    };
    assert.equal((await a.sync()).ok, true);
    assert.deepEqual(trace, phase === 'GET' ? ['GET old', 'GET old', 'PUT old'] : ['GET old', 'PUT old', 'GET old', 'PUT old']);
    assert.equal(a.names('blocked_users_v2'), 'concurrent,local');
    assert.equal(a.store.qk_sync_state_v1.baseRev, old.data().rev);
  });
}

test('同步进行中又触发一次拉取（如进入分享页），慢返回的旧云端数据不会把刚上传的改动改回去', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('x')], quark_social_token: 'old' }).at(1);
  await a.sync();
  a.at(10).change('quark_social_token', 'new');
  a.change('blocked_users_v2', []);
  const syncing = a.sync();
  server.slowNextGet = 30;
  const pulled = new Promise((resolve) => a.context.WebDAV.pull(resolve));
  assert.equal((await syncing).ok, true);
  assert.equal((await pulled).ok, true);
  assert.equal(server.data().values.quark_social_token, 'new');
  assert.equal(a.store.quark_social_token, 'new', '本机令牌不被旧云端改回去');
  assert.equal(a.names('blocked_users_v2'), '', '已删除的 x 不会回来');
});

test('拉取（分享页自动保存前）在读完云端并合并后就返回，不等上传完成', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('x')] });
  await a.sync();
  a.change('blocked_users_v2', [user('x'), user('y')]);
  let pulled = false;
  let pulledBeforePut = null;
  server.beforePut = () => { pulledBeforePut = pulled; };
  const result = await new Promise((resolve) => a.context.WebDAV.pull((r) => { pulled = true; resolve(r); }));
  assert.equal(result.ok, true);
  await a.context.CloudSync.chain;
  assert.equal(pulledBeforePut, true, '上传开始前分享页已可继续');
  assert.equal(server.data().blocked.length, 2, '上传仍在后台完成');
});

test('合并 3000 条日志不重复计算指纹，避免卡住页面', async () => {
  const logs = Array.from({ length: 3000 }, (_, i) => ({ url: `https://pan.quark.cn/s/${i}`, title: `t${i}`.repeat(10),
    time: `2026-12-${String(1 + (i % 28)).padStart(2, '0')} 10:${String(i % 60).padStart(2, '0')}:00`, site: 'pan.quark.cn', kind: 'save' }));
  const server = makeServer();
  const a = makeDevice(server, { auto_save_logs: logs });
  await a.sync();
  const cloud = server.data();
  let calls = 0;
  const vm = require('node:vm');
  vm.runInContext('const __orig = syncStableText; syncStableText = (v) => { globalThis.__calls++; return __orig(v); };', a.context);
  a.context.__calls = 0;
  a.context.CloudSync.mergeIntoLocal(cloud);
  calls = a.context.__calls;
  assert.ok(calls < 3000 * 12, `syncStableText 调用 ${calls} 次`);
});

test('服务器不给版本号时，上传前再读一次，仍能正常合并上传', async () => {
  const server = makeServer();
  server.noEtag = true;
  const a = makeDevice(server, { blocked_users_v2: [user('x')] });
  const b = makeDevice(server, { blocked_users_v2: [user('y')] });
  assert.equal((await a.sync()).ok, true);
  assert.equal((await b.sync()).ok, true);
  assert.equal(server.data().blocked.map((u) => u.name).sort().join(','), 'x,y');
});

test('旧版本（schema 3）的云端文件仍能读取，第一次同步按并集合并', async () => {
  const server = makeServer();
  server.write({ schema: 3, values: { blocked_users_v2: [user('old')], quark_social_token: 'cloud' },
    blocked: [user('old')], warning: [], logs: [], options: { autoSave: true, features: { mode: 'cloud' } } });
  const a = makeDevice(server, { blocked_users_v2: [user('local')], quark_social_token: 'mine' });
  assert.equal((await a.sync()).ok, true);
  assert.equal(a.names('blocked_users_v2'), 'local,old');
  assert.equal(a.store.quark_social_token, 'cloud', '首次同步时两边都有的设置以云端为准');
  assert.equal(a.store.qk_feature_options.mode, 'cloud', '旧字段里的功能开关也能读到');
  assert.equal(server.data().schema, 4);
});

test('新设备（本机为空）首次同步自动取回云端数据，不需要手动「云端覆盖本地」', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('cloud')], quark_social_token: 'cloud-token',
    'rpc_active_v1:pan.quark.cn': { rpcId: 'a' } });
  await a.sync();
  const b = makeDevice(server, { 'rpc_active_v1:pan.quark.cn': { rpcId: 'mine' } });
  const result = await new Promise((resolve) => b.context.WebDAV.pull(resolve));
  assert.equal(result.ok, true);
  assert.equal(b.names('blocked_users_v2'), 'cloud');
  assert.equal(b.store.quark_social_token, 'cloud-token');
  assert.equal(b.store.webdav_config.url, 'https://dav.example.test/qk/', 'WebDAV 账号保留');
  assert.equal(b.store['rpc_active_v1:pan.quark.cn'].rpcId, 'mine', '本机专用设置保留');
});

test('新设备首次同步：两边都有的设置以云端为准，新设备只补云端没有的项', async () => {
  const server = makeServer();
  const real = { rpcConfigs: [{ id: 'nas', domain: 'nas.lan', port: '6800' }], downloadPaths: [{ id: 'p', path: '/data' }], rpcPathBindings: {} };
  const a = makeDevice(server, { rpc_helper_settings_v3: real, quark_social_token: 'cloud', qk_feature_options: { x: 1 } }).at(1);
  await a.sync();
  // 新装脚本打开页面时，loadSettings() 已把默认 RPC 设置写进本机，此时修改时间晚于云端。
  const defaults = { rpcConfigs: [{ id: 'local', domain: 'localhost', port: '16800' }], downloadPaths: [{ id: 'd', path: '/downloads' }], rpcPathBindings: {} };
  const b = makeDevice(server, { rpc_helper_settings_v3: defaults, quark_social_token: 'newdev', qk_feature_options: { x: 2, y: 3 },
    blocked_users_v2: [user('n1')] }).at(100);
  assert.equal((await b.sync()).ok, true);
  assert.equal(b.store.rpc_helper_settings_v3.rpcConfigs[0].domain, 'nas.lan', '默认 RPC 设置不覆盖云端真实配置');
  assert.equal(b.store.quark_social_token, 'cloud');
  assert.equal(b.store.qk_feature_options.x, 1, '两边都有的开关以云端为准');
  assert.equal(b.store.qk_feature_options.y, 3, '云端没有的开关由新设备补上');
  assert.equal(b.names('blocked_users_v2'), 'n1', '名单仍按条合并（云端为空时本机条目保留）');
  assert.equal(server.data().values.rpc_helper_settings_v3.rpcConfigs[0].domain, 'nas.lan');
  assert.equal(server.data().values.qk_feature_options.y, 3);
  await a.sync();
  assert.equal(a.store.rpc_helper_settings_v3.rpcConfigs[0].domain, 'nas.lan', '老设备不被改成默认值');

  // 首次同步之后，新设备上的修改照常同步出去。
  b.at(200).change('quark_social_token', 'changed-on-b');
  await b.sync();
  await a.sync();
  assert.equal(a.store.quark_social_token, 'changed-on-b');
});

test('两台新设备同时首次同步（云端还没有文件）不丢任何一边的数据', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('onlyA')] });
  const b = makeDevice(server, { blocked_users_v2: [user('onlyB')] });
  await Promise.all([a.sync(), b.sync()]);
  await a.sync(); await b.sync(); await a.sync();
  assert.equal(server.data().blocked.map((u) => u.name).sort().join(','), 'onlyA,onlyB');
  assert.equal(a.names('blocked_users_v2'), 'onlyA,onlyB');
  assert.equal(b.names('blocked_users_v2'), 'onlyA,onlyB');
});

for (const [label, setup] of [['服务器不给版本号', (s) => { s.noEtag = true; }],
  ['服务器不给版本号且忽略 If-None-Match', (s) => { s.noEtag = true; s.ignoreIfNoneMatch = true; }]]) {
  test(`${label}时 A、B 同时同步，两边新增的都不丢`, async () => {
    const server = makeServer();
    setup(server);
    const a = makeDevice(server, { blocked_users_v2: [user('base')] });
    await a.sync();
    const b = makeDevice(server);
    await b.sync();
    a.change('blocked_users_v2', [user('base'), user('fromA')]);
    b.change('blocked_users_v2', [user('base'), user('fromB')]);
    await Promise.all([a.sync(), b.sync()]);
    await a.sync(); await b.sync(); await a.sync();
    assert.equal(server.data().blocked.map((u) => u.name).sort().join(','), 'base,fromA,fromB');
    assert.equal(a.names('blocked_users_v2'), 'base,fromA,fromB');
    assert.equal(b.names('blocked_users_v2'), 'base,fromA,fromB');
  });
}

test('云端文件不存在时自动用本机数据建立，不需要手动「本地覆盖云端」', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('a')], quark_social_token: 't' });
  const result = await a.sync();
  assert.equal(result.ok, true);
  assert.equal(server.data().blocked.map((u) => u.name).join(','), 'a');
  assert.equal(server.data().values.quark_social_token, 't');
});

test('已有同步基准时，空文件或空壳响应不能当成全量删除', async () => {
  for (const text of ['', '  ', '{}', 'null', '[]', 'false', '{"values":{}}']) {
    const server = makeServer();
    const a = makeDevice(server, {
      blocked_users_v2: [user('keep')], auto_save_logs: [{ url: 'test', title: 'keep' }],
      qk_feature_options: { sound: false }, quark_social_token: 'fixture'
    });
    await a.sync();
    await a.sync(); // 无变化的拉取后，已有基准但不再依赖上一轮上传的版本号。
    const before = a.collect();
    server.text = text;
    server.version++;
    const result = await a.sync();
    assert.deepEqual(a.collect(), before, `本机数据必须保留：${JSON.stringify(text)}`);
    assert.equal(result.ok, true);
    assert.deepEqual(server.data().values, before);
  }
});

test('未知格式不覆盖任一端，有效快照明确清空名单仍正常同步', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('keep')], qk_feature_options: { sound: false } });
  await a.sync();
  await a.sync();
  const snapshot = server.data();
  const puts = server.puts;
  server.write({ message: 'not a snapshot' });
  assert.equal((await a.sync()).ok, false);
  assert.equal(server.puts, puts);
  assert.equal(a.names('blocked_users_v2'), 'keep');
  snapshot.values.blocked_users_v2 = [];
  snapshot.blocked = [];
  server.write(snapshot);
  assert.equal((await a.sync()).ok, true);
  assert.deepEqual(a.store.blocked_users_v2, []);
  assert.equal(a.store.qk_feature_options.sound, false);
});

test('无 ETag 且复读仍为空时保留本机数据，不盲写云端', async () => {
  const server = makeServer();
  server.noEtag = true;
  const a = makeDevice(server, { warning_users_v2: [user('keep')] });
  await a.sync();
  await a.sync();
  const puts = server.puts;
  server.text = '';
  const result = await a.sync();
  assert.equal(a.names('warning_users_v2'), 'keep');
  assert.equal(result.ok, false);
  assert.equal(server.puts, puts);
});

test('云端文件损坏（无法解析）时自动用本机数据重建，之后正常同步', async () => {
  const server = makeServer();
  server.text = '{ broken json';
  const a = makeDevice(server, { blocked_users_v2: [user('a')] });
  const result = await a.sync();
  assert.equal(result.ok, true);
  assert.equal(server.data().schema, 4);
  assert.equal(server.data().blocked.map((u) => u.name).join(','), 'a');
  const b = makeDevice(server);
  await b.sync();
  assert.equal(b.names('blocked_users_v2'), 'a');
});

test('云端读取失败（网络/鉴权错误）时不上传，避免误盖云端', async () => {
  const server = makeServer();
  const a = makeDevice(server, { blocked_users_v2: [user('a')] });
  await a.sync();
  const putsBefore = server.puts;
  const realHandle = server.handle;
  server.handle = (opts) => (opts.method === 'GET' ? { status: 401, responseText: '', responseHeaders: '' } : realHandle(opts));
  a.change('blocked_users_v2', []);
  const result = await a.sync();
  assert.equal(result.ok, false);
  assert.equal(server.puts, putsBefore);
  server.handle = realHandle;
  assert.equal((await a.sync()).ok, true, '恢复后补传');
  assert.equal(server.data().blocked.length, 0);
});

test('界面只保留「立即同步」，已移除本地覆盖云端、云端覆盖本地和撤销按钮', () => {
  assert.doesNotMatch(source, /本地覆盖云端|云端覆盖本地|撤销上次云端覆盖|forcePush|applyMode/);
  assert.match(source, /☁️ 立即同步/);
});
