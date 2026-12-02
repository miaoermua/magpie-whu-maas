import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _internal } from "../index.mjs"

const { catalogEntries, createPlugin, dashboardQuota, dashConfigEndId, keyFromRows, normalizeBase, sessionIdFrom, usagesFromText } = _internal

const DASH_BODY = {
  multi: true,
  response: {
    "dash-viewer-total-tokens": { children: "0 / 250.4M" },
    "dash-viewer-today-spend": { children: "0.000积分 / 300.145积分" },
    "dash-viewer-budget": { children: "300.000积分" },
  },
}

function portalHandler({ rows = [], modelsStatus = 200, modelsBody = { data: [{ id: "live-model" }] }, dash = DASH_BODY } = {}) {
  const calls = []
  return {
    calls,
    fetch: async (input, init = {}) => {
      const url = String(input)
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null
      calls.push({ url, body, headers: new Headers(init.headers) })
      if (url === "https://maas.whu.edu.cn/") {
        return new Response('<html><script id="_dash-config" type="application/json">{"end_id":"test-end-id"}</script></html>', { status: 200, headers: { "content-type": "text/html" } })
      }
      if (body?.output === "keys-grid.rowData") {
        return new Response(JSON.stringify({ multi: true, response: { "keys-grid": { rowData: rows } } }), { status: 200 })
      }
      if (typeof body?.output === "string" && body.output.startsWith("..dash-viewer")) {
        return new Response(JSON.stringify(dash), { status: 200 })
      }
      if (url.endsWith("/models")) return new Response(JSON.stringify(modelsBody), { status: modelsStatus })
      if (url.endsWith("/chat/completions")) {
        return new Response(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), { status: 200 })
      }
      return new Response("{}", { status: 200 })
    },
  }
}

test("normalizes base URLs and refuses insecure remote URLs", () => {
  assert.equal(normalizeBase("maas.whu.edu.cn"), "https://maas.whu.edu.cn/v1")
  assert.equal(normalizeBase("https://maas.whu.edu.cn/v1/"), "https://maas.whu.edu.cn/v1")
  assert.throws(() => normalizeBase("http://example.org/v1"), /HTTPS/)
})

test("maps OpenAI-compatible model catalogs", () => {
  const models = Object.fromEntries(catalogEntries({ data: [{ id: "model-a", name: "Model A", context_length: 64000 }] }))
  assert.equal(models["model-a"].name, "Model A")
  assert.equal(models["model-a"].limit.context, 64000)
  // The catalog said nothing about the output side, so the plugin says nothing
  // either: Magpie reports it as unknown rather than being handed a floor.
  assert.equal(models["model-a"].limit.output, undefined)
})

test("reads max_input_tokens, which is all MAAS declares", () => {
  const models = Object.fromEntries(catalogEntries({
    data: [{ id: "qwen-27b", max_input_tokens: 262144, max_output_tokens: 262144 }],
  }))
  assert.deepEqual(models["qwen-27b"].limit, { context: 262144, output: 262144 })
})

test("leaves every capability out when the catalog lists none", () => {
  const models = Object.fromEntries(catalogEntries({ data: [{ id: "bare-model" }] }))
  assert.equal(models["bare-model"].limit, undefined)
  assert.equal(models["bare-model"].capabilities, undefined)
  assert.equal(models["bare-model"].reasoning, undefined)
})

test("seeded models claim no window or capability of their own", () => {
  const seeded = _internal.defaultModels()
  for (const model of Object.values(seeded)) {
    assert.equal(model.limit, undefined)
    assert.equal(model.reasoning, undefined)
  }
})

test("a fallback corrects only the fields it names, and keeps every model", () => {
  const resolved = {
    "deepseek-flash": {
      id: "deepseek-flash",
      name: "deepseek-flash",
      limit: { context: 1_048_576, output: 393_216 },
      capabilities: { reasoning: true, attachment: true, toolcall: true, input: { text: true, image: true }, output: { text: true } },
    },
    "glm-5.3": { id: "glm-5.3", name: "glm-5.3", limit: { context: 1_000_000, output: 131_072 } },
  }
  const out = _internal.applyFallback(resolved)
  // The window is replaced with what MAAS declares.
  assert.deepEqual(out["deepseek-flash"].limit, { context: 262_144, output: 262_144 })
  // Everything the fallback does not name survives untouched.
  assert.deepEqual(out["deepseek-flash"].capabilities, resolved["deepseek-flash"].capabilities)
  // A model the table does not name is handed back as it was, never dropped.
  assert.deepEqual(out["glm-5.3"], resolved["glm-5.3"])
  assert.deepEqual(Object.keys(out).sort(), ["deepseek-flash", "glm-5.3"])
})

