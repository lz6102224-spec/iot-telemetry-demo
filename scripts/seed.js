/**
 * 造一批历史数据，让看板一打开就有曲线（也顺带演示批量接口）。
 * 用法：node scripts/seed.js [小时数]
 */
const BASE = process.env.API ?? 'http://localhost:3000';
const HOURS = Number(process.argv[2] ?? 2);
const STEP_MS = 30_000;   // 每 30 秒一个点

const DEVICES = [
  { name: '冷库温湿度-01', type: 'sensor', location: '番禺仓库 A 区',
    metrics: { temperature: { base: 4, amp: 1.2, noise: 0.15 }, humidity: { base: 62, amp: 6, noise: 1.5 } } },
  { name: '空压机电流-01', type: 'meter', location: '番禺车间 2 号线',
    metrics: { current: { base: 12.5, amp: 3, noise: 0.4 }, voltage: { base: 380, amp: 6, noise: 1.2 } } },
];

const api = async (p, init) => {
  const res = await fetch(BASE + p, { headers: { 'content-type': 'application/json' }, ...init });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
};

const devices = await api('/api/devices');

for (const cfg of DEVICES) {
  let device = devices.find((d) => d.name === cfg.name);
  if (!device) device = await api('/api/devices', { method: 'POST', body: JSON.stringify(cfg) });

  const now = Date.now();
  const samples = [];
  for (let t = now - HOURS * 3600_000; t <= now; t += STEP_MS) {
    const metrics = {};
    for (const [key, m] of Object.entries(cfg.metrics)) {
      // 慢周期正弦 + 高频抖动，曲线看起来像真实工况
      const wave = Math.sin(t / 900_000 + key.length) * m.amp + Math.sin(t / 120_000) * m.amp * 0.25;
      metrics[key] = Number((m.base + wave + (Math.random() - 0.5) * 2 * m.noise).toFixed(2));
    }
    samples.push({ ts: t, metrics });
  }

  for (let i = 0; i < samples.length; i += 200) {
    await api('/api/telemetry/batch', {
      method: 'POST',
      body: JSON.stringify({ deviceId: device.id, deviceKey: device.device_key, samples: samples.slice(i, i + 200) }),
    });
  }
  console.log(`${device.name}: 写入 ${samples.length} 个采样点（${HOURS} 小时）`);
}

console.log('完成，打开 http://localhost:3000 查看');
