# 武汉大学 MAAS for Magpie

武汉大学大模型服务平台（MAAS，`maas.whu.edu.cn`）的 Magpie/OpenCode 插件。模型调用必须使用 API Key；Cookie 可选，仅用于查询账户实时额度。

## 使用前申请（必需）

请先登录“智慧珞珈”，进入 **智慧珞珈 - AI 智能体 - 大模型API申请（试用）** 提交申请，并等待审批通过、获得 API Key 后再配置本插件。未申请或未获批的 Key 无法通过平台鉴权。

申请获批后，在 MAAS 平台创建/获取 API Key；之后再按下方步骤添加插件并登录。申请入口名称以学校平台当前页面显示为准。

## 安装和登录

```sh
magpie plugin add ./
magpie plugin login whu-maas
```

在必填的 API Key 输入框填写已获批的 MAAS API Key。Cookie 是可选的密码输入项：如需查看实时额度，在浏览器登录 MAAS 后导出 `maas.whu.edu.cn` 的 Cookie。不要分享包含有效 Cookie 或 API Key 的 HAR。

- 默认 Provider：`whu-maas`
- 默认 API 地址：`https://maas.whu.edu.cn/v1`
- 默认协议：OpenAI 兼容 Chat Completions

登录时插件会使用 `Authorization: Bearer <API Key>` 调用 `GET /models` 验证 Key；被拒绝的 Key 无法登录。若接口可用，插件会读取该账户的模型列表；读取失败时回退到匿名页面可见的模型列表。若需修改 API 地址，可在 Magpie 配置插件选项：

```sh
magpie plugin options magpie-whu-maas '{"baseURL":"https://maas.whu.edu.cn/v1"}'
```

## Token 用量与积分

插件在保持响应流式透传的同时，统计 OpenAI 格式 JSON/SSE 返回中的 `usage` 字段，包括输入、输出、总 token 和缓存输入 token。用量按账户记录在 Magpie 配置目录下的 `whu-maas-usage.json`。账本只保留经过哈希的账户标识和用量统计，不保存 API Key 或 Cookie。若 Magpie 没有提供插件配置目录，首次运行只在内存统计。

只有配置真实可用的认证额度接口和响应字段路径后，才会显示实时积分。Cookie 只会发送至 `maas.whu.edu.cn` 上的 HTTPS 地址，不能配置第三方额度域名。

- `quotaURL`：额度接口 URL；目前不预设未知路径。
- `quotaMethod`：`GET`（默认）或 `POST`。
- `quotaBody`：POST 请求的可选 JSON 请求体。
- `quotaTotalPath`、`quotaRemainingPath`、`quotaSpentPath`：额度响应中的点分隔字段路径，例如 `data.total`。
- `totalPoints`：初始积分，默认 `300`（据用户提供的信息）。如果实时额度响应包含剩余或已消费积分但未提供总额，则使用该初始积分作为展示总额；不会将 300 误显示为当前余额，也不会猜测 token 与积分的兑换比例。

## 验证状态说明

提供的 HAR 是未登录状态，没有 Cookie、Authorization、聊天请求或认证额度响应。对 MAAS 的无凭据安全探测确认 `/v1/models` 与 `/v1/chat/completions` 路由会进入 API Key 鉴权，并确认无效 Key 被拒绝；但这不能代替有效 Key 的成功调用测试。额度接口的 URL 和返回字段尚未从已提供 HAR 中确认，因此目前仍需登录后的脱敏 HAR 才能完成实时额度映射。请保留请求路径、方法、请求/响应字段结构，移除所有 Cookie、Authorization 和 API Key 的实际值。

## 开发和测试

```sh
npm test
```

测试使用模拟 fetch 响应，不发起带凭据的 MAAS 请求，覆盖模型列表映射、API Key 验证、token 用量解析、额度字段映射、凭据不落盘、无 Cookie 行为和 Cookie 域名限制。

英文版见 [README_en.md](README_en.md)。
