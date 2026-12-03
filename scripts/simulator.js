/**
 * 设备模拟器：模拟若干台设备，每 2 秒向服务端上报一次数据。
 * 用法：
 *   node scripts/simulator.js                # 默认 2 台设备，2 秒一次
 *   node scripts/simulator.js --interval 500 # 改上报频率
 *   node scripts/simulator.js --batch        # 走批量接口（模拟断网补传）
 */
const BASE = process.env.API ?? 'http://localhost:3000';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const INTERVAL = Number(arg('interval', 2000));
const USE_BATCH = process.argv.includes('--batch');

const DEVICES = [
  {
    name: '冷库温湿度-01',
    type: 'sensor',
    location: '番禺仓库 A 区',
    metrics: {
      temperature: { base: 4.0, amp: 1.2, noise: 0.15, unit: '℃' },
      humidity: { base: 62, amp: 6, noise: 1.5, unit: '%' },
    },
  },
  {
    name: '空压机电流-01',
    type: 'meter',
    location: '番禺车间 2 号线',
    metrics: {
      current: { base: 12.5, amp: 3.0, noise: 0.4, unit: 'A' },
      voltage: { base: 380, amp: 6, noise: 1.2, unit: 'V' },
    },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, {
    headers: { 'content-type': 'application/json' },
    ...init,
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

/** 同一台设备重复启动模拟器时复用已有设备，避免库里堆一堆同名设备 */
async function ensureDevice(cfg) {
  const list = await api('/api/devices');
  const hit = list.find((d) => d.name === cfg.name);
  return hit ?? api('/api/devices', {
    method: 'POST',
    body: JSON.stringify({ name: cfg.name, type: cfg.type, location: cfg.location }),
  });
}

function sample(cfg, t) {
  const metrics = {};
  for (const [key, m] of Object.entries(cfg.metrics)) {
    const wave = Math.sin(t / 20_000 + key.length) * m.amp;
    const noise = (Math.random() - 0.5) * 2 * m.noise;
    metrics[key] = Number((m.base + wave + noise).toFixed(2));
  }
  return metrics;
}

const devices = [];
for (const cfg of DEVICES) {
  const d = await ensureDevice(cfg);
  devices.push({ cfg, device: d });
  console.log(`设备就绪  #${d.id}  ${d.name}  key=${d.device_key.slice(0, 8)}…`);
}

console.log(`开始上报，间隔 ${INTERVAL}ms，模式：${USE_BATCH ? '批量' : '单条'}\n`);

let round = 0;
for (;;) {
  round += 1;
  const ts = Date.now();

  for (const { cfg, device } of devices) {
    const metrics = sample(cfg, ts);
    try {
      if (USE_BATCH) {
        const samples = Array.from({ length: 5 }, (_, i) => ({
          ts: ts - (4 - i) * INTERVAL,
          metrics: sample(cfg, ts - (4 - i) * INTERVAL),
        }));
        await api('/api/telemetry/batch', {
          method: 'POST',
          body: JSON.stringify({ deviceId: device.id, deviceKey: device.device_key, samples }),
        });
        console.log(`#${round} ${device.name} 批量补传 5 条`);
      } else {
        await api(`/api/devices/${device.id}/telemetry`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-device-key': device.device_key },
          body: JSON.stringify({ ts, metrics }),
        });
        console.log(`#${round} ${device.name}`, metrics);
      }
    } catch (err) {
      console.error(`#${round} ${device.name} 上报失败：`, err.message);
    }
  }

  await sleep(INTERVAL);
}
