# 泵站振动预测模型 · 联合训练平台（联邦轮训）

多座泵站联合训练一套振动预测模型：**巡检样本留在各站，只上报同结构本地权重**。
平台用 FastAPI 提供联训网页，SQLite 持久化轮次与上报，按各站样本数加权平均合并权重。
联训网页另设**站端回算入口**（`/backcalc`）：巡检员选择本站同格式 CSV，浏览器取当前轮
起始权重逐行预测下一周期振幅；数据与预测只留在站内浏览器，权重取到后断网可算，
分批保存、刷新可按原轮权重续算（详见[第四节](#四站端回算页backcalc巡检员本地预测)）。

## 一、业务规则与实现对照

| 规则 | 实现 |
| --- | --- |
| 站点下载本轮起始权重 | `GET /api/rounds/current/weights`（历史轮 `GET /api/rounds/{n}/weights`），返回 `.npz`，响应头带 `X-Round-No` |
| 上报轮次、站号、修订号、样本数、同结构本地权重 | `POST /api/rounds/{round}/reports`，`multipart/form-data` 字段 `station_id/revision/sample_count/weights` |
| 同站取最大修订号 | 新修订接纳后，该站同轮更小修订号自动置 `superseded`；合并只查各站 `MAX(revision)` 的 `accepted` 行 |
| 原样重传只计一次 | 权重按 SHA-256 内容寻址；同站同修订同哈希返回 `200 action=duplicate`，不新增记录；若同时篡改样本数则退回 `duplicate_conflict` |
| 错轮退回 | 上报轮次 ≠ 当前开放轮次 → `409 wrong_round`，写入 `rejections` 表 |
| 同号异文退回 | 同站同修订号但哈希不同 → `409 revision_conflict`，写入 `rejections` 表 |
| 至少两站才可发布 | 发布时最新已接纳站点数 < 2 → `422 insufficient_stations`，不改动任何数据 |
| 合并期间照常接纳更正 | 全局写锁 + 发布事务 `BEGIN IMMEDIATE`；快照在锁内固定，窗口内到达的更正按提交时刻：生效前完成则纳入，生效后获锁则错轮退回（数据不丢） |
| 按生效前各站最新已接纳权重、对应样本数加权平均 | `weighted_average`，快照（站号/修订/样本数/哈希）固化进新轮 `source_summary`，网页可展开查看所用站号与修订 |
| 发布成功即封轮、以新权重开下一轮 | 同一事务内：旧轮置 `sealed`、写 `round_{n+1}/model.npz`、插入开放的新轮 |
| 发布失败保留现行模型和本轮上报，重启可接着上报或重试 | 失败注入点在任何写操作之前；事务失败 ROLLBACK；全部状态在 SQLite + 权重文件，进程重启自动恢复 |

### 模型与权重结构

- 模型：4 维振动特征（振动有效值/峰值/转速/轴承温度）的线性回归 `y = W·x + b`
- 权重文件：NumPy `.npz`，固定键 `structure="vib-linreg-v1"`、`W(4,)`、`b()`
- 上报前严格校验结构键、形状、dtype、有限性，不符一律 `422 bad_weight` 退回并留痕
- 站端本地训练：岭回归闭式解（`app/model.py::fit_local`），样本不出站

### 存储布局

```
/data（compose 命名卷 fed_data）
├── federated.db            # rounds / reports / rejections 三张表（WAL 模式）
└── weights/
    ├── round_1/
    │   ├── model.npz                       # 该轮起始/发布权重的稳定下载路径
    │   ├── initial_<hash12>.npz            # 内容寻址归档
    │   └── station_PS-01_r1_<hash12>.npz   # 各站各修订上报原文
    └── round_2/model.npz ...
```

## 二、目录结构

```
app/
  model.py                # 模型结构、权重校验、加权平均、站端本地训练
  storage.py              # SQLite 持久化、上报接纳规则、封轮发布事务
  main.py                 # FastAPI 应用与全部 HTTP 接口（含 GET /backcalc 页面路由）
  static/
    index.html            # 联训网页（轮次状态/上报/发布/退回记录/发布来源，含回算入口）
    backcalc.html         # 站端回算页（/backcalc）
    backcalc.js           # 回算核心：CSV 解析、纯 JS 解析 .npz、预测、分批引擎、IndexedDB
    package.json          # 声明 static 下 JS 为 ES 模块（供 Node 直接导入测试）
examples/
  generate_sample_data.py # 生成三站巡检样例 CSV（构建镜像时也会执行）
  station_client.py       # 站端客户端：下载权重→本地训练→上报，仅依赖 numpy+标准库
tests/
  test_federated.py       # 15 项端到端规则测试（含并发交错、失败重试、重启持久化）
  test_backcalc_page.py   # 回算页路由/资产/主页入口，并在有 Node 时自动跑 JS 套件
  js/backcalc.test.mjs    # 回算核心 16 项 Node 测试（真实 NumPy 夹具交叉核对）
  js/make_fixtures.py     # 生成 JS 测试夹具（初始轮 npz、压缩 npz、PS-01 参考预测）
  js/fixtures/            # 上述夹具（随交付物保留，Node 测试可离线运行）
  e2e/backcalc_e2e.mjs    # Playwright 真实浏览器全流程（断网/换轮续算/保存失败/同名异文）
  e2e/advance_round.py    # E2E 辅助：补两站上报并封轮，把平台从第 1 轮换到第 2 轮
Dockerfile / docker-compose.yml / requirements.txt
```

## 三、启动方式（Docker Compose，带样例）

```bash
docker compose up --build -d
# 联训网页：http://localhost:8000/
# 站端回算页：http://localhost:8000/backcalc   （巡检员选 CSV 本地回算，数据不出站）
# 健康检查：http://localhost:8000/api/health
```

镜像构建时已生成三站样例数据（`/srv/examples/data/*.csv`）。在容器内模拟各站：

```bash
docker compose exec fed-platform python examples/station_client.py \
  --base-url http://localhost:8000 --station PS-01 \
  --data examples/data/PS-01_inspection.csv --revision 1
docker compose exec fed-platform python examples/station_client.py \
  --base-url http://localhost:8000 --station PS-02 \
  --data examples/data/PS-02_inspection.csv --revision 1
# 原样重传（幂等）：加 --resend
# 更正（修订号递增，可配 --ridge 产生不同权重）：--revision 2 --ridge 0.5
# 网页上点“封轮发布”，或：
curl -X POST http://localhost:8000/api/rounds/current/publish
```

失败重试演示（一次性开关，失败后自动复位）：

```bash
docker compose exec fed-platform touch /data/PUBLISH_FAIL_ONCE
curl -X POST http://localhost:8000/api/rounds/current/publish   # 500，现场保留
curl -X POST http://localhost:8000/api/rounds/current/publish   # 重试成功
```

### 不用 Docker 的本地运行

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python examples/generate_sample_data.py
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

## 四、站端回算页（`/backcalc`，巡检员本地预测）

联训网页顶部与页头均有「站端回算入口」，打开 `http://localhost:8000/backcalc`
（也可直接访问 `/backcalc.html`）。该页是**零依赖单页 + 一个 ES 模块**，与联训平台
同一个 FastAPI 服务、同一个 Docker Compose 服务 `fed-platform` 提供，`docker compose up`
后即可用，无需额外进程或端口。

### 4.1 业务流程与数据边界

1. 巡检员选择与 `examples/data/PS-0x_inspection.csv` 同格式的 CSV：必需四列
   `vibration_rms, vibration_peak, rpm, bearing_temp`（列顺序不限，按列名匹配）；
   样例里的 `y_next` 是历史实测目标，回算时忽略；支持引号、CRLF、UTF-8 BOM。
2. 页面自动 `GET /api/rounds/current/weights` 取**当前轮起始权重 `.npz`**，
   用内置纯 JS 的 ZIP/NPY 解析器读取 `structure/W/b`（轮次取响应头 `X-Round-No`，
   并校验结构键 `vib-linreg-v1`）；也可点「重新获取」。
3. 浏览器内按 `y = W·x + b` 逐行预测下一巡检周期振幅，每 **25 行一批**。
4. 每批在一个 IndexedDB 读写事务内同时写「批次预测」和「会话进度」；
   **事务提交（保存成功）后进度才前进**；保存失败立即停止并弹出提示，
   此前批次与进度原样保留，可点「重试保存本批」（同批键幂等重写）。
5. 会话以 **CSV 字节 SHA-256** 为身份键，记录原轮次号、原权重 `W/b`、四特征原文、
   已保存行数与各批预测，全部在巡检员浏览器本机（IndexedDB 库 `vib-backcalc`）。
   页面**不向平台上传任何 CSV 或预测**（自测中核对全部请求仅为静态资源与
   `GET /api/health`、`GET /api/rounds/current/weights`）。
6. 权重取到后，已打开的页面断网可继续计算（计算与存储均不依赖网络）。
7. 联网重新打开网页后，任务列表显示每个本机任务的文件、哈希前缀、所用轮次与
   `已保存/总行数`；点「重选原文件续算」会提示选择原文件并监听文件选择框：
   - 重选文件 SHA-256 与保存记录一致 → 从 `done` 位置用**记录中的原轮权重**续算，
     即使平台当前已换轮（页面显示「平台当前第 R′ 轮，续算沿用原第 R 轮权重」）；
   - 同名但内容不同（哈希不符且存在同名旧任务）→ 红色冲突提示，**不能接续**，
     旧记录与进度不被覆盖；用户可显式把新文件「作为新回算任务」用平台当前权重另开；
   - 已完成任务也可在列表直接「下载预测 CSV」（特征原文与预测都在本机）。
8. 全部批次保存完成后「下载预测 CSV」可用，文件名
   `<原文件名>_backcalc_round<R>.csv`，列
   `row_index,vibration_rms,vibration_peak,rpm,bearing_temp,predicted_y_next`
   （预测保留 6 位小数），严格按原始行序。

### 4.2 保存失败演练（页面内置）

回算页「演练工具」折叠面板提供与平台 `PUBLISH_FAIL_ONCE` 同思路的故障注入：

- 「下一批保存失败一次（自动复位）」；
- 「指定批次失败（批次号从 0 起）」——便于在固定批次制造失败以核对进度保留；
- URL 预置：`/backcalc?faultOnce=1`、`/backcalc?faultBatch=2`。

故障在写入 IndexedDB 之前抛出，等价于本地存储不可用/配额失败；真实 IndexedDB
异常走同一条失败路径。

### 4.3 本地手动验证

```bash
# 启动平台（含样例数据由镜像/生成脚本提供；裸跑先 python examples/generate_sample_data.py）
docker compose up --build -d          # 或：uvicorn app.main:app --port 8000
# 浏览器打开 http://localhost:8000/backcalc
# 选择 examples/data/PS-01_inspection.csv（120 行）→ 自动取第 1 轮权重并回算
# 想演练保存失败：展开“演练工具”，选“指定批次失败”，批次号填 2 后再选文件
```

自动化核对：

```bash
# JS 核心 16 项（CSV/NPZ/数值/分批状态机/失败重试/刷新续算/身份规则）
node --test tests/js/backcalc.test.mjs
# Python 侧 20 项（含自动调用上面的 Node 套件）
.venv/bin/pytest tests/ -q
# 真实浏览器全流程（需先 npm i playwright 并安装 chromium；
# 脚本会自行调用 tests/e2e/advance_round.py 推进换轮）
BASE_URL=http://127.0.0.1:8123 E2E_PYTHON=$PWD/.venv/bin/python \
  node tests/e2e/backcalc_e2e.mjs
```

## 五、HTTP 接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 联训网页（含「站端回算入口」卡片与页头链接） |
| GET | `/backcalc` | 站端回算页（`backcalc.html`；`/backcalc.html` 与 `/backcalc.js` 由静态挂载提供） |
| GET | `/api/state` | 当前轮次、全部轮次、本轮上报、各站最新已接纳、退回记录 |
| GET | `/api/rounds/current/weights` | 下载当前轮起始权重（`.npz`，响应头 `X-Round-No`；回算页复用此接口） |
| GET | `/api/rounds/{n}/weights` | 下载指定轮权重 |
| GET | `/api/rounds/{n}/reports` | 某轮全部上报与最新已接纳视图 |
| POST | `/api/rounds/{n}/reports` | 站点上报（表单 + `.npz` 文件） |
| POST | `/api/rounds/current/publish` | 封轮发布（不足两站/失败注入均保留现场） |
| GET | `/api/health` | 健康检查 |

退回响应统一形如 `4xx {"detail":{"reason":"wrong_round|revision_conflict|...","message":"..."}}`。

## 六、实测记录

> 交付环境无 Docker 守护进程、系统 Python 无 pip；以下用 uv 建的 Python 3.11 虚拟环境
> （fastapi 0.115.6 / numpy 2.2.1 / pytest）跑真实 uvicorn 进程与 FastAPI TestClient；
> 浏览器为 Playwright 1.49 自带 Chromium（系统缺库时以 `apt-get download` 拉取 deb、
> `dpkg-deb -x` 解包到临时目录并通过 `LD_LIBRARY_PATH` 注入，未使用 root）。

### 6.1 自动化测试（`pytest tests/`，20 项全部通过）

原联邦训练 15 项全部保持通过（起始权重/结构校验、修订覆盖、幂等、错轮/同号异文、
两站门槛、加权平均独立复算、交错发布、失败注入、重启持久化、历史轮查询、站端全流程）。
新增 `tests/test_backcalc_page.py` 5 项：

1. `GET /backcalc` 200 且含页面关键控件与脚本引用；
2. `/backcalc.js` 以 JavaScript MIME 提供且包含全部核心模块标记；
3. 联训主页 `/` 含 `href="/backcalc"` 入口与「站端回算」文案；
4. 回算页复用的 `/api/rounds/current/weights` 仍返回 `X-Round-No` 与 ZIP(npz) 字节；
5. 环境有 Node 时自动执行 `tests/js/backcalc.test.mjs` 并要求 16 项全过。

### 6.2 回算核心 Node 测试（`node --test`，16 项全部通过）

- 真实 `examples/data/PS-01_inspection.csv`（120 行）解析、四列数值、物理行号；
  SHA-256 与 Python 夹具一致；BOM/CRLF/引号逗号/转义；缺列与非数值逐行报错；
- 用 `app.model.initial_weights()`（种子 20261202）经 Python 生成的**真实 `.npz`**：
  纯 JS ZIP/NPY 解析读出的 `structure/W/b` 与 NumPy 逐元素一致（1e-15）；
  `np.savez_compressed` 的 DEFLATE 条目走 `DecompressionStream('deflate-raw')` 同样通过；
  本地 HTTP 服务验证 `fetchCurrentWeights` 读取 `X-Round-No`；
- 120 行 JS 预测与 Python `W·x+b` 参考值一致（容差 1e-9）；输出 CSV 表头、
  原行序、6 位小数、文件名规则正确；
- 分批引擎：5 批（25×4+20）原子保存、进度 120、批次区间正确；
  **第 3 批注入失败时进度停在 50、仅前两批落库**；放行后同会话重试完成且数值正确；
  **模拟刷新重开**：从 `MemoryStore` 重载会话（仍是第 1 轮权重、done=50）后续算到 120，
  结果全部等于第 1 轮 Python 参考值；暂停在批间生效；
  同名异文哈希不同、命中同名旧任务冲突规则且旧记录不被覆盖。

### 6.3 真实 Chromium 端到端（`tests/e2e/backcalc_e2e.mjs`，24 个核对点全部通过）

对真实 uvicorn（`FED_DATA_DIR=/tmp/bc-e2e/data`，全新第 1 轮）执行：

- **保存失败**：页面自动取到第 1 轮权重；展开演练面板把故障设为「第 3 批失败」后选择
  `PS-01_inspection.csv`，横幅显示第 3 批保存失败，进度文本为 `已保存 50 / 120`，
  「重试保存本批」出现，任务列表显示 `PS-01 · 第 1 轮 · 50/120 · 未完成`；
- **换轮后刷新续算**：关闭页面再开新页面（同一浏览器上下文，IndexedDB 持久）；
  期间运行 `tests/e2e/advance_round.py`——用项目 `station_client.py` 让 PS-01/PS-02
  各训练上报并 `POST /publish`，平台进入**第 2 轮**；重开的页面显示平台第 2 轮、
  自动取到第 2 轮权重，任务列表仍有原第 1 轮 50/120 任务；点「重选原文件续算」
  在真实 filechooser 中重选同一 CSV → 哈希一致 → 自动用**原第 1 轮权重**续算至 120/120，
  页面提示「平台当前第 2 轮，续算沿用原轮权重」；下载
  `PS-01_inspection_backcalc_round1.csv`，与 Python 初始权重参考**120 行逐行一致（5e-7）**；
- **同名异文**：把改了首行特征并追加一行的文件以**同名** `PS-01_inspection.csv`
  选入 → 红色冲突框提示内容哈希不同、不能接续，原 `120/120` 任务与下载按钮完好；
  点「作为新回算任务」后用当前第 2 轮权重跑完 121 行，下载
  `PS-01_inspection_backcalc_round2.csv`，与第 2 轮权重的 JS 参考逐行一致；
- **断网运算**：全新浏览器上下文，在线取到第 2 轮权重后 `context.setOffline(true)`，
  选 `PS-02_inspection.csv`（160 行），断网状态下全部批次保存完成并下载
  `PS-02_inspection_backcalc_round2.csv`，与 `advance_round.py` 导出的第 2 轮权重
  参考 160 行逐行一致；请求记录中无任何非 GET 请求；
- **浏览器重启持久**：`launchPersistentContext` 指定独立配置目录跑完 PS-03（90 行），
  完全关闭 Chromium 后用同一目录重开，任务列表仍显示 `PS-03 · 90/90 · 已完成`；
- 另跑聚焦脚本验证页内「重试保存本批」：一次性故障使首批失败（0/90、开关自动复位），
  点重试后 PS-03 90 行完成，下载 CSV 与第 2 轮权重参考逐行一致，全程无 `pageerror`；
- 联训主页浏览器检查：入口卡片链接 `/backcalc`、当前轮次正常渲染，点击入口跳转
  回算页并自动取权重成功，两页均无 JS 错误。

服务端日志在上述全程无 4xx/5xx（除演练注入发生在浏览器本地，不经过服务端）。

### 6.4 联邦平台原有手测记录（沿用）

- 三站 r1 上报 → PS-01 原样重传返回 `duplicate`（200，未重复计数）；
- 错轮（向第 2 轮）上报 → `409 wrong_round`；
- PS-01 r2 更正 → r1 置 `superseded`；构造同号异文 → `409 revision_conflict`；
- 开 `FED_PUBLISH_FAIL_ONCE=1` 重启 → 发布 500，仍处第 1 轮、4 条上报完整、未生成 round_2 目录；
- 不带开关再重启 → 重试发布成功，第 1 轮封存、第 2 轮开放；
- 2 秒合并窗口内交错提交 PS-02 r2：获锁时已封轮，按错轮退回；发布来源为
  `PS-01 r2(n=120)、PS-02 r1(n=160)、PS-03 r1(n=90)`，共 370 样本，加权结果独立复算一致；
- 第 2 轮单站发布被拒，补齐三站后再次发布进入第 3 轮；
- 第三次重启后状态完整（第 3 轮开放、前两轮 sealed 且来源可查）；
- `GET /` 返回中文联训网页，可查看上报明细、退回记录与每轮发布所用站号/修订。

## 七、未完成项 / 已知边界

1. **本环境未实际执行 `docker compose build/up`**（无 Docker CLI/守护进程）；
   Dockerfile、compose、healthcheck 与卷配置沿用原配置且未改动，回算页只是
   `app/static/` 下随 `COPY app ./app` 进入同一镜像的静态文件 + 同一 FastAPI 路由，
   已用本机 uvicorn 真实进程按相同启动命令验证；仍建议在有 Docker 的机器上
   `docker compose up --build` 后访问 `http://localhost:8000/backcalc` 终验一次。
2. 当前为单进程部署（一把进程内锁串行化写事务 + SQLite WAL）；多副本水平扩展
   需改用数据库行锁/事务级互斥或引入分布式锁。
3. 权重为演示用小型线性模型（`.npz`）；接入真实振动网络时需同步扩展
   `STRUCTURE_KEY` 与 `parse_weights`，并建议增加上报大小限制和站号白名单/鉴权。
4. 接口暂未加认证鉴权与 HTTPS，联训网页与回算页均为无构建单页；生产部署需放反向代理后加鉴权。
5. 失败注入开关（平台侧环境变量/标志文件、回算页演练面板/URL 参数）是演示与演练设施，
   生产配置应保持关闭；回算页的故障规则只作用于浏览器本地存储，不触碰平台数据。
6. 回算进度保存在浏览器 IndexedDB（按来源 origin 隔离）：换浏览器/换设备/清理站点数据
   会丢失任务，需在原浏览器重选原文件续算或重新回算；CSV 未做大小上限与分片，
   面向样例量级（数百行）设计，超大 CSV 建议后续改 Web Worker + 流式分批。
7. “断网可算”覆盖的是**权重已取到后的已打开页面**（已用 `setOffline` 实测）；
   未引入 Service Worker，若要在完全离线状态下**全新打开** `/backcalc`，
   需额外加缓存清单/Service Worker（当前联网重开续算是需求规定路径，已实测）。
8. Playwright E2E 脚本依赖 `playwright` npm 包与 Chromium（未列入 Python
   `requirements.txt`，也未接入 `pytest`）；本交付环境的 Chromium 系统依赖是用
   本地解包 deb + `LD_LIBRARY_PATH` 解决的，常规 CI 用 `npx playwright install --with-deps` 即可。
