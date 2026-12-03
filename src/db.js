import { DatabaseSync } from 'node:sqlite';

/**
 * 建库 + 建表 + 建索引。
 * 传 ':memory:' 用于单元测试，传文件路径用于本地运行。
 */
export function createDb(file = 'data/iot.db') {
  const db = new DatabaseSync(file);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS devices (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      device_key  TEXT    NOT NULL UNIQUE,
      name        TEXT    NOT NULL,
      type        TEXT    NOT NULL DEFAULT 'sensor',
      location    TEXT,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS telemetry (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      ts        INTEGER NOT NULL,
      metric    TEXT    NOT NULL,
      value     REAL    NOT NULL
    );

    -- 覆盖「按设备 + 指标 + 时间范围」的查询，是这张表唯一的访问路径
    CREATE INDEX IF NOT EXISTS idx_telemetry_device_metric_ts
      ON telemetry(device_id, metric, ts);
  `);

  return db;
}

/* ---------------- devices ---------------- */

export function createDevice(db, { deviceKey, name, type = 'sensor', location = null }) {
  const info = db
    .prepare(
      `INSERT INTO devices (device_key, name, type, location, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(deviceKey, name, type, location, Date.now());

  return getDeviceById(db, Number(info.lastInsertRowid));
}

export function getDeviceById(db, id) {
  return db.prepare(`SELECT * FROM devices WHERE id = ?`).get(id) ?? null;
}

export function getDeviceByKey(db, deviceKey) {
  return db.prepare(`SELECT * FROM devices WHERE device_key = ?`).get(deviceKey) ?? null;
}

export function listDevices(db) {
  return db.prepare(`SELECT * FROM devices ORDER BY id ASC`).all();
}

/* ---------------- telemetry ---------------- */

/**
 * 一个采样点 = 同一时刻的多个指标（temperature / humidity / current ...）。
 * 入库时拆成多行，写入过程包在一个事务里：要么全成功，要么全回滚。
 */
export function insertSample(db, deviceId, ts, metrics) {
  const stmt = db.prepare(
    `INSERT INTO telemetry (device_id, ts, metric, value) VALUES (?, ?, ?, ?)`
  );

  db.exec('BEGIN');
  try {
    for (const [metric, value] of Object.entries(metrics)) {
      stmt.run(deviceId, ts, metric, value);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return Object.keys(metrics).length;
}

export function latestByDevice(db, deviceId) {
  return db
    .prepare(
      `SELECT metric, value, ts
         FROM telemetry t
        WHERE device_id = ?
          AND ts = (SELECT MAX(ts) FROM telemetry WHERE device_id = ?)`
    )
    .all(deviceId, deviceId);
}

/**
 * 时间分桶聚合：bucket 毫秒内的平均值 / 最小值 / 最大值。
 * ts 是整数毫秒，用整数除法天然完成分桶，不需要字符串格式化。
 */
export function series(db, deviceId, metric, { from, to, bucketMs = 60_000 }) {
  return db
    .prepare(
      `SELECT CAST(ts / ? AS INTEGER) * ? AS bucket,
              ROUND(AVG(value), 3) AS avg,
              ROUND(MIN(value), 3) AS min,
              ROUND(MAX(value), 3) AS max,
              COUNT(*)             AS count
         FROM telemetry
        WHERE device_id = ? AND metric = ? AND ts >= ? AND ts <= ?
        GROUP BY bucket
        ORDER BY bucket ASC`
    )
    .all(bucketMs, bucketMs, deviceId, metric, from, to);
}

export function stats(db) {
  const devices = db.prepare(`SELECT COUNT(*) AS c FROM devices`).get().c;
  const rows = db.prepare(`SELECT COUNT(*) AS c FROM telemetry`).get().c;
  const last = db.prepare(`SELECT MAX(ts) AS t FROM telemetry`).get().t;
  return { devices, rows, lastTs: last ?? null };
}
