# 双机同步（twin-sync）

一个 Mira 插件：把 Mira 里的三类数据 —— **助手（assistants）、事项（items）、目标（goals）** ——
和一个共享的 Git 仓库同步。**仓库是唯一数据源**（single source of truth），两台电脑之间不做合并：

- **上传本机到仓库**（`push`）：把本机当前的三类数据写成仓库里的唯一数据（覆盖仓库原状）。
- **从仓库同步到本机**（`pull`）：把仓库里的数据写进本机 Mira，使本机与仓库一致。

典型用法：在改动的电脑上「上传本机到仓库」，再到另一台电脑上「从仓库同步到本机」。
只在本机使用，不上架插件市场；共享仓库是私有的 `CalsRanna/twin-sync-data`。

## 怎么用

1. 在 Mira 右侧栏「应用 › 插件页面」、⌘K 搜「双机同步」，或 设置 › 插件 › Mira 插件 › 双机同步 › 打开，打开「双机同步」页面。
2. 页面显示：本机三类数据的条数、仓库（唯一数据源）的条数与更新时间，以及**本机与仓库的差异**：
   仅本机有（上传后进入仓库）、仅仓库有（拉取时会创建到本机）、两边不同（列出不同的字段；拉取用仓库的值，上传用本机的值）。
3. 点 **从仓库同步到本机** 或 **上传本机到仓库**（一次同步助手、事项、目标三类）；每次操作 Mira 会弹一次许可（这两个工具会写数据）。服务端工具调用时 Mira 会请求一次许可。
   - **按分类同步**：页面里「按分类同步」一栏可以只对 助手 / 事项 / 目标 中的某一类单独点「上传」或「拉取」。只拉取某类时本机其它两类不动；只上传某类时仓库里其它两类的记录保持原样（`pull` / `push` 工具都接受可选的 `collections: ["assistants" | "goals" | "items"]` 参数）。
4. **另一台电脑**：把本插件目录拷过去（或 `plugin pack` 后拷 `dist-plugin`），从本地文件夹安装，批准权限；
   在页面设置里确认「共享仓库」相同；那台电脑的 git 需要能访问该私有仓库（例如 `gh auth login` 或 git 凭据）；
   然后点「从仓库同步到本机」。

## 同步什么、存在哪、怎么写

| 数据 | 本机存放 | 读 | 写回本机 |
|---|---|---|---|
| 助手 | `~/.mirasim/chat/assistants.json` | 直接解析文件 | `mirasim-chat assistants add \| set \| remove`（官方 CLI，按所有者身份写，带校验） |
| 事项 | 房间日志 `rooms/<room>/log/*.jsonl`：`card.type="item"` 的 message + 后续 `assign`/`labels`/`milestone`/`resolve`/`later`/`collab`/`delegate`/`check`/`relate`/`parent`/`edit` 等行 | 自己折叠日志（规则见 `~/.mirasim/chat/README.md`） | 聊天 spool（`spool/tmp → spool/new`，host 负责编号、校验、落盘），每条 drop 带确定性 `cid` 以便重试幂等 |
| 目标 | 同一套日志：`card.type="milestone"` 的 message（标题 + 完成条件）+ `due`/`leads`/`channel`/`resolve`/`labels` | 同上 | 同上（milestone / leads / due / labels / resolve / channel / edit 行） |

> 插件页面（沙箱）本身拿不到这三类数据，所以插件带了一个本机按需 MCP 服务
> （`.mcp.json` 的 `twin-sync-server`，`services` 声明为 `host:service`），页面通过
> `space.service.call` 调它。服务只在调用时启动，空闲 120 秒自动结束。

### 数据身份（跨机器如何认同一个东西）

- 助手：`id`（如 `developer`）。
- 事项 / 目标：根消息行的 `cid`（如 `item-new:claude:…`）作为记录 UID；由同步创建到另一台的记录沿用同一个 `cid`。
- 关联：事项的所属目标、上级事项、关联事项、负责人/协作人/负责人（leads）都存 UID 引用，写回时换算成该机器本地的 seq。
- 房间：记录保留来源房间；如果本机没有那个房间（比如另一台的某个私聊），事项落到本机的 `items` 房间（没有则 `general`）。
- 用户：负责人等 UID 在本机存在则原样使用；不存在时按同名的人匹配；都不行则留空并在结果里提醒。

