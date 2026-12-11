<p align="center">
  <img src="assets/gemini.svg" width="64" height="64" alt="Gemini logo">
</p>

# Gemini Bridge for Antigravity

在 Antigravity 原来的会话中使用已授权 Gemini 账号，通过面板手动切换推理通道。

当前版本为 `v1.2.0`。当前验证目标为 macOS 上的官方 Antigravity 2.39.0。插件使用本地 Sidecar 接口，宿主更新后需要重新验证兼容性。

版本变化见 [更新记录](CHANGELOG.md)，实测范围见 [验证记录](docs/VALIDATION.md)。这是独立开发的兼容插件，与 Google 无隶属关系。

## 工作方式

1. 安装插件并启用 Gemini Bridge for Antigravity Sidecar。
2. 在原生会话右侧的新标签页菜单中选择 **Plugins → Gemini Bridge for Antigravity**。
3. 在「账号与额度」中点击“添加账号”，通过正常 Google OAuth 授权。
4. 在「接管配置」选择账号、模型与思考档位并点击“保存配置”，随后开启顶部总开关（或先拨开总开关再点“保存并启用接管”）。
5. 开启后，后续所有新建与已有会话均自动由 Gemini 接管，继续使用原来的聊天框、工作区、历史和宿主工具。
6. 关闭总开关，后续请求恢复 Antigravity 原生通道。

授权网页可在完成后关闭。日常推理不需要 Gemini 网页，也不需要安装 Gemini App。额度是否耗尽不会自动触发切换。

开启时，原生上下文会发送到所选 Gemini 账号的消费者服务。工具由 Antigravity 执行，继续使用宿主的审批、沙箱和计划模式。

## 安装

