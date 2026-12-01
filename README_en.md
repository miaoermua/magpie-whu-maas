# Wuhan University MAAS for Magpie

A Magpie/OpenCode plugin for Wuhan University's Large Model Service Platform (MAAS, `maas.whu.edu.cn`). Model calls require an API key; the plugin imports it automatically from your `session_id` and reads live quota.

## Apply before use (required)

Before using this plugin, sign in to **智慧珞珈** and open **AI Agent (AI 智能体) → Large Model API Application (Trial) (大模型API申请（试用）**. Submit the application and wait for approval and an API key before configuring this plugin. A key cannot authenticate unless the application has been approved.

After approval, create or obtain your API key on the MAAS platform, then add and sign in to this plugin as described below. The portal menu names may change; follow the current labels in Smart Luojia.

## Install and sign in

1. Open Magpie and go to **Extensions → Plugins → Discover**.
2. Scroll to the bottom of the Discover page and find **“Already have something to install?”**.
3. Enter `https://github.com/miaoermua/magpie-whu-maas` and install.
4. In Magpie, go to **Models → Providers → Add Provider** and choose **Wuhan University MAAS**.
5. Paste the `session_id` exported from the MAAS page's localStorage `login-store` (full JSON, `session_id=…`, or bare value are all accepted). The plugin will import the API key from **Virtual Keys** and read live quota automatically.

- Default provider: `whu-maas`
- Default API base URL: `https://maas.whu.edu.cn/v1` (OpenAI-compatible Chat Completions)

At sign-in, the plugin validates the imported key with `GET /models` using `Authorization: Bearer <API key>`. A rejected key cannot sign in. If the catalog is available, the plugin uses the account's model list; otherwise it falls back to model names visible on the public portal. To change the API base URL, configure the plugin options in Magpie.

## Token usage and points

The plugin counts OpenAI-style JSON/SSE `usage` fields while passing the response stream through unchanged. It tracks input, output, total, and cached input tokens. Per-account counts are stored in `whu-maas-usage.json` in Magpie's config directory. The ledger contains only hashed account identifiers and usage totals; it never stores API keys or session IDs. If Magpie does not provide the plugin config directory, usage is kept in memory on the first run.

When a `session_id` is provided, the plugin automatically calls the platform dashboard callback to read live data:

- Total budget (points) and cumulative/today spend → progress bar “Spent X / Total Y (Remaining Z)”.
- Token ceiling (e.g. 250.4M) and used tokens → platform token progress.
- Plugin-local token totals are kept alongside it (aside).

If no `session_id` is provided or the quota read fails, only the “initial points 300 (reference)” message is shown; it is not your current balance. The `totalPoints` option changes this reference value.

## Verification status

This version maps the platform dashboard callback (`/_dash-update-component` fields `dash-viewer-total-tokens`, `dash-viewer-today-spend`, `dash-viewer-budget`) from a logged-in HAR. The API key is imported through the **Virtual Keys** callback `keys-grid.rowData`; its row field names were not captured in the HAR, so the plugin accepts common spellings (`key`/`api_key`/`apiKey`/`token` and `status`/`state`). End-to-end verification with a live session has not been performed by the author; if the fields change, please capture a logged-in, credential-redacted HAR (keep paths, methods, and JSON field structure; remove actual `session_id`, Cookie, and API-key values).

## Development and tests

```sh
npm test
```

Tests use mocked fetch responses and make no credentialed MAAS requests. They cover model catalog mapping, API-key validation, `session_id` import, dashboard quota parsing, token usage parsing, credential-free persistence, and no-session behavior.

中文说明见 [README.md](README.md)。
