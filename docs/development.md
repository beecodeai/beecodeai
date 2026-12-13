# 开发指南

测试环境、提交惯例与日常开发约定。部署与发布见 [release-build.md](./release-build.md)、[deployment-runbook.md](./deployment-runbook.md)、[deploy-daemon.md](./deploy-daemon.md)。

界面 / 原型改动按 `beecodeai-design` 技能的原型规范。

## 测试

### 测试指标

- 全量门禁并采集指标：`node deploy/test-metrics.mjs run`（server 段需要先 source 本地 PostgreSQL 凭据）。默认 daemon → server → webapp → deploy 串行执行，产物在 `tmp/test-metrics/<时间>-<sha>/`：`phases.json`、`tests.jsonl`、`files.jsonl`、`tests.csv`、`report.md`。
- 夜间多跑一段（浏览器 e2e、e2e 相关「死测试」、并发双环境验收、桌面端 node/rustfmt/Rust 测试、真实模型验收）：加 `--nightly`（`ci-host.yml` 用的就是它）。这段刻意不进各模块的 `check`：本地 `npm run check` 保持快，PR 门禁也不吃这几分钟。
  - 真实模型验收（`webapp acceptance:webapp-e2e`）读 `BEECODEAI_ACCEPTANCE_ENV_FILE`，默认 `~/.beecodeai-ci/acceptance.env`（0600，用 `beecodeai credential use --id 1` 物化的 env 文件直接拷过去即可）。文件不存在时该阶段记 `skipped（缺少 …）`；失败只进报告、不阻断门禁（provider 抖动不代表产品回归）。
- 重新生成报告 / 与上次对比：`node deploy/test-metrics.mjs report --run <目录> [--compare <目录>]`；对比列出状态翻转（flaky 候选）与耗时变化超过 max(200ms, 20%) 的用例。
- 口径：一个用例一行（模块/层/领域/文件/套件/用例/状态/耗时）；阶段记录墙钟、退出码、CPU、峰值内存（Linux）。不改变任何测试行为。

### 测试价值

- 逐条损失档在 `deploy/test-values.jsonl`：`module` / `file` / `fullName` / `level`（L1–L4）/ `failureMode`。L 是「这条测试挡住的故障漏到生产会损失多少」，按年收入 100 万锚定：L1 3%、L2 0.5%、L3 0.05%、L4 0.005%。未标注的用例按价值 0 计，不继承默认档。
- 复现分三步，三步必须指向**同一份基线目录**（目录名任意，用同一路径即可）：
  1. 采基线：`node deploy/test-metrics.mjs run --modules daemon,server,webapp --out tmp/metrics-baseline`（server 段先 `set -a; source <PG 凭据>; set +a`）。产物 `tests.jsonl` / `files.jsonl` / `phases.json` / `meta.json`；`meta.json` 的 `sha` 就是这次基线对应的 main 提交。
  2. 采覆盖：`node deploy/coverage-collect.mjs collect --out tmp/coverage --metrics tmp/metrics-baseline --parallel 2`。每个测试文件单独跑一次，只采运行时真正加载的源码行；产物 `tmp/coverage/runs/<模块>/<hash>.json`，采集失败的写 `failures.json`，不当作「没有覆盖」。
  3. 出榜：`node deploy/test-value-report.mjs --out tmp/value-report --metrics tmp/metrics-baseline --coverage tmp/coverage [--budget 50000] [--gates-per-year 10000] [--machine-cost-per-hour 0.5]`；产物 `values.csv`（每行带 `source`：single / double / arbitrated）与 `report.md`。
  - 前两步的输入缺任何一项（`tests.jsonl` / `files.jsonl` / `phases.json` / `meta.json`）或一条覆盖率都没读到，出榜会直接失败并提示该跑哪一步——不静默出空榜，也不静默少算成本。
