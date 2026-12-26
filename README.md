# agent-config

个人 Agent 生态的**本地资产与配置管理**工具。它解决「资产从哪里来、装的是哪个版本、哪个 Host 启用了什么」三件事；它不是新的 Agent Host，不是 MCP 运行时管理器，也不是 Workflow Runtime。

## 边界

| 职责 | 归属 |
|---|---|
| 资产 Manifest（MCP / Skill / Rule / Agent 描述与来源） | `agent-config` |
| Host Profile（各 Host 启用哪些资产、配置写到哪） | `agent-config` |
| 版本锁定（Git commit / 内容哈希）与本地安装状态 | `agent-config` |
| Host 配置格式转换与同步（my-agent / Pi / Codex；Toolkit 仅说明） | `agent-config` Adapter |
| MCP 进程启动/连接/重连/工具注册 | 各 Host 自己的 Runtime Manager（如 `my-agent/kernel/mcp/`） |
| Workflow / Capability 执行、审批、Worker | `agent-toolkit` |
| Skills 资产内容 | `agent-skills` |
| Rules 资产内容 | `agent-rules` |
| Agent 身份、会话、Persona、Memory、Goals | `my-agent` |

`agent-config` 不导入 `my-agent` 或 `agent-toolkit` 的内部业务代码，只按真实配置文件格式读写 JSON/目录；不保存任何 Token、密码或私钥。

## 目录

```text
agent-config/
├── manifest/
│   ├── mcps.json       # MCP 服务资产（本地路径 / Git 源、入口、运行时、vault 路径模板）
│   ├── skills.json     # Skill 资产（指向 agent-skills/skills/<name>）
│   ├── rules.json      # Rule 资产（global / host 规则文件）
│   └── agents.json     # Host 声明
├── profiles/
│   ├── my-agent.json   # my-agent 启用关系与真实配置目标
│   ├── pi.json         # Pi 启用关系与真实配置目标
│   ├── codex.json      # Codex CLI 启用关系与真实配置目标
│   └── toolkit.json    # 明确不需要 Skills/Rules Profile，只记录原因
├── src/
│   ├── cli/            # CLI 入口
│   ├── config/         # ${VAR} 路径模板展开与默认变量
│   ├── manifests/      # Manifest 加载与校验（含明文凭据检测）
│   ├── profiles/       # Profile 读写与 enable/disable
│   ├── installers/     # 本地引用 / Git 克隆、锁定、哈希校验
│   ├── lockfile/       # agent-lock.json 读写
│   ├── adapters/       # my-agent / pi / codex / toolkit Host Adapter
│   ├── doctor/         # 只读体检
│   └── util/           # 原子写、备份、路径哈希、复制
├── tests/
└── agent-lock.json     # 当前本机安装锁定（执行 install 后生成）
```

## 三个概念分开

1. **Registry**：Manifest 描述资产从哪里发现（本地相对路径或 Git URL + ref），类型/作用域/入口。
2. **Package Management**：`install` 登记/克隆并写入 Lockfile（commit + SHA-256 内容哈希），`update` 显式刷新锁定；`sync` 只使用已锁定版本，发现内容漂移时拒绝写入并提示先 `update`，不会在 Host 启动时悄悄拉最新版本。
3. **Runtime Management**：MCP 由各 Host 按需启动和连接；agent-config 不保留常驻进程、不保存连接/Worker/Workflow 状态。

## 统一外部能力目录（Catalog）

`catalog` 把 Manifest / Lockfile / Profile 合成一张表，把 Source、Asset、Adapter、Mount、Load Policy、Execution Model 六个概念分开（详见 `docs/CATALOG.md`）：

- 每个条目含 `id/name/type/source/sourceRef/version/commit/contentHash/adapter/entry/dependencies/compatibility/scope/loadPolicy/executionModel/trustLevel/requiredCapabilities/status/provenance`。
- 新增 Manifest 可选字段：`name`、`adapter`、`loadPolicy`、`executionModel`、`scope`、`trustLevel`、`requiredCapabilities`、`dependencies`、`compatibility`、`localOverride`；旧 Manifest/Profile/Lockfile 完全兼容（新字段可选，Lockfile schemaVersion 仍为 1）。
- 操作：`catalog`（发现）、`inspect`（单资产体检）、`diff`（更新预览：本地文件级 diff / Git commit 对比）、`rollback`（回滚到最近快照）、`doctor|health`（健康检查含依赖缺失/依赖环/重复来源/兼容性）。
- 更新前自动留快照（`state/backups/catalog/`），回滚恢复锁定与 Git 安装目录；`localOverride` 可用本地目录覆盖来源但仍记来源追踪。
- 目录只做登记/检查/锁定，不执行第三方代码、不启动 MCP；`trustLevel` 是标签不是沙箱，不提升委员权限。

