# VisPraxis API

VisPraxis API 基于 FastAPI，开发环境默认监听 `http://127.0.0.1:4101`。可通过以下地址查看运行时生成的完整 OpenAPI 文档：

- Swagger UI：`/docs`
- OpenAPI JSON：`/openapi.json`
- 健康检查：`GET /health`

本文档描述当前版本的接口分组和行为边界，具体字段约束以 OpenAPI 为准。

## Agent 执行

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/executors` | 探测本机已登记的 CLI 执行器 |
| `GET` | `/api/executors/codex/models` | 查询 Codex 模型和推理强度 |
| `GET` / `POST` | `/api/projects` | 查询或登记本地项目 |
| `PUT` | `/api/projects/{project_id}/context` | 更新项目上下文 |
| `POST` | `/api/chat/{executor_id}` | 调用原生 CLI，流式返回本轮事件 |
| `GET` | `/api/executions/{execution_id}/chat` | 查询当前分支、已关联会话、对话和运行状态 |
| `POST` | `/api/workflow-drafts/analyze` | 从对话整理任务卡或方案变更草稿 |
| `GET` | `/api/execution-families` | 按项目查询任务及版本组 |
| `PUT` | `/api/executions/{execution_id}/draft` | 更新草稿配置 |
| `POST` | `/api/executions/{execution_id}/enqueue` | 加入本地执行队列 |
| `GET` | `/api/executions/{execution_id}/preflight` | 检查运行环境和资源 |
| `GET` | `/api/executions/{execution_id}/lineage` | 查看任务版本链 |
| `GET` | `/api/executions/{execution_id}/comparison` | 对比执行版本 |
| `PUT` | `/api/executions/{execution_id}/decision` | 保存版本决策 |
| `GET` | `/api/executions` | 获取本地任务草稿和历史执行记录 |
| `POST` | `/api/executions` | 创建任务草稿，不会自动运行 |
| `POST` | `/api/executions/{execution_id}/start` | 显式启动任务 |
| `POST` | `/api/executions/{execution_id}/cancel` | 停止正在运行的任务 |
| `POST` | `/api/executions/{execution_id}/retry` | 为失败、停止或中断任务生成可编辑重试草稿 |
| `GET` | `/api/executions/{execution_id}/events` | 获取结构化 CLI 事件 |
| `GET` | `/api/executions/{execution_id}/result` | 获取最终回答、退出码和文件变化摘要 |
| `PUT` | `/api/executions/{execution_id}/file-review` | 保存单个任务改动文件的待审、通过或拒绝状态 |

创建只读任务草稿：

```http
POST /api/executions
Content-Type: application/json

{
  "prompt": "分析最新失败样本并给出建议，不修改文件。",
  "executor_id": "codex",
  "workspace": "D:\\code\\project",
  "permission_mode": "read_only"
}
```

`permission_mode` 接受 `read_only` 和 `workspace_write`，默认为只读。服务端只允许启动已登记执行器，不接受任意 Shell 命令。任务事件写入 `events.jsonl`，完成后生成包含最终回答、任务前后文件哈希、新增/修改/删除分类、最多 100 个文件且最多 20 万字符的 Git 差异补丁，以及结构化任务记忆的 `result.json`。

### 原生 Chat

先用 `POST /api/projects` 登记目录，再用 `POST /api/executions` 创建带 `project_id` 的草稿。Chat 使用同一项目和任务的 ID。工作台发送第一条消息时会自动创建草稿。

```http
POST /api/chat/claude
Content-Type: application/json