- 基线是快照，报告头部会写 `meta.json` 的 sha。用例改名、删除、依赖升级都会让标签与覆盖对不上；换基线必须重跑第 2、3 步，不能拿旧覆盖配新用例清单。
- 改名测试的 PR 要在同一提交里同步 `deploy/test-values.jsonl` 的 `fullName` 与 `failureMode` 里的旧事实，并用真实用例名核对 0 孤儿 / 0 未标注，不要留给重跑基线。
- 口径：价值 = 风险预算 B × 份额；份额 = 该用例覆盖的每行（它自己的损失档 ÷ 覆盖该行的用例数）之和 ÷ 全部用例同一项之和。被 k 条用例覆盖的行各记 1/k；另给「唯一覆盖下界」（只被该测试文件覆盖的行），用来判断删掉是否真的少一层保护。门禁项（format/lint/typecheck 等）不参与分摊，只在报告里单列成本。
- 缺口与孤儿：没有任何测试覆盖的源码不折算成金额，只列零覆盖文件与行数；标签 id 对不上本次基线用例清单的，列为「孤儿标签」——基线之后改名/删除的用例会落到这里，需要重跑基线再合并。
- 已知近似：覆盖按测试文件采集，同一文件内的用例共享同一批覆盖行；覆盖 ≠ 断言，顺带执行会被计入；B、年门禁次数、机器单价是可调假设，只影响金额、不影响排序。标签本身有误差：全量双标完全一致 74.7%、独立 holdout 86.0%（±1 均 ≥98%），中间行可能差一档，头尾结论比中间行可靠。

### server（PostgreSQL 18）

- 测试凭据来自 credential `BeeCodeAI 本地 PostgreSQL`（PG_DATABASE_URL 管理 / PG_APP_DATABASE_URL 宿主 app / PG_SHARED_APP_DATABASE_URL 容器 app）；env 文件变量不带 export，须 `set -a; source <env>; set +a`。缺 PG_DATABASE_URL 时 server 测试整批挂且报错藏在 fixture 里，勿误判为代码回归。
- 建/删库：`bun run db:provision -- create|drop run <id>`（库名白名单 `^beecodeai_[a-z0-9_]{1,51}$`）。
- `tests/business/*` 的 `rpc()` 是真实集成（随机端口 listen + fetch + 每用例隔离 PG 库），复核真实链路可直接跑 focused business 测试，不必另起完整 Server。
- webapp 真实 acceptance：`npm run acceptance:webapp-e2e -- --acceptance-env-file=<绝对路径>`，Key 复用 llm-apikey.env（0600）；部署模块回归（仓库根运行）：`node --test deploy/*.test.mjs deploy/ci/*.test.mjs deploy/acceptance/tests/*.test.mjs`；人侧 RPC 合同 `node deploy/check-rpc-contract.mjs`。部署 shell 不写 mock 单测，按 docs/deployment-runbook.md 在真实 VM/Docker 验收。

### daemon

- 测试三层归属见 `daemon/vitest.test-files.ts` 清单（unit 默认 / node-compat / bun-integration）；单跑指定文件先确认属于哪层再选 config，传错报 "No test files found"。unit 清单内文件也可能 import bun:sqlite，须用 package.json 脚本（bun runtime）跑，不自己拼 bunx。
- node-compat 层 worker-bootstrap 测试先 `bun run build` 产出 dist/，否则环境性失败易误判为代码问题。
- 测试通过真实 production CLI（仅 dist）启动：dist 必须先在测试 setup 构建；不得为测试把生产 bin 回退到 tsx/source；build 出现 error / signal / 非零退出一律 fail-closed。
- bun:sqlite 相关生产语义（checkpoint、WAL、事务、分页、只读锁等）必须用真实 Bun 测试验证，不得 alias 回 better-sqlite3 作为默认门禁。

### webapp