## 配置路径约定

- 所有路径支持相对 `AGENT_CONFIG_HOME`（默认本仓库根）或 `${ENV_VAR}` 占位符；默认变量：
  - `MY_AGENT_HOME`：默认 `../my-agent`
  - `PI_AGENT_DIR`：默认 `~/.pi/agent`
  - `CODEX_HOME`：默认 `~/.codex`（或环境变量 `CODEX_HOME`）
  - `MY_KEY_DIR`：默认 `../../my/key`
  - `MEMORY_REPO_PATH`：Memory 引擎代码仓库（默认 `../../my/memory`；只锁定 `engine/` 子目录）
  - `MEMORY_ROOT`：私人记忆数据目录（默认同上；不得指向 agent-config 仓库内部或 Memory 代码目录内部）
- Manifest/Profile 只写占位符与相对路径，不写死机器绝对路径。默认变量展开成绝对路径后交给 Host 配置（例如 my-agent `data/mcp.json` 的 `command`/`args`）。
- `memory` 也是受管 MCP 资产：Profile 通过 `vars.MEMORY_AGENT_ID` / `vars.MEMORY_ACCESS_PROFILE` 注入各 Host 可信身份与访问档位；同步只写路径模板和环境变量名，不复制、不提交任何私人记忆内容。
- 迁移旧的手工 `memory` 条目：先 `sync --host <host> --dry-run` 对比旧配置与 `MEMORY_ROOT`，确认指向现有数据目录后再正式 sync；修改前自动备份旧配置。实际配置若仍使用人工 MCP 键名（与 Manifest id 不一致），dry-run 会显示将新增受管条目而保留旧非受管条目，需人工决定是否清理，不自动覆盖或重建空记忆库。
- 本机目录约定：`../machine-facts` 实际对应 GitHub 仓库 `machine-facts-mcp`（本地目录名保留 `machine-facts`，Manifest、`MACHINE_ROOT`、README 一致使用该本地约定）。
- `MY_KEY_DIR` 只用于拼出 `vault.json` 路径；agent-config 不读取凭据内容，也不把 token 写入 Manifest/Profile/Lockfile。

## Host 配置格式与 Adapter

### my-agent Adapter

读取/同步真实文件：

- `data/mcp.json`：对象格式 `{ "<server>": { transport, command, args, env?, workspaceArg?, timeoutMs? } }`。同步只重写 manifest 列为受管的 MCP 键，**保留**用户自己维护的条目（如 `memory`）；禁用某 MCP 只移除该受管键，修改前备份。
- `data/skills.json`：保留 `aliases` 与旧 `skills` 记录，只维护 `disabled`（按 Profile 启用列表算出受管 Skill 的禁用项）。
- `data/rules.json`：`{ "disabled": ["global/xx.md", "hosts/my-agent/xx.md"] }`，由 my-agent Rules 加载器读取；同样只维护受管路径。

### Pi Adapter

- `targets.mcpConfig`（默认 `${PI_AGENT_DIR}/mcp.json`）：读写 `mcpServers` 对象，保留非受管条目（如用户自己的 `context7`、`memory`）；写入 `timeout` / `description`；已解除 `exposure` / `toolExposure` 等工具限制，已接入的 MCP 全部工具都放开，不写限制字段。
- `targets.skillsDir`（默认 `${PI_AGENT_DIR}/skills`）：把启用 Skill 从已安装路径复制到 `<skillsDir>/<name>/`；受管目录记录在 `.agent-config-managed.json`。不覆盖未受管理的同名目录；禁用/替换时把旧目录移到 `.agent-config-archive/` 而不是物理删除。
- `targets.rulesDir`（默认 `${PI_AGENT_DIR}/rules`）：按 `global/` 与 `hosts/pi/` 写入启用规则文件；同样使用受管标记，禁用时归档。Pi 的 `rules.js` 扩展从该目录加载 `global/*.md` + `hosts/pi/*.md`。

