---
name: workbuddy-bridge
description: 在 Windows Codex 中启动或新建 WorkBuddy 国内版对话、查询模型和打开对应的设置面板。适用于“启动 WorkBuddy 对话”“新建 WB 会话”等明确请求。
---

# WorkBuddy 国内版对话

当用户问使用方法时，只解释操作。仅在用户明确要求新建会话时创建。需要子代理咨询时改用 workbuddy-subagent。

1. 通过 wb_models 查询实时目录和积分倍率。若未指定模型，可在列出的免费型号中优先选择 wb/hy4.1-flash。没有免费型号或付费型号有歧义时，先让用户选定。若用户指定的型号不可用，请勿擅自替换。
2. 只发送用户授权的首条消息。仅要求新建时使用简短的“请只回复已就绪”。不复制原聊天、其他项目资料、账号信息或密钥。可在 PowerShell 使用下列命令，将模型和首条消息换成用户指定的内容，避免把外部文本当成命令执行。

~~~powershell
$root = Join-Path $env:LOCALAPPDATA 'CodexWorkBuddyCN'
$runtime = Get-Content -LiteralPath (Join-Path $root 'runtime.json') -Raw -Encoding UTF8 | ConvertFrom-Json
& $runtime.python -I -X utf8 (Join-Path $root 'bin\new_chat.pyw') --model wb/hy4.1-flash --message '请只回复已就绪'
~~~

3. 标准输出为新对话 UUID。可用 Codex 的 navigate_to_codex_page 工具打开该对话。已返回 ID 时不要自动重试。退出码 2 说明首轮未确认，先检查已创建的对话。
4. 在该 WorkBuddy 对话中单独发送 WB设置 可获得本地面板链接。链接仅供本机本人使用，不公开或转发。当前 GPT 会话仍使用原提供商，切换 WorkBuddy 模型时面板设置优先。
