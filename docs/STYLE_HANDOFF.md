# 布局与样式交接：v1.3.0

## 目标与当前状态

用户认为 v1.2.0 的外观不满意，要求先完成新布局，再交其他 AI 重构样式。本分支 `feat/context-sync-layout` 已实现结构及功能，尚未合入主分支或发布正式标签。保持插件名称、ID、数据目录和本地 SVG logo。

接管配置为第一个默认页签，账号与额度为第二个，请求日志为第三个。接管页内部按以下顺序纵向排列：

1. **账号配置摘要卡**：当前账号、模型、思考档位；点击编辑向下展开表单，保存成功收起，取消恢复生效配置。不要把账号授权/额度管理重复搬入此处。
2. **会话映射与上下文进度**：两个会话 ID、同步版本和时间、上下文同步按钮、取消映射按钮。

**请求日志**已从接管页移出，放进第三个独立页签。保留顶部请求状态与小型 loading，下面是可折叠的逐次请求测量记录。不要再搬回配置页。

工作树包含用户其他 AI 的未提交样式调整，以及本轮后端修补。继续在此基础上调整视觉；安装版与源码版的既有样式存在差异，勿用旧包整目录覆盖。独立预览服务中的合成数据不代表真实账号或映射。

## 主要文件

| 文件 | 作用 |
|---|---|
| `panel/index.html` | 结构、可访问标签、表单与控件 ID |
| `panel/style.css` | 排版、主题变量、状态样式和减少动态效果 |
| `panel/app.js` | UI 状态与事件；改结构时核对所有固定 ID |
| `panel/format.mjs` | 错误与额度的保守展示 |
| `src/admin.mjs` | 固定管理 API 与面板脚本组合，通常无需修改 |
| `test/panel-flow.test.mjs` | 表单、页签、同步、映射和请求状态回归 |
| `test/panel.test.mjs` | 格式化与错误文案回归 |
| `docs/VALIDATION.md` | 已验证范围及限制 |

原生 `plugin://` 面板通过 `preload.js` 和经典 `bundle.js` 加载。不要随意改成依赖 CDN、外部字体或新的模块启动流程；此前已处理宿主不稳定执行 module script 的问题。

## 控件契约

| ID | 行为 |
|---|---|
| `tab-session` / `panel-session` | 第一个默认页签及其内容 |
| `tab-accounts` / `panel-accounts` | 账号授权及额度 |
| `tab-logs` / `panel-logs` | 第三个独立页签“请求日志” |
| `current-binding` | 账号配置的生效摘要 |
| `edit-selection` | 展开/收起编辑，维护 `aria-expanded` / `aria-controls` |
| `selection-form` | 编辑表单；保留现有字段 ID |
| `cancel-selection` | 放弃草稿，不请求后端 |
| `mapping-host-id` / `mapping-id` | 宿主 ID 与实际远端 Gemini ID |
| `mapping-version` | 成功完整同步的版本 |
| `mapping-initialized` | 当前版本上次完整同步时间 |
| `mapping-last-sync` | 最后一次已确认同步时间 |
| `mapping-last-incremental` | 当前版本最后增量时间 |
| `mapping-progress` | 已确认传入宿主消息数 |
| `sync-status` / `sync-context` | 同步状态标签及“重新同步”按钮，排队下次同步 |
| `reset-mapping` | 文案“取消映射”，只取消当前精确范围 |
| `request-spinner` | 只在实际请求进行中显示，装饰性 `aria-hidden` |
| `activity-origin` / `activity` | 请求状态与明细 |
| `request-card` / `request-log-list` | 日志卡片与逐次可折叠记录；使用 `textContent` 展示 |

## 同步语义：不能仅靠改文案改变