{
  "project_id": "项目ID",
  "execution_id": "任务ID",
  "message": "根据最近一小时的报表总结异常项",
  "permission_mode": "read_only",
  "monitor_id": "监控ID",
  "monitor_query": "hourly_report"
}
```

执行器取值为 `codex`、`claude` 或 `dsh`。前两者可传 `model` 和 `reasoning_effort`，DSH 使用本地设置。每个任务分支按执行器分别保存原生会话 ID。首次使用某个执行器时附带项目、方案、资源和最近四轮已完成的对话。切回已有会话时只补充该执行器上次回复之后的对话，最多四轮。连续使用同一执行器时直接续接。方案版本发生变化时附加更新。响应的 `payload.handoff_count` 表示本轮从平台历史补充的轮数。

编辑重发可传新的 `chat_branch_id`（32 位小写十六进制）。旧任务缺少后端历史时可用 `retained_history` 补充缓存中的对话。传 `attach_context: true` 可主动附加任务和资源。

可选的 `capability_ids` 最多 30 项。指定已发布脚本或在消息中点名脚本会附上调用说明。指定 `monitor_id` 时，平台在本轮调用前读取数据。报表可加 `monitor_at`，格式为 `YYYY-MM-DD HH:mm`。

Codex Chat 通过 App Server 的 `thread/start`、`thread/resume` 和 `turn/start` 管理持久会话。会话 ID 在启动事件到达时保存。未提供 `chat_branch_id` 时使用后端记录的当前分支。编辑重发时可传 `retain_turns` 指定保留的历史轮数。服务端每个任务同时只接受一轮 Chat。删除任务会清理平台的本地记录，原生 CLI 历史由执行器管理。

响应为 `application/x-ndjson`，逐行解析 `kind`。执行中可能收到 `started`、`session`、`tool`、`delta`、`message` 和 `heartbeat`。会话 ID 位于 `session` 事件的 `text` 字段。终止事件为 `result` 或 `error`。成功时读取 `payload.analysis`、`payload.resumed` 和 `payload.observation`。流内错误需检查事件内容。断开连接会请求取消本轮。

流式 Chat 的整轮上限为 30 分钟。连续 10 分钟没有 CLI 事件时，平台按无响应处理。DSH 工具声明了 `timeoutMs` 时，平台在整轮上限内至少等到该工具的时限加 30 秒。HTTP 心跳只维持连接。任务目录的 `*-turn-*.jsonl` 记录进程启动、停止请求和退出原因，`timeout` 表示整轮超时，`idle_timeout` 表示无响应。

### 头脑风暴

在原生 Chat 请求中增加 `participants`，例如 `["codex", "claude", "dsh"]`。选择两到三个不同执行器，包含 URL 中的执行器。平台在同一任务、同一分支下保存一条用户消息及全部会议记录。省略该字段时沿用单人 Chat。

可选的 `member_settings` 按成员传递模型和推理强度，例如 `{"codex":{"model":"gpt-6.2-sol","reasoning_effort":"high"},"claude":{"model":"sonnet","reasoning_effort":"medium"}}`。仅允许配置参与本轮的 Codex 和 Claude Code。DSH 使用本地配置。原有顶层参数仍适用于主选执行器。

任务聊天记录的每轮包含 `started_at`、`finished_at` 和 `member_settings`。历史消息缺少时间戳时，服务端在有唯一匹配的执行日志时补充时间。工作台按当前分支倒序展示，每页三轮。选中历史消息只改变右侧的时间轴。

独立提案、交叉评审和分工执行各自并行。成员返回后立即发布，阶段结束后统计有效结果。提案或评审失败的成员退出后续分工。关键事实和执行方向一致时选择共同结论，有实质分歧时投给具体提案。按有效票计算过半，三票需要两票，两个有效票需要一致。只有一票时按该结果继续，平票、无有效结果或多数要求暂停时返回待确认原因。

分工和复核失败时依次交给其他有效成员。独立任务需返回完成标记和实际交付物。失败、空回复或文件不符合约定时，优先由已交付的成员补位，写入任务使用同一基准的新副本。各项全部交付后才合并和复核。候选耗尽后列出缺项并暂停，保留已完成的结果。用户停止本轮时不再安排补位。

流式响应中的 `kind: "meeting"` 包含 `stage`、`executor`、`pending`、`at` 和 `text`。重新打开任务时可从 `GET /api/executions/{execution_id}/chat` 的 `turns[].meeting` 读取进展。最终结论随普通 Chat 历史传递。

只读模式交付文字结果。写入模式需要干净的 Git 项目和明确的文件分工。平台按统一提交创建独立副本，核对文件范围和 Git 差异，再合并到任务目录下的 `meeting-*/integrated`。原项目保留原状，合并副本供核对。遇到路径冲突、基准变化或实际交付与分工不一致时暂停。

### 队列与验收

入队前在草稿的 `context.workflow` 填写非空的 `steps`、`acceptance` 和 `handoff`。下例同时配置了运行前触发和运行后验收。

```json
{
  "steps": ["执行回归并写入指标文件"],
  "acceptance": "回归精度达到 0.95",
  "handoff": "数据不完整或回归失败时交给人工",
  "monitor_trigger": {
    "monitor_id": "单项数值监控ID",
    "version": "监控版本",
    "operator": "<",
    "threshold": 0.9,
    "interval_seconds": 60
  },
  "metric": {
    "file": "reports/result.json",
    "key": "accuracy",
    "operator": ">=",
    "threshold": 0.95
  }
}
```

触发规则可省略。配置时使用已发布的单项数值监控，间隔 5–86400 秒，支持 `<`、`<=`、`>`、`>=`。首次满足条件时执行一次。任务上下文中的 `monitor_check` 记录最近读数、错误及下次检查时间。入队时保存 Git、执行器和数据摘要。

验收文件使用项目内相对路径，最大 64 KiB。JSON 顶层须有当前任务的 `execution_id` 和指定的有限数值字段。验收支持 `>=` 和 `<=`。候选方案入队验证必须配置指标。

## 解决方案

界面使用“解决方案”，API 沿用 `strategies`。主方案按业务分组，子方案对应项目实际注册的业务键。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` / `POST` | `/api/strategies` | 按项目查询或创建方案 |
| `PUT` / `DELETE` | `/api/strategies/{strategy_id}` | 编辑或删除方案 |
| `POST` | `/api/projects/{project_id}/strategy-partition/preview` | 让 Codex 只读分析业务分组、注册依据与数据匹配 |
| `GET` / `PUT` | `/api/strategies/{strategy_id}/business-context` | 查询或更新源码、划分字段和数据映射 |
| `GET` | `/api/strategies/{strategy_id}/children/preview` | 按主方案的 Python 来源检查缺失和未定位的子项 |
| `POST` | `/api/strategies/{strategy_id}/children/fill` | 按预览版本补全指定子项 |
| `POST` | `/api/strategies/{strategy_id}/instantiate` | 按方案创建独立任务草稿 |
| `GET` | `/api/strategies/{strategy_id}/runs` | 查看关联执行记录 |
| `POST` | `/api/strategies/{strategy_id}/learn/{execution_id}` | 记录执行结果 |
| `GET` / `POST` | `/api/strategies/{strategy_id}/prompt-changes` | 查看历史或提交提示词变更 |