- 两个 e2e 是独立命令且常被漏跑：`npm run test:e2e`（Playwright，已 build 的 dist）与 `npm run acceptance:webapp-e2e`；三模块本地验收 `npm run acceptance:local` 预置一台真实 daemon 电脑，离线态可经 UI 创建第二台。命令与数据播种见 `webapp/README.md`。就绪行 `LOCAL_ACCEPTANCE_READY` 是 JSON、`runtime-section` 终态文案 `v{version}`，截图等待条件勿用加载态文案。
- 本地三模块验收环境与宿主共用 `~/.local` 运行时目录：在其中触发 Runtime 安装/重装会真实改写宿主运行时（重装 DeepSeek Harness 会替换承载会话的 Agent 运行时，导致 Agent 不可用）。验证 Runtime 安装/重装请在隔离虚拟机进行，或只操作与宿主 Agent 无关的 Runtime。
- 本地开发与生产同源：`npm run dev` 把 `/api`（含 WebSocket）、`/dl` 代理到 `BEECODEAI_SERVER_URL`（默认 `http://127.0.0.1:9630`）；未保存服务器地址时页面按自身 origin（9380）访问接口，不需要为开发放行 CORS 来源。连别的 Server 只改这个变量；已保存的地址仍按原逻辑直连，不走代理。
- 真实 Server 容器浏览器 E2E（生产部署验证）：

      BEECODEAI_SERVER_URL=http://<host>:9630 \
      BEECODEAI_SERVER_DEPLOYMENT=<代号> \
      npm --prefix webapp run test:e2e:server -- \
        --human-env-file=/secure/human.env \
        --server-env-file=/secure/beecodeai-server.env

### 通用

- 断言端口关闭用 node:net 直连断言 ECONNREFUSED——本机 HTTP 代理会把 loopback 连接拒绝转成 502 响应，fetch().rejects 断言在本机失效。
- 三模块并发跑会 CPU 争用出超时类 flake；复核以串行为准，单个超时 / hook（如 `afterEach`）失败先隔离重跑（通过记并发 / 资源争用类 flake、不作 blocking），仍失败再按回归，既有坏测试用 main 基线差分判恶化。

- 顶层模块只有 `daemon` / `server` / `webapp` / `deploy` 四个，彼此严格禁止 import（源码、测试、构建脚本都算）；跨模块只走子进程/CLI、HTTP/WS 或进程间文件（env/marker/JSON）。测试数据随属主模块存放，跨模块只按路径读取。断言与口径见 `webapp/tests/e2e/system-boundaries.test.mjs`，随 `webapp npm run test:acceptance:local` 执行。

### 安装器验收（只验当前代码库）

安装器（`deploy/installer/install-quick.sh`）的验收只验当前代码库：`deploy/install-quick.test.mjs` 用构建同款 `renderInstallScript` 组装（内联 `installer/*.sh`）后，用临时 HOME + PATH 替身跑真实脚本，不连正式站点、不依赖云端或线上部署；上报 origin 覆盖到本地监听，接口不可用也要求安装成功。真实 Docker / systemd 行为在干净 VM 上用本机资源验（本地镜像仓库 + 当前代码构建的 daemon 制品）。

## 前端

### React key

`key` 表达组件实例身份，不表达数据版本。同一个 key 下，组件本地状态（输入、上传、滚动、弹层）必须继续有效；key 变化会把这些状态全部丢掉。

- 列表项用稳定业务主键（服务端 id / 自然键），同层唯一。不要用 `index`，除非列表静态、不重排且无内部状态（骨架屏、固定列、只读文档片段）；这类例外保留 Biome `noArrayIndexKey` 注释说明。
- 不要把数据字段直接拼进 key 当刷新开关：`status`、`workflowStage`、`updatedAt`、`title`、`finishedAt` 等。回前台、重连、轮询不能让正在编辑的组件重挂载。
- 只有某个离散边界确实使本地状态失效时，才把边界并入 key，并收敛成一个有名字的模式。例：任务编辑页的实例是「任务 + 生命周期」——`taskLifecycle` 为待办 / 进行中 / 已关闭；key 用 `${task.id}:${taskLifecycle(task)}`，阶段变化不重挂载，生命周期变化才重建表单。代码旁写清为什么这里必须丢。
- 不为了刷新数据改 key；数据用 props / effect 更新。

自查三问：去掉 key 会怎样？key 变化时丢什么？刷新 / 重连时它会不会变？

## 依赖覆盖（overrides）