从本仓库的 [Releases](https://github.com/1290294212/gemini-bridge-for-antigravity/releases) 下载 `gemini-bridge-for-antigravity-1.2.0.zip`；`-source.zip` 是开发源码包。下载页同时提供 SHA-256 校验和。

解压运行时 ZIP 后，得到完整的 `gemini-bridge-for-antigravity` 目录。安装官方 `agy` CLI 后运行：

```sh
agy plugin install /path/to/gemini-bridge-for-antigravity
agy plugin enable gemini-bridge-for-antigravity
```

随后在 Antigravity 的插件管理界面启用 **Gemini Bridge for Antigravity** 的 Sidecar，并从会话的 Plugins 面板入口打开。启用 Sidecar 与开启 Gemini 模式是两个动作；模式启动时默认关闭。

这是原生 Sidecar 插件，使用本地目录或 GitHub 插件分发方式；不能当作 VS Code 的 VSIX 安装。当前宿主的 Marketplace 插件包不分发 Sidecar。

当前官方 App 会使用自身附带的 Node 运行插件，不要求另行安装 Node。源码开发和打包需要 Node 22 以上；打包脚本需要 `zip`，包检查使用 `unzip`。

也可以从源码安装：

```sh
git clone https://github.com/1290294212/gemini-bridge-for-antigravity.git
cd gemini-bridge-for-antigravity
agy plugin install .
agy plugin enable gemini-bridge-for-antigravity
```

更新时下载新版本，先在面板关闭接管、确认回合空闲，然后停用并从新目录重新安装。插件文件和账号数据分别保存；保留宿主插件数据目录即可继续使用原有账号。

### 从 v1.0.1 升级

`v1.0.2` 将插件 ID、包名和数据目录统一为 `gemini-bridge-for-antigravity`。开发阶段旧版不提供自动数据迁移：先在旧面板关闭接管，确认回合空闲，停用旧插件后安装新版，再重新添加并授权账号。不要同时启用两个插件。

```sh
agy plugin disable gemini-bridge
agy plugin uninstall gemini-bridge
agy plugin install /path/to/gemini-bridge-for-antigravity
agy plugin enable gemini-bridge-for-antigravity
```

## 原任务接力

在原聊天中结束或停止当前回合，确认没有工具正在执行，再开启 Gemini 接管，发送“继续刚才的任务，先核对已完成操作和当前进度”。插件会传递宿主本次提供的上下文，后续操作继续由宿主工具完成。

当前开关是全局接管，会影响所有新建及已有会话的后续请求。额度耗尽不会自动切换；原生额度完全耗尽后的完整长任务接力尚未完成验收，不能保证所有宿主辅助请求独立于原生额度。

## 同一 Gemini 会话续接

v1.1.0 会把本机账号、Antigravity 会话 ID、模型和思考档位关联到 Gemini 的续接状态。第一轮发送完整上下文；确认宿主历史准确包含上一轮回复后，后续沿用该 Gemini 会话，只发送新增用户消息、真实工具结果和更新的请求标记。

面板“最近响应”会显示“完整上下文”或“会话续接”。“提示文本减少”比较的是最终提示文本字节，不包含图片上传及传输封装，也不等于会员额度、模型上下文或计费 Token 的节省比例。

v1.2.0 将“最近响应”和“会话映射”放在页签下方的公共区域，一行两列显示；账号与接管配置在下方整宽切换。映射卡片显示当前生效账号、Antigravity 会话 ID 和实际 Gemini 会话 ID。切换账号、模型或宿主会话时按对应范围查找映射，不把其他会话的最近响应当成当前映射。

有效且历史一致的映射直接续接，不重复发送完整上下文。找不到、已过期或无法确认同步状态时，显示待建立，下一次发送会新建并完整初始化。

如果映射不符合预期，可在会话空闲时点击“重新建立”：只放弃当前账号、宿主会话、模型及思考档位对应的映射，下一次发送才新建 Gemini 会话并同步完整上下文。按钮不主动生成，也不删除 Antigravity 历史或 Gemini 远端聊天记录。其他映射保留；回合执行中、状态未知或配置尚未保存时不可重建。

为防止串话和错误续接，修改历史、撤销、分支、项目规则或未知上下文变化时重新发送完整上下文。只兼容已观察到的三个逐轮请求标记与固定工具校验占位注解，不忽略其他思考签名或改写工具 ID。工具结果保持宿主原有角色、字段及顺序。

续接状态只在进程内保存：最多 64 条游标，空闲 20 分钟、存活 60 分钟或累计 64 轮后重新建立。这些是插件本地缓存策略，不是 Google 会话有效期保证。切换通道、账号或模型时保留已完成且未过期的独立映射，撤销在途同步状态；重新授权、取消、重试及关闭会清理对应状态。重启后通过宿主完整历史恢复，不在磁盘保存 Gemini 续接凭据。

续接被拒绝或超时后，本轮不会自动发起第二次生成。请等会话空闲，在面板点击“允许重试”，下一次将发送完整上下文。正常回复但缺少可验证续接凭据时仍可使用，下轮改用完整上下文。

## 账号与额度

账号添加、备注、重新授权、删除均在本机管理。面板首次加载会自动获取就绪账号的额度，之后可点击单张账号卡片上的“刷新”手动更新；刷新额度不会切换接管账号。模型或账号不能在原生工具回合执行中更改。

额度来源为 Gemini 消费者服务的只读 `GetUsageInfo`，套餐来自 `GetUserStatus`。显示的是官方报告的**已用比例**；未知值显示未知。采集时间与窗口刷新时间分别显示，窗口刷新不等于保证回满。刷新失败保留上次值并给出提示，不发送生成请求来测额度。

候选模型不保证每个账号均有权限。请求被降级、账号失效、输出格式错误或网络失败时会明确报错；插件不自动轮换账号、替换模型或改走 Antigravity。部分模型可能不适合工具格式，默认采用已经验证的 Neon。

## 本机凭据

OAuth 仅请求基础身份与 Gemini/Assistant/客户端连接的已列明权限，不请求 Drive、Calendar 等额外权限。此适配使用兼容的公开桌面 OAuth 客户端，不是 Google 官方发布的插件；Google 账号中可以查看和撤销该授权。

凭据保存在宿主为插件提供的本机数据目录，采用目录 `0700`、文件 `0600` 的权限保护。当前版本**没有接入 Keychain，也没有加密凭据文件**。Windows 的 ACL 不由插件管理；Windows 尚不在本轮实测范围。

不要分享插件数据目录、授权回调地址或凭据文件。安装包和源代码包不包含任何用户账号或令牌。

## 关闭、取消和卸载

正常切换要求相关回合空闲。若仍在生成、审批或执行工具，先等待或从面板取消。取消不会自动重放已经执行过的工具动作。

请求失败后会暂停该会话的自动重试。处理原始错误、确认回合空闲后，在面板点击“允许重试”，再回到原对话框继续。重试拦截会保留首次错误的安全代码，便于区分超时与其他故障。

停用或正常卸载时，插件先取消自己拥有的在途回合并恢复原生服务地址，再关闭本地监听。强制结束进程无法运行清理；遇到这种情况请重新启用插件以恢复地址，或正常重启 Antigravity。

如果进程恰好在回收崩溃残留锁时再次被强制结束，可能留下 `owner-recovery.lock`。此时插件会停止启动，不会强占另一个实例的数据。需先确认 `owner.lock` 和 `owner-recovery.lock` 记录的两个进程均已结束，再清理恢复锁；不确定时保留文件并正常重启宿主后排查。

```sh
agy plugin disable gemini-bridge-for-antigravity
agy plugin uninstall gemini-bridge-for-antigravity
```

删除账号会移除本机对应凭据，不会注销其他 Google 会话。若要远程撤销授权，请使用 Google 账号的第三方应用访问管理。

## 兼容范围

- 复用原生系统指令、会话历史、工具声明与工具结果，不自行实现本地工具执行器。
- 全部输出在原生完成标记、gRPC 正常结束、模型身份和参数 schema 校验后才交给宿主。
- 不支持的媒体和 schema 会明确拒绝，不假装已读取附件。
- 含点号的工具名称、全部第三方 MCP、子代理自动绑定、超长会话压缩及所有附件类型尚未完整验证。
- 只能继承宿主实际传递的上下文，无法恢复未记录的内部思考或被宿主省略的历史。
- 这是非公开服务协议的适配，Google 的接口、权限和模型行为可能变化。没有保证所有宿主辅助请求都不消耗 Antigravity 额度。
- 为保留完整上下文并兼容已观察到的响应结束差异，适配器对目录及项目规则中的文档引用拼写使用标准 JSON 转义。包括项目 `AGENTS.md` 在内的上下文解码后逐值相同，未知的上游原因仍需持续验证。

## 开发与打包

```sh
node --test test/*.test.mjs
node scripts/package.mjs ./releases
```

运行时已包含固定版本的协议与转换代码，无需 `npm install`。许可证、固定提交及本地修改记录见 `THIRD_PARTY_NOTICES.md`。

项目按 Apache-2.0 分发，所含第三方代码保留各自许可证。源码可用于继续开发；请在公开发布前用自己的兼容宿主和本人账号完成验收。