划分预览接受 `scope` 和可选的同项目主方案 `reference_strategy_id`。使用参考方案时必须填写目标范围。预览只返回候选和待核实项。补全时提交预览返回的 `version`、`revision` 与 `keys`，来源变化后需重新预览。提交提示词变更时提供 `execution_id`、当前 `version`、`prompt` 和 `reason`。

## 数据源

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/data-sources` | 获取全部数据源 |
| `POST` | `/api/data-sources` | 注册只读数据源 |
| `GET` | `/api/data-sources/{source_id}` | 获取单个数据源 |
| `PATCH` | `/api/data-sources/{source_id}` | 修改名称、地址、说明或连接选项 |
| `DELETE` | `/api/data-sources/{source_id}` | 删除数据源及其索引 |
| `POST` | `/api/data-sources/{source_id}/test` | 检查来源连接 |
| `POST` | `/api/data-sources/{source_id}/scan` | 扫描并重建本地资产索引 |
| `POST` | `/api/data-sources/{source_id}/sync` | 与 `scan` 使用相同的当前同步实现 |
| `GET` | `/api/data-sources/{source_id}/assets` | 分页查询图像资产 |
| `GET` | `/api/data-sources/{source_id}/hierarchy` | 获取分支、版本和路径候选 |
| `PUT` | `/api/data-sources/{source_id}/hierarchy-config` | 保存层级示例和状态路径 |
| `POST` | `/api/data-sources/{source_id}/hierarchy/analyze` | 使用 LLM 分析层级和数据组匹配规则，并重新索引 |
| `GET` | `/api/data-sources/{source_id}/datasets` | 获取已识别的标准数据集 |
| `GET` | `/api/data-sources/{source_id}/branch-previews` | 单次获取类型下各分支的主图数据组预览 |
| `GET` | `/api/data-sources/{source_id}/version-previews` | 单次获取分支下各版本的主图数据组预览 |
| `POST` | `/api/data-sources/{source_id}/storage-sync` | 按数据组同步到标准目录 |
| `GET` | `/api/data-sources/{source_id}/content` | 按相对路径读取本地图像 |
| `GET` | `/api/data-sources/{source_id}/assets/{asset_id}/content` | 读取指定资产图像 |
| `POST` | `/api/data-sources/{source_id}/assets/{asset_id}/annotation` | 在原图同目录保存同名 VOC XML 标注 |

兼容别名 `/api/sources` 仍然存在，但新代码应使用 `/api/data-sources`。

### 注册本地目录

```http
POST /api/data-sources
Content-Type: application/json

