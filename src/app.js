import express from 'express';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDevice,
  getDeviceById,
  getDeviceByKey,
  listDevices,
  insertSample,
  latestByDevice,
  series,
  stats,
} from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MAX_BATCH = 500;              // 单次批量上报上限
const CLOCK_SKEW_MS = 5 * 60_000;   // 允许的时钟漂移
const MAX_AGE_MS = 365 * 24 * 3600_000;

const fail = (res, status, code, message) =>
  res.status(status).json({ error: { code, message } });

/** 指标必须是「扁平对象 + 有限数字」，挡住脏数据进库 */
function checkMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
    return 'metrics 必须是对象，如 {"temperature": 26.5}';
  }
  const keys = Object.keys(metrics);
  if (keys.length === 0) return 'metrics 不能为空';
  if (keys.length > 20) return '单条上报的指标数不能超过 20';
  for (const k of keys) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(k)) return `指标名不合法：${k}`;
    const v = metrics[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) return `指标 ${k} 必须是有限数字`;
  }
  return null;
}

/** 时间戳：必须是整数毫秒，不能来自未来，也不能太旧 */
function checkTs(ts, now = Date.now()) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || !Number.isInteger(ts)) {
    return 'ts 必须是整数毫秒时间戳';
  }
  if (ts > now + CLOCK_SKEW_MS) return 'ts 晚于服务器时间，拒绝写入';
  if (ts < now - MAX_AGE_MS) return 'ts 过于陈旧';
  return null;
}

export function createApp(db) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  /* ---------- 健康检查 ---------- */
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, uptime: Math.round(process.uptime()), ...stats(db) });
  });

  /* ---------- 设备接入：注册设备，发放 device_key ---------- */
  app.post('/api/devices', (req, res) => {
    const { name, type = 'sensor', location = null } = req.body ?? {};
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 64) {
      return fail(res, 400, 'INVALID_NAME', 'name 必填，长度 1-64');
    }
    const device = createDevice(db, {
      deviceKey: randomUUID(),
      name: name.trim(),
      type: String(type).slice(0, 32),
      location: location ? String(location).slice(0, 64) : null,
    });
    res.status(201).json(device);
  });

  app.get('/api/devices', (_req, res) => {
    res.json(listDevices(db));
  });

  /* ---------- 数据上报：单条 ---------- */
  app.post('/api/devices/:id/telemetry', (req, res) => {
    const device = getDeviceById(db, Number(req.params.id));
    if (!device) return fail(res, 404, 'DEVICE_NOT_FOUND', '设备不存在');

    // 设备侧凭 key 上报，防止别人往你的设备里灌数据
    if (req.get('x-device-key') !== device.device_key) {
      return fail(res, 401, 'BAD_DEVICE_KEY', 'device_key 校验失败');
    }

    const { ts = Date.now(), metrics } = req.body ?? {};
    const metricErr = checkMetrics(metrics);
    if (metricErr) return fail(res, 400, 'INVALID_METRICS', metricErr);
    const tsErr = checkTs(ts);
    if (tsErr) return fail(res, 400, 'INVALID_TS', tsErr);

    const written = insertSample(db, device.id, ts, metrics);
    res.status(201).json({ accepted: 1, rows: written });
  });

  /* ---------- 数据上报：批量（断网补传场景） ---------- */
  app.post('/api/telemetry/batch', (req, res) => {
    const { deviceId, deviceKey, samples } = req.body ?? {};

    const device = getDeviceById(db, Number(deviceId));
    if (!device) return fail(res, 404, 'DEVICE_NOT_FOUND', '设备不存在');
    if (deviceKey !== device.device_key) {
      return fail(res, 401, 'BAD_DEVICE_KEY', 'device_key 校验失败');
    }
    if (!Array.isArray(samples) || samples.length === 0) {
      return fail(res, 400, 'INVALID_SAMPLES', 'samples 必须是非空数组');
    }
    if (samples.length > MAX_BATCH) {
      return fail(res, 413, 'BATCH_TOO_LARGE', `单次最多 ${MAX_BATCH} 条`);
    }

    // 先整体校验，全部通过才写库：避免半截成功导致设备端重传逻辑混乱
    for (const [i, s] of samples.entries()) {
      const err = checkMetrics(s?.metrics) ?? checkTs(s?.ts ?? Date.now());
      if (err) return fail(res, 400, 'INVALID_SAMPLE', `第 ${i + 1} 条：${err}`);
    }

    let rows = 0;
    for (const s of samples) rows += insertSample(db, device.id, s.ts ?? Date.now(), s.metrics);

    res.status(201).json({ accepted: samples.length, rows });
  });

  /* ---------- 查询：最新值 ---------- */
  app.get('/api/devices/:id/latest', (req, res) => {
    const device = getDeviceById(db, Number(req.params.id));
    if (!device) return fail(res, 404, 'DEVICE_NOT_FOUND', '设备不存在');
    res.json({ device, metrics: latestByDevice(db, device.id) });
  });

  /* ---------- 查询：时间序列（分桶聚合） ---------- */
  app.get('/api/devices/:id/series', (req, res) => {
    const device = getDeviceById(db, Number(req.params.id));
    if (!device) return fail(res, 404, 'DEVICE_NOT_FOUND', '设备不存在');

    const metric = String(req.query.metric ?? '');
    if (!metric) return fail(res, 400, 'INVALID_METRIC', 'metric 必填');

    const to = Number(req.query.to ?? Date.now());
    const from = Number(req.query.from ?? to - 30 * 60_000);
    const bucketMs = Math.max(1_000, Number(req.query.bucket ?? 60_000));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      return fail(res, 400, 'INVALID_RANGE', 'from / to 不合法');
    }

    res.json({
      deviceId: device.id,
      metric,
      from,
      to,
      bucketMs,
      points: series(db, device.id, metric, { from, to, bucketMs: Math.trunc(bucketMs) }),
    });
  });

  /* ---------- 兜底 ---------- */
  app.use('/api', (_req, res) => fail(res, 404, 'NOT_FOUND', '接口不存在'));

  // 统一错误出口：任何未捕获异常都返回结构化 JSON，不把堆栈丢给前端
  app.use((err, _req, res, _next) => {
    console.error('[unhandled]', err);
    fail(res, 500, 'INTERNAL_ERROR', '服务器内部错误');
  });

  return app;
}
