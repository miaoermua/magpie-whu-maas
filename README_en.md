# Wuhan University MAAS for Magpie

A Magpie/OpenCode plugin for Wuhan University's Large Model Service Platform (MAAS, `maas.whu.edu.cn`). Model calls require an API key; the plugin imports it automatically from your `session_id` and reads live quota.

## Apply before use (required)

Before using this plugin, sign in to **智慧珞珈** and open **AI Agent (AI 智能体) → Large Model API Application (Trial) (大模型API申请（试用）**. Submit the application and wait for approval and an API key before configuring this plugin. A key cannot authenticate unless the application has been approved.

After approval, create or obtain your API key on the MAAS platform, then add and sign in to this plugin as described below. The portal menu names may change; follow the current labels in Smart Luojia.

## Install and sign in

1. Open Magpie and go to **Extensions → Plugins → Discover**.
2. Scroll to the bottom of the Discover page and find **“Already have something to install?”**.
3. Enter `https://github.com/miaoermua/magpie-whu-maas` and install.
4. **First sign-in:** go to **Extensions → Plugins → Installed**, find **Wuhan University MAAS**, and click **Sign in**. Then choose a sign-in method.
5. You can also use the original entry point: go to **Models → Providers → Add Provider**, choose **Wuhan University MAAS**, and select a sign-in method.

The `session_id` is submitted only as the login state for a MAAS Dash callback; the plugin does not read browser data or automatically run local commands.

### Option 1: Sign in with `session_id` (recommended; imports the API key)

1. Sign in to the MAAS portal in your browser and open Developer Tools with **F12**.
2. Open **Network**, select **All**, then open the MAAS **Virtual Keys** page and wait for the key list to load.
3. Select the **POST** request named `/_dash-update-component?endId=...`.
4. In the request details, open **Payload** (or **Request**) and find `state` → `login-store` → `data` → `session_id`. Copy that value. **It is in the request body, not the response.**
5. If you cannot inspect the payload directly, right-click the request and use **Copy → Copy as cURL** (macOS/Linux) or **Copy as PowerShell** (Windows), then inspect the copied command locally. Do not run or share it; it contains your active session credentials.
6. Return to Magpie's Wuhan University MAAS sign-in and paste only the `session_id` into **sessionId**. The plugin calls the same callback to import the API key, then validates it with `/models`.

Never paste the command, `session_id`, or API key into chat or public logs. If you prefer not to use a session ID, use Option 2.

### Option 2: Enter the API key directly

Copy an API key from the MAAS **Virtual Keys** page and choose **Direct API Key** in Magpie. No key-length or prefix assumption is imposed; `/models` decides whether it is valid. Current version: `0.1.5`.

- Default provider: `whu-maas`
- Default API base URL: `https://maas.whu.edu.cn/v1` (OpenAI-compatible Chat Completions)

To change the API base URL, configure the plugin options in Magpie.

---

## Token usage and points

The plugin counts OpenAI-style JSON/SSE `usage` fields while passing the response stream through unchanged. It tracks input, output, total, and cached input tokens. Per-account counts are stored in `whu-maas-usage.json` in Magpie's config directory. The ledger contains only hashed account identifiers and usage totals; it never stores API keys or session IDs. If Magpie does not provide the plugin config directory, usage is kept in memory on the first run.

With `session_id` sign-in, the plugin automatically calls the platform dashboard callback to read live data:

- Total budget (points) and cumulative/today spend → progress bar “Spent X / Total Y (Remaining Z)”.
- Token ceiling (e.g. 250.4M) and used tokens → platform token progress.
- Plugin-local token totals are kept alongside it (aside).

Direct API-key sign-in has no `session_id`, so portal quota is unavailable and only the “initial points 300 (reference)” message is shown; it is not your current balance. The `totalPoints` option changes this reference value.

## Verification status

The dashboard callback fields (`dash-viewer-total-tokens`, `dash-viewer-today-spend`, `dash-viewer-budget`) and Virtual Keys callback request shape were confirmed from HAR/curl data. The callback returns `keys-grid.rowData`, with each key in the row's `key` field. The plugin dynamically reads Dash `end_id` from `_dash-config` and submits the request state as required. A `session_id` is a sensitive credential; never share it or commit it to source control.

## Development and tests

```sh
npm test
```

Tests use mocked fetch responses and make no real MAAS login requests. They cover model catalog mapping, API-key validation, extracting `session_id` from a Dash request body, importing from Virtual Keys, dashboard quota parsing, token usage parsing, and credential-free persistence.

中文说明见 [README.md](README.md)。

## Disclaimer

This plugin is intended for testing, learning, and research purposes only. Do not use it for any illegal purposes. Please comply with Wuhan University MAAS usage policies. The author accepts no responsibility for any consequences arising from the use of this plugin.