{
  "name": "geometry dataset",
  "type": "local",
  "endpoint": "D:\\datasets\\visionengine_geometry",
  "description": "Geometry image dataset",
  "read_only": true,
  "options": {}
}
```

原始来源必须为只读。`type` 当前接受 `local`、`oss`、`minio`、`redis` 和 `mongodb`。只有 `local` 已实现真实连接检查、扫描和图像读取；其他类型保存配置后会返回适配器尚未启用。

### 扫描本地目录

```http
POST /api/data-sources/{source_id}/scan?include_assets=false
```

扫描器会递归处理常见图片格式和 `.xml` 文件，生成稳定的资产 ID、层级、主图/伴随图关系及 XML 摘要。主图、`icon/bg` 等伴随图和 XML 可以位于同一版本的不同内容目录。每次扫描会替换该来源已有索引，但不会修改源文件。

### 查询资产

```http
GET /api/data-sources/{source_id}/assets?skip=0&limit=50&branch=branch_name&version=20261111&status_path=train&search=image_name
```

| 参数 | 说明 |
| --- | --- |
| `skip` | 起始偏移，默认 `0` |
| `limit` | 每页数量，范围 `1-200`，默认 `50` |
| `category` | 类型筛选 |
| `branch` | 分支筛选 |
| `version` | 版本筛选 |
| `status_path` | 可重复传递的状态路径筛选 |
| `search` | 文件名或目录关键字 |

### 保存标注

标注坐标使用相对图像尺寸的百分比，服务端保存为 Pascal VOC 像素坐标：

```http
POST /api/data-sources/{source_id}/assets/{asset_id}/annotation
Content-Type: application/json

{
  "image_width": 1280,
  "image_height": 720,
  "objects": [
    {
      "label": "0",
      "x": 12.5,
      "y": 20.0,
      "width": 18.0,
      "height": 24.0
    }
  ]
}
```

XML 输出位置为：

```text
{原图所在目录}/{原图文件名，扩展名替换为 .xml}
```

该接口保留直接维护数据源配套 XML 的能力。当前产品中的“标注/编辑”主流程使用核心标准目录接口，在完成数据同步后维护标准图像旁的 XML。

## 层级配置

```http
PUT /api/data-sources/{source_id}/hierarchy-config
Content-Type: application/json