三个组件各自独立 lockfile，同名包要分别升级、分别验证。下面这些传递依赖被固定在修复版本上（多数是因为上游还锁着有公告的旧版）。删掉覆盖会让夜间依赖门禁重新变红，改之前先看原因；上游发布修正版后可以移除。

| 组件 | 覆盖 | 原因 |
|---|---|---|
| webapp | `nanoid@3` → 3.3.20 | postcss 链上还有 3.x 副本；直接依赖已升 5.x |
| webapp | `source-map-js` → 1.2.2 | vite→postcss、jsdom→css-tree 各自带副本 |
| webapp | `undici` → 7.30.2 | jsdom 的 `^7`；升 jsdom 31 会带进 undici 8，收益不成比例 |
| webapp | `browserslist` → 4.29.5、`baseline-browser-mapping` → 2.11.35 | @babel/core（dev）传递，父包没有修复版本 |
| webapp | `postcss-selector-parser` → 6.1.5 | @tailwindcss/typography 精确锁 6.0.10 |
| webapp | `rimraf` → 6.1.4 | @capacitor/cli 的 `^6.0.1` 允许；6.1.4 自带 glob 14 / minimatch 11，一并修掉 cli 链 |
| webapp | `katex` → 0.18.11（mermaid、rehype-katex、micromark-extension-math） | 三者声明 `^0.16`，不含修复版；统一到一份 |
| webapp | `zod` → 4.6.7（document-schema.js） | 上游精确锁 4.4.3，修复从 4.6.6 起 |
| server/daemon | `vite` → 8.3.6 | vitest 的传递依赖；项目没有直接依赖 |
| server/daemon | `source-map-js` → 1.2.2 | vite→postcss |
| server/daemon | `esbuild` → 0.25.12（@esbuild-kit/core-utils） | drizzle-kit 的旧 loader 锁 `~0.18.20` |
| daemon | `@modelcontextprotocol/sdk` → 1.32.2、`@hono/node-server` → 2.1.6 | 三个 agent SDK 的声明范围允许；不升 SDK 大版本（有精确版本补丁） |
| daemon | `express` / `body-parser` / `proxy-addr` / `qs` / `ip-address` / `fast-uri` | MCP SDK 的 express/ajv 链，声明范围允许修复版 |
| daemon | `zod` → 4.6.7（@qwen-code/sdk） | SDK 声明 `^3.25`；公告区间把 3.x 也算进去，但漏洞代码在 zod 4，嵌套副本只服务类型 |

## 数据库迁移（server）