### Codex Adapter

Codex CLI（`codex`）的配置格式是 TOML + `AGENTS.md`，与 Pi 的 JSON 不同：

- `targets.mcpConfig`（默认 `${CODEX_HOME}/config.toml`）：在 `config.toml` 末尾维护 `[mcp_servers.<key>]` 段（由 `manifest/mcps.json` 的 `hostKey.codex` 映射键名）；只重写本 Adapter 受管的 MCP 段（受管键记在 `${CODEX_HOME}/.agent-config-managed.json`），保留其余配置。已解除工具限制：不生成 `disabled_tools`，也不映射 `pi` 的 `exposure`（deferred）；`headers` 里 `!命令` 动态头映射为 `http_headers_helper`（`scripts/codex-http-headers-helper.mjs` 包装成 JSON 头对象）；资产可声明 `codex.stdioBridge = true`，用 `scripts/codex-mcp-bridge.mjs` 包住 stdio server，拦截 Codex 0.180 先发的 MCP 2026-07-28 `server/discover` 探针并回 `-32601`（老 FastMCP 服务器如 zotero-mcp 不会应答该探针）。已接入的 MCP 工具一律保持 direct 全量可见，不生成 `disabled_tools` 或 `omit_tools_from`。
- `targets.skillsDir`（默认 `${HOME}/.agents/skills`）：把启用的 Skill 从已安装路径复制到 `<skillsDir>/<name>/`（Codex 用户级技能发现路径；`$CODEX_HOME/skills` 也兼容但已标 deprecated）；受管标记与归档方式同 Pi。
- `targets.rulesFile`（默认 `${CODEX_HOME}/AGENTS.md`）：把启用的 `global/*.md` + `hosts/codex/*.md` 按顺序拼成单个 `AGENTS.md`（Codex 启动会话时读一次全局 `AGENTS.md` 与项目链上的 `AGENTS.md`；规则改动后需重新 `sync --host codex` 并新开会话）。

### agent-toolkit

agent-toolkit 的能力与 Workflow 来自代码与工作区，**不需要** Skills/Rules 资产 Profile；外部 MCP 的信任/审批/幂等/暴露策略必须在工作区 `mcp-servers.json` 中本地显式配置，不能由资产 Profile 自动生成或放宽。`profiles/toolkit.json` 只保留启用关系为空和原因说明；`sync --host toolkit` 会明确跳过。

## 文件格式

### Manifest（`manifest/*.json`）

```json
{
  "schemaVersion": 1,
  "assets": {
    "github-mcp": {
      "type": "mcp",
      "description": "GitHub REST 服务",
      "source": { "type": "local", "path": "../github-mcp" },
      "entry": "src/server.mjs",
      "runtime": "node",
      "version": "0.2.0",
      "env": { "GITHUB_VAULT_PATH": "${MY_KEY_DIR}/vault.json" }
    }
  }
}
```

- `source.type`：`local`（`path` 相对 agent-config 根，可加 `subpath`）或 `git`（`url` + `ref`，可选 `subpath`）。
- MCP：`transport`（stdio/http）、`entry`、`runtime`（node/python/command）、可选 `args`、`env`、`workspaceArg`、`timeoutMs`、Pi 展示字段 `pi`。
- 资产可选 `ignorePatterns`：资产根相对glob数组，哈希/锁定/diff时忽略对应运行时数据；不用于Host复制，也不构成权限边界。`mcp:agent-search` 用 `["data/"]` 忽略SQLite缓存。
  - `transport: 'http'` 使用 `url` 和可选 `headers`；`headers` 值支持 `${VAR}` 占位符或 `!command` 动态命令（例如从 vault 取 Bearer），明文凭据仍被拒绝。HTTP MCP 不需要本地 `source`/安装锁定。
  - `runtime: 'command'` 使用展开后的 `command` 与 `args`，不再把 `entry` 拼到参数前面；可省略 `source`，也不要求安装锁定（可用于 `github-mcp-server.exe`、`uvx`、`zotero-mcp.exe` 等外部命令）。
  - `hostKey` 可按 Host 映射 MCP 服务器键名（如 `{ "pi": "browser", "my-agent": "browser" }`），不设时用资产 id；同一 Host 启用资产映射到同一键名时同步前报 `HOST_MCP_KEY_CONFLICT`。
  - `hostOverrides` 可按 Host 覆盖同一来源资产的启动参数：`args`/`command`/`url`/`headers`/`options` 整体替换，`env` 与基础值合并；用于同一来源在不同 Host 上启动参数不同的情况；当前全局策略已放开工具与服务级写开关（`github-mcp` 无 `--read-only` / `--exclude-tools`，`email-mcp` 基础 env 统一 `EMAIL_MCP_ENABLE_WRITE=1`），避免同源重复登记触发 `CATALOG_DUPLICATE_SOURCE`。
  - `sync` 在写任何 Host 文件前完成资产存在性、键名冲突、安装哈希与技能/规则文件预检；Pi 配置不写入 `transport` 字段。