{
  "type_example": "visionengine_geometry",
  "branch_example": "visionengine_geometry/click_the_two_matching_shapes",
  "version_example": "visionengine_geometry/click_the_two_matching_shapes/20261111",
  "status_paths": [
    "click_the_two_matching_shapes/train",
    "click_the_two_matching_shapes/unsolved"
  ]
}
```

示例路径用于统一解释原始目录，不会移动或重命名源文件。未被选为类型、分支、版本或状态的中间路径按冗余目录处理。

### AI 层级与组合规则分析

`POST /api/data-sources/{source_id}/hierarchy/analyze` 会在本地先归并目录和文件名模式，再调用已配置的 OpenAI-compatible LLM：

- 同一目录即使包含大量图像，也只形成一条“目录 + 图像数量”摘要。
- 最多发送 120 条代表目录和 60 条文件名样本。
- 不发送图像、XML 内容或文件二进制。
- 返回类型、分支、版本映射，以及内容目录角色和伴随图后缀规则。
- 所选数据源根目录是层级边界；来源或产品父目录不会被追加为标准层级。
- AI 不能创建缺少真实目录依据的语义大类或版本；无版本目录时统一使用 `unknown`。
- 规则经过目录约束和白名单校验后保存，并自动重新索引数据源。

层级接口和两个预览接口中的 `count`、`total` 均表示主图数据组数量，不包含伴随图。`branch-previews` 需要 `category`，`version-previews` 需要 `branch`，并都支持 `status_path`、`search` 和每组预览上限参数。

### 同步到标准目录

```http
POST /api/data-sources/{source_id}/storage-sync
Content-Type: application/json

{
  "dataset": {
    "category": "drag",
    "branch": "complement",
    "version": "20251013"
  },
  "overwrite": false
}
```

`dataset` 为空时同步全部数据集且只能增量写入；`overwrite=true` 必须指定单个数据集。同步以主图组为单位，把跨目录关联的主图、伴随图和 XML 汇总到标准版本目录。版本以下原目录被消除后若存在同名主图，服务端会按原相对路径生成稳定短标识，并让该组伴随图与 XML 共享新主干名，防止不同任务之间发生覆盖。响应同时返回 `groups`、`companions` 和 `renamed_groups` 等统计字段。

## 受管存储

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/storage` | 获取标准数据存储配置 |
| `PUT` | `/api/storage` | 修改导入导出及处理产出的标准数据存储配置 |
| `GET` | `/api/storage/hierarchy` | 获取全部标准数据的类型、分支、版本和数据组统计；`refresh=true` 强制重扫 |
| `GET` | `/api/storage/assets` | 按类型、分支、版本、检索词和标注状态分页浏览标准数据组 |
| `GET` | `/api/storage/branch-previews` | 获取指定标准类型下的分支分块预览 |
| `GET` | `/api/storage/version-previews` | 获取指定标准分支下的版本分块预览 |
| `GET` | `/api/storage/content?path=...` | 按标准目录相对路径读取图像 |
| `POST` | `/api/storage/assets/{asset_id}/annotation` | 在标准图像旁保存同名 Pascal VOC XML |

```http
PUT /api/storage
Content-Type: application/json

{
  "type": "local",
  "endpoint": "D:\\VisPraxis\\managed-data",
  "hierarchy_template": "{category}/{branch}/{version}"
}
```

标准目录首次访问会建立进程内扫描缓存，后续层级筛选和预览直接复用。数据同步、存储配置修改或 `refresh=true` 会使缓存失效。`assets`、`branch-previews` 和 `version-previews` 支持 `annotated_only=true`，用于“标注”展示策略在截取预览前过滤无 XML 数据组。两个预览接口分别接受 `limit_per_branch` 和 `limit_per_version`（1–20）；数据集页面根据内容区域宽度动态计算该值，使每个分支或版本正好展示一行固定尺寸卡片。

