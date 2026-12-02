import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

const PROVIDER = "whu-maas"
const DEFAULT_BASE = "https://maas.whu.edu.cn/v1"
const PORTAL = "https://maas.whu.edu.cn/"
const REQUEST_TIMEOUT_MS = 30_000
const USAGE_TTL_MS = 30_000
const DEFAULT_TOTAL_POINTS = 300
const DASHBOARD_OUTPUT = "..dash-viewer-trend-chart.figure...dash-viewer-model-pie.figure...dash-viewer-token-bar.figure...dash-viewer-total-tokens.children...dash-viewer-today-spend.children...dash-viewer-budget.children...dash-viewer-announcements.children...dash-viewer-models-table.children...dash-viewer-model-table.children.."
const DASHBOARD_OUTPUTS = [
  ["dash-viewer-trend-chart", "figure"],
  ["dash-viewer-model-pie", "figure"],
  ["dash-viewer-token-bar", "figure"],
  ["dash-viewer-total-tokens", "children"],
  ["dash-viewer-today-spend", "children"],
  ["dash-viewer-budget", "children"],
  ["dash-viewer-announcements", "children"],
  ["dash-viewer-models-table", "children"],
  ["dash-viewer-model-table", "children"],
].map(([id, property]) => ({ id, property }))

// Public model names observed on the unauthenticated WHU portal in the supplied
// HAR. The account-scoped catalog API, when reachable, always takes precedence.
const SEED_MODELS = [
  "deepseek-flash",
  "deepseek-v4-flash",
  "glm-5.3",
  "glm-5.3-flash",
  "kimi-k3",
  "kimi-k3.1-pro",
  "minimax-m3",
  "qwen-27b",
  "qwen-flash",
  "qwen3.7-max",
  "qwen3.7-plus",
  "qwen4-max",
]

// What Magpie alone gets wrong for a MAAS model ID, and nothing else. Magpie
// already resolves a model from its ID against models.dev and its own catalog,
// and that answer is used wherever it is right. This table covers only the two
// ways it goes wrong here, and each entry says where its numbers came from so a
// later reader can tell a measurement from a guess:
//
//   1. MAAS serves a model ID models.dev does not list (qwen-27b): Magpie says
//      unknown, and this says what MAAS's own deployment actually serves.
//   2. A short ID collides with a cloud flagship on models.dev (deepseek-flash
//      resolves to the V4.1 Flash 1017 cloud entry: 1M in, 384k out, vision
//      on). MAAS runs its own deployment, so models.dev carries the vendor's
//      public ceiling, not this deployment's limit.
//
// What these numbers are, and what they are not:
//
//   - MAAS /v1/models declares max_input_tokens / max_output_tokens, but it is
//     not a reliable statement of what the deployment serves. qwen-27b is
//     declared 262144/262144 and rejects any request whose prompt plus output
//     exceeds 131072. So a declared value is a starting point, not proof.
//   - Where the deployment could be probed on 2026-12-02, the entry records
//     what the endpoint accepted, not what it advertised.
//   - Nothing here is a vendor's published figure. A vendor number describes a
//     different deployment and is only mentioned to say why it was not used.
//
// Only windows are listed. Vision and reasoning are deliberately left out:
// once a window is given, Magpie keeps models.dev's answer for the rest, and a
// capability this table cannot source is better reported as what it is than
// quietly overwritten with a guess.
//
// Fields left out are unknown on purpose, not "use a safe default": a floor
// such as 128K would pass a guess off as a measurement. A model missing from
// this table keeps whatever Magpie resolved.
const FALLBACK_SPECS = {
  // models.dev has no qwen-27b entry. MAAS declares 262144/262144, but the
  // deployment answers "max_model_len=max_total_tokens=131072" for anything
  // larger, so the window is what it serves rather than what it advertises.
  //
  // Both numbers are 131072 because MAAS counts prompt and reply against one
  // budget: "max_total_tokens" is the same 131072 either side. Setting output
  // equal to context says exactly that, and Magpie still reserves room for the
  // prompt on its own (max_tokens = context - prompt - 1024), so a request
  // built from this lands inside what the endpoint accepts.
  "qwen-27b": {
    source: "MAAS declares 262144/262144; the endpoint serves 131072 (rejected 131073 on 2026-12-02)",
    limit: { context: 131_072, output: 131_072 },
  },
  // models.dev's match is the DeepSeek cloud entry (1M / 384k); MAAS declares
  // 262144/262144 and accepted max_tokens=262144, so the deployment's own
  // declaration is what is served here.
  "deepseek-flash": {
    source: "MAAS declares 262144/262144 and accepted it on 2026-12-02; models.dev's match is the cloud V4.1 Flash 1017 spec",
    limit: { context: 262_144, output: 262_144 },
  },
  // models.dev's match is the cloud Qwen Flash entry (1M window). MAAS
  // declares 262144 and rejected 262145, so the deployment's window is 262144.
  "qwen-flash": {
    source: "MAAS declares 262144/262144 and rejected 262145 on 2026-12-02; models.dev's match is the cloud Qwen Flash spec",
    limit: { context: 262_144, output: 262_144 },
  },
  // models.dev's 512k output is above what MAAS declares for its deployment.

  "minimax-m3": {
    source: "MAAS /v1/models declares 1000000/128000; models.dev's 512k output exceeds it",
    limit: { context: 1_000_000, output: 128_000 },
  },
}