### 仓库结构与同步规则

- 仓库根目录的 `state.json` 是唯一数据源：`{schema, machine, generatedAt, assistants, goals, items}`。
  每次「上传」用本机快照整体替换它并提交推送（若同时有别人推送，会重新拉取后覆盖再推）。
- 「拉取」= 让本机与 `state.json` 一致：
  - 仓库有而本机没有 → 在本机新建；
  - 两边不同 → 用仓库的字段值更新本机（包括清空：标签清空、负责人去掉、以后再看取消、验收项取消等）；
  - 本机有而仓库没有：
    - 助手里非内置的 → 从本机移除；内置的 `matrix` 无法移除，保留并注明；
    - 事项 / 目标 → Mira 没有删除操作，保留在本机，并在结果里列出来（想保留就上传）。
- 「上传」= 把本机当前三类数据写成 `state.json`。仓库里原本与本机不同的记录会被覆盖，报告里会说明覆盖了多少。
- 没有三方合并、没有按修改时间判胜负：任何一处不同都由你选方向（拉取以仓库为准，上传以本机为准）。

### 已知边界

- 不同步：**助手的工作区（`workdir`）**——它是每台电脑自己的设置（文件夹只在那台注册过），同步助手时既不读也不写，仓库里也不保存它；会话与线程消息、评论/讨论、reactions、事项关联的 session（link）、产出与验收证据、目标的频道在对方不存在时跳过、`routing`/`milestone-order` 等房间级设置。
- 事项的「状态」（待评估/进行中/已归档）由 host 从工作推导，不是可写字段，因此不同步；已归档通过 `resolve` 同步。
- 同步依赖本机 Mira 在运行（spool 由 host 消费；建议同步时 Mira 开着）。若 host 没在运行，写入会在超时后提醒并在下次拉取重试。

## 配置与数据

- 设置与状态都在 `~/.mirasim/twin-sync/`：
  - `config.json`：`remote`（共享仓库地址）、`branch`、`machineId`（本机标识，记在上传记录里）、`chatDir`。
    未写配置时默认：仓库 `https://github.com/CalsRanna/twin-sync-data.git`、分支 `main`、本机标识取主机名短名、聊天目录 `~/.mirasim/chat`。
  - `last-report.json`、`history.jsonl`：最近一次操作的报告与历史。
  - `repo/`：共享仓库的本地工作副本（插件自己管理，可删，会自动重新克隆）。
- 页面「设置」里可改仓库地址、分支、本机标识、聊天目录；保存是写操作，Mira 会请求一次许可。

## 开发与测试

```sh
node --test test/*.test.mjs        # 8 个测试：日志折叠、本地/仓库差异与拉取计划、两台模拟 Mira 的端到端（上传→拉取→修改→上传→拉取）、页面脚本⇄MCP 服务联调
mirasim-publish plugin check .       # 命令在 Mira 的 ~/.mirasim/bin/ 下
mirasim-publish plugin dev .         # 热挂载；Mira 重启会掉，需要再挂
mirasim-publish plugin pack .        # 打包到 dist-plugin/
```

目录：

```
plugin.json                 插件清单（services: sync；apps: panel；版本 0.2.0）
.mcp.json                   本机 MCP 服务入口（node pro.mira/server/mcp-server.mjs）
pro.mira/
  server/mcp-server.mjs     MCP stdio 服务：status / get_config / set_config / pull / push
  ui/page.html              独立页面「双机同步」
  lib/chat.mjs              读 ~/.mirasim/chat：助手、事项/目标折叠、spool 写入、assistants CLI
  lib/state.mjs             本机快照
  lib/diff.mjs              本机与仓库的差异比较、拉取计划（纯函数）
  lib/apply.mjs             把拉取计划写回本机（CLI / spool）
  lib/git.mjs               共享仓库的克隆、刷新、state.json 读写与发布（带非快进重试）
  lib/config.mjs            配置与报告文件
  lib/sync.mjs              status / pullFromRepo / pushToRepo / setConfig 编排
test/                       node:test 测试与模拟 host / 模拟聊天目录
```

MCP 工具（`services[].tools`）：`status`（只读）、`get_config`（只读）、`set_config`（写）、
`pull`（写，从仓库同步到本机）、`push`（写，上传本机到仓库）；写工具 Mira 会请求一次许可。