## 能力中心

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/capabilities` | 获取所有能力及状态 |
| `GET` | `/api/agent/capabilities` | 获取已发布的能力引用。服务卡只提供标识、使用备注、本地调用入口与参数 |
| `GET` | `/api/capabilities/search` | 按状态、类型、用途、分组和关键词分页检索 |
| `POST` | `/api/capabilities/cli/suggest` | 从本地 Python 入口提取命令模板与参数 |
| `GET` | `/api/capabilities/{capability_id}/cli` | 获取已发布能力的调用说明和待补全项 |
| `GET` | `/api/capabilities/taxonomy` | 获取能力类型与推荐分类词表 |
| `POST` | `/api/capabilities/analyze` | 扫描来源并使用可选 LLM 分析能力 |
| `POST` | `/api/capabilities/import` | 普通能力进入预备清单 |
| `PATCH` | `/api/capabilities/status` | 原子批量更新能力状态 |
| `GET` | `/api/tool-set` | 获取工具集中的能力引用与实时能力卡片 |
| `POST` | `/api/tool-set` | 将已发布能力批量加入工具集 |
| `DELETE` | `/api/tool-set` | 批量移除工具集引用，不修改能力中心 |
| `PATCH` | `/api/capabilities/{capability_id}` | 修改能力字段或状态 |
| `DELETE` | `/api/capabilities/{capability_id}` | 软删除能力，将状态改为 `deleted` |

能力状态：

- `draft`：未审核，不允许业务模块调度。
- `published`：已发布，可供其他模块选择。
- `disabled`：已停用。
- `deleted`：软删除，可恢复到其他状态。

工具集的“从能力中心添加”界面只列出未引用的已发布能力，支持按能力类型分类、按名称/ID/说明/标签检索，以及分类全选和跨分类批量添加。

### 分析来源

Redis 图像读取、admin 监控和 Webhook 在后端启动时自动创建缺失的默认卡片，保留已有配置。通过 `GET /api/capabilities` 查看卡片 ID 和配置版本，未配置的服务不会出现在 Agent 目录。

```http
POST /api/capabilities/analyze
Content-Type: application/json

{
  "source_type": "local",
  "location": "D:\\code\\image-tools",
  "preferred_type": "auto",
  "group": "auto"
}
```

`local` 支持本地目录和单个 Python 文件，`client` 扫描本地客户端目录，`github` 读取仓库，`skill` 和 `mcp` 读取本地配置。监控服务使用独立的 `/api/monitors` 接口。单个 Python 文件直接静态解析，目录和 GitHub 分析可使用配置的 AI 服务。

### 补全 CLI 调用说明

```http
POST /api/capabilities/cli/suggest
Content-Type: application/json

{
  "workdir": "D:\\code\\image-tools",
  "entry": "scripts/report.py"
}
```

入口必须在工作目录内。服务端只解析源码，返回 `cli` 和 `parameters`，由调用方确认后保存。常见 `argparse` 参数可自动识别，子命令和其他语言需手动配置。远程仓库须先准备本地副本。模板中的占位符需按真实输入替换。

### 复用配置

普通能力使用 `POST /api/capabilities/{id}/configurations`，传入新名称和需要修改的字段，例如 `{"name":"批量处理","parameters":["--limit 50"]}`。调用命令保存在 `cli.command` 中，需要与参数同步调整。

Redis 另存使用 `PUT /api/capabilities/{id}/redis-images?as_new=true`，监控另存使用 `POST /api/monitors?monitor_id={id}&version={version}&as_new=true`。两者均提交完整配置和新名称。连接地址相同时可增加 `reuse_credentials=true` 沿用凭据。

新配置具有独立 ID，保留原卡的启停状态。用 `GET /api/capabilities/search?source_id={原始能力ID}` 查询同源配置。工具集按 ID 单独添加。

### 修改能力

所有字段均为可选，只更新请求中出现的字段：

```http
PATCH /api/capabilities/{capability_id}
Content-Type: application/json

