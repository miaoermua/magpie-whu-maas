import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

const PROVIDER = "whu-maas"
const DEFAULT_BASE = "https://maas.whu.edu.cn/v1"
const PORTAL = "https://maas.whu.edu.cn/"
const REQUEST_TIMEOUT_MS = 30_000
const USAGE_TTL_MS = 30_000
const DEFAULT_TOTAL_POINTS = 300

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

function readJsonPath(value, path) {
  if (!path) return undefined
  return String(path).split(".").reduce((v, key) => v == null ? undefined : v[key], value)
}

function optionalQuota(body, options) {
  const reportedLimit = nonNegativeNumber(readJsonPath(body, options.quotaTotalPath))
  const remaining = nonNegativeNumber(readJsonPath(body, options.quotaRemainingPath))
  const spent = nonNegativeNumber(readJsonPath(body, options.quotaSpentPath))
  if ([reportedLimit, remaining, spent].every((value) => value === undefined)) return null
  // WHU currently grants 300 points by user report. Use that known grant only
  // when a live response contains spent/remaining points but no total field.
  const limit = reportedLimit ?? (remaining !== undefined || spent !== undefined
    ? nonNegativeNumber(options.defaultQuotaTotal)
    : undefined)
  const amount = remaining ?? (limit !== undefined && spent !== undefined ? Math.max(0, limit - spent) : undefined)
  const usedAmount = spent ?? (limit !== undefined && amount !== undefined ? Math.max(0, limit - amount) : undefined)
  return { limit, amount, usedAmount }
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

  async function fetchQuota(auth) {
    const cookie = typeof auth?.metadata?.cookie === "string" ? auth.metadata.cookie.trim() : ""
    const quotaURL = typeof options.quotaURL === "string" ? options.quotaURL.trim() : ""
    if (!cookie || !quotaURL) return null
    let parsed
    try {
      parsed = new URL(quotaURL, PORTAL)
      // Never forward the user's portal cookie to a third-party host.
      if (parsed.protocol !== "https:" || parsed.hostname !== "maas.whu.edu.cn") return null
    } catch {
      return null
    }
    const cacheKey = accountKey(auth)
    const hit = quotaCache.get(cacheKey)
    if (hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.value
    try {
      const response = await fetchImpl(parsed, {
        method: options.quotaMethod === "POST" ? "POST" : "GET",
        headers: {
          accept: "application/json",
          cookie,
          ...(options.quotaMethod === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(options.quotaMethod === "POST" && options.quotaBody ? { body: JSON.stringify(options.quotaBody) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
      })
      if (!response.ok) return null
      const quota = optionalQuota(await response.json(), { ...options, defaultQuotaTotal: totalPoints })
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
        label: "武汉大学 MAAS API Key",
        placeholder: "必填：在 MAAS 平台创建的 API Key",
        // keyless makes both fields explicit: the API key remains required,
        // while the optional portal Cookie is saved only as metadata.
        keyless: true,
        prompts: [
          {
            type: "password",
            key: "key",
            required: true,
            message: "请先在智慧珞珈 - AI 智能体 - 大模型API申请（试用）获批，再填写 MAAS API Key（通常以 sk- 开头）",
            validate: (value) => (String(value ?? "").trim().startsWith("sk-") ? undefined : "必须填写有效格式的 MAAS API Key（sk-…）"),
          },
          {
            type: "password",
            key: "cookie",
            required: false,
            message: "可选：登录 MAAS 后导出的 maas.whu.edu.cn Cookie（仅用于查询实时额度，不影响模型调用）",
          },
        ],
        async authorize(inputs = {}) {
          const key = String(inputs.key ?? "").trim()
          if (!key.startsWith("sk-") || key.length > 4096) {
            return { type: "failed", error: "MAAS API Key 必填，并应以 sk- 开头" }
          }
          let response
          try {
            response = await fetchImpl(`${baseURL}/models`, {
              headers: { authorization: `Bearer ${key}`, accept: "application/json" },
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              redirect: "error",
            })
          } catch (error) {
            return { type: "failed", error: `无法验证 MAAS API Key：${error?.message || "网络错误"}` }
          }
          if (response.status === 401 || response.status === 403) {
            await response.body?.cancel().catch(() => {})
            return { type: "failed", error: `MAAS 拒绝此 API Key（HTTP ${response.status}）` }
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {})
            return { type: "failed", error: `MAAS API 返回 HTTP ${response.status}` }
          }
          await response.body?.cancel().catch(() => {})
          const cookie = String(inputs.cookie ?? "").trim()
          return {
            type: "success",
            key,
            metadata: {
              ...(cookie ? { cookie } : {}),
              ...(inputs.accountId ? { accountId: String(inputs.accountId) } : {}),
            },
          }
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
        const windows = [{
          name: "Token 用量（本插件累计）",
          amount: state.totalTokens,
          display: `${state.totalTokens.toLocaleString("zh-CN")} tokens（输入 ${state.inputTokens.toLocaleString("zh-CN")}，输出 ${state.outputTokens.toLocaleString("zh-CN")}，缓存输入 ${state.cachedTokens.toLocaleString("zh-CN")}；${state.requests} 次请求）`,
          unit: "tokens",
          aside: true,
        }]
        if (quota) {
          windows.unshift({
            name: "MAAS 实时积分",
            ...(quota.usedAmount !== undefined && quota.limit > 0 ? { used: (quota.usedAmount / quota.limit) * 100 } : {}),
            ...(quota.amount !== undefined ? { amount: quota.amount } : {}),
            ...(quota.limit !== undefined ? { limit: quota.limit } : {}),
            ...(quota.usedAmount !== undefined ? { display: `已消费 ${quota.usedAmount} / 总积分 ${quota.limit ?? "未知"}（剩余 ${quota.amount ?? "未知"}）` } : { display: `剩余 ${quota.amount ?? "未知"} / 总积分 ${quota.limit ?? "未知"}` }),
            unit: "credits",
          })
        } else {
          windows.unshift({
            name: "MAAS 初始积分（参考）",
            display: `初始总积分 ${totalPoints}；${auth.metadata?.cookie ? "实时额度接口未配置或读取失败" : "未提供 Cookie，实时余额不可读"}，不代表当前剩余积分`,
            unit: "credits",
            aside: true,
          })
        }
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
  optionalQuota,
  readJsonPath,
  createPlugin,
}