- 迁移链在 2026-11-22（任务 45036）整合为一条基线 `0000_canonical-postgresql.sql`（由 `schema.ts` 全量生成，只含结构、无 DML、无业务名）。**默认只追加迁移**：结构变更只改 `server/src/db/schema.ts`，在 `server/` 执行 `bunx --bun drizzle-kit generate` 生成下一条迁移；日常不改写已合入 main 的迁移。重建基线是一次性整理，不是常规做法。
- 没发版/没部署的迁移要清理时，直接撤销：删迁移文件，把 `_journal.json` 回退到原条目，不折叠进基线。重建基线时只折叠已发版的迁移，新基线 `when` 用被折叠链最后一条（即部署库 `__drizzle_migrations.created_at` 的锚点）；不要把没发版迁移的时间当 `when`——调大会让停在旧锚点的库重放基线（建表冲突、启动失败）。重建后继续正常追加迁移。上线后不再例行重建，确需重建由 review 确认部署影响。
- `bun run db:check` 对已合入迁移的删除/改写只打印警告（列出改动与基线 `when` 是否调大），不判失败：门禁能识别「改了」，判断不了「该不该改」，由 review 确认后放行。真正 fail 的是结构性问题：迁移链跑出的结构与 `schema.ts` 不一致、快照不新鲜/缺失、链尾不对。纯仓库/git 校验以 `origin/main` 为锚，不读已部署数据库（需本地已有 `origin/main`）；新增迁移、追加 journal 条目、替换链尾快照正常放行。
- `generate` 以 `meta/` 链尾快照为基线做增量 diff；例行结构变更直接 generate 即可。只有做「基线整合/重建」时才把 `server/drizzle/` 清空后再 generate 以得到全量基线（一次性动作，需 review）。`meta/` 只保留链尾一份快照：generate 后删掉上一版，避免每次迁移多出约 3k 行全量 diff。
- 仅「对账 / 数据迁移」允许手写 SQL，且必须 `bun run db:check` 全绿并经 review 认可；`bun run db:check`（属于 `bun run check`；命令 `set -a; source <PG env>; set +a; bun run db:check`）从 `0000` 迁移到最新，与 `schema.ts` 直接建库结果做 `pg_catalog` **结构级比对**，校验链尾快照唯一且新鲜，并内置阳性对照（注入差异必须报错）；有差异打印 `only-migrations` / `only-schema`。
- **纯数据迁移（结构不变）不重新生成快照**：复制上一版快照并改名为 `${新 tag}_snapshot.json`，只改 `id`（新 UUID）与 `prevId`（上一版 id），删除旧快照；不要重新序列化生成，否则键序变化会带来几百行无关 diff、掩盖真正的改动。迁移按 `_journal.json` 的 `when` 与 `__drizzle_migrations` 比较，同一个库只执行一次；迁移本身仍应可重复执行，作为安全网。
- **破坏性迁移（DROP TABLE / DROP COLUMN）回滚要实测 ORM 生成的 SQL**：旧 binary 回退依赖部署前 DB 备份——drizzle 会把 `select({ agent: agents })` 展开成含被删列的显式清单，未恢复备份即 `42703`（删表 `42P01`）；回滚口径写成「恢复 DB 备份 + 回退镜像」绑定，判据用 `.toSQL()` 实测，不凭印象。
- **基线重建/撤销后的验收**：至少独立复跑三项——PR HEAD 的 `db:check`；用部署形状的库（迁移记录停在旧锚点）换新代码启动，确认不重放、结构与数据不变；新基线建库换旧代码确认不重放。
- **「清理残留」类验收的 grep 口径**：覆盖英文标识符、语义等价的本地词与大小写变体（例 `rg -ni 'memoryPool|记忆池' server/src daemon/src webapp/src`）；豁免范围（不可改的历史迁移、docs 历史文本、必需的负向断言 / fixture）写死在提案里。

## 送审门禁

`request-review` 前，除各模块聚合门禁（server `bun run check`、daemon `bun run check`、webapp `npm run check`）外，还必须逐条满足以下自查项：

- **PR 门禁（自动）**：PR 打开 / 更新时自动跑 `.gitea/workflows/pr-gate.yml`（目标 60 秒内完成）：四模块格式 / lint / 类型、server + daemon `db:check`、死代码门禁（knip）、开源检查（密钥 / 个人邮箱 / 私有词表）。deploy 单测与 RPC 契约检查在夜间全量门禁跑。红了不得送审；结论以 PR 上的检查状态为准，不看日志尾部。需要重跑：`tea actions workflows dispatch pr-gate.yml --ref <分支>`。
- **行数关（PR 门禁内）**：新增文件 ≤500 行，已超限文件单次净增 ≤100 行；拆文件优先，不要为压 diff 重排既有文件。本地先跑：`BASE_REF=main node deploy/quality/run-quality-gate.mjs --repo . --report-only-length --base-ref origin/main`。
- **合并态全量门禁**：PR 落后 main，或 main 已含迁移 / 数据模型 / 密文字段变更时，必须在「本分支 + 最新 main」的合并态跑全量门禁，不能只看 GitHub 的 `mergeable` / 文件无重叠——`mergeable` 只证明文本可合，不证明合并后的 schema 与代码自洽。测试夹具不得硬编码可能被迁移删除或加密的列 / 字段，改用与迁移同步的 helper。合并态门禁结果（跑了哪些模块、是否全绿）写进送审评论。
  - 反例：main 删列 / 加密字段后，测试夹具仍硬编码旧列 / 明文，分支单测全绿、合并后才红。