{
  "name": "image-deduplication",
  "type": "脚本",
  "summary": "批量检测并清理重复图像。",
  "categories": ["图像处理", "数据清洗"],
  "runtime": "Python 3.11",
  "invocation": "CLI",
  "cli": {
    "workdir": "D:\\code\\image-tools",
    "command": "python \"deduplicate.py\" --input <目录> --threshold <阈值>",
    "effects": "写入去重报告",
    "success": "退出码为 0 且报告可读取",
    "notes": "先确认输入目录和阈值",
    "evidence": "deduplicate.py"
  },
  "entrypoints": ["deduplicate.py"],
  "inputs": ["图像目录"],
  "outputs": ["去重结果"],
  "parameters": ["--input", "--threshold"],
  "dependencies": ["Pillow"],
  "status": "published"
}
```

提交 `cli` 时传入完整对象。调用说明查询返回环境、入口、参数、依赖、输入输出和 `missing` 列表。说明中只记录凭据的配置方式。

## Redis 图像读取

Agent 通过卡片 ID 调用本地接口，平台负责连接、拼接 Key 和鉴权。读图仅传 `question` 和可选的 `number`。已保存的 Key 前缀不会在能力查询或配置响应中回显。同一连接下更新配置时，`key_template` 留空可沿用原值。备注会进入 Agent 上下文，请勿填写凭据或前缀。

先通过 `POST /api/capabilities/redis-images` 创建或取得现有能力卡。通过 `PUT /api/capabilities/{id}/redis-images` 保存配置，提交当前 `version`、`host`、`read_mode`、`key_template` 和可选的 `notes`、账号及连接参数。选择 `question` 时填写前缀，服务端补齐末尾冒号和 `{question}`。选择 `fixed` 时填写完整 Key，调用参数 `question` 只用于存储目录。切换模式时须重新填写路由。旧客户端省略 `read_mode` 时沿用原有规则，末尾冒号表示按题型读取。

- `POST /api/capabilities/{id}/redis-images/read` 传入 `{"question":"example"}`，读取一次并保存本批，返回图像、分组和 `storage`。手动试读使用 `?preview=true`，只返回图像。
- `POST /api/capabilities/{id}/redis-images/import` 使用相同的请求体，仅返回保存结果。两种方式均以能力卡的 `target_groups` 作为保留上限，默认 10 组。

固定 Key 试读可省略 `question`，保存时须填写 `question` 作为目录名。按卡片和 question 跨日期累计，文件写入 `redis/question/YYYYMMDD`。超过上限时淘汰最早的整组。优先使用记录时间，缺少时间时使用首次保存时间。

同一日期目录按原始图像字节的 MD5 去重，重复图像复用已有文件，组索引保留各组的图像顺序。单图用 `n_md5.ext`，双图按像素面积从大到小用 `n-0_md5.ext` 和 `n-1.ext`，多图沿原顺序用 `n-m_md5.ext`。扩展名按实际图像格式确定。返回的 `total_groups` 为当前保留组数，`created_groups` 为新增组数，`evicted_groups` 为淘汰组数，`created` 和 `reused_images` 分别为新写入和复用的图像数量。

两种调用均可传入 `number`，默认 10 组，范围 1 至 30。每个 List 元素或 Hash 值为一组。List 按队列方向读取，Hash 按 `updateTime` 或 `time` 降序取样。默认识别 `questionImages`、`exampleImages`、`image` 和 `images`，保留数组顺序。Hash 超过 20 MB 时停止读取，避免返回排序不完整的结果。

返回的 `groups` 通过 `offset` 和 `count` 指向 `images` 或 `files` 中的连续区间。每组的 `fields` 记录来源字段和图像数。`skipped` 是跳过的组数，`skipped_images` 是无法解码的图像数。

## Webhook 服务

- `PUT /api/capabilities/{id}/webhook` 提交 `version`、`name`、完整 `url` 和可选 `notes`。通用 GET 服务初次配置、修改地址或用 `?as_new=true` 另存时必须填写 `api_key`。地址不变时可省略密钥。密钥由当前 Windows 账户保护。
- 飞书自定义机器人地址自动启用发送模式。地址加密保存，编辑时留空沿用。启用签名校验时在 `api_key` 中填写签名密钥，清除密钥时传 `clear_key: true`。
- 消息网关使用 `mode: "gateway"` 和 `api_key`。调用同一 `/webhook/send` 入口时，平台发送 POST，使用 `X-API-Key`，将 `text` 和 `title` 转为 `{"kind":"text","title":"标题","content":"正文"}`。网关响应成功时返回 `gateway_http_status` 和脱敏的 `gateway_response`。有明确接收标志时 `sent=true`，其他回执为 `sent=null`，由 Agent 结合备注和用户反馈判断。缺少确认字段时不自动重试。
- `POST /api/capabilities/{id}/webhook/send` 提交 `{"text":"测试消息"}` 发送纯文本，附加 `title` 时发送 Markdown 消息卡片。平台负责 POST 和签名，仅在飞书返回 `code=0` 时返回 `sent: true`。
- `POST /api/capabilities/{id}/webhook/read` 无请求体和查询参数。平台向配置的地址发出 GET 请求，使用 `X-API-Key` 鉴权，返回 `{"data": ...}`。响应须为 JSON，最大 256 KiB，超时 30 秒。每张卡仅调用其配置的地址。
- `GET /api/agent/capabilities` 返回可用卡片的名称、ID、备注和本地调用入口。备注可描述其他路由，但不会注册额外入口。

## 监控服务

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/monitors` | 查询服务、版本、业务备注、路由和鉴权状态 |
| `POST` | `/api/monitors/preview` | 试读单项数值，不保存 |
| `POST` | `/api/monitors` | 创建服务；编辑时在查询参数中传 `monitor_id` 和 `version` |
| `POST` | `/api/monitors/{monitor_id}/read` | 由平台代为鉴权并读取数据 |

