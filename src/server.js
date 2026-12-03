import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDb } from './db.js';
import { createApp } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const PORT = Number(process.env.PORT ?? 3000);
const db = createDb(path.join(dataDir, 'iot.db'));
const app = createApp(db);

app.listen(PORT, () => {
  console.log(`设备数据服务已启动：http://localhost:${PORT}`);
  console.log(`可视化看板：      http://localhost:${PORT}/`);
});