// applyFallback layers a table entry over what Magpie resolved, field by field,
// so a model keeps everything the entry does not name. The whole list is
// returned: a models hook that drops one is read as a vendor that no longer
// serves it, and that model would leave the list.
function applyFallback(models) {
  return Object.fromEntries(Object.entries(models).map(([id, model]) => {
    const fallback = FALLBACK_SPECS[id]
    if (!fallback?.limit) return [id, model]
    return [id, { ...model, limit: { ...(model.limit ?? {}), ...fallback.limit } }]
  }))
}

function normalizeBase(value) {
  const raw = typeof value === "string" && value.trim() ? value.trim() : DEFAULT_BASE
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    throw new Error("MAAS API 地址必须使用 HTTPS")
  }
  url.pathname = url.pathname.replace(/\/+$/, "")
  if (!url.pathname || url.pathname === "/") url.pathname = "/v1"
  url.search = ""
  url.hash = ""
  return url.toString().replace(/\/$/, "")
}

// Magpie resolves context/output/vision/reasoning itself: first the model ID
// against models.dev, then its own catalog. The plugin must not invent a
// window or an output cap it was never told: an unknown capability stays
// unknown so `magpie model spec` can say so and the user can set it. Only
// the fields MAAS actually declares are passed along, by catalogEntries.
function defaultModels() {
  return Object.fromEntries(SEED_MODELS.map((id) => [id, { id, name: id }]))
}