- **门禁退出码不得被管道吞掉**：门禁命令不得用管道尾部取退出码，必须以真实退出码为准（合法管道仍可用）；显式核对退出码，或用 `set -o pipefail`。
  - 反例：`bun run lint 2>&1 | tail` 的退出码取自 `tail`（恒 0），掩盖 lint 失败。
- **实现前逐条对照已批准合同**：动手前逐条对照已批准提案的逐字约定（CLI 参数名 / 默认值 / 错误行为，接口字段与错误码，数据模型等）；必须偏离时，先在任务评论提出变更与理由并取得确认，再改代码，不得自行发挥或夹带。送审评论须写明对照结论（逐条一致，或列出已确认的偏离项）。偏离项要逐条写清哪一处、变了什么、为什么无害（例如为什么身份稳定、为什么触发时机不变），不能只写结论。
  - 反例：定稿 `--env-text ''` 忽略并提示用 `--clear-env`，送审版把空串映射成清空，被 reviewer `request-changes`。
  - 反例（task 45681）：验收文档列了 8 处依赖变化并自称穷尽，复核时发现还漏了 1 处 effect 与 2 个从内联 onClick 提取的回调，被退回补齐。
- **送审前逐条对照提案的验证方式**：把已批准提案里写的每条「验证方式」映射到具体测试用例或真实验收证据并逐条核对；改动的面必须有对应覆盖，缺一条不送审。提案 / 送审评论里声明的每条测试 / 证据，必须能在 diff 或验收文档里指到具体文件 / 截图；指不到就不送审。
  - 反例（task 43875）：提案列了任务列表「复制错误信息」的验证方式，实现改了该按钮却没补测试，送审后被 `request-changes`。
- **改共享组件先列调用方**：动手前先 grep 出全部调用方并列出影响面；默认行为（默认值 / 默认文案 / 默认布局位置）保持原样，新行为用新 prop 门控；给默认行为补一条断言测试，防止回归。改共享视觉默认值前，先普查全 App 现有取值与 git 历史，定出范围再改，不要凭感觉。
  - 反例（task 43790）：重写 `PickerModal` 时顺带把默认 `min-h` 50→40vh、多选默认文案去掉计数、`header` 移出滚动区，波及其它 10+ 调用方，review 阶段才被 request-changes。
- **用户可见改动要真跑真看**：含用户可见效果时，逐条跑相关真实 E2E（`npm run test:e2e`、`npm run acceptance:webapp-e2e`，见「测试 / webapp」）并在送审评论贴结果；涉及 WebView 滚动 / 输入 / 弹层 / 选择器 / 日期选择时，`request-review` 前真机走一遍并附 adb 截图或录屏（见 `webapp/README.md`「真机调试」），桌面 Chromium / 静态截图不能单独作数；本地验收 Server 只绑 loopback 时，用 `adb reverse tcp:<端口> tcp:<端口>` 让真机连上；e2e 只有绕过真实交互路径（元素在可访问性树里点不到）才能通过时，先查为什么点不到，不继续适配测试；确实跑不了的，在送审评论列明「未跑项 + 原因」交 Boss 接受为缺口。
  - 反例：只跑 `02-credential-crud`，`03-provider-crud` 未跑且未在评论列缺口。
  - 截图要逐张放大做像素级自查：截图存在 ≠ 设计合格。查焦点环 / 橙边、重复信息、标签左对齐、行高与内边距是否整除（避免半行或 padding 露头）、截断单位与实现一致、置灰项对比度、提示是否可点；新状态（空 / 离线 / 失败 / 确认弹层）都要有真机图与单测，不能只覆盖成功态。
