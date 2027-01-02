# 统一外部能力目录（Catalog）

> 状态：2026-12-18 实现（agent-config）。本文件说明概念模型、字段、默认值、命令与信任边界；不表示所有接入协议都已实现。

## 一、1. 概念分开

| 概念 | 回答的问题 | 本仓库怎么表达 |
|---|---|---|
| **Source（来源）** | 资产从哪里来 | `source`：`{ type: 'local', path, subpath? }` 或 `{ type: 'git', url, ref?, subpath? }`；`sourceRef` 是稳定字符串（`local:../agent-skills#skills/browser`、`git:url@main`） |
| **Asset（资产）** | 来源提供什么 | Manifest 条目：`type`（mcp/skill/rule/agent）+ `id`/`name`/`description`/`version`；资产类型可扩展，不强制所有类型走同一种运行方式 |
| **Adapter（适配器）** | 通过什么协议接入 | `adapter`：`mcp-stdio`/`mcp-http`/`filesystem`/`git`/`cli`/`http`/`a2a`/`acp`/`hook`/`context-provider`/`toolkit-workflow`/`host`（缺省按类型推导） |
| **Mount（挂载）** | 挂到哪个对象 | `scope`（global/host/member/project/workspace/task/session）+ Profile `enable` 产生的 `enabledHosts`/`mounts` |
| **Load Policy（加载策略）** | 何时加载 | `loadPolicy`：`always`/`metadata-only`/`on-demand`/`task-match`/`explicit`/`lifecycle`（缺省：rule=always，mcp=metadata-only，skill=on-demand，agent=explicit） |
| **Execution Model（执行方式）** | 资产究竟如何运行 | `executionModel`：`prompt-inject`/`file-read`/`mcp-tool`/`http`/`cli`/`context-retrieval`/`lifecycle-hook`/`external-agent`/`toolkit-workflow`（缺省按 adapter/类型推导） |

**不把全部类型抽象成一个 `executePlugin()`**：Prompt 注入（规则/Skill 文本）、文件读取、MCP 工具调用、CLI 进程、Context 检索、生命周期 Hook、外部 Agent、Toolkit Workflow 各走各的机制。

## 二、2. Manifest 字段

在原有字段（`type`/`description`/`source`/`entry`/`runtime`/`version`/`env`/`ruleScope`/`host`/`rulePath`）之上，新增可选字段（`src/manifests/load.mjs` 校验，非法值报 `MANIFEST_BAD_FIELD`）：

| 字段 | 说明 |
|---|---|
| `name` | 展示名（≤120 字） |
| `adapter` | 见上枚举 |
| `loadPolicy` | 见上枚举 |
| `executionModel` | 见上枚举 |
| `scope` | 见上枚举 |
| `trustLevel` | `trusted`/`verified`/`unverified`/`external`；显式值优先，缺省推导（锁定且哈希一致=verified；Git 来源=external；其他=unverified）。**这是标签，不是操作系统沙箱** |
| `requiredCapabilities` | 非空字符串数组（如 `browser.cdp`）；只做记录与检查提示，不授予权限 |
| `dependencies` | `["mcp:github-mcp", { "key": "skill:x", "optional": true }]` |
| `compatibility` | 字符串或对象（如 `{ "hosts": ["toolkit", "pi"] }`） |
| `localOverride` | `{ "path": "../my-local-skill", "subpath"?: "..." }`：本地覆盖来源（仍是同一资产 id/type） |
| `hostOverrides` | 按 Host 覆盖 MCP 启动参数：`args`/`command`/`url`/`headers`/`options` 整体替换，`env` 合并；同一来源只登记一条资产 |

`provenance`（来源追踪）由目录计算，不写在 Manifest：`manifest`、`manifestKey`、`declaredSource`、`effectiveSource`、`override`、`lockFile`、`lockEntry`（installedPath/commit/contentHash/version/installKind/installedAt/updatedAt/override）。

## 三、3. 目录条目（`catalogAll` / `buildCatalog`）

每个条目包含任务书要求的字段：`id`、`name`、`type`、`source`、`sourceRef`、`version`、`commit`、`contentHash`、`adapter`、`entry`、`dependencies`、`compatibility`、`scope`、`loadPolicy`、`trustLevel`、`requiredCapabilities`、`status`、`provenance`，外加 `executionModel`、`enabledHosts`、`mounts`、`localOverride`、`statusDetail`。

`status`：`available`（已登记未锁定）、`installed`（锁定且哈希一致）、`drift`（来源内容与锁定哈希不一致）、`missing`（来源或安装路径不存在）、`error`、`declared`（agent 声明资产）。

### （一）操作

