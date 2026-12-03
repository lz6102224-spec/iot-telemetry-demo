import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createDb } from '../src/db.js';
import { createApp } from '../src/app.js';

let server, base, db;

before(async () => {
  db = createDb(':memory:');
  const app = createApp(db);
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const post = (p, body, headers = {}) =>
  fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const get = (p) => fetch(base + p).then((r) => r.json());

async function newDevice(name = '测试设备') {
  const res = await post('/api/devices', { name, type: 'sensor', location: '测试区' });
  assert.equal(res.status, 201);
  return res.json();
}

describe('设备接入', () => {
  test('注册设备返回 device_key', async () => {
    const d = await newDevice('温湿度-测试');
    assert.ok(d.id > 0);
    assert.match(d.device_key, /^[0-9a-f-]{36}$/);
  });

  test('设备名为空返回 400', async () => {
    const res = await post('/api/devices', { name: '   ' });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'INVALID_NAME');
  });
});

describe('数据上报', () => {
  test('缺少 device_key 返回 401', async () => {
    const d = await newDevice();
    const res = await post(`/api/devices/${d.id}/telemetry`, { metrics: { temperature: 20 } });
    assert.equal(res.status, 401);
  });

  test('正常上报后能查到最新值', async () => {
    const d = await newDevice();
    const ts = Date.now();
    const res = await post(
      `/api/devices/${d.id}/telemetry`,
      { ts, metrics: { temperature: 26.5, humidity: 61 } },
      { 'x-device-key': d.device_key }
    );
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { accepted: 1, rows: 2 });

    const latest = await get(`/api/devices/${d.id}/latest`);
    const temp = latest.metrics.find((m) => m.metric === 'temperature');
    assert.equal(temp.value, 26.5);
    assert.equal(temp.ts, ts);
  });

  test('指标值不是数字返回 400', async () => {
    const d = await newDevice();
    const res = await post(
      `/api/devices/${d.id}/telemetry`,
      { metrics: { temperature: 'hot' } },
      { 'x-device-key': d.device_key }
    );
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_METRICS');
  });

  test('未来时间戳被拒绝（防时钟漂移 / 伪造）', async () => {
    const d = await newDevice();
    const res = await post(
      `/api/devices/${d.id}/telemetry`,
      { ts: Date.now() + 60 * 60_000, metrics: { temperature: 20 } },
      { 'x-device-key': d.device_key }
    );
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_TS');
  });
});

describe('批量上报', () => {
  test('批量写入并返回行数', async () => {
    const d = await newDevice();
    const now = Date.now();
    const samples = [
      { ts: now - 2000, metrics: { current: 11.1 } },
      { ts: now - 1000, metrics: { current: 11.4 } },
      { ts: now, metrics: { current: 11.9 } },
    ];
    const res = await post('/api/telemetry/batch', {
      deviceId: d.id,
      deviceKey: d.device_key,
      samples,
    });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { accepted: 3, rows: 3 });
  });

  test('超过 500 条返回 413', async () => {
    const d = await newDevice();
    const samples = Array.from({ length: 501 }, () => ({ metrics: { current: 1 } }));
    const res = await post('/api/telemetry/batch', {
      deviceId: d.id,
      deviceKey: d.device_key,
      samples,
    });
    assert.equal(res.status, 413);
  });

  test('其中一条非法则整体不写入', async () => {
    const d = await newDevice();
    const res = await post('/api/telemetry/batch', {
      deviceId: d.id,
      deviceKey: d.device_key,
      samples: [{ metrics: { current: 1 } }, { metrics: { current: null } }],
    });
    assert.equal(res.status, 400);

    const latest = await get(`/api/devices/${d.id}/latest`);
    assert.equal(latest.metrics.length, 0, '校验失败时不应留下半截数据');
  });
});

describe('时间序列聚合', () => {
  test('按桶聚合返回 avg/min/max', async () => {
    const d = await newDevice();
    const bucket = 60_000;
    const t0 = Math.floor(Date.now() / bucket) * bucket - 3 * bucket;

    // 同一分钟内写 3 个点，期望聚成 1 个桶，avg = 12
    for (const [i, v] of [10, 12, 14].entries()) {
      await post(
        `/api/devices/${d.id}/telemetry`,
        { ts: t0 + i * 1000, metrics: { current: v } },
        { 'x-device-key': d.device_key }
      );
    }

    const res = await get(
      `/api/devices/${d.id}/series?metric=current&from=${t0}&to=${t0 + bucket - 1}&bucket=${bucket}`
    );
    assert.equal(res.points.length, 1);
    assert.equal(res.points[0].avg, 12);
    assert.equal(res.points[0].min, 10);
    assert.equal(res.points[0].max, 14);
    assert.equal(res.points[0].count, 3);
  });

  test('缺少 metric 返回 400', async () => {
    const d = await newDevice();
    const res = await fetch(`${base}/api/devices/${d.id}/series`);
    assert.equal(res.status, 400);
  });
});

describe('健康检查', () => {
  test('返回设备数与数据行数', async () => {
    const s = await get('/api/health');
    assert.equal(s.ok, true);
    assert.ok(s.devices >= 1);
    assert.ok(s.rows >= 0);
  });
});