function catalogEntries(body) {
  const list = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  return list.flatMap((item) => {
    const id = typeof item === "string" ? item : item?.id ?? item?.name
    if (typeof id !== "string" || !id.trim()) return []
    // MAAS declares max_input_tokens / max_output_tokens. Magpie reads a
    // vendor list's context_length, which this endpoint never sends, so the
    // input side is handed over as limit.context.
    //
    // The two do not mean the same thing. LiteLLM defines max_input_tokens as
    // the input side and max_tokens as a legacy field, and neither is the
    // shared window Magpie wants; MAAS does not send max_tokens at all. So this
    // is a compatibility mapping grounded in what MAAS's deployment does, not a
    // conversion the field definitions guarantee:
    //
    //   - Magpie's limit.context is the whole window, prompt and reply
    //     together. It builds a request as max_tokens = context - prompt -
    //     1024, capped by limit.output (measured on 2026-12-02 by logging what
    //     the gateway sent upstream).
    //   - max_input_tokens is the prompt side alone by definition. This mapping
    //     holds only because MAAS's own backend counts prompt and reply as one
    //     budget (qwen-27b answers "max_model_len=max_total_tokens=131072").
    //     A deployment that split them would be overstated by this mapping.
    //
    // It is also not what the deployment necessarily serves: qwen-27b
    // advertises 262144 and rejects anything past 131072.
    //
    // So it is used only as a starting point, and only for what the endpoint
    // actually sent: Magpie's own resolution and FALLBACK_SPECS still have the
    // last word, and a number that turns out to be too high costs a rejected
    // request rather than a wrong answer. A field the endpoint left out is left
    // out here too, so an unknown capability stays unknown instead of being
    // handed a guess. MAAS publishes no vision or reasoning field, so neither
    // is claimed.
    const context = Number(item?.context_length ?? item?.max_input_tokens ?? item?.context_window ?? item?.context)
    const output = Number(item?.max_output_tokens ?? item?.max_tokens)
    const limit = {
      ...(Number.isFinite(context) && context > 0 ? { context } : {}),
      ...(Number.isFinite(output) && output > 0 ? { output } : {}),
    }
    return [[id, {
      ...defaultModels()[id],
      id,
      name: item?.name ?? item?.display_name ?? id,
      ...(Object.keys(limit).length ? { limit } : {}),
    }]]
  })
}

function numeric(value) {
  if (value === null || value === undefined || value === "") return 0
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function nonNegativeNumber(value) {
  if (value === null || value === undefined || value === "") return undefined
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function safeAccountId(auth) {
  const source = String(auth?.accountId ?? auth?.metadata?.accountId ?? auth?.key ?? "anonymous")
  return createHash("sha256").update(source).digest("hex")
}

function validUsageState(value) {
  return value && typeof value === "object" &&
    ["requests", "inputTokens", "outputTokens", "totalTokens", "cachedTokens"].every((key) =>
      Number.isFinite(value[key]) && value[key] >= 0) &&
    value.byModel && typeof value.byModel === "object"
}

// Normalizes OpenAI-compatible usage objects from either JSON replies or SSE.
function usageFromPayload(payload) {
  const u = payload?.usage ?? payload?.response?.usage
  if (!u || typeof u !== "object") return null
  const input = numeric(u.prompt_tokens ?? u.input_tokens)
  const output = numeric(u.completion_tokens ?? u.output_tokens)
  const total = numeric(u.total_tokens) || input + output
  const details = u.prompt_tokens_details ?? u.input_tokens_details ?? {}
  return {
    input,
    output,
    total,
    cached: numeric(details.cached_tokens ?? details.cache_read_tokens),
  }
}

function usagesFromText(text) {
  const found = []
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) continue
    const data = trimmed.slice(5).trim()
    if (!data || data === "[DONE]") continue
    try {
      const usage = usageFromPayload(JSON.parse(data))
      if (usage) found.push(usage)
    } catch {
      // Ignore non-JSON SSE lines; provider replies are still passed through.
    }
  }
  if (!found.length) {
    try {
      const usage = usageFromPayload(JSON.parse(text))
      if (usage) found.push(usage)
    } catch {}
  }
  // Streaming implementations can repeat cumulative usage. Use the last
  // reported usage block, not the sum of every SSE event.
  return found.at(-1) ?? null
}

function addUsage(target, usage, model) {
  if (!usage) return
  target.requests++
  target.inputTokens += usage.input
  target.outputTokens += usage.output
  target.totalTokens += usage.total
  target.cachedTokens += usage.cached
  target.byModel[model] = (target.byModel[model] ?? 0) + usage.total
}