- 点击“重新同步”只设 `syncPending=true`。下一次原聊天发送才拿到最新完整上下文。
- 有效且历史连续时，向同一 Gemini 会话发送权威完整快照，覆盖旧上下文及工具清单；之后继续增量。
- 映射按账号 + 宿主 CID 持久保存；不因时间、调用次数、重启、模型/思考档位变化或失败而自动初始化。切换账号时复用该账号已有映射。
- 历史编辑、分支、压缩或不支持续接的数据形态显示 `blocked`，保留成功进度，等待用户手动同步或取消映射。非历史上下文字段变化使用增量。
- “取消映射”放弃当前本机游标，下次新建，不删除宿主/远端聊天。
- 上述操作要求当前账号/CID/模型/思考档位及远端 ID 快照仍匹配，且宿主空闲、无未保存配置；失败显示固定错误，不自动重试。
- 同步进度不是模型失忆检测。不要把按钮点击或未验证回复画成同步成功；缺少新 handle 时保留可确认的进度，同时明确标为需要恢复，不能显示可继续增量。
- “允许重试”对保有成功检查点的 `request_failed` 或 `history_changed` 映射开放重新校验。下一次发送仍须验证已确认历史和新增工具结果。中断或再次校验失败时保持阻止。

## 状态/API

`POST /api/mapping/sync` 与 `POST /api/mapping/reset` 均传精确快照：

```json
{
  "accountId": "当前账号 ID",
  "conversationId": "当前 Antigravity CID",
  "model": "gemini-neon",
  "thinking": 1,
  "geminiConversationId": "当前映射的 Gemini ID，blocked 且确无凭据时为 null"
}
```

`state.mapping`：

- `status`：`mapped` / `unmapped` / `busy` / `blocked`。
- `requiresSync` / `blockedReason`：需要用户恢复及固定原因枚举；不要在前端自行认定可以全量。
- `expiresAt`：当前为 null，没有本机时间失效策略。
- `syncVersion`：初次成功为 1；完整初始化或手动完整同步成功后递增；普通增量不变。
- `initializedAt`：最近一次成功完整同步的版本基线时间，包括手动同步。
- `lastSyncedAt`：最近任意一次成功提交的完整/手动/增量同步。
- `lastIncrementalAt`：当前版本最近成功增量；新完整版本后为 null。
- `syncedMessageCount`：本次真实传入 `hostContext.contents.length`，不包含尚未由宿主接受的新增输出。
- `syncPending`：已安排下一次完整同步，不能提前增加版本或修改成功时点。

映射检查点在私有数据目录持久保存，正常重启及同一账号重新授权保留；删除账号移除其本机映射。检查点包含不透明续接凭据和摘要，UI 只能使用安全状态投影，不能读取或展示凭据。容量满时拒绝新建，不自动淘汰后全量。

`state.requestLog` 是当前账号 + CID 的最近 20 条安全统计，进程内总上限 100 条，重启后清空。每条包含 `sequence`、`status`、`mode`、`reason`、`startedAt`、`totalMs`、`sentPromptBytes`、`fullPromptBytes`、`hostBytes`、`actualWireBytes`、`uploadedImageBytes`、`responseBytes`、`firstResponseMs`、`historyMessages`、`newMessages`、`historyImages`、`newImages`、`providerAttempts`、`toolCalls`、`remoteConversationId`、`syncVersion` 及安全校验/错误枚举；未知值为 null。统计不是计费 Token 或会员额度，不把 HTTP 首个响应头标为首 Token 时间。

`state.request` 只描述当前 CID 实际在途模型请求：

```json
{"status":"running","startedAt":"ISO 时间","model":"gemini-neon"}
```

空闲时为 `idle`，时间及模型为 null。宿主执行工具不等于 Gemini 仍在生成。轮询失败后显示状态未知并停止 spinner，禁止操作。减少动态效果时保留文字提示并停止动画。

## 验证

当前完整回归 248 项通过。真实 Gemini 已验证持久化后增量、非历史规则增量、手动同步后再增量，以及官方 App 原会话跨进程重启保持同一 ID；真实面板已检查第三个“请求日志”页签与逐次详情。

```sh
node --test test/*.test.mjs
node scripts/package.mjs ./releases
agy plugin validate ./releases/gemini-bridge-for-antigravity-1.3.1.zip --strict
```

样式改完至少检查：窄侧栏无溢出、三个页签及键盘切换、表单展开/保存/取消、无账号、无映射、blocked、排队同步、忙碌/未知/错误、缺少新游标、长 ID、逐次日志展开保留和减少动态偏好。使用合成数据即可做外观验证，不需要接触真实 Token 或业务项目。
