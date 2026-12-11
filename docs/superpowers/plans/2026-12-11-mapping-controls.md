# 映射状态与定向重建实施计划

用户确认布局：页签下第一排两列，左为最近响应，右为当前会话映射；下面整宽区域随页签切换账号/接管配置。用户进一步确认：有效且已同步的历史映射不重复发送完整上下文，无法证明同步状态或主动重建时完整初始化。

## 交互与后端契约

- `state.mapping` 始终对应当前已保存配置及传入宿主 CID，不取其他会话的最近结果充当映射。无账号、无 CID 时为 null。
- 存在配置和 CID 时返回 `{accountId, conversationId, model, thinking, status, geminiConversationId, turns, expiresAt}`；status 为 mapped、unmapped 或 busy。只读实际远端会话 ID，不返回不透明续接字节、历史哈希或项目内容。
- 过期/达到轮次上限时视为 unmapped，读取状态不延长有效期。pending 续接可显示原 ID，pending 首次初始化显示 busy 且没有远端 ID。
- `POST /api/mapping/reset` 携带完整当前快照 `{accountId, conversationId, model, thinking, geminiConversationId}`。host 在串行队列中校验账号/配置仍一致、当前宿主回合空闲及无当前在途请求、远端 ID 未改变，才清除这一个精确游标并清除该 CID 的失败拦截。配置或映射过时明确拒绝，其他会话/账号不受影响。按钮不主动生成。
- adapter 提供 `getMapping({accountId,conversationId,model,thinking})`、`clearContinuations(filter)` 和 `revokePendingContinuations()`。清除支持模型/思考档位精确匹配。账号删除、重授权和关闭仍清理相关状态。
- 保存账号/模型和切换通道不再清除其他已完成游标，而是撤销 pending ticket；每次续接仍严格校验整个上下文和历史。更新默认配置即使发生在生成中，也不能让迟到结果复活游标。
- 当前映射显示当前生效账号与模型、宿主会话 ID、Gemini 会话 ID 或未映射说明。重建按钮在 busy、unknown、缺失映射或未保存配置时禁用。
- 文案：无映射时“下次发送时创建并完整初始化”；重置后显示“已放弃当前映射，下次发送时重新建立并同步完整上下文”。

## 实施步骤

- [x] 基线 137 项通过。
- [x] 后端先写失败测试，再实现只读状态、精确失效、pending 撤销、认证路由、空闲/快照校验及定向重建。
- [x] 前端先写失败用例，再把最近响应移出 tab panel，增加两列公共状态行和映射信息、重建按钮与过时状态处理。
- [x] 回归重点：账号/CID/模型隔离、过期不假报、状态不续期、忙时禁止、过时点击不误删、其他游标保留、下一次完整初始化、有效映射继续只发增量。
- [x] 浏览器视觉检查：两列在上，页签内容整宽在下；映射、空态、busy、切换页签及定向重置正确。
- [x] 独立审查、全量测试和严格打包；保留新 ID、数据目录和 logo。

无持久化、无远端历史枚举、无自动重新登录，不增加依赖。主线程负责 UI、集成、验证及发布；后端可作为边界明确的子任务实现。
