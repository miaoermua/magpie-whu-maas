import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _internal, WHUMaasPlugin } from "../index.mjs"

const { catalogEntries, createPlugin, normalizeBase, optionalQuota, usagesFromText } = _internal

test("normalizes base URLs and refuses insecure remote URLs", () => {
  assert.equal(normalizeBase("maas.whu.edu.cn"), "https://maas.whu.edu.cn/v1")
  assert.equal(normalizeBase("https://maas.whu.edu.cn/v1/"), "https://maas.whu.edu.cn/v1")
  assert.throws(() => normalizeBase("http://example.org/v1"), /HTTPS/)
})

test("maps OpenAI-compatible model catalogs", () => {
  const models = Object.fromEntries(catalogEntries({ data: [{ id: "model-a", name: "Model A", context_length: 64000 }] }))
  assert.equal(models["model-a"].name, "Model A")
  assert.equal(models["model-a"].limit.context, 64000)
  assert.equal(models["model-a"].limit.output, 16384)
})

test("reads JSON and streaming usage fields without summing cumulative SSE events", () => {
  const usage = usagesFromText([
    'data: {"choices":[{"delta":{"content":"hi"}}]}',
    'data: {"usage":{"prompt_tokens":8,"completion_tokens":3,"total_tokens":11}}',
    "data: [DONE]",
    "",
  ].join("\n"))
  assert.deepEqual(usage, { input: 8, output: 3, total: 11, cached: 0 })
})

test("maps a configured quota response only from explicit paths", () => {
  assert.deepEqual(optionalQuota({ wallet: { total: 300, remaining: 245, spent: 55 } }, {
    quotaTotalPath: "wallet.total",
    quotaRemainingPath: "wallet.remaining",
    quotaSpentPath: "wallet.spent",
  }), { limit: 300, amount: 245, usedAmount: 55 })
  assert.equal(optionalQuota({ quota: 300 }, {}), null)
  assert.deepEqual(optionalQuota({ wallet: { total: 40, spent: 21 } }, {
    quotaTotalPath: "wallet.total", quotaSpentPath: "wallet.spent",
  }), { limit: 40, amount: 19, usedAmount: 21 })
  assert.deepEqual(optionalQuota({ wallet: { spent: 21 } }, { quotaSpentPath: "wallet.spent" }), {
    limit: undefined, amount: undefined, usedAmount: 21,
  })
  assert.equal(optionalQuota({ wallet: { total: null, remaining: "" } }, {
    quotaTotalPath: "wallet.total", quotaRemainingPath: "wallet.remaining",
  }), null)
  assert.deepEqual(optionalQuota({ wallet: { remaining: 275 } }, {
    quotaRemainingPath: "wallet.remaining", defaultQuotaTotal: 300,
  }), { limit: 300, amount: 275, usedAmount: 25 })
  assert.equal(optionalQuota({ ok: true }, { defaultQuotaTotal: 300 }), null)
})

test("requires a sk- API key, keeps cookie optional and validates the key against MAAS", async () => {
  const calls = []
  const plugin = createPlugin({ fetch: async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init.headers) })
    return new Response(JSON.stringify({ data: [{ id: "model-x" }] }), { status: 200 })
  } })
  const method = plugin.auth.methods[0]
  assert.equal(method.type, "api")
  assert.equal(method.keyless, true)
  assert.match(method.label, /API Key/)
  assert.deepEqual(method.prompts.map((prompt) => [prompt.key, prompt.required]), [["key", true], ["cookie", false]])
  assert.match(method.prompts[0].message, /智慧珞珈 - AI 智能体 - 大模型API申请（试用）/)
  assert.match(method.prompts[0].validate("invalid"), /sk-/)
  assert.equal(method.prompts[0].validate("sk-good"), undefined)

  const noKey = await method.authorize({ cookie: "session=optional" })
  assert.equal(noKey.type, "failed")
  assert.equal(calls.length, 0)

  const ok = await method.authorize({ key: "sk-good", cookie: "session=redacted" })
  assert.equal(ok.type, "success")
  assert.equal(ok.key, "sk-good")
  assert.deepEqual(ok.metadata, { cookie: "session=redacted" })
  assert.equal(calls[0].url, "https://maas.whu.edu.cn/v1/models")
  assert.equal(calls[0].headers.get("authorization"), "Bearer sk-good")
})