// Observe the response as the caller consumes it. Unlike Response.clone(), a
// pass-through transform does not tee the stream into an eager unbounded buffer.
function tapUsageResponse(response, model, streamRequested, record) {
  if (!response.body) return response
  const contentType = response.headers.get("content-type") ?? ""
  const isSse = contentType.includes("text/event-stream") || (!contentType && streamRequested)
  const decoder = new TextDecoder()
  let jsonText = ""
  let pendingLine = ""
  let usage = null
  let oversized = false
  let completed = false
  const MAX_JSON_CHARS = 4_000_000
  const MAX_SSE_LINE_CHARS = 256_000

  const parseSseLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) return
    const data = trimmed.slice(5).trim()
    if (!data || data === "[DONE]") return
    try {
      usage = usageFromPayload(JSON.parse(data)) ?? usage
    } catch {}
  }
  const finish = async () => {
    if (completed) return
    completed = true
    if (!usage && !isSse && !oversized) usage = usagesFromText(jsonText)
    if (!usage && isSse && !oversized) {
      try {
        usage = usageFromPayload(JSON.parse(pendingLine))
      } catch {}
    }
    if (usage) {
      try { await record(usage, model) } catch {}
    }
  }

  const stream = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (!oversized) {
        const text = decoder.decode(chunk, { stream: true })
        if (isSse) {
          pendingLine += text
          let newline
          while ((newline = pendingLine.indexOf("\n")) !== -1) {
            parseSseLine(pendingLine.slice(0, newline).replace(/\r$/, ""))
            pendingLine = pendingLine.slice(newline + 1)
          }
          if (pendingLine.length > MAX_SSE_LINE_CHARS) {
            pendingLine = ""
            oversized = true
          }
        } else {
          jsonText += text
          if (jsonText.length > MAX_JSON_CHARS) {
            jsonText = ""
            oversized = true
          }
        }
      }
      controller.enqueue(chunk)
    },
    async flush(controller) {
      if (!oversized) {
        const tail = decoder.decode()
        if (isSse) {
          pendingLine += tail
          if (pendingLine) parseSseLine(pendingLine.replace(/\r$/, ""))
        } else {
          jsonText += tail
        }
      }
      await finish()
    },
  }))
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(stream, { status: response.status, statusText: response.statusText, headers })
}