单项数值监控使用 `kind: "metric"`，填写 `name`、`url` 和点分隔的 `field`，例如 `metrics.accuracy`。可选 `token_env` 指定以 `VISPRAXIS_MONITOR_` 开头的 Bearer 环境变量名。保存时验证读数。两种监控都支持 `notes`。

调用量监控使用 `kind: "usage"`。服务地址可包含任意公共路径。可选的 `route_paths` 按查询名指定相对路径和固定参数，例如 `{"daily_report":"report?task=daily"}`。指定时段时平台追加 `&at=...`，没有固定参数时使用 `?at=...`。提交该对象时，省略的接口恢复默认路径。编辑时省略整个对象则保留原路由。保存配置后单独试读。

```http
POST /api/monitors
Content-Type: application/json

{
  "kind": "usage",
  "name": "调用量监控",
  "url": "http://127.0.0.1:8080/api/v1",
  "notes": "按业务日统计"
}
```

可在编辑时提交 `api_key`。Windows 通过当前用户的 DPAPI 加密保存。地址相同时省略该字段可保留原 Key，变更地址需重新填写。健康接口无需凭据，其余接口使用 `X-API-Key`。服务清单只返回配置状态。

| `query` | 上游 GET 路径（相对服务地址） | 用途 |
| --- | --- | --- |
| `health` | `/health` | 服务健康状态 |
| `tasks` | `/tasks` | 下次运行时间与上次错误 |
| `hourly_report` | `/reports/hourly_report` | 小时调用量 |
| `night_report` | `/reports/night_report` | 夜间调用量 |
| `daily_report` | `/reports/daily_report` | 每日调用量 |

```http
POST /api/monitors/{monitor_id}/read?query=hourly_report&at=2026-12-24%2010%3A05
```

报表可省略 `at` 查询最近时段，等待超时为 30 秒。健康、任务列表和单项数值超时为 4 秒。单项数值返回 `value`，调用量服务返回 `data`，两者均包含 `observed_at`。调用量报表用于查询和 Chat 分析，队列触发需要单项数值监控。

## AI 设置

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/capabilities/ai-settings` | 获取脱敏后的当前配置 |
| `PUT` | `/api/capabilities/ai-settings` | 保存提供方、Base URL、模型和 API Key |
| `POST` | `/api/capabilities/ai-settings/test` | 测试当前 LLM 配置 |

当前实现使用 OpenAI-compatible `chat/completions` 协议，内置 OpenRouter 和 DeepSeek 配置入口。

## 本地目录浏览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/filesystem/roots` | 获取可访问磁盘根目录 |
| `GET` | `/api/filesystem/directories?path=...` | 获取指定目录的子目录 |

该接口用于本机开发环境的目录选择器。部署到远程服务器后，它浏览的是 API 服务所在机器的文件系统。

## 兼容与演示接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/dashboard` | 总览兼容数据，部分指标仍为演示值 |
| `PATCH` | `/api/images/{image_id}/review` | 旧版图像巡检状态接口 |

这些接口将随真实任务统计和统一资产模型完善而调整，不建议作为稳定集成协议。

## 常见状态码

| 状态码 | 含义 |
| --- | --- |
| `200` | 请求成功 |
| `201` | 资源创建成功 |
| `204` | 删除成功，无响应体 |
| `404` | 数据源、资产或能力不存在 |
| `422` | 参数、目录或连接配置无效 |
| `501` | 来源已注册，但对应适配器尚未实现 |