test("rejects an invalid API key without preserving the optional cookie", async () => {
  const plugin = createPlugin({ fetch: async () => new Response(JSON.stringify({ error: { code: "token_not_found_in_db" } }), { status: 401 }) })
  const result = await plugin.auth.methods[0].authorize({ key: "sk-invalid", cookie: "private-session-cookie" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /HTTP 401/)
  assert.equal(JSON.stringify(result).includes("private-session-cookie"), false)
})

test("captures token usage and fetches only a same-origin configured quota URL", async () => {
  const requested = []
  const fakeFetch = async (input, init = {}) => {
    requested.push({ url: String(input), headers: new Headers(init.headers), body: init.body })
    if (String(input).endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "live-model" }] }), { status: 200 })
    }
    if (String(input).endsWith("/quota")) {
      return new Response(JSON.stringify({ data: { total: 300, remaining: 270, spent: 30 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), { status: 200 })
  }
  const plugin = createPlugin({
    fetch: fakeFetch,
    quotaURL: "https://maas.whu.edu.cn/quota",
    quotaTotalPath: "data.total",
    quotaRemainingPath: "data.remaining",
    quotaSpentPath: "data.spent",
  })
  const auth = { type: "api", key: "test-key", metadata: { cookie: "session=redacted" } }
  const hooks = await plugin.auth.loader(async () => auth)
  const response = await hooks.fetch("https://maas.whu.edu.cn/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong-key" },
    body: JSON.stringify({ model: "live-model", messages: [] }),
  })
  assert.equal(response.status, 200)
  assert.equal(requested[0].headers.get("authorization"), "Bearer test-key")
  assert.match(await response.text(), /\"total_tokens\":15/)
  await new Promise((resolve) => setTimeout(resolve, 0))

  const usage = await plugin.auth.usage(async () => auth)
  assert.equal(usage.plan, "武汉大学 MAAS")
  assert.match(usage.windows[0].display, /已消费 30 \/ 总积分 300/)
  assert.match(usage.windows[1].display, /15 tokens/)
  assert.ok(requested.some((r) => r.url === "https://maas.whu.edu.cn/quota" && r.headers.get("cookie") === "session=redacted"))

  const models = await plugin.provider.models({ models: {} }, { auth })
  assert.deepEqual(Object.keys(models), ["live-model"])
})

test("taps fragmented SSE usage while passing all stream bytes through unchanged", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
    'data: {"usage":{"prompt_tokens":12,"completion_tokens":7,"total_tokens":19}}\n\n',
    "data: [DONE]\n\n",
  ]
  const fakeFetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(chunks[0].slice(0, 17)))
      controller.enqueue(new TextEncoder().encode(chunks[0].slice(17) + chunks[1] + chunks[2]))
      controller.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream", "content-length": "999" } })
  const plugin = createPlugin({ fetch: fakeFetch })
  const auth = { type: "api", key: "test-key" }
  const hooks = await plugin.auth.loader(async () => auth)
  const response = await hooks.fetch("https://maas.whu.edu.cn/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "stream-model", stream: true }),
  })
  const body = await response.text()
  assert.equal(body, chunks.join(""))
  assert.equal(response.headers.has("content-length"), false)
  const usage = await plugin.auth.usage(async () => auth)
  assert.match(usage.windows[1].display, /19 tokens/)
})

test("marks a rejected API key expired when loading account models", async () => {
  const plugin = createPlugin({ fetch: async () => new Response("unauthorized", { status: 401 }) })
  await assert.rejects(
    plugin.provider.models({ models: { fallback: { id: "fallback" } } }, { auth: { type: "api", key: "sk-expired" } }),
    (error) => error.signIn === "expired" && /HTTP 401/.test(error.message),
  )
})

test("persists token totals without writing the API key to the ledger", async () => {
  const directory = await mkdtemp(join(tmpdir(), "whu-maas-test-"))
  const apiKey = "private-test-api-key"
  const fakeFetch = async () => new Response(JSON.stringify({ usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } }), { status: 200 })
  try {
    const auth = { type: "api", key: apiKey }
    const first = createPlugin({ fetch: fakeFetch }, directory)
    const hooks = await first.auth.loader(async () => auth)
    const response = await hooks.fetch("https://maas.whu.edu.cn/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m1" }),
    })
    await response.text()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const ledgerText = await readFile(join(directory, "whu-maas-usage.json"), "utf8")
    assert.equal(ledgerText.includes(apiKey), false)

    const second = createPlugin({ fetch: fakeFetch }, directory)
    const usage = await second.auth.usage(async () => auth)
    assert.match(usage.windows[1].display, /10 tokens/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("without a cookie, shows the 300-point grant as reference and does not probe quota", async () => {
  const calls = []
  const plugin = createPlugin({ fetch: async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) })
    return new Response("{}")
  } })
  const usage = await plugin.auth.usage(async () => ({ type: "api", key: "sk-test" }))
  assert.equal(calls.length, 0)
  assert.match(usage.windows[0].display, /初始总积分 300/)
  assert.match(usage.windows[0].display, /不代表当前剩余积分/)
  assert.equal(usage.windows[0].balance, undefined)
})

test("never sends the optional cookie to a non-MAAS quota host", async () => {
  const calls = []
  const plugin = createPlugin({
    fetch: async (url, init) => { calls.push({ url: String(url), headers: new Headers(init?.headers) }); return new Response("{}") },
    quotaURL: "https://example.org/quota",
  })
  const auth = { type: "api", key: "test-key", metadata: { cookie: "secret=redacted" } }
  await plugin.auth.usage(async () => auth)
  assert.equal(calls.length, 0)
})
