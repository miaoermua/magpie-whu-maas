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

function defaultModels() {
  return Object.fromEntries(SEED_MODELS.map((id) => [id, {
    id,
    name: id,
    limit: { context: 128_000, output: 16_384 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
  }]))
}

function catalogEntries(body) {
  const list = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  return list.flatMap((item) => {
    const id = typeof item === "string" ? item : item?.id ?? item?.name
    if (typeof id !== "string" || !id.trim()) return []
    const context = Number(item?.context_length ?? item?.context_window ?? item?.context)
    const output = Number(item?.max_output_tokens ?? item?.max_tokens)
    return [[id, {
      ...defaultModels()[id],
      id,
      name: item?.name ?? item?.display_name ?? id,
      limit: {
        context: Number.isFinite(context) && context > 0 ? context : 128_000,
        output: Number.isFinite(output) && output > 0 ? output : 16_384,
      },
      ...(item?.vision === true ? { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } } : {}),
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
      const candidate = String(JSON.parse(raw)?.session_id ?? "").trim()
      if (candidate) return candidate
    } catch {}
  }
  const named = raw.match(/(?:^|[;,\s"']+)session_id["']?\s*[:=]\s*["']?([^;"'\s,}]+)/i)
  if (named) return decodeURIComponent(named[1]).trim()
  if (/^[A-Za-z0-9._~+/=-]{16,256}$/.test(raw)) return raw
  return ""
}

// Normalizes whatever the user pasted as a "cookie" into a plain "k=v; k2=v2"
// string suitable for the HTTP Cookie header. Accepts:
//   - bare cookie pairs:  whu_oss=abc123
//   - full Cookie header: Cookie: whu_oss=abc123; other=1
//   - JSON:               {"whu_oss":"abc123"}
// Returns "" if nothing usable is found.
function cookieFrom(value) {
  const raw = String(value ?? "").trim()
  if (!raw) return ""
  // Strip a leading "Cookie:" label if the user copied the full header.
  const stripped = raw.replace(/^cookie\s*:\s*/i, "")
  if (stripped.startsWith("{")) {
    try {
      const obj = JSON.parse(stripped)
      const pairs = Object.entries(obj).map(([k, v]) => `${k}=${v}`)
      if (pairs.length) return pairs.join("; ")
    } catch {}
  }
  // Accept "key=value" or "key=value; key2=value2" style strings.
  if (/^[A-Za-z0-9._~+%/-]+=\S+/.test(stripped)) return stripped.replace(/\s*;\s*/g, "; ").trim()
  return ""
}

// Tries to extract a session_id from a cookie string (some MAAS deployments
// store it as a cookie value rather than in login-store).
function sessionIdFromCookie(cookie) {
  const pairs = String(cookie ?? "").split(";")
  for (const pair of pairs) {
    const eq = pair.indexOf("=")
    if (eq === -1) continue
    const key = pair.slice(0, eq).trim()
    const val = pair.slice(eq + 1).trim()
    if (/session/i.test(key)) return val
    // A bare long value might be the session itself.
    if (/^[A-Za-z0-9._~+/=-]{16,256}$/.test(val) && key !== "") return val
  }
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
  const list = Array.isArray(rows) ? rows : []
  // The exact rowData column names are not captured in the HAR, so accept the
  // common spellings for the key value and treat only clearly dead keys as unusable.
  const keyOf = (row) => {
    if (!row || typeof row !== "object") return ""
    for (const field of ["key", "api_key", "apiKey", "token"]) {
      const value = row[field]
      if (typeof value === "string" && value.trim().startsWith("sk-")) return value.trim()
    }
    return ""
  }
  const dead = (row) => /^(revoked|deleted|expired|disabled)$/i.test(String(row?.status ?? row?.state ?? ""))
  const chosen = list.find((row) => keyOf(row) && !dead(row))
  return chosen ? keyOf(chosen) : ""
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

  async function portalJson(output, outputs, inputs, state, cookie = "") {
    const headers = { accept: "application/json", "content-type": "application/json" }
    if (cookie) headers.cookie = cookie
    const response = await fetchImpl(new URL("/_dash-update-component", PORTAL), {
      method: "POST",
      headers,
      body: JSON.stringify(dashRequest(output, outputs, inputs, state)),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error",
    })
    if (!response.ok) return null
    return response.json()
  }

  // Imports an API Key from the MAAS "virtual keys" page. Accepts either a
  // session_id (legacy login-store flow) or a raw cookie string (sent as the
  // HTTP Cookie header). When a cookie is provided we also try to extract a
  // session_id from it so login-store.data is populated — covering both the
  // Cookie-header auth path and the login-store path in one call.
  async function importKey(authInfo = {}) {
    const sessionId = authInfo.sessionId || sessionIdFromCookie(authInfo.cookie)
    const cookie = authInfo.cookie || ""
    const loginStore = sessionId ? { session_id: sessionId } : {}
    const body = await portalJson(
      "keys-grid.rowData",
      { id: "keys-grid", property: "rowData" },
      [
        { id: "keys-refresh-signal", property: "data", value: {} },
        { id: "keys-search-btn", property: "n_clicks", value: null },
        { id: "keys-search-input", property: "n_submit", value: null },
      ],
      [
        { id: "keys-search-input", property: "value", value: "" },
        { id: "login-store", property: "data", value: loginStore },
      ],
      cookie,
    )
    return keyFromRows(body?.response?.["keys-grid"]?.rowData)
  }

  async function fetchQuota(auth) {
    const sessionId = sessionIdFrom(auth?.metadata?.sessionId)
    const cookie = auth?.metadata?.cookie || ""
    // Need at least one of session_id or cookie to authenticate the portal call.
    if (!sessionId && !cookie) return null
    const cacheKey = accountKey(auth)
    const hit = quotaCache.get(cacheKey)
    if (hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.value
    try {
      const loginStore = sessionId ? { session_id: sessionId } : {}
      const body = await portalJson(
        DASHBOARD_OUTPUT,
        DASHBOARD_OUTPUTS,
        [{ id: "page-store", property: "data", value: { page: "dashboard", nav_id: 6 } }],
        [{ id: "login-store", property: "data", value: loginStore }],
        cookie,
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
        label: "用 Cookie 登录（免填 API Key）",
        keyless: true,
        prompts: [{
          type: "password",
          key: "cookie",
          required: false,
          message: "可选：粘贴 MAAS 浏览器 Cookie（如 whu_oss=xxxx），插件会自动登录导入 API Key 并读取额度。跳过则改用直接填写 API Key 的方式。",
        }],
        async authorize(inputs = {}) {
          const cookie = cookieFrom(inputs.cookie)
          if (!cookie) return { type: "failed", error: "未提供 Cookie，请改用「直接填写 API Key」方式登录" }
          // Build auth info: send cookie as HTTP header, and also try to extract
          // a session_id from it for the login-store path.
          const sessionId = sessionIdFromCookie(cookie)
          let key = ""
          try {
            key = await importKey({ sessionId, cookie })
          } catch (error) {
            return { type: "failed", error: `无法从 Cookie 导入 API Key：${error?.message || "网络错误"}` }
          }
          if (!key) return { type: "failed", error: "Cookie 登录后没有找到可用的 API Key。请先在 MAAS「虚拟密钥」页面确认已创建密钥，或改用直接填写 API Key 的方式登录" }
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
          const metadata = { cookie }
          if (sessionId) metadata.sessionId = sessionId
          return { type: "success", key, metadata }
        },
      }, {
        type: "api",
        label: "直接填写 API Key",
        prompts: [{
          type: "password",
          key: "key",
          required: true,
          message: "粘贴 MAAS 的 API Key（以 sk- 开头）。可从 MAAS 平台「虚拟密钥」页面获取。",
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
            display: `初始总积分 ${totalPoints}；${(auth.metadata?.sessionId || auth.metadata?.cookie) ? "实时额度读取失败" : "未提供 Cookie 或 session_id，实时余额不可读"}，不代表当前剩余积分`,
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
  normalizeBase,
  defaultModels,
  catalogEntries,
  usageFromPayload,
  usagesFromText,
  tapUsageResponse,
  sessionIdFrom,
  cookieFrom,
  sessionIdFromCookie,
  dashboardQuota,
  keyFromRows,
  createPlugin,
}