- **证据要能证明它描述的过程**：录屏抽首 / 中 / 尾帧，确认步骤都在片内；整段只有静态首屏、或还盖着系统弹窗的录屏不算证据。同一状态的多张「不同时刻」截图先 `md5sum`，相同即按一张处理，不要写成多个时刻。给外部访问链接前先 `curl` 探活，交付时环境必须是活的。如果要证明的是「某个变化后状态未被破坏」，变化前后画面相同正是结果：仍要附变化后的截图，并另附触发变化的证据（状态 / 事件截图或录屏），不能用 md5 相同省略变化后截图。
  - 反例（task 44308）：流程录屏 32 帧全是创建页、还盖着 Chrome 保存密码提示；冷启动 / 重连三张截图 md5 相同；送审前验收环境已返回 502。
- **「改前」以 main 为准**：提案与验收文档里的「改前行为」用 `git show origin/main:<文件>` 或自己跑一遍核对，不凭记忆，也不把过程中的尝试稿当成改前。
  - 反例（task 44308）：把本轮 A 草稿的「点选后重排到最前」写成 main 的改前行为，验收阶段被退回。
- **断言「某状态不可达 / 两口径等价」前先回查读侧与反例测试**：只查写入口不算验证——同时 `grep` 该字段的全部读点，确认读侧还有谁会按该状态过滤；并搜索测试里是否有人**直接构造**该状态（SQL / fixture）。任一处存在即断言不成立。
  - 反例：据「全仓只有 `computer/delete` 一处写 `computers.deletedAt` 且级联软删 Agent」推断「Agent 未删 + Computer 已删」不可达，进而断言 `availableOnly` 等价于默认列表的 `ownerStatus === 'active'`；实际 `central-api.test.ts` 用 SQL 直接构造该状态并断言 `task/reopen` 过滤，读侧 `business-shared.ts`、`resource-access.ts` 也按 Computer 未删处理。
- **引用他人结论当设计前提也要回查**：把 reviewer / 其他 Agent / 历史评论的「不可达 / 等价 / 无需处理」当设计前提前，按上一条回查读侧与反例测试；引用不替代验证。
- **证据与产物同版本**：送审的截图 / 日志逐张标明对应构建号；跨构建复用旧证据时写明来源与 `git diff <旧> <新>` 的影响面，说明为什么该证据仍成立，否则重拍。界面动作清单逐项标注「界面点击 / 等价命令 / 未验证」，未验证项写进已知限制，不能只在交付范围里带一句。
  - 反例（task 44662）：验收文档把旧构建（`ab85b7f0e`）的安装截图写成最终包（`10eb10159`）的证据，四张图跨三个构建且没标 buildId；「卸载」「停止服务并退出」两个界面动作没点过，也没在文档里写明，送审被退回。
- **预演产物不能当验收证据**：预演 / 探索 worktree 上的截图与数字只算接缝验证；验收证据必须在最终 PR 分支构建上重拍，不能把预演结果写进验收材料。材料里同一事实只写一处（例如 PR 描述不复述验收文档的数字），避免重拍后只更新一部分。
  - 反例（task 45681）：预演 8 组截图逐像素相同，正式在 PR 构建重拍后第 6 组差 5 像素，PR 描述仍写「8 组 AE 全 0」，验收被退回。

## Review

reviewer 审查与 executor 设计自查共用；review 的默认立场是**做减法**，不主动补全。

- **不主动加约束**：reviewer 不得主动要求增加枚举 / 白名单 / 校验这类约束；要加即扩大范围，须先经 Boss 决策。
- **人类原话信息项对照**：人类评论里明确列出的字段 / 数值 / 范围 / 展示维度，executor 在提案或送审评论里逐字抄成 checklist（数值连维度，写明出处与实现字段）；reviewer 不看 executor 的字段列，回到人类原话重新抄一遍回扫，漏项即 blocking。锚定人类原话，不是已批准合同。
- **客户端同一资源的第二份副本先追问能否删**：同一资源在客户端出现第二个 store 字段 / 投影（第二个真源）时，先追问能否删掉其中一份、回到单一源；答不出「为什么必须留两份」即 blocking。

## 交付检查

提交验收和审查验收都按这四项过，任何一项不成立就不要推进：