test("no fallback claims a capability or a window it has no source for", () => {
  for (const [id, spec] of Object.entries(_internal.FALLBACK_SPECS)) {
    assert.equal(typeof spec.source, "string", `${id} records where its numbers came from`)
    assert.deepEqual(Object.keys(spec).sort(), ["limit", "source"], `${id} carries a window and a source, nothing else`)
    for (const value of Object.values(spec.limit)) {
      assert.ok(Number.isFinite(value) && value > 0, `${id} names a real token count`)
    }
  }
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

test("qwen-27b carries what the deployment serves, not what it advertises", () => {
  // MAAS advertises 262144/262144 for this model but rejects any request whose
  // prompt plus output passes 131072. Carrying the advertised figure would
  // produce requests the endpoint answers with an error, so the measured
  // window is what the fallback records.
  const spec = _internal.FALLBACK_SPECS["qwen-27b"]
  assert.deepEqual(spec.limit, { context: 131_072, output: 131_072 })
  assert.match(spec.source, /131072/)
  assert.match(spec.source, /declares 262144/)
})


test("extracts session_id from raw input and complete Dash request bodies", () => {
  assert.equal(sessionIdFrom('{"session_id":"abcdefghijklmnop"}'), "abcdefghijklmnop")
  assert.equal(sessionIdFrom("abcdefghijklmnop"), "abcdefghijklmnop")
  assert.equal(sessionIdFrom(JSON.stringify({ state: [
    { id: "login-store", property: "data", value: { session_id: "from-dash-state" } },
  ] })), "from-dash-state")
  assert.equal(sessionIdFrom(""), "")
  assert.equal(sessionIdFrom("short"), "")
})

test("extracts Dash end_id from the page config", () => {
  assert.equal(dashConfigEndId('<script id="_dash-config" type="application/json">{"end_id":"dynamic-id"}</script>'), "dynamic-id")
  assert.equal(dashConfigEndId("<html></html>"), "")
})

test("parses dashboard quota strings from the portal", () => {
  const quota = dashboardQuota(DASH_BODY)
  assert.equal(quota.limit, 300)
  assert.equal(quota.usedAmount, 300.145)
  assert.equal(quota.amount, 0)
  assert.equal(quota.usedTokens, 0)
  assert.equal(quota.tokenLimit, 250_400_000)
  assert.equal(dashboardQuota({ response: {} }), null)
})

test("picks the first usable sk- key from the keys grid", () => {
  assert.equal(keyFromRows([
    { key: "sk-b", status: "revoked" },
    { key: "sk-a", status: "active" },
    { key: "nope" },
  ]), "sk-a")
  assert.equal(keyFromRows([{ key: "sk-only" }]), "sk-only")
  assert.equal(keyFromRows([{ api_key: "sk-alt" }]), "sk-alt")
  assert.equal(keyFromRows([{ key: "redacted-key-with-nonstandard-length" }]), "redacted-key-with-nonstandard-length")
  assert.equal(keyFromRows([{ key: "sk-x", status: "revoked" }]), "")
  assert.equal(keyFromRows([{ key: "sk-x", status: "deleted" }]), "")
  assert.equal(keyFromRows([{ key: "redacted-or-nonstandard" }]), "redacted-or-nonstandard")
  assert.equal(keyFromRows([]), "")
})

test("imports the API key with the sessionId prompt and matching Dash state", async () => {
  const portal = portalHandler({ rows: [{
    key_id: "row-1", key_alias: "demo", key: "key-returned-by-maas",
    user_id: "user-1", team_id: "public_llm", key_type: "ai-api",
    models: "all-team-models", budget: 30, budget_duration: "30d",
    spend: 0.3, is_readonly: true, can_edit: false, status: "正常",
  }] })
  const plugin = createPlugin({ fetch: portal.fetch })
  const result = await plugin.auth.methods[0].authorize({ sessionId: "abcdefghijklmnop" })
  assert.equal(result.type, "success")
  assert.equal(result.key, "key-returned-by-maas")
  assert.deepEqual(result.metadata, { sessionId: "abcdefghijklmnop" })
  assert.equal(portal.calls[0].url, "https://maas.whu.edu.cn/")
  assert.equal(portal.calls[1].body.output, "keys-grid.rowData")
  assert.deepEqual(portal.calls[1].body.inputs, [
    { id: "keys-refresh-signal", property: "data", value: {} },
    { id: "keys-search-btn", property: "n_clicks" },
    { id: "keys-search-input", property: "n_submit" },
  ])
  assert.equal(portal.calls[1].body.state[1].value.session_id, "abcdefghijklmnop")
  assert.equal(portal.calls[1].headers.get("cookie"), null)
  assert.equal(new URL(portal.calls[1].url).searchParams.get("endId"), "test-end-id")
  assert.equal(portal.calls[2].url, "https://maas.whu.edu.cn/v1/models")
  assert.equal(portal.calls[2].headers.get("authorization"), "Bearer key-returned-by-maas")
})

test("session login fails without a session, with no keys, or with a rejected key", async () => {
  const none = createPlugin({ fetch: portalHandler().fetch })
  assert.equal((await none.auth.methods[0].authorize({})).type, "failed")

  const noKeys = createPlugin({ fetch: portalHandler({ rows: [{ key: "dead-key", status: "revoked" }] }).fetch })
  const failed = await noKeys.auth.methods[0].authorize({ sessionId: "abcdefghijklmnop" })
  assert.equal(failed.type, "failed")
  assert.match(failed.error, /虚拟密钥/)

  const rejected = createPlugin({ fetch: portalHandler({ rows: [{ key: "key-returned-by-maas" }], modelsStatus: 401 }).fetch })
  const denied = await rejected.auth.methods[0].authorize({ sessionId: "abcdefghijklmnop" })
  assert.equal(denied.type, "failed")
  assert.match(denied.error, /HTTP 401/)
})

test("direct API Key login succeeds with a valid key and fails with a bad one", async () => {
  const portal = portalHandler({ modelsStatus: 200 })
  const plugin = createPlugin({ fetch: portal.fetch })
  const result = await plugin.auth.methods[1].authorize({ key: "sk-direct-key" })
  assert.equal(result.type, "success")
  assert.equal(result.key, "sk-direct-key")
  assert.equal(portal.calls[0].url, "https://maas.whu.edu.cn/v1/models")
  assert.equal(portal.calls[0].headers.get("authorization"), "Bearer sk-direct-key")

  const bad = createPlugin({ fetch: portalHandler({ modelsStatus: 403 }).fetch })
  const denied = await bad.auth.methods[1].authorize({ key: "sk-wrong" })
  assert.equal(denied.type, "failed")
  assert.match(denied.error, /HTTP 403/)
})

test("signs model requests with the imported key and reports live points and token progress", async () => {
  const portal = portalHandler({ rows: [{ key: "key-returned-by-maas" }] })
  const plugin = createPlugin({ fetch: portal.fetch })
  const auth = { type: "api", key: "key-returned-by-maas", metadata: { sessionId: "demo-session-123" } }
  const hooks = await plugin.auth.loader(async () => auth)
  const response = await hooks.fetch("https://maas.whu.edu.cn/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong" },
    body: JSON.stringify({ model: "live-model", messages: [] }),
  })
  assert.equal(response.status, 200)
  assert.equal(portal.calls.at(-1).headers.get("authorization"), "Bearer key-returned-by-maas")
  assert.match(await response.text(), /total_tokens/)

  const usage = await plugin.auth.usage(async () => auth)
  const [points, tokens, local] = usage.windows
  assert.equal(points.name, "MAAS 积分")
  assert.ok(points.used > 99)
  assert.equal(points.limit, 300)
  assert.match(points.display, /已消费 300\.145 \/ 总积分 300/)
  assert.equal(tokens.limit, 250_400_000)
  assert.equal(tokens.amount, 0)
  assert.match(local.display, /tokens/)
  const dash = portal.calls.find((call) => typeof call.body?.output === "string" && call.body.output.startsWith("..dash-viewer"))
  assert.ok(dash)
  assert.equal(new URL(dash.url).pathname, "/_dash-update-component")
  assert.equal(new URL(dash.url).searchParams.get("endId"), "test-end-id")
  assert.equal(dash.body.state[0].value.session_id, "demo-session-123")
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

test("without a session_id, shows the 300-point grant as reference and does not probe quota", async () => {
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
