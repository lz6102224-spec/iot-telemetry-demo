# 设备数据采集与可视化服务

一个最小可运行的物联网后端：**设备接入 → 数据上报 → 存储聚合 → 可视化看板**。

只用 Node 标准能力和 Express，没有原生依赖，也没有前端框架——clone 下来两分钟就能跑通全链路。

![设备数据看板](docs/dashboard.png)

## 这个项目想说明什么

很多"物联网 demo"只做到"能往数据库里写一条数据"。这个项目把一条完整链路拆开，每一段都做了取舍：

- **设备怎么接进来**：注册发 `device_key`，上报带在请求头里校验
- **数据怎么进来**：单条实时上报 + 批量补传两条通道，批量接口先整体校验再写库
- **数据怎么存**：长表结构而不是宽表，按 `(device_id, metric, ts)` 建联合索引
- **数据怎么查**：时间分桶聚合，用整数除法定位桶起点，能走索引
- **数据怎么展示**：原生 SVG 画折线图，不引图表库，离线也能用

## 快速开始

```bash
npm install
npm start                 # http://localhost:3000
```

另开一个终端：

```bash
node scripts/seed.js 2    # 灌 2 小时历史数据，看板立刻有曲线
node scripts/simulator.js # 模拟 2 台设备每 2 秒实时上报
npm test                  # 12 个接口测试
```

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查，返回设备数 / 数据行数 / 最后上报时间 |
| POST | `/api/devices` | 注册设备，服务端发放 `device_key` |
| GET | `/api/devices` | 设备列表 |
| POST | `/api/devices/:id/telemetry` | 单条上报，请求头带 `x-device-key` |
| POST | `/api/telemetry/batch` | 批量上报（断网补传），单次上限 500 条 |
| GET | `/api/devices/:id/latest` | 该设备各指标的最新值 |
| GET | `/api/devices/:id/series` | 时间序列，按 `bucket` 毫秒分桶聚合 avg/min/max |

示例：

```bash
# 1. 注册设备
curl -X POST localhost:3000/api/devices \
  -H 'content-type: application/json' \
  -d '{"name":"冷库温湿度-01","type":"sensor","location":"A 区"}'

# 2. 上报（把返回的 device_key 填进请求头）
curl -X POST localhost:3000/api/devices/1/telemetry \
  -H 'content-type: application/json' \
  -H 'x-device-key: <device_key>' \
  -d '{"metrics":{"temperature":4.8,"humidity":61.2}}'

# 3. 查最近 10 分钟、30 秒一个桶
curl "localhost:3000/api/devices/1/series?metric=temperature&bucket=30000"
```

## 目录

```
src/db.js         建表、索引、CRUD 与聚合 SQL
src/app.js        路由、参数校验、统一错误出口（导出 createApp 供测试）
src/server.js     进程入口
public/index.html 看板（原生 SVG 折线图，无前端框架、无 CDN）
scripts/seed.js   造历史数据
scripts/simulator.js 设备模拟器（支持 --batch 演示补传）
test/api.test.js  node:test 接口测试
```

## 几个可以讲的设计取舍

**1. 为什么 telemetry 表是「长表」而不是宽表**
`(device_id, ts, metric, value)` 四列。宽表（temperature/humidity/current 各一列）在新增指标时要改表结构，长表只要插一行。代价是查询要带 `metric` 过滤——用 `(device_id, metric, ts)` 联合索引覆盖。

**2. 时间分桶为什么用整数除法**
`CAST(ts / ? AS INTEGER) * ?`，ts 是毫秒整数，除以桶宽再乘回去天然得到桶起点，不用格式化字符串、不用日期函数，能走索引且可移植。

**3. 批量上报为什么先整体校验再写库**
设备端重传逻辑依赖「要么全成功要么全失败」。半截成功会让设备不知道该补哪几条。校验不通过直接 400，一条都不写。

**4. 为什么拒绝未来时间戳**
设备时钟漂移或伪造数据会把曲线拉歪，且会污染「最新值」查询。允许 5 分钟偏差，超出直接拒。

**5. 为什么 device_key 放在请求头而不是 body**
上报接口的 body 是业务数据，鉴权信息属于传输层；同时方便在网关/反向代理层统一校验。

## 已知限制（面试被问到时主动说，比被问出来好）

- 目前是 HTTP 上报，真实设备更多走 **MQTT**，需要加一个 broker 和订阅端做协议转换
- SQLite 单机够用，数据量上去要换时序库（InfluxDB / TDengine / TimescaleDB）
- 没有做设备在线状态判定（需要心跳 + 超时窗口）
- 没有鉴权体系，`device_key` 是最简方案，生产环境应换成签名 + 时效