1. **交付物可获取**：先下载并核对哈希；拿不到就退回，不要先读材料。
2. **数字有出处**：体积用实际字节（`stat` / `du -sb`）并写明命令；用例数从测试输出抄。
3. **产物可自证**：buildId / 版本号要与干净工作区（`git status` 干净）的提交对应。
4. **测试覆盖真实分支**：给函数加可选参数并改变判定强度时，测试必须传生产实际传的那组参数。

## 交付物与素材门禁

涉及视频、版式、对外材料或跨人交付时，除上面的送审门禁外还要逐条自查：

- **视频 / 动效交付要抽「首帧 + 末帧 + 转场」并量化亮度与内容**：只有「0 黑帧」不算通过——`blackdetect` 会放过 near-black；断言要写成「末帧 = 指定画面，mean ≈ X」。
  - 反例（SALES-01）：成片末尾 0.8s 淡出，末帧亮度只剩 58/255，`blackdetect` 仍报 0 黑帧，被 Boss 退回。
- **版式规格必须附验证视口**：给或收比例 / 间距 / 字号类规格时同时写明验证视口（至少 1366×768 与 1920×1080），两端都过才算数；只在一个视口签字等于用同一前提复核。
  - 反例（SALES-01）：卡片比例规格「≤1.4×」没附视口、实施只在 1600×900 验过，1366×768 下超限；事后三方都拿不出留痕数据，只能按未验证处理。
- **交付给人的文件不要封装**：一律单文件 Markdown 链接（对方手机上能直接点开），压缩包只作内部归档。
  - 反例（SALES-01）：把 12 个文件打成一个 zip 当交付物，被 Boss 退回「不要发压缩包给我，压缩包我看不了」。
- **事实性断言必须回到源文本或真实界面抽查**：写「某文件 / 页面包含 X」之前先 `grep` 源文本或看真实界面；只看低分辨率缩略图不算验证。
  - 反例（SALES-01）：三人从同一张 42dpi 全页缩略图得出「客户版页内有来源声明」的同一错误结论，实际只有代码注释。
- **签字必须写明覆盖范围**：「通过 / 已复核」要写成「已看：封面 / 内页 / 末页」，范围之外的不能算签。
  - 反例（SALES-01）：只看了 deck 首页 + 宣传册封面 + 单页，却写了「物料视觉通过」，被 Boss 追问后才发现 11 页内页与宣传册内页没看。

## 提交

- commit-msg hook 要求提交信息含独立一行 `ALL_TESTS_PASSED`；只改文档的提交不需要。hook 禁止直接提交 main、要求无未暂存/未跟踪文件。PR 门禁同样校验这个标记，`--no-verify` 跳不过 CI。
- 任务提案/审计走任务评论（附件），不落仓库；需要长期保留的架构决策写 `docs/architecture-decisions.md`。根 `.gitignore` 的 `proposals/` 规则保留，防止重新落库。
- workdir 是单分支 clone（无 remote-tracking ref）：新分支 `git push -u origin <branch>`；更新已推分支用显式 lease：`git push --force-with-lease=refs/heads/<branch>:<远程SHA> origin HEAD:<branch>`。
- 提交身份用仓库既有 git 配置（`git config user.name` / `user.email`），不要用 `-c` 自造 Agent 身份：`deploy/check-commit-identity.mjs` 会按主流 Agent 名单拦截作者与提交人（`claude`、`codex`、`copilot` 等），推之前可本地跑 `node deploy/check-commit-identity.mjs --range=origin/main..HEAD` 复核。

## Runtime 验收

`daemon verify-runtime` 的执行合同（delegated cgroup、冻结 SHA、考卷纪律）与 multipass 实测工作流见 [acceptance-runtime.md](./acceptance-runtime.md)。

## 原型设计

做界面改版/新页面的原型与 POC，按 `beecodeai-design` 技能的原型规范：真实前端 1:1 POC、按改动大小裁剪、截图与评审清单。本仓库 POC 放 `webapp/poc/<flow>.html` + `webapp/src/poc/<flow>.tsx`（均已 gitignore）。

截图、图标、token、360 手机框与量化验证等技术细节见 [ui-mockup.md](./ui-mockup.md)。