| 操作 | 入口 | 说明 |
|---|---|---|
| 发现 | `catalogAll` / CLI `catalog` | 读 Manifest/Lockfile/Profile 合成目录（只读） |
| 安装/挂载 | `installByKey` / `install` | 登记本地引用或克隆 Git，写 Lockfile（commit + SHA-256 + 文件哈希表 `files`） |
| 启用/禁用 | `enableAsset`/`disableAsset` + `sync` | 只改 Host Profile；sync 才写 Host 配置（备份、保留非受管条目） |
| 固定版本 | `install` / Lockfile | 本地来源锁定当前哈希；Git 锁定 commit；`install` 不自动追新 |
| 更新预览 | `diffByKey` / CLI `diff` | 本地：文件级 added/removed/changed（对比锁定时 `files` 表）；Git：远端 ref commit 对比 |
| 内容 Diff | `diffByKey` | 同上；旧锁定没有 `files` 表时退回哈希级比较并说明 |
| 依赖解析 | `analyzeEntries` / `dependencyOrder` | 缺失依赖（error；可选依赖 warning）、依赖环（error）、同类型同来源重复（warning） |
| 冲突检查 | `analyzeEntries` | 重复来源、兼容性 host 不匹配（warning） |
| 健康检查 | `inspectByKey` / CLI `inspect`；`doctor`/`health` | 来源存在、锁定一致、依赖、兼容性、本地覆盖；doctor 合并目录问题 |
| 回滚 | `rollbackByKey` / CLI `rollback` | install/update 改写锁定前自动留快照（`state/backups/catalog/<type>/<id>/<时间>/`，含 `entry.json` 与 Git 安装目录 `dir/`）；回滚恢复锁定与目录，快照用后即消耗 |
| 本地覆盖 | Manifest `localOverride` | 生效来源=覆盖目录；锁定 `source` 以覆盖为准并标 `override:true`；doctor 不算来源不匹配 |
| 完整性校验 | `verifyLockedAsset` / `doctor` | SHA-256 内容哈希；漂移报 `LOCK_DRIFT` |
| 资产级忽略 | Manifest `ignorePatterns` | 可选资产根相对glob数组，仅用于完整性哈希与diff；适合缓存、数据库等运行时数据，不影响复制与权限边界 |

### （二）数据兼容

1. Lockfile schemaVersion 仍为 1；新增字段（`files`、`override`）是可选扩展，旧 Lockfile 可直接读取（`files` 缺失时 diff 退回哈希级）。
2. Manifest 旧字段与旧 Profile 格式不变；新字段全部可选。
3. 真实仓库 Manifest 未改（测试断言资产数量与内容不变）。

## 四、4. 信任与权限边界

1. 目录只是**登记与检查**：不启动 MCP、不执行 Workflow、不执行第三方代码；`trustLevel` 不能提升委员权限，也不是 OS 沙箱。
2. 外部资产（Skill/Rules/网页/工具返回/外部 Agent 输出）不天然可信；Host 侧的权限、写边界、MCP 本地策略（只读/审批/幂等/暴露）仍由各 Host 代码强制执行。
3. 凭据不进入 Manifest/Lockfile/Profile（校验会报 `MANIFEST_SECRET_INLINE`）；环境变量占位符 `\${VAR}` 只用于路径模板。
4. 更新必须显式 `update`；`sync` 发现漂移会拒绝写入（`LOCK_DRIFT`），不会悄悄用未锁定内容。
5. 回滚快照只留最近 20 份；旧快照自动清理。

## 五、5. 其他接入协议与形式的评估（截至 2026-12 的工程判断，不是官方声明）

| 形式 | 用途 | 成熟度/适用性 | 本轮状态 |
|---|---|---|---|
| MCP（stdio / Streamable HTTP） | 工具、资源、Prompt | 成熟；pi 与 agent-toolkit 已有客户端 | **已接入**（mcp-stdio / mcp-http 适配器） |
| Agent Skills（SKILL.md 标准） | 任务知识 | 开放格式；本生态 agent-skills 已采用 | **已接入**（filesystem 适配器；索引→按需全文→references） |
| Git / Filesystem | Skill/Rule/文档/配置资产 | 成熟 | **已接入**（local/git 来源） |
| CLI | 本地程序、脚本 | 成熟但安全边界弱（参数注入、工作目录、超时） | 评估：需要白名单 + 参数化 + `shell:false`，本轮不新增 |
| OpenAPI / REST | 外部 HTTP API | 成熟；但每个 API 的鉴权/分页/幂等差异大，需显式契约 | 评估：可做 HTTP 适配器；本轮只留 `http` adapter 枚举 |
| A2A | 外部 Agent 通信/委派 | 有标准化组织背书，生态仍在早期；身份/认证/权限模型需先定义 | 仅评估（`a2a` 枚举预留），未实现 |
| ACP | Agent 与 IDE/执行端交互 | 编辑器侧生态；与本机 Host 集成场景有限 | 仅评估（`acp` 枚举预留），未实现 |
| Hooks / Middleware | 生命周期扩展 | 需明确触发点/输入输出 Schema/失败隔离 | 评估：见 Stage 7 设计；本轮未接入 |
| Context Provider | 按需向上下文提供资料 | 与 Context Manager 的 Retrieved Context 分区对应 | 接口设计见 Stage 3；本轮未接外部实现 |
| Webhook / Event Source | 外部事件触发 | 需要鉴权、去重、重放保护 | 仅评估（`lifecycle`/`webhook` 方向），未实现 |
| Database Adapter | 外部结构化数据 | 需要驱动与只读 SQL 边界 | 仅评估，未引入 |
| Scheduler / Watcher | 定时与文件变化触发 | 需要常驻调度与幂等 | 仅评估，未引入 |

## 六、6. CLI

```bash
node src/cli/main.mjs catalog [--type mcp|skill|rule|agent] [--json]
node src/cli/main.mjs inspect skill:browser [--json]
node src/cli/main.mjs diff skill:browser [--json]
node src/cli/main.mjs rollback skill:browser [--json]
node src/cli/main.mjs health [--json]      # 同 doctor
```
