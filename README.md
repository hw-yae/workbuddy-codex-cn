# WorkBuddy for Codex 国内版

在 Windows 的 Codex 桌面端使用独立的 WorkBuddy 对话。原有 GPT 对话继续走原来的提供商。在同一条 WorkBuddy 对话里，你可以换模型、选择思考强度和上下文预算，保留聊天记录。

[下载 Windows 安装包](https://github.com/hw-yae/workbuddy-codex-cn/releases/download/v1.0.0/WorkBuddy-Codex-CN-v1.0.0-Windows.zip) · [版本和校验值](https://github.com/hw-yae/workbuddy-codex-cn/releases/latest) · [报告问题](https://github.com/hw-yae/workbuddy-codex-cn/issues) · [MIT 许可证](LICENSE)

> 非官方社区项目。每位使用者需自行登录 WorkBuddy 国内版，模型调用可能消耗账号积分。请先阅读下方的使用风险。

## 安装

准备 Windows 10/11、已打开过的 [Codex 桌面版](https://developers.openai.com/codex/app/)、[Node.js 24](https://nodejs.org/) 和 [Python 3.11 或更高版本](https://www.python.org/downloads/windows/)。安装 Python 时请保留 Tcl/Tk，并启用 Python 启动器或加入 PATH。程序依赖 Node 内置的 SQLite 和 Zstd，不需要 npm install、pip install 或管理员权限。

1. 下载并**完整解压 ZIP**。保留隐藏的 `.agents` 和 `.codex-plugin` 目录。直接下载仓库源码也可以。
2. 退出 Codex。双击 `check.cmd` 检查依赖，再双击 **`install.cmd`**。
3. 在浏览器打开的腾讯国内版网页上用自己的账号授权。授权超时可以再次运行 `login.cmd`。无需向他人提供密码、Token 或配置文件。
4. 重新打开 Codex，双击 **`new-chat.cmd`**，从带有积分倍率的列表里选一个模型，填写第一条消息，点击发送。新对话会出现在 Codex 左侧。若系统未自动打开，请在最近对话中查找。
5. 在这条 WorkBuddy 对话中**单独发送** `WB设置`，点击返回的本地链接。若链接在系统浏览器打开，设置同样生效。也可以在 Codex 的内置浏览器中打开该链接。

切换模型不需要重启。安装器只注册本地插件和独立提供商。只运行 `codex plugin add` 不能完成授权、密钥生成和提供商配置。

### 核对下载文件（可选）

在下载目录用 PowerShell 执行以下命令，将结果与同版本的 `SHA256SUMS.txt` 比较。

```powershell
Get-FileHash -Algorithm SHA256 .\WorkBuddy-Codex-CN-v1.0.0-Windows.zip
```

## 在对话内切换

| 选项 | 用法 |
| --- | --- |
| 模型 | 从本人账号的实时目录选择，名称相同时核对型号和倍率。 |
| 思考强度 | 按所选模型列出的档位选择。只有一个档位时无法再细分。 |
| 上下文预算 | 从该模型支持的长度里选择。网关估算输入大小，超额时先省略最早的完整轮次，保留最新一轮和工具配对。 |
| 启用并保存 | 从下一轮开始使用。每条对话独立保存，原生输入框可能仍显示创建时的模型名。 |
| 跟随 Codex | 取消这条会话的面板覆盖。若原生强度不在腾讯目录中，将使用对应模型的默认值。 |
| 刷新 | 查看本条会话最近一次网关请求的模型、参数、结果和 Codex 记录的窗口。 |

例如，GLM-5.4 的目录可能列出低、高、最高三档和 300K、600K、1M 三种预算。以本人当前授权返回的目录为准。面板上的 1M 是本地输入预算上限，无法扩大 Codex 实际发送的窗口，也无法取回已经压缩的内容。过长的单轮输入会提示缩短。预算和积分倍率均不能代替腾讯的实际用量结算。

模型切换保留本对话已有上下文。只要启用了面板，实际转发以面板为准。切回 GPT 时直接点左侧原来的 GPT 会话。新建对话仍可使用原有默认模型。

## 通过 Codex 发起任务

插件提供两个技能和三个 MCP 工具。技能由 Codex 根据自然语言选择，若没有自动使用，请直接运行启动器。

- **新对话**。可以说“启动一个 WorkBuddy 对话，使用 GLM-5.4”。需要首次确认工具或文件访问时，请核对操作对象。第一条消息可能计费。
- **独立子任务**。例如“让 WorkBuddy 的 GLM-5.4 用高思考强度审查下面这段文字”。`wb_delegate` 使用单独的临时 Codex 子进程进行文本分析，不向其提供主会话、文件操作或工具权限。只交给它允许发给腾讯的材料。
- **状态与模型**。`wb_status` 检查网关与目录，`wb_models` 查看可用 ID 和倍率。型号可能下线，价格也可能改变。

## 安装内容和卸载

| 位置 | 用途 |
| --- | --- |
| `%LOCALAPPDATA%\CodexWorkBuddyCN` | 运行程序、当前用户的授权、面板偏好、安装时的配置备份 |
| `%USERPROFILE%\.codex\config.toml` | 追加独立托管区，包含本机网关密钥。设置了 `CODEX_HOME` 时使用对应目录。 |
| `plugins/cache/workbuddy-cn/wb-cn/1.0.0` | Codex 主目录中的独立插件缓存 |
| `127.0.0.1:10100` | 本地模型网关和设置面板，仅监听 IPv4 回环地址 |

完全退出 Codex 后从解压目录运行 **`uninstall.cmd`**，确认提示后输入 `YES`。卸载会移除本版本的托管区、插件缓存、安装目录及其中的授权和配置备份。不会删除 Codex 的对话记录。请不要把自己的文件保存在安装目录。卸载只清除本地授权副本，若需要撤销服务端授权，请同时在腾讯账号侧处理。

若安装器检测到旧安装、重名提供商或端口占用，会保留原状。旧版、自用版或上游插件用户请先确认使用的是对应版本的卸载方式。切勿同时运行两个监听同一端口的网关。

### 常见问题

- **没有可用模型**。先运行 `login.cmd`。授权后重开 Codex，检查插件已启用，再运行 `new-chat.cmd`。同时确认是国内版账号。
- **面板过期或打不开**。刷新整个面板，或在目标 WorkBuddy 会话里重新发送 `WB设置`。面板依赖 Codex 本地会话索引和窗口事件格式，客户端升级可能影响读取。
- **Codex 提示配置不支持**。本项目在 Windows 上用 Codex CLI `0.180.0-alpha.5.1` 测过插件注册和配置加载。不同桌面版本可能缺少独立提供商、模型目录或会话接口。安装器会在临时目录中先验证兼容性。
- **卸载提示托管区被修改**。先备份当前配置。仅核对 `WorkBuddy CN managed section` 起止注释中的三个表，即 `plugins."wb-cn@workbuddy-cn"`、`marketplaces.workbuddy-cn`、`model_providers.workbuddy_cn`。不要直接用旧备份覆盖新设置。手动恢复时先退出 Codex 并移除以上三项，再核对安装目录和版本缓存。不要公开任何带有密钥的配置。

## 隐私与使用风险 · Compliance & Legal

- 本项目独立于 OpenAI、腾讯、WorkBuddy 和 CodeBuddy，仅用于互操作性研究。请在本人账号获准的范围内使用。第三方接入可能违反服务条款或导致限额、停用、订阅损失等后果。
- 国内版登录使用腾讯网页授权。登录凭据通过 Windows DPAPI 绑定到当前用户。本机网关另生成随机密钥。安装器不会复制 WorkBuddy 客户端的登录数据。
- WorkBuddy 请求会向腾讯发送本轮输入、Codex 提供的历史上下文、工具定义和相关工具结果。普通 WorkBuddy 主会话受 Codex 自身权限控制，和只接收文本的子任务有所区别。敏感项目请先确认允许外发。
- 仅分享发布页的 ZIP 或本仓库源码。**不要分享安装目录、面板链接、Codex 配置、备份、日志或聊天记录**。同机其他程序可能有当前用户的文件访问权限。
- 网关拒绝非 `wb/` 型号。原有 GPT 连接和登录不会改道到该网关。普通 GPT 对话中主动委派给 WorkBuddy 的任务仍会按要求发到腾讯。

## 开发与测试

项目基于 [cbzhang86/workbuddy-codex-bridge](https://github.com/cbzhang86/workbuddy-codex-bridge/tree/b4db8b8820a20102a91b3a7b23a134d8dd4c2307) 修改，保留上游 [MIT 许可证](LICENSE) 与[附加声明](NOTICE.md)。本分支增加 Windows 独立提供商、账号隔离、会话面板、启动器、文本子代理和安装回退。协议参考项目的归属见 [constants.js](src/constants.js)。

以下测试使用临时目录和模拟上游。安装测试需要实际 Codex CLI，不需要登录腾讯。

```powershell
node --test tests/budget.test.mjs
python -I -X utf8 tests/test_gateway.py
python -B -I -X utf8 tests/test_install.py
```
