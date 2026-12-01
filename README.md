# 武汉大学 MAAS for Magpie

武汉大学大模型服务平台（MAAS，`maas.whu.edu.cn`）的 Magpie/OpenCode 插件。模型调用必须使用 API Key；插件通过 `session_id` 自动导入 API Key 并读取实时额度。

## 使用前申请（必需）

请先登录"智慧珞珈"，进入 **智慧珞珈 - AI 智能体 - 大模型API申请（试用）** 提交申请，并等待审批通过、获得 API Key 后再配置本插件。未申请或未获批的 Key 无法通过平台鉴权。

申请获批后，在 MAAS 平台创建/获取 API Key；之后再按下方步骤添加插件并登录。申请入口名称以学校平台当前页面显示为准。

## 安装和登录

1. 打开 Magpie，进入 **扩展 → 插件 → 发现**。
2. 滚动到发现页最底部的 **"已有想装的？"**，填入 `https://github.com/miaoermua/magpie-whu-maas` 并安装。
3. 安装后进入 **模型 → 供应商 → 添加供应商**，选择 **武汉大学 MAAS**。
4. 选择登录方式：

### 方式一：用 Cookie 登录（推荐，免填 API Key）

粘贴 MAAS 浏览器 Cookie（如 `whu_oss=xxxx`），插件会自动登录导入 API Key 并读取实时额度。支持以下格式：

- 裸 Cookie 对：`whu_oss=abc123`
- 完整 Cookie 头：`Cookie: whu_oss=abc123; other=1`
- JSON：`{"whu_oss":"abc123"}`

获取方法：在浏览器 MAAS 页面打开开发者工具（F12）→ Application/存储 → Cookies，复制 `whu_oss` 的值。

### 方式二：直接填写 API Key

如果 Cookie 登录失败或不想用 Cookie，可以直接粘贴 MAAS 的 API Key（以 `sk-` 开头）。可从 MAAS 平台「虚拟密钥」页面获取。

- 默认 Provider：`whu-maas`
- 默认 API 地址：`https://maas.whu.edu.cn/v1`（OpenAI 兼容 Chat Completions）

登录时插件会用导入的 Key 调用 `GET /models` 验证；被拒绝的 Key 无法登录。若需修改 API 地址，可在插件选项里设置 `baseURL`。

## Token 用量与积分

插件在保持响应流式透传的同时，统计 OpenAI 格式 JSON/SSE 返回中的 `usage` 字段（输入、输出、总 token、缓存输入 token），按账户记录在 Magpie 配置目录下的 `whu-maas-usage.json`。账本只保存哈希账户标识和用量统计，不保存 API Key 或 session_id。

填写了 Cookie 或 `session_id` 时，插件会自动调用平台仪表盘回调读取实时数据：

- 总预算（积分）与累计/今日消费 → 显示"已消费 X / 总积分 Y（剩余 Z）"进度条。
- Token 总量上限（如 250.4M）与已用 → 显示平台 Token 进度。
- 同时保留插件本地的 token 累计窗口（不影响调度）。

若未提供 Cookie 或 `session_id`（如直接填写 API Key 登录），或额度读取失败，只显示"初始总积分 300（参考）"，不代表当前剩余积分；`totalPoints` 选项可修改这个参考值。

## 验证状态说明

本版基于一份登录态 HAR 确认了平台仪表盘回调（`/_dash-update-component` 的 `dash-viewer-total-tokens`、`dash-viewer-today-spend`、`dash-viewer-budget` 字段），额度与 Token 进度即按此映射。API Key 通过「虚拟密钥」回调 `keys-grid.rowData` 导入；其行字段名未在 HAR 中捕获，插件按常见拼写（`key`/`api_key`/`apiKey`/`token` 与 `status`/`state`）兼容解析。作者尚未用真实 `session_id` 复核端到端流程；如平台字段变动，请抓取登录后的脱敏 HAR（保留请求路径、方法与字段结构，移除 session_id、Cookie 和 API Key 的实际值）。

## 开发和测试

```sh
npm test
```

测试使用模拟 fetch 响应，不发起带凭据的 MAAS 请求，覆盖模型列表映射、API Key 验证、session_id 导入、仪表盘额度解析、token 用量解析、凭据不落盘、无 session 行为。

英文版见 [README_en.md](README_en.md)。
