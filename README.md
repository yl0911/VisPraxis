# 视抉 VisPraxis

VisPraxis 是面向视觉 AI 项目的本地桌面工作台。它把项目代码、图像数据、标注、模型和监控服务关联到同一个任务，让你在 Chat 中调用 Codex CLI、Claude Code 或 DeepSeek Harness（DSH）分析问题、修改代码并验证结果。

验证通过后，可以把操作步骤和验收条件保存为任务卡，把适用范围和版本记录在解决方案里。任务入队后，本地服务按设定的指标检查条件，满足时执行一次。遇到需要人工判断的情况，可以回到原来的 Chat 继续处理。

当前提供 Windows 桌面开发版。[安装与启动](#安装与启动) · [API 文档](docs/API.md)

## 第一次使用

1. 在工作台添加本地项目，点击「新任务」。已有解决方案时，也可以从方案打开对应任务。
2. 选择已安装的 CLI，先用「只读分析」提问。例如“检查这个项目的数据加载流程，列出输入目录、关键代码和验证命令”。
3. 需要修改代码时，切换到「允许修改」。选择多个 CLI 后，点击「发起讨论」，在「协作进度」查看各自的提案和交付结果。
4. 在「运行记录」核对文件变化和验证结果。需要重复执行时，补齐任务卡后选择立即运行或加入队列。

## 当前产品结构

```text
VisPraxis 本机工作台
├── Agent 工作台
│   ├── Codex CLI / Claude Code / DSH 会话与流式反馈
│   ├── 多 CLI 头脑风暴、独立分工与协作时间轴
│   ├── 本地任务草稿与持久化
│   ├── 只读分析 / 允许修改权限
│   ├── 多任务并行、停止与异常恢复
│   ├── 结构化事件与最终回答
│   └── 文件变化、退出状态与结果留痕
├── 数据中心
│   ├── 数据源接入与索引
│   ├── AI 层级分析
│   ├── 标准数据同步
│   ├── 数据集与图像组浏览
│   └── VOC XML 标注/编辑
├── 能力中心
│   ├── GitHub / 本地目录 / Python 脚本分析
│   ├── 脚本调用说明、Skill 与 MCP 配置
│   ├── 同源配置复用与独立发布
│   └── Redis 图像读取、监控报表和数值触发
└── 解决方案
    ├── 按项目源码划分主方案与子方案
    ├── 关联业务依据、标准数据和默认权限
    └── 生成任务、补全子方案与记录版本变更
```

## 核心原则

- **本地优先**：项目、数据索引和执行记录存放在本机。使用 CLI 或 AI 分析时，所选服务会收到本轮消息及相关上下文。
- **数据与执行分离**：数据中心负责事实资产，能力中心负责可复用能力，Agent 工作台按任务组合两者。
- **Chat 即时执行**：发送消息即调用选定的 CLI。任务卡用于保存可重复执行的步骤、验收条件和转人工条件。
- **默认只读**：任务默认使用只读分析模式；只有明确选择“允许修改”才授予工作区写权限。
- **过程可以略缩，结果必须留痕**：保存结构化事件、最终回答、退出码、任务前后文件哈希和结果摘要。
- **不把已有改动算给 Agent**：执行前后分别采集工作区状态，通过哈希判断本次任务真正修改的文件。

## Agent 工作台

### 从对话到无人值守

1. **选择项目**。导入本地目录后新建 Chat，或从解决方案打开已关联业务的任务。新业务可以先在 Chat 中分析，验证后从运行记录生成方案。
2. **在 Chat 中工作**。选择 CLI 和授权，发送问题或修改要求。可以停止本轮、编辑重发或继续追问。三个 CLI 分别保留会话，按钮显示各自的 ID 尾号。首次使用某个 CLI 时附加项目资料和最近四轮对话，切回时只补充它上次回复后新增的对话，最多四轮。需要读取监控数据时，在发送前选择服务和接口。
3. **整理任务卡**。将可重复的操作写成目标、步骤、验收条件和转人工条件。保存草稿、立即运行或加入值班队列。入队后由本地 API 调度，需保持服务运行。
4. **核对运行记录**。查看执行事件、文件变化、验收结果和历史版本。对已关联的方案可在 Chat 中整理变更，手动发布或按授权和验收规则自动发布候选版本。

单项数值监控可作为入队后的触发条件。平台按间隔读取，首次满足条件时执行一次。任务列表和调用量报表可供 Chat 分析，当前需要另设单项数值监控才能触发任务。

### 多 CLI 协作

选一个 CLI 进入普通对话，选两个或三个进入头脑风暴。成员并行提案、交叉评审，按有效投票的多数意见分工。部分成员失败时，平台尝试让已交付的成员补位。意见无法统一或交付缺失时暂停，保留已有结果。

写入模式要求 Git 工作区干净、文件分工明确。平台从同一提交创建独立副本，核对差异后将结果合并到任务目录的 `meeting-*/integrated`，供你检查。右侧「任务」可切换历史轮次，查看对应的协作进度。

### 执行器发现

本地服务通过 PATH 探测 CLI，DSH 还支持项目内运行时。工作台切回窗口时刷新状态，窗口可见时每 10 秒重新检测。

| 执行器 | 状态 | 执行协议 |
| --- | --- | --- |
| Codex CLI | 可用 | Chat 使用 `codex app-server`，任务卡执行使用 `codex exec --json` |
| Claude Code | 可用 | `claude --print --output-format stream-json` |
| DSH | 可用 | `dsh --profile headless --json` |

Codex 和 Claude Code 可在 Chat 中选择模型及推理强度。DSH 使用本地配置。不同任务可并行运行，平台只启动已登记的执行器。

### 权限模式

- `read_only`：默认模式。Codex 与 DSH 使用只读模式，Claude Code 使用计划模式和 Read、Glob、Grep 工具。
- `workspace_write`：用户明确选择后启用。Codex 与 DSH 使用工作区写模式，Claude Code 使用 acceptEdits。
- 全权授权按项目保存，使用工作区写权限。候选方案自动发布还需要入队验证、指标通过和版本匹配。

### 本地任务记录

任务元数据和方案保存在 SQLite。Chat 的消息、当前分支、CLI 会话标识和事件保存在任务目录，桌面端缓存用于显示近期记录。新建 Codex Chat 会创建持久会话，后续消息用相同 ID 续接。工作台可复制 ID 或打开对应的 Codex 会话。保存任务卡时会附上近期对话。

任务卡首次执行时建立独立的执行会话。同一任务的后续版本、重试和排队执行按项目、工作目录和 CLI 续接最近的执行会话。每轮使用当前任务卡和权限，单独保存日志、文件变化和验收结果。运行记录显示会话 ID 尾号和续接状态。实际运行的记录如下：

```text
apps/api/data/
├── runtime.db
└── executions/
    └── <execution-id>/
        ├── events.jsonl
        ├── before.json
        ├── after.json
        └── result.json
```

App 或服务异常退出后，仍处于启动、运行或停止状态的任务会标记为 `interrupted`，不会伪装成成功。

## 数据中心

### 数据组织

平台通过 AI 分析或手工示例，将不同来源整理为：

```text
类型 / 分支 / 版本 / [状态]
```

- 类型：数据集或业务大类。
- 分支：具体 question、任务、场景或文件模块。
- 版本：通常为日期，也支持 `unknown`。
- 状态：如 `train`、`test`、`solved`、`unsolved`、`failed`。

来源根目录只是分析边界，不会机械地成为更高一级类型。AI 只接收受限的目录树和文件名样本，不发送全部图像及 XML 内容。

### 图像组

浏览与同步以主图为核心，支持：

- 单张主图；
- 主图与 `_icon`、`_bg`、数字后缀等伴随图；
- 跨 `images`、`imgs`、`icon`、`bg`、`xml`、`annotations`、`labels` 目录关联；
- 主图、关联小图和 Pascal VOC XML 组成的标准数据组。

数据同步默认增量且不覆盖；只有选中单个“类型 / 分支 / 版本”后才允许覆盖更新。来源保持不变，标准数据写入受管目录。

## 能力中心

能力中心按静态资产、工具和动态服务组织模型、算法、脚本、Skill、MCP 配置、客户端和监控服务。普通脚本导入后进入预备清单，审核发布后可供 Chat 选择。目录和 GitHub 分析可使用已配置的 AI 服务。

能力资产按类型分组。用「另存配置」复用入口并调整参数，原配置和新配置分别拥有独立 ID。Redis 和监控服务在连接地址一致时可以勾选沿用已保存的凭据。

### 脚本调用说明

在「接入与生成」中填写本地目录或单个 Python 文件路径。单文件直接静态解析，常见的 `argparse` 定义可生成命令模板和参数说明。已有脚本可在「能力资产 → 编辑配置」中填写本地工作目录、核对入口，点击「从入口补全」。GitHub 来源需先准备本地副本。

保存前检查解释器、依赖、输入输出和参数占位符，补充执行影响、验收条件和业务备注。子命令及其他语言需手动填写。Chat 点名已发布的脚本或选为任务资源时，平台会附上调用说明。

### 平台内置服务

启动后端后，在「能力中心 → 能力资产 → 服务」中可直接配置 Redis 图像读取、admin 通过率监控和 Webhook。现有卡片保留原 ID 和配置，缺失时创建待配置卡。迁移时保留能力配置和标准数据目录，Windows 账户变化后重新填写凭据。

Webhook 每张卡绑定一个完整 URL。通用服务通过 GET 和 X-API-Key 读取 JSON。消息网关使用 POST 和 X-API-Key 发送标题与文本。飞书自定义机器人地址自动切换为 POST 发送，开启签名校验时填写签名密钥。直接调用机器人时，填写正文即可发纯文本，附加标题会发 Markdown 消息卡片。Agent 通过本地入口调用。其他路由可另存为独立配置。

Redis 选择「按题型读取」时填写 Key 前缀，例如 `xx:example_images:`。平台拼接 question，每次默认读取最新 10 组。每条记录算一组，支持单图和图像数组。List 按队首或队尾取样，Hash 按 `updateTime` 或 `time` 降序取样。

手动试读仅预览。Agent 读图或点击「保存本批到标准目录」时，平台读取一次，按组去重，写入 `redis/question/YYYYMMDD`。每张卡按 question 跨日期保留最新组，默认上限为 10 组。超过上限时整组淘汰最早的数据。字段说明可写入使用备注，另存配置时可独立编辑。

### 监控服务

在「监控服务 → 接入监控服务」选择类型。单项数值监控填写 JSON 地址、字段路径和可选的 Bearer 环境变量名，验证后发布。调用量监控填写服务地址和可选的 API Key，在「接口路由设置」中调整各接口的相对路径，保存后选接口试读。Windows 使用当前用户的 DPAPI 保护 Key，平台负责鉴权。

调用量监控支持健康检查、任务列表、小时报表、夜间报表和日报。报表时间留空查最近时段。卡片展示路由和调用方式，业务备注可说明时区、统计口径和异常判断。接口详见 [监控服务](docs/API.md#监控服务)。

## 解决方案

选择项目后可手动新增方案，或用「预览业务划分」让 Codex 只读分析源码。可指定业务范围，或参照同项目主方案的划分方法。平台核对源码路径、行号、注册值和标准数据匹配，确认后再创建方案。

主方案对应业务分组，例如 `geometry`。子方案按项目实际分发字段划分，例如 `question`。在主方案中预览并补全缺失的子方案时，平台会重新检查来源和版本。方案可以生成独立任务，执行结果和提示词变更可回溯。

## 当前完成度

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 本机工作台 | 可用 | Chat/CLI 风格首页、任务列表、执行器选择和上下文入口 |
| 多 CLI 协作 | 可用 | 并行提案、评审、分工、补位和隔离合并 |
| CLI 探测 | 可用 | Codex CLI、Claude Code、DSH |
| 任务持久化 | 可用 | SQLite 保存草稿、状态、工作目录、权限、时间和失败重试版本 |
| CLI 运行 | 可用 | 显式启动、并行运行、停止、重启中断恢复 |
| 过程与结果 | 可用 | JSONL 事件、文件哈希和差异补丁，并支持逐文件通过、拒绝或恢复待审 |
| 数据中心 | 可用 | 本地目录索引、层级分析、同步、浏览和标注 |
| 能力中心 | 可用 | GitHub/目录分析、审核、分类、另存配置和发布 |
| 解决方案 | 可用 | 项目划分、子方案补全、任务生成和版本迭代 |
| 监控与队列 | 可用 | 报表查询、数值触发、验收和转人工 |
| 远程数据源 | 部分实现 | 数据中心支持远程源配置。能力中心可从 Redis List 和 Hash 读取并导入图像 |
| 桌面外壳 | 开发可用 | Tauri 2 原生窗口已完成编译和运行验证；生产版仍需固化 Python API sidecar |
| 问题与决策记录 | 可用 | 自动整理问题、证据、动作、验证和结论，并支持采用、拒绝与基准版本 |
| 登录与云同步 | 不在当前范围 | 本地个人使用阶段不开发 |

## 技术架构

```text
React 19 + TypeScript + Vite
              │ 本地 API
              ▼
       FastAPI + Pydantic
        │             │
        │             ├── Codex / Claude Code / DSH
        │             └── SQLite 执行记录 + JSONL 产物
        ▼
本地 JSON / 可选 MongoDB
        │
本地数据源 + 标准数据目录
```

| 层级 | 技术 |
| --- | --- |
| App UI | React 19、TypeScript、Vite、Lucide Icons |
| 本地业务服务 | Python、FastAPI、Pydantic、Uvicorn |
| 任务记录 | Python `sqlite3`，WAL 模式 |
| 数据中心记录 | 本地 JSON；可选 MongoDB |
| 执行产物 | JSONL、JSON、Git 状态和文件哈希 |
| 标注 | Pascal VOC XML |
| AI 分析 | OpenAI-compatible Chat Completions；支持 OpenRouter、DeepSeek 配置 |
| 桌面方向 | Tauri 2.13；开发模式复用本机 Vite 与 FastAPI |

桌面开发版通过 Tauri 加载 React 界面，本机 FastAPI 负责数据、任务和 CLI 调度。

## 项目结构

```text
VisPraxis/
├── apps/
│   ├── api/
│   │   ├── app/
│   │   │   ├── execution_service.py
│   │   │   ├── capability_service.py
│   │   │   └── ...
│   │   ├── tests/
│   │   └── data/                 # 本地运行数据，Git 已忽略
│   ├── web/                      # React App UI，同时用于桌面窗口内容
│   └── desktop/                  # Tauri 2 桌面窗口与原生能力边界
├── packages/contracts/           # 前端共享 TypeScript 类型
├── docs/API.md
└── README.md
```

## 本地开发

### 环境要求

- Node.js 20+
- npm 10+
- Python 3.11+
- 可选：Codex CLI、Claude Code、DeepSeek Harness（DSH）
- DSH 优先使用 PATH 上的命令。也可运行 `npm run install:dsh -w @vispraxis/api` 安装项目内运行时。DSH 优先使用进程环境中的 `DEEPSEEK_API_KEY`，缺省时读取系统设置中官方 DeepSeek 接口的凭据。
- 桌面调试另需 Rust stable、Cargo 和 Windows WebView2/MSVC 构建工具

### 安装与启动

获取 VisPraxis 仓库并安装依赖。

```powershell
git clone https://github.com/yl0911/VisPraxis.git
cd VisPraxis
npm install
python -m pip install -r apps/api/requirements.txt
npm run desktop:dev
```

开发入口：

- UI：<http://127.0.0.1:5173/>
- API：<http://127.0.0.1:4101/>
- OpenAPI：<http://127.0.0.1:4101/docs>
- 健康检查：<http://127.0.0.1:4101/health>

仅启动 API 和浏览器界面时，使用以下命令：

```powershell
npm run dev
```

桌面开发命令会启动现有 FastAPI 与 Vite 服务，再由 Tauri 打开本地窗口。当前 `bundle.active=false`，因为生产版本还需要把 Python API 固化为 sidecar 并管理其启动、健康检查和退出。

### 构建与测试

```powershell
npm run build
npm run typecheck
python -m pip install pytest httpx
Push-Location apps/api
python -m pytest tests -q
Pop-Location
```

以上命令从仓库根目录运行。

## 本地配置

主要环境变量：

| 环境变量 | 作用 | 默认值 |
| --- | --- | --- |
| `VISPRAXIS_DATA_FILE` | 数据中心 JSON 文件 | `apps/api/data/catalog.json` |
| `VISPRAXIS_MONGODB_URI` | 设置后使用 MongoDB 仓储 | 未设置 |
| `VISPRAXIS_MONGODB_DATABASE` | MongoDB 数据库名 | `vispraxis` |
| `VISPRAXIS_RUNTIME_DB` | Agent 任务 SQLite | `apps/api/data/runtime.db` |
| `VISPRAXIS_EXECUTION_DIR` | CLI 执行产物目录 | `apps/api/data/executions` |

`apps/api/data/` 已被 Git 忽略。API Key、原始数据、模型和执行日志不得提交到仓库。

## API 领域

- `/api/executors`：本机 CLI 执行器探测。
- `/api/executions`：任务草稿、启动、停止、事件和结果。
- `/api/data-sources`：数据源、索引、层级和资产查询。
- `/api/storage`：标准数据目录、层级与同步。
- `/api/capabilities`：能力分析、导入、审核、编辑和删除状态。
- `/api/projects`、`/api/strategies`：项目和解决方案管理、业务划分与任务生成。
- `/api/chat/{executor_id}`：原生 CLI 多轮对话。
- `/api/monitors`：监控配置、试读与报表查询。
- `/api/filesystem`：本地目录浏览。

接口索引见 [docs/API.md](docs/API.md)，准确请求模型以 FastAPI OpenAPI 页面为准。

## 下一阶段

1. 将 FastAPI 固化为本地 sidecar，补齐启动、健康检查和退出管理。
2. 启用 Tauri bundle，生成可以独立安装和启动的 Windows 桌面包。

## 命名

- 产品与文档：`VisPraxis`
- GitHub 仓库与 Python 命名：`vispraxis`
- npm workspace：`@vispraxis/*`
- 环境变量前缀：`VISPRAXIS_`