- Skill：`source.subpath` 必须指向具体技能目录（含 `SKILL.md`）。
- Rule：`ruleScope`（global/host/project）、host 规则的 `host`、`rulePath`（相对 rules 根，如 `global/00-x.md`）。
- 禁止在 Manifest 写明文 Token/密码/密钥（校验会报 `MANIFEST_SECRET_INLINE`）；环境变量值使用 `${VAR}` 占位符。

### Profile（`profiles/<host>.json`）

```json
{
  "schemaVersion": 1,
  "host": "my-agent",
  "targets": {
    "mcpConfig": "${MY_AGENT_HOME}/data/mcp.json",
    "skillsConfig": "${MY_AGENT_HOME}/data/skills.json",
    "rulesConfig": "${MY_AGENT_HOME}/data/rules.json"
  },
  "enable": { "mcps": [], "skills": [], "rules": [] }
}
```

Profile 只描述启用关系与目标路径，不包含运行时状态、任务状态、用户数据或凭据。

### Lockfile（`agent-lock.json`）

每条记录包含：`assetId`、`type`、`source`、`installedPath`（相对 agent-config 根）、`commit`（本地来源尽量记录 git HEAD）、`contentHash`（SHA-256）、`version`、`installedAt`/`updatedAt`。本地来源不复制文件（锁定路径就是来源目录）；Git 来源克隆到 `state/installed/<type>/<id>/`，旧版本移动到 `state/backups/`，可人工回滚。

## CLI

```bash
node src/cli/main.mjs --help
node src/cli/main.mjs list [--type mcp|skill|rule|agent]
node src/cli/main.mjs catalog [--type mcp|skill|rule|agent]
node src/cli/main.mjs inspect skill:browser
node src/cli/main.mjs diff skill:browser
node src/cli/main.mjs status [--host my-agent]
node src/cli/main.mjs doctor
node src/cli/main.mjs health
node src/cli/main.mjs install mcp:github-mcp
node src/cli/main.mjs update skill:browser
node src/cli/main.mjs rollback skill:browser
node src/cli/main.mjs sync --host my-agent --dry-run
node src/cli/main.mjs sync --host my-agent
node src/cli/main.mjs enable pi skill:browser
node src/cli/main.mjs disable pi skill:browser
```

- 全局选项：`--home <目录>`（或用 `AGENT_CONFIG_HOME`）、`--json`。
- `sync` 修改 Host 配置前在同目录/`state/backups/hosts/<host>/` 下生成时间戳备份；`--dry-run` 只报告将写的内容。`sync` 不会自动更新锁定版本。
- `install` 已锁定时返回 `already-installed`（并提示内容是否漂移）；`update` 显式刷新 Lockfile；`uninstall` 默认保留文件，`--delete-files` 也只把克隆目录移到备份区。
- `doctor` 只读检查，发现问题返回非零退出码；`PROFILE_ASSET_NOT_INSTALLED` / `LOCK_DRIFT` 为警告，缺失来源/配置错误/未知引用为错误。

## 测试

```bash
npm test
```

测试覆盖 Manifest/Profile 校验、明文凭据拒绝、Lockfile 固定与显式更新、本地/Git 来源安装、my-agent/Pi/Codex Adapter 同步与备份、禁用归档、漂移检测、CLI 退出码与真实仓库 manifest 校验。

## 许可证

MIT，见 `LICENSE`。本仓库为独立本地配置与资产管理工具（GitHub 公开仓库），不包含凭据、Token 或机器密钥；实际 Host 配置与运行状态不入库。