function sessionIdFrom(value) {
  const raw = String(value ?? "").trim()
  if (!raw) return ""
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw)
      const direct = String(parsed?.session_id ?? parsed?.data?.session_id ?? "").trim()
      if (direct) return direct
      const loginState = Array.isArray(parsed?.state)
        ? parsed.state.find((entry) => entry?.id === "login-store" && entry?.property === "data")?.value
        : parsed?.state?.["login-store"]?.data
      const fromState = String(loginState?.session_id ?? "").trim()
      if (fromState) return fromState
      const nested = parsed?.login_store?.data?.session_id ?? parsed?.loginStore?.data?.session_id
      if (typeof nested === "string" && nested.trim()) return nested.trim()
    } catch {}
  }
  const named = raw.match(/(?:^|[;,\s"']+)session_id["']?\s*[:=]\s*["']?([^;"'\s,}]+)/i)
  if (named) return decodeURIComponent(named[1]).trim()
  if (/^[A-Za-z0-9._~+/=-]{16,256}$/.test(raw)) return raw
  return ""
}

function pointsOf(text) {
  const match = String(text ?? "").replace(/,/g, "").match(/(-?\d+(?:\.\d+)?)/)
  return match ? nonNegativeNumber(match[1]) : undefined
}

function tokenCountOf(text) {
  const match = String(text ?? "").replace(/,/g, "").trim().match(/^(-?\d+(?:\.\d+)?)(?:\s*([KMB]))?(?:\s*\/|\s*$)/i)
  if (!match) return undefined
  const scale = { K: 1e3, M: 1e6, B: 1e9 }[match[2]?.toUpperCase()] ?? 1
  return nonNegativeNumber(Number(match[1]) * scale)
}

function dashboardQuota(response) {
  const body = response?.response ?? response ?? {}
  const tokens = String(body["dash-viewer-total-tokens"]?.children ?? "")
  const spend = String(body["dash-viewer-today-spend"]?.children ?? "")
  const budget = pointsOf(body["dash-viewer-budget"]?.children)
  const [usedText, limitText] = tokens.split("/")
  const [todayText, totalSpendText] = spend.split("/")
  const usedTokens = tokenCountOf(usedText)
  const tokenLimit = tokenCountOf(limitText)
  const todaySpend = pointsOf(todayText)
  const spent = pointsOf(totalSpendText)
  if ([budget, spent, todaySpend, usedTokens, tokenLimit].every((value) => value === undefined)) return null
  const limit = budget ?? DEFAULT_TOTAL_POINTS
  const usedAmount = spent ?? 0
  return {
    limit,
    amount: Math.max(0, limit - usedAmount),
    usedAmount,
    todaySpend,
    usedTokens,
    tokenLimit,
  }
}

function keyFromRows(rows) {
  const list = Array.isArray(rows) ? rows : rows && typeof rows === "object" ? Object.values(rows) : []
  const findPrefixedKey = (value, seen = new Set()) => {
    if (typeof value === "string") {
      const candidate = value.trim()
      return candidate.startsWith("sk-") ? candidate : ""
    }
    if (!value || typeof value !== "object" || seen.has(value)) return ""
    seen.add(value)
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      const candidate = findPrefixedKey(child, seen)
      if (candidate) return candidate
    }
    return ""
  }
  const dead = (row) => /^(revoked|deleted|expired|disabled)$/i.test(String(row?.status ?? row?.state ?? ""))
  for (const row of list) {
    if (!row || typeof row !== "object" || dead(row)) continue
    // Prefer explicit key fields but do not assume key length or a prefix:
    // validation against the platform's /models endpoint is authoritative.
    for (const field of ["key", "api_key", "apiKey", "token", "api_token", "secret"]) {
      if (typeof row[field] === "string" && row[field].trim()) return row[field].trim()
    }
    const key = findPrefixedKey(row)
    if (key) return key
  }
  return ""
}

function dashConfigEndId(html) {
  const script = String(html ?? "").match(/<script\b[^>]*id=["']_dash-config["'][^>]*>([\s\S]*?)<\/script>/i)?.[1]
  if (!script) return ""
  try {
    const config = JSON.parse(script)
    return typeof config?.end_id === "string" ? config.end_id : typeof config?.endId === "string" ? config.endId : ""
  } catch {
    return ""
  }
}

function dashRequest(output, outputs, inputs, state) {
  return {
    output,
    outputs,
    inputs,
    state,
    changedPropIds: [],
    parsedChangedPropsIds: [],
  }
}

function createPlugin(options = {}, directory) {
  const baseURL = normalizeBase(options.baseURL)
  const fetchImpl = typeof options.fetch === "function" ? options.fetch : (...args) => globalThis.fetch(...args)
  const totalPoints = Number.isFinite(Number(options.totalPoints)) && Number(options.totalPoints) >= 0
    ? Number(options.totalPoints)
    : DEFAULT_TOTAL_POINTS
  const accounts = new Map()
  const quotaCache = new Map()
  const ledgerPath = typeof directory === "string" && directory.trim() ? join(directory, "whu-maas-usage.json") : null
  let ledgerReady
  let ledgerWriteQueue = Promise.resolve()

  async function loadLedger() {
    if (!ledgerPath) return
    if (!ledgerReady) {
      ledgerReady = (async () => {
        try {
          const parsed = JSON.parse(await readFile(ledgerPath, "utf8"))
          for (const [id, value] of Object.entries(parsed?.accounts ?? {})) {
            if (typeof id === "string" && /^[a-f0-9]{64}$/.test(id) && validUsageState(value)) accounts.set(id, value)
          }
        } catch {
          // First run or malformed ledger: keep a clean in-memory counter.
        }
      })()
    }
    await ledgerReady
  }

  function persistLedger() {
    if (!ledgerPath) return Promise.resolve()
    ledgerWriteQueue = ledgerWriteQueue.then(async () => {
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const temp = `${ledgerPath}.${randomUUID()}.tmp`
        await writeFile(temp, JSON.stringify({ version: 1, accounts: Object.fromEntries(accounts) }), { encoding: "utf8", mode: 0o600 })
        await rename(temp, ledgerPath)
      } catch {
        // Usage tracking is best effort; never fail a model response for disk IO.
      }
    })
    return ledgerWriteQueue
  }

  function accountState(auth) {
    const id = safeAccountId(auth)
    if (!accounts.has(id)) accounts.set(id, { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, byModel: {} })
    return accounts.get(id)
  }

  function accountKey(auth) {
    return safeAccountId(auth)
  }

  async function recordUsage(auth, usage, model) {
    if (!usage) return
    await loadLedger()
    addUsage(accountState(auth), usage, model)
    await persistLedger()
  }

  async function portalEndId() {
    const headers = { accept: "text/html" }
    const response = await fetchImpl(PORTAL, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error",
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`读取 MAAS 页面失败（HTTP ${response.status}）`)
    }
    const endId = dashConfigEndId(await response.text())
    if (!endId) throw new Error("MAAS 页面未返回 Dash end_id，无法提交会话回调")
    return endId
  }

  async function portalJson(output, outputs, inputs, state) {
    // Dash 4 requires the endId embedded in the current page's _dash-config.
    // The value changes between page loads, so fetch it instead of hard-coding
    // a stale id copied from a HAR.
    const endId = await portalEndId()
    const url = new URL("/_dash-update-component", PORTAL)
    url.searchParams.set("endId", endId)
    const headers = {
      accept: "application/json",
      "content-type": "application/json",
      origin: new URL(PORTAL).origin,
      referer: PORTAL,
    }
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(dashRequest(output, outputs, inputs, state)),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error",
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`MAAS ${output} 回调失败（HTTP ${response.status}）`)
    }
    try {
      return await response.json()
    } catch {
      throw new Error(`MAAS ${output} 回调返回了无效 JSON`)
    }
  }

  // Imports an API Key from the MAAS "virtual keys" callback. The portal's
  // Dash app reads login-store.session_id from the callback state; no Cookie
  // header is needed. Diagnostics contain field names/counts only.
  async function importKey(sessionId) {
    const body = await portalJson(
      "keys-grid.rowData",
      { id: "keys-grid", property: "rowData" },
      [
        { id: "keys-refresh-signal", property: "data", value: {} },
        { id: "keys-search-btn", property: "n_clicks" },
        { id: "keys-search-input", property: "n_submit" },
      ],
      [
        { id: "keys-search-input", property: "value", value: "" },
        { id: "login-store", property: "data", value: { session_id: sessionId } },
      ],
    )
    const grid = body?.response?.["keys-grid"]
    const rows = Array.isArray(grid?.rowData) ? grid.rowData
      : Array.isArray(grid?.rows) ? grid.rows
        : Array.isArray(grid?.data) ? grid.data
          : Array.isArray(grid) ? grid : []
    const key = keyFromRows(rows)
    const fields = rows[0] && typeof rows[0] === "object" ? Object.keys(rows[0]).slice(0, 30) : []
    const responseFields = grid && typeof grid === "object" && !Array.isArray(grid) ? Object.keys(grid).slice(0, 30) : []
    return {
      key,
      rowCount: rows.length,
      fields,
      responseFields,
      hasResponse: Boolean(body?.response),
    }
  }

  async function fetchQuota(auth) {
    const sessionId = sessionIdFrom(auth?.metadata?.sessionId)
    if (!sessionId) return null
    const cacheKey = accountKey(auth)
    const hit = quotaCache.get(cacheKey)
    if (hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.value
    try {
      const body = await portalJson(
        DASHBOARD_OUTPUT,
        DASHBOARD_OUTPUTS,
        [{ id: "page-store", property: "data", value: { page: "dashboard", nav_id: 6 } }],
        [{ id: "login-store", property: "data", value: { session_id: sessionId } }],
      )
      const quota = dashboardQuota(body)
      if (quota) quotaCache.set(cacheKey, { at: Date.now(), value: quota })
      return quota
    } catch {
      return null
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "武汉大学 MAAS",
        npm: "@ai-sdk/openai-compatible",
        api: baseURL,
        models: defaultModels(),
      }
    },
    auth: {
      provider: PROVIDER,
      methods: [{
        type: "api",
        label: "MAAS 会话 ID 登录（自动导入 API Key）",
        keyless: true,
        prompts: [{
          type: "password",
          key: "sessionId",
          required: true,
          message: "在 MAAS 已登录浏览器的 DevTools → Network → _dash-update-component 请求负载中复制 state.login-store.data.session_id。不要粘贴 Cookie、curl 命令或 HAR。",
        }],
        async authorize(inputs = {}) {
          const sessionId = sessionIdFrom(inputs.sessionId ?? inputs.session)
          if (!sessionId) return { type: "failed", error: "请填写 MAAS 的 login-store session_id" }
          let imported
          try {
            imported = await importKey(sessionId)
          } catch (error) {
            return { type: "failed", error: `无法通过 MAAS session_id 导入 API Key：${error?.message || "网络错误"}` }
          }
          const key = imported.key
          if (!key) {
            const fields = imported.fields.length ? `；rowData 字段：${imported.fields.join(", ")}` : "；回调未返回 rowData 字段"
            const responseFields = imported.responseFields.length ? `；keys-grid 字段：${imported.responseFields.join(", ")}` : ""
            return {
              type: "failed",
              error: `session_id 登录后没有找到可用的 API Key（回调返回 ${imported.rowCount} 行${fields}${responseFields}）。请确认 MAAS「虚拟密钥」页面已加载可用密钥，或改用直接填写 API Key 登录。`,
            }
          }
          let response
          try {
            response = await fetchImpl(`${baseURL}/models`, {
              headers: { authorization: `Bearer ${key}`, accept: "application/json" },
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              redirect: "error",
            })
          } catch (error) {
            return { type: "failed", error: `已导入 API Key，但无法验证：${error?.message || "网络错误"}` }
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {})
            return { type: "failed", error: `导入的 API Key 被 MAAS 拒绝（HTTP ${response.status}）` }
          }
          await response.body?.cancel().catch(() => {})
          return { type: "success", key, metadata: { sessionId } }
        },
      }, {
        type: "api",
        label: "直接填写 API Key",
        prompts: [{
          type: "password",
          key: "key",
          required: true,
          message: "粘贴 MAAS 平台「虚拟密钥」页面中的 API Key；插件会通过 /models 验证。",
        }],
        async authorize(inputs = {}) {
          const key = String(inputs.key ?? "").trim()
          if (!key) return { type: "failed", error: "请粘贴 MAAS 的 API Key" }
          let response
          try {
            response = await fetchImpl(`${baseURL}/models`, {
              headers: { authorization: `Bearer ${key}`, accept: "application/json" },
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              redirect: "error",
            })
          } catch (error) {
            return { type: "failed", error: `无法验证 API Key：${error?.message || "网络错误"}` }
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {})
            return { type: "failed", error: `API Key 被 MAAS 拒绝（HTTP ${response.status}）` }
          }
          await response.body?.cancel().catch(() => {})
          return { type: "success", key }
        },
      }],
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        await loadLedger()
        return {
          baseURL,
          apiKey: auth.key,
          async fetch(input, init = {}) {
            const headers = new Headers(init.headers)
            // The account's required API key is authoritative for every request.
            headers.set("authorization", `Bearer ${auth.key}`)
            headers.set("accept", headers.get("accept") || "application/json")
            let response
            try {
              response = await fetchImpl(input, { ...init, headers })
            } catch (error) {
              throw error
            }
            if (response.ok && response.body) {
              const model = (() => {
                try {
                  const body = typeof init.body === "string" ? JSON.parse(init.body) : null
                  return String(body?.model ?? "unknown")
                } catch { return "unknown" }
              })()
              return tapUsageResponse(response, model, (() => {
                try { return JSON.parse(typeof init.body === "string" ? init.body : "{}").stream === true } catch { return false }
              })(), (usage, modelId) => recordUsage(auth, usage, modelId))
            }
            return response
          },
        }
      },
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return null
        await loadLedger()
        const state = accountState(auth)
        const quota = await fetchQuota(auth)
        const fmt = (value) => Number(value ?? 0).toLocaleString("zh-CN")
        const windows = []
        if (quota) {
          windows.push({
            name: "MAAS 积分",
            ...(quota.limit > 0 ? { used: (quota.usedAmount / quota.limit) * 100 } : {}),
            amount: quota.usedAmount,
            limit: quota.limit,
            display: `已消费 ${fmt(quota.usedAmount)} / 总积分 ${fmt(quota.limit)}（剩余 ${fmt(quota.amount)}）`,
            unit: "credits",
          })
          if (quota.tokenLimit !== undefined) {
            windows.push({
              name: "Token 用量（平台）",
              ...(quota.tokenLimit > 0 && quota.usedTokens !== undefined ? { used: (quota.usedTokens / quota.tokenLimit) * 100 } : {}),
              ...(quota.usedTokens !== undefined ? { amount: quota.usedTokens } : {}),
              limit: quota.tokenLimit,
              display: `${fmt(quota.usedTokens)} / ${fmt(quota.tokenLimit)} tokens（平台统计）`,
              unit: "tokens",
            })
          }
        } else {
          windows.push({
            name: "MAAS 初始积分（参考）",
            display: `初始总积分 ${totalPoints}；${auth.metadata?.sessionId ? "实时额度读取失败" : "未提供 session_id，实时余额不可读"}，不代表当前剩余积分`,
            unit: "credits",
            aside: true,
          })
        }
        windows.push({
          name: "Token 用量（本插件累计）",
          amount: state.totalTokens,
          display: `${fmt(state.totalTokens)} tokens（输入 ${fmt(state.inputTokens)}，输出 ${fmt(state.outputTokens)}，缓存输入 ${fmt(state.cachedTokens)}；${state.requests} 次请求）`,
          unit: "tokens",
          aside: true,
        })
        return { plan: "武汉大学 MAAS", windows }
      },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const catalog = async () => {
          if (auth?.type !== "api" || !auth.key) return provider.models ?? defaultModels()
          try {
            const response = await fetchImpl(`${baseURL}/models`, {
              headers: { authorization: `Bearer ${auth.key}`, accept: "application/json" },
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            })
            if (response.status === 401 || response.status === 403) {
              await response.body?.cancel().catch(() => {})
              throw Object.assign(new Error(`MAAS 拒绝此 API Key（HTTP ${response.status}），请重新登录或检查密钥`), { signIn: "expired" })
            }
            if (!response.ok) return provider.models ?? defaultModels()
            const models = catalogEntries(await response.json())
            return Object.keys(models).length ? Object.fromEntries(models) : provider.models ?? defaultModels()
          } catch (error) {
            if (error?.signIn === "expired") throw error
            return provider.models ?? defaultModels()
          }
        }
        // The catalog stays the source of which models exist; the fallbacks
        // only correct the capabilities of ones already in it.
        return applyFallback(await catalog())
      },
    },
  }
}

export const WHUMaasPlugin = async (input, options) => createPlugin(options, input?.magpie ? input.directory : undefined)

export const _internal = {
  PROVIDER,
  DEFAULT_BASE,
  DEFAULT_TOTAL_POINTS,
  SEED_MODELS,
  FALLBACK_SPECS,
  normalizeBase,
  defaultModels,
  catalogEntries,
  applyFallback,
  usageFromPayload,
  usagesFromText,
  tapUsageResponse,
  sessionIdFrom,
  dashConfigEndId,
  dashboardQuota,
  keyFromRows,
  createPlugin,
}
