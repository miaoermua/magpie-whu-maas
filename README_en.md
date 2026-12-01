# Wuhan University MAAS for Magpie

A Magpie/OpenCode plugin for Wuhan University's Large Model Service Platform (MAAS, `maas.whu.edu.cn`). An API key is required for model calls. A portal cookie is optional and is only used to read live account quota.

## Apply before use (required)

Before using this plugin, sign in to **智慧珞珈** and open **AI Agent (AI 智能体) → Large Model API Application (Trial) (大模型API申请（试用）**. Submit the application and wait for approval and an API key before configuring this plugin. A key cannot authenticate unless the application has been approved.

After approval, create or obtain your API key on the MAAS platform, then add and sign in to this plugin as described below. The portal menu names may change; follow the current labels in Smart Luojia.

## Install and sign in

```sh
magpie plugin add ./
magpie plugin login whu-maas
```

Enter the approved MAAS API key in the required API-key field. Cookie is an optional password prompt. To display live quota, sign in to MAAS in your browser and export the Cookie for `maas.whu.edu.cn`. Never share a HAR containing a live Cookie or API key.

- Default provider: `whu-maas`
- Default API base URL: `https://maas.whu.edu.cn/v1`
- Default protocol: OpenAI-compatible Chat Completions

At sign-in, the plugin validates the key with `GET /models` using `Authorization: Bearer <API key>`. A rejected key cannot sign in. If the catalog is available, the plugin uses the account's model list; otherwise it falls back to model names visible on the public portal. To change the API base URL, configure the plugin in Magpie:

```sh
magpie plugin options magpie-whu-maas '{"baseURL":"https://maas.whu.edu.cn/v1"}'
```

## Token usage and points

The plugin counts OpenAI-style JSON/SSE `usage` fields while passing the response stream through unchanged. It tracks input, output, total, and cached input tokens. Per-account counts are stored in `whu-maas-usage.json` in Magpie's config directory. The ledger contains only hashed account identifiers and usage totals; it never stores API keys or Cookie values. If Magpie does not provide the plugin config directory, usage is kept in memory on the first run.

Live points are shown only after configuring a valid authenticated quota endpoint and its response field paths. Cookies are sent only to HTTPS URLs on `maas.whu.edu.cn`; third-party quota hosts are rejected.

- `quotaURL`: quota endpoint URL; no unverified route is assumed.
- `quotaMethod`: `GET` (default) or `POST`.
- `quotaBody`: optional JSON request body for POST.
- `quotaTotalPath`, `quotaRemainingPath`, `quotaSpentPath`: dot-separated paths in the quota response, such as `data.total`.
- `totalPoints`: initial allotment, defaulting to `300` based on the user's report. If a live response contains spent or remaining points but omits the total, this value is used as the displayed total. It is never shown as the current balance, and the plugin does not invent a token-to-point conversion rate.

## Verification status

The supplied HAR captured an unauthenticated session and contains no Cookie, Authorization header, chat request, or authenticated quota response. Safe unauthenticated probes confirmed that `/v1/models` and `/v1/chat/completions` reach MAAS API-key authentication and reject invalid keys, but this is not a successful model call with a valid key. The quota URL and response fields remain unconfirmed; a logged-in, credential-redacted HAR is still required to finish live quota mapping. Preserve request paths, methods, and JSON field structure, but remove all Cookie, Authorization, and API-key values before sharing.

## Development and tests

```sh
npm test
```

Tests use mocked fetch responses and make no credentialed MAAS requests. They cover model catalog mapping, API-key validation, token usage parsing, explicit quota field mapping, credential-free persistence, no-cookie behavior, and Cookie host restrictions.

中文说明见 [README.md](README.md)。
