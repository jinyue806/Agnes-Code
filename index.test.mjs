import test from "node:test"
import assert from "node:assert/strict"
import { createCipheriv, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { join as pjoin } from "node:path"
import { AgnesPlugin, _internal } from "./index.mjs"

const {
  createPlugin,
  rowFromCatalogEntry,
  bootstrapRows,
  parseEncryptedKey,
  decryptSessionWithKey,
  readDesktopCredential,
  isExpiredJwt,
  dpapiUnprotect,
  OFFICIAL_SITE,
  DESKTOP_WAIT_MS,
  CHAT_GATEWAY_BASE,
  MODELS_URL,
  ID,
  AGNES_WEB_URL,
  WEB_SIGNIN_WAIT_MS,
  BORROW_READ_WAIT_MS,
  GRANT_POLLS,
  SITES,
  authResult,
  siteFromEnvironment,
} = _internal

// 登录方式按 label 取，避免测试绑死 methods 里的下标（新增方式不该改动旧测试）。
const methodByLabel = (plugin, re) => plugin.auth.methods.find((m) => re.test(m.label))
const borrowMethod = (plugin) => methodByLabel(plugin, /^复用浏览器登录态/)
const browserMethod = (plugin) => methodByLabel(plugin, /^浏览器登录/)
const desktopMethod = (plugin) => methodByLabel(plugin, /桌面端/)
const pasteMethod = (plugin) => methodByLabel(plugin, /粘贴/)

const MODEL_ENTRY = {
  id: "agnes-3.0-flash",
  object: "model",
  max_input_tokens: 512000,
  max_output_tokens: 65536,
  model_type: "text",
  is_member_only: false,
  thinking_toggle: { default_enabled: true },
  supported_endpoint_types: ["openai"],
}

test("rowFromCatalogEntry maps the agnes catalog shape", () => {
  const m = rowFromCatalogEntry(MODEL_ENTRY)
  assert.equal(m.id, "agnes-3.0-flash")
  assert.deepEqual(m.limit, { context: 512000, output: 65536 })
  assert.equal(m.reasoning, true)
  assert.equal(m.tool_call, true)
  assert.equal(m.capabilities.reasoning, true)
  assert.equal(m.capabilities.input.image, false)

  const plain = rowFromCatalogEntry({ id: "glm-5.3", max_input_tokens: 1000000, max_output_tokens: 131072 })
  assert.equal(plain.reasoning, false)
  assert.deepEqual(plain.limit, { context: 1000000, output: 131072 })
})

test("bootstrap table covers the observed catalog", () => {
  const rows = bootstrapRows()
  assert.equal(Object.keys(rows).length, 11)
  for (const id of ["agnes-3.0-flash", "claude-opus-5-5", "kimi-k3", "deepseek-v4-pro"]) {
    assert.ok(rows[id], `missing ${id}`)
  }
  assert.equal(rows["agnes-3.0-flash"].limit.context, 512000)
  assert.equal(rows["kimi-k3"].limit.context, 1048576)
})

test("parseEncryptedKey strips the DPAPI prefix and rejects other shapes", () => {
  const key = randomBytes(32)
  const blob = Buffer.concat([Buffer.from("DPAPI", "latin1"), key])
  assert.deepEqual(parseEncryptedKey(blob.toString("base64")), key)
  assert.throws(() => parseEncryptedKey(Buffer.from("hello").toString("base64")), /DPAPI/)
})

function frame(key, obj) {
  const nonce = Buffer.alloc(12, 7)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()])
  return Buffer.concat([Buffer.from("v10", "latin1"), nonce, ct, cipher.getAuthTag()])
}

test("decryptSessionWithKey round-trips the v10 safeStorage frame", () => {
  const key = randomBytes(32)
  const session = { accessToken: "jwt.abc", userInfo: { username: "tester" }, bffPublicBaseUrl: "https://x/v1" }
  const out = decryptSessionWithKey(key, frame(key, session))
  assert.deepEqual(out, session)

  assert.throws(() => decryptSessionWithKey(key, Buffer.from("v01-not-a-frame")), /v10/)
  assert.throws(() => decryptSessionWithKey(randomBytes(32), frame(key, session)), /auth|tag|state/i)
})

test("isExpiredJwt reads the exp claim", () => {
  const make = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`
  assert.equal(isExpiredJwt(make({ exp: Math.floor(Date.now() / 1000) - 10 })), true)
  assert.equal(isExpiredJwt(make({ exp: Math.floor(Date.now() / 1000) + 3600 })), false)
  assert.equal(isExpiredJwt("not-a-jwt"), false)
})

function fixtureFs(files) {
  const norm = (x) => pjoin(...x.split(/[\/]+/))
  const byNorm = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]))
  return (path) => {
    if (byNorm.has(norm(path))) return byNorm.get(norm(path))
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
  }
}

test("readDesktopCredential decrypts the desktop session and reports the username", async () => {
  const key = randomBytes(32)
  const keyBlob = Buffer.concat([Buffer.from("DPAPI", "latin1"), key])
  const session = { accessToken: "jwt.def", userInfo: { username: "jy960815", id: "uuid-1" }, bffPublicBaseUrl: "https://x/v1" }
  const cred = await readDesktopCredential({
    platform: "win32",
    env: { APPDATA: "/w/Roaming" },
    homedir: "/home/t",
    readFileImpl: fixtureFs({
      [pjoin("/w/Roaming", "AgnesCode", "Local State")]: Buffer.from(JSON.stringify({ os_crypt: { encrypted_key: keyBlob.toString("base64") } })),
      [pjoin("/w/Roaming", "AgnesCode", "code-auth-session.v1")]: frame(key, session),
    }),
    dpapiImpl: async (blob) => blob,
  })
  assert.equal(cred.key, "jwt.def")
  assert.equal(cred.accountId, "jy960815")
  assert.equal(cred.username, "jy960815")
  assert.match(cred.source, /code-auth-session\.v1$/)
})

test("readDesktopCredential reads the 2.x account store and maps the China site", async () => {
  const key = randomBytes(32)
  const keyBlob = Buffer.concat([Buffer.from("DPAPI", "latin1"), key])
  const record = {
    version: 2,
    environment: "cn\u0000https://api-agnes-code.agnes-ai.cn|https://app.agnes-ai.cn/login",
    token: "jwt.2x",
    user: { username: "cn-user" },
    refreshedAt: Date.now(),
  }
  const cred = await readDesktopCredential({
    platform: "win32",
    env: { APPDATA: "/w/Roaming" },
    homedir: "/home/t",
    readFileImpl: fixtureFs({
      [pjoin("/w/Roaming", "AgnesCode", "electron", "Local State")]: Buffer.from(JSON.stringify({ os_crypt: { encrypted_key: keyBlob.toString("base64") } })),
      [pjoin("/w/Roaming", "AgnesCode", "agh", "account", "abc123.enc")]: Buffer.from(frame(key, record).toString("base64"), "utf8"),
    }),
    readdirImpl: (path) => {
      if (path.endsWith(pjoin("agh", "account"))) return ["abc123.enc"]
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    },
    dpapiImpl: async (blob) => blob,
  })
  assert.equal(cred.key, "jwt.2x")
  assert.equal(cred.username, "cn-user")
  assert.equal(cred.site, "cn")
  assert.match(cred.source, /account[/\\]abc123\.enc$/)
})

test("readDesktopCredential survives broken 2.x records and reports them", async () => {
  const key = randomBytes(32)
  const keyBlob = Buffer.concat([Buffer.from("DPAPI", "latin1"), key])
  const stateFile = Buffer.from(JSON.stringify({ os_crypt: { encrypted_key: keyBlob.toString("base64") } }))
  const good = { version: 2, environment: "global\u0000https://api-agnes-code.agnes-ai.com|https://app.agnes-ai.com/login", token: "jwt.good", user: { username: "u2" }, refreshedAt: 1 }
  const dir = pjoin("/w/Roaming", "AgnesCode")
  const accountDir = pjoin(dir, "agh", "account")
  const readdirOnly = (names) => (path) => (path.endsWith(accountDir) ? names : [])

  // Local State 坏 JSON：归为「有数据但读不出来」，不是「没装」。
  await assert.rejects(
    readDesktopCredential({
      platform: "win32", env: { APPDATA: "/w/Roaming" }, homedir: "/home/t",
      readFileImpl: fixtureFs({ [pjoin(dir, "electron", "Local State")]: Buffer.from("{not json") }),
      readdirImpl: () => [],
      dpapiImpl: async (blob) => blob,
    }),
    (e) => e.code === "unreadable",
  )

  // 第一条解密失败跳过，第二条可用就取第二条。
  const cred = await readDesktopCredential({
    platform: "win32", env: { APPDATA: "/w/Roaming" }, homedir: "/home/t",
    readFileImpl: fixtureFs({
      [pjoin(dir, "electron", "Local State")]: stateFile,
      [pjoin(accountDir, "a.enc")]: Buffer.from(frame(randomBytes(32), good).toString("base64"), "utf8"),
      [pjoin(accountDir, "b.enc")]: Buffer.from(frame(key, good).toString("base64"), "utf8"),
    }),
    readdirImpl: readdirOnly(["a.enc", "b.enc"]),
    dpapiImpl: async (blob) => blob,
  })
  assert.equal(cred.key, "jwt.good")
  assert.equal(cred.username, "u2")

  // 记录里没有 token：留痕后报 unreadable，不把空凭据当成功。
  await assert.rejects(
    readDesktopCredential({
      platform: "win32", env: { APPDATA: "/w/Roaming" }, homedir: "/home/t",
      readFileImpl: fixtureFs({
        [pjoin(dir, "electron", "Local State")]: stateFile,
        [pjoin(accountDir, "c.enc")]: Buffer.from(frame(key, { version: 2, environment: "global", user: { username: "x" } }).toString("base64"), "utf8"),
      }),
      readdirImpl: readdirOnly(["c.enc"]),
      dpapiImpl: async (blob) => blob,
    }),
    (e) => e.code === "unreadable",
  )
})

test("China-site accounts are saved under the agnes-code-cn provider", () => {
  assert.equal(siteFromEnvironment("cn\u0000https://api-agnes-code.agnes-ai.cn|https://app.agnes-ai.cn/login"), "cn")
  assert.equal(siteFromEnvironment("global\u0000https://api-agnes-code.agnes-ai.com|https://app.agnes-ai.com/login"), "com")
  assert.equal(siteFromEnvironment(undefined), "com")
  const cn = authResult({ key: "k", accountId: "u", username: "u", source: "s", site: "cn" })
  assert.equal(cn.provider, "agnes-code-cn")
  assert.equal(cn.metadata.site, "cn")
  const com = authResult({ key: "k", accountId: "u", username: "u", source: "s", site: "com" })
  assert.equal(com.provider, undefined)
})

test("config declares both site providers; loader picks the gateway from the account", async () => {
  const plugin = createPlugin()
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider[SITES.cn.provider].api, "https://api-agnes-code.agnes-ai.cn/v1")
  assert.deepEqual(await plugin.auth.loader(async () => ({ type: "api", key: "k", metadata: { site: "cn" } })), {
    baseURL: "https://api-agnes-code.agnes-ai.cn/v1",
    apiKey: "k",
  })
  assert.equal((await plugin.auth.loader(async () => ({ type: "api", key: "k", metadata: { site: "com" } }))).baseURL, CHAT_GATEWAY_BASE)
})

test("readDesktopCredential rejects expired logins with an actionable message", async () => {
  const key = randomBytes(32)
  const keyBlob = Buffer.concat([Buffer.from("DPAPI", "latin1"), key])
  const expired = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 100 })).toString("base64url")}.s`
  await assert.rejects(
    readDesktopCredential({
      platform: "win32",
      env: { APPDATA: "/w/Roaming" },
      homedir: "/home/t",
      readFileImpl: fixtureFs({
        [pjoin("/w/Roaming", "AgnesCode", "Local State")]: Buffer.from(JSON.stringify({ os_crypt: { encrypted_key: keyBlob.toString("base64") } })),
        [pjoin("/w/Roaming", "AgnesCode", "code-auth-session.v1")]: frame(key, { accessToken: expired, userInfo: { username: "x" }, bffPublicBaseUrl: "https://x/v1" }),
      }),
      dpapiImpl: async (blob) => blob,
    }),
    /重新登录/,
  )
})

test("readDesktopCredential tells an empty machine from an unreadable one", async () => {
  // 什么都没有 = missing（新机器），不该把「这台机器上没有」说成读不出来
  await assert.rejects(
    readDesktopCredential({ platform: "win32", env: { APPDATA: "/w/Roaming" }, homedir: "/home/t", readFileImpl: fixtureFs({}) }),
    (e) => e.code === "missing" && !/AgnesCode（/.test(e.message),
  )
  // 有文件但读不出来 = unreadable，原因要留在 message 里给用户看
  await assert.rejects(
    readDesktopCredential({
      platform: "win32",
      env: { APPDATA: "/w/Roaming" },
      homedir: "/home/t",
      readFileImpl: fixtureFs({ [pjoin("/w/Roaming", "AgnesCode", "Local State")]: Buffer.from("{ 不是 JSON") }),
    }),
    (e) => e.code === "unreadable" && /不是有效|Unexpected|JSON/i.test(e.message),
  )
})

test("readDesktopCredential refuses non-Windows with a clear pointer before touching disk", async () => {
  let reads = 0
  await assert.rejects(
    readDesktopCredential({
      platform: "darwin",
      homedir: "/home/t",
      readFileImpl: () => {
        reads += 1
        return Buffer.from("{}")
      },
    }),
    /仅支持 Windows/,
  )
  assert.equal(reads, 0)
})

test("paste login method stores the access token and optional username", async () => {
  const plugin = createPlugin()
  const method = pasteMethod(plugin)
  assert.match(method.label, /粘贴/)
  const out = await method.authorize({ accessToken: "jwt.paste", username: "u9" })
  assert.deepEqual(out, {
    type: "success",
    key: "jwt.paste",
    accountId: "u9",
    metadata: { username: "u9", source: "paste", method: "paste" },
  })

  const bare = await method.authorize({ accessToken: "jwt.paste" })
  assert.equal(bare.type, "success")
  assert.equal(bare.metadata.username, undefined)

  const missing = await method.authorize({ username: "u9" })
  assert.equal(missing.type, "failed")
  assert.match(missing.error, /必填/)
})

const WIN_ENV = { APPDATA: "D:/AgnesTest" }

function winFiles(key, session) {
  const keyBlob = Buffer.concat([Buffer.from("DPAPI", "latin1"), key])
  return {
    [pjoin(WIN_ENV.APPDATA, "AgnesCode", "Local State")]: Buffer.from(
      JSON.stringify({ os_crypt: { encrypted_key: keyBlob.toString("base64") } }),
    ),
    [pjoin(WIN_ENV.APPDATA, "AgnesCode", "code-auth-session.v1")]: frame(key, session),
  }
}

test("desktop login method is oauth, so magpie shows no key input box", async () => {
  const plugin = await AgnesPlugin()
  // type:"api" 在 magpie 里就是一个 key 输入框 —— 本方法自己解磁盘，不该要用户输入。
  assert.equal(desktopMethod(plugin).type, "oauth")
  assert.equal(desktopMethod(plugin).prompts, undefined)
})

test("desktop login method decrypts the session and finishes right away", async () => {
  const key = randomBytes(32)
  const plugin = createPlugin({
    platform: "win32",
    env: WIN_ENV,
    dpapiImpl: async (blob) => blob,
    readFileImpl: fixtureFs(winFiles(key, { accessToken: "jwt.desk", userInfo: { username: "tester", id: "uuid-1" } })),
  })
  const out = await desktopMethod(plugin).authorize()
  assert.equal(out.url, "")
  assert.match(out.instructions, /已读取本机 Agnes Code 登录态（tester）/)
  const result = await out.callback()
  assert.equal(result.type, "success")
  assert.equal(result.key, "jwt.desk")
  assert.equal(result.accountId, "tester")
  assert.equal(result.metadata.username, "tester")
  assert.match(result.metadata.source, /code-auth-session\.v1$/)
})

test("desktop login method points at the official site and waits when the session is missing", async () => {
  let clock = 0
  const slept = []
  const plugin = createPlugin({
    platform: "win32",
    env: WIN_ENV,
    dpapiImpl: async (blob) => blob,
    readFileImpl: fixtureFs({}),
    sleepImpl: async (ms) => {
      slept.push(ms)
      if (slept.length > 400) throw new Error("轮询没有封顶")
      clock += ms
    },
    nowMsImpl: () => clock,
  })
  const out = await desktopMethod(plugin).authorize()
  assert.equal(out.url, OFFICIAL_SITE)
  assert.equal(out.method, "auto")
  assert.match(out.instructions, /没有读到 Agnes Code 桌面端登录态/)
  // 等不到就是 failed，并告诉他登录后重试
  const failed = await out.callback()
  assert.equal(failed.type, "failed")
  assert.match(failed.error, /重新点一次/)
  // 轮询被 DESKTOP_WAIT_MS 封顶，不会无限等下去
  assert.equal(slept.length, DESKTOP_WAIT_MS / 2000)
})

test("desktop login method completes on its own once the desktop logs in", async () => {
  const key = randomBytes(32)
  const base = fixtureFs(winFiles(key, { accessToken: "jwt.late", userInfo: { username: "late" } }))
  const sessionPath = pjoin(WIN_ENV.APPDATA, "AgnesCode", "code-auth-session.v1")
  let sessionReads = 0
  const plugin = createPlugin({
    platform: "win32",
    env: WIN_ENV,
    dpapiImpl: async (blob) => blob,
    sleepImpl: async () => {},
    readFileImpl: (path) => {
      if (pjoin(path) === pjoin(sessionPath)) {
        sessionReads += 1
        if (sessionReads < 3) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      }
      return base(path)
    },
  })
  const out = await desktopMethod(plugin).authorize()
  assert.equal(out.url, OFFICIAL_SITE)
  assert.equal((await out.callback()).key, "jwt.late")
  assert.equal(sessionReads, 3)
})

test("desktop login method refuses to poll on non-Windows", async () => {
  const plugin = createPlugin({ platform: "linux", homedir: "/home/t", readFileImpl: fixtureFs({}) })
  // 宿主 host.js 不看 oauth authorize 结果里的 type，只看抛出的 message / callback；
  // 抛错在任何宿主版本上都把原因原样交给用户。
  await assert.rejects(() => desktopMethod(plugin).authorize({}, {}), /粘贴 accessToken/)
})

test("readDesktopCredential keeps a read error instead of calling the machine empty", async () => {
  await assert.rejects(
    readDesktopCredential({
      platform: "win32",
      env: WIN_ENV,
      readFileImpl: () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
      },
    }),
    (e) => e.code === "unreadable" && /读取失败|EACCES/.test(e.message),
  )
})

test("desktop login method explains an expired or unreadable session", async () => {
  const key = randomBytes(32)
  const expired = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 60 })).toString("base64url")}.s`
  const plugin = createPlugin({
    platform: "win32",
    env: WIN_ENV,
    dpapiImpl: async (blob) => blob,
    readFileImpl: fixtureFs(winFiles(key, { accessToken: expired, userInfo: { username: "tester" } })),
  })
  const out = await desktopMethod(plugin).authorize({}, {})
  assert.equal(out.url, OFFICIAL_SITE)
  assert.match(out.instructions, /登录已过期/)
  assert.doesNotMatch(out.instructions, /本机没有读到/)
})

test("desktop login method reports the last reason when it times out", async () => {
  const key = randomBytes(32)
  // 假时钟从「现在」起步：JWT 才算过期，deadline 也还能走到
  let clock = Date.now()
  const slept = []
  const expired = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(clock / 1000) - 60 })).toString("base64url")}.s`
  const plugin = createPlugin({
    platform: "win32",
    env: WIN_ENV,
    dpapiImpl: async (blob) => blob,
    readFileImpl: fixtureFs(winFiles(key, { accessToken: expired, userInfo: { username: "t" } })),
    sleepImpl: async (ms) => {
      slept.push(ms)
      if (slept.length > 400) throw new Error("轮询没有封顶")
      clock += ms
    },
    nowMsImpl: () => clock,
  })
  const out = await desktopMethod(plugin).authorize({}, {})
  const failed = await out.callback(undefined, {})
  assert.equal(failed.type, "failed")
  assert.match(failed.error, /登录已过期/)
})

test("desktop login method stops polling when the sign-in is cancelled", async () => {
  let clock = 0
  const slept = []
  const controller = new AbortController()
  const plugin = createPlugin({
    platform: "win32",
    env: WIN_ENV,
    dpapiImpl: async (blob) => blob,
    readFileImpl: fixtureFs({}),
    sleepImpl: async (ms) => {
      slept.push(ms)
      clock += ms
      controller.abort()
    },
    nowMsImpl: () => clock,
  })
  const out = await desktopMethod(plugin).authorize({}, { signal: controller.signal })
  const failed = await out.callback(undefined, { signal: controller.signal })
  assert.equal(failed.type, "failed")
  assert.match(failed.error, /取消/)
  assert.equal(slept.length, 1)
})

test("the desktop master key is decrypted once per sign-in, not once per poll", async () => {
  const key = randomBytes(32)
  // 会话读得出来、但 JWT 已过期 ⇒ 每次轮询都会走到解密那一步，缓存与不缓存能分开
  let clock = Date.now()
  const slept = []
  const expired = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(clock / 1000) - 60 })).toString("base64url")}.s`
  let dpapiCalls = 0
  const plugin = createPlugin({
    platform: "win32",
    env: WIN_ENV,
    dpapiImpl: async (blob) => {
      dpapiCalls += 1
      return blob
    },
    sleepImpl: async (ms) => {
      slept.push(ms)
      if (slept.length > 400) throw new Error("轮询没有封顶")
      clock += ms
    },
    nowMsImpl: () => clock,
    readFileImpl: fixtureFs(winFiles(key, { accessToken: expired, userInfo: { username: "late" } })),
  })
  const out = await desktopMethod(plugin).authorize({}, {})
  assert.equal((await out.callback(undefined, {})).type, "failed")
  assert.ok(slept.length > 1, "应该轮询了不止一次")
  assert.equal(dpapiCalls, 1) // 轮询再多次，主密钥也只解一次
})

test("dpapiUnprotect kills a stuck PowerShell instead of waiting forever", async () => {
  const { EventEmitter } = await import("node:events")
  const fakeSpawn = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.kill = () => child.emit("close", null)
    return child
  }
  const plugin = createPlugin({ platform: "win32" })
  // 万一超时保护被删掉，这里也不能挂死：guard 先报红
  const guard = new Promise((_, reject) => setTimeout(() => reject(new Error("dpapiUnprotect 挂住了：子进程没被杀掉")), 300))
  // platform 显式传 win32：这条测的是超时，不该跟着跑测试的机器变
  await assert.rejects(Promise.race([dpapiUnprotect(Buffer.from("blob"), fakeSpawn, { timeoutMs: 0, platform: "win32" }), guard]), /DPAPI 解密超时/)
  assert.equal(plugin.auth.provider, ID) // 顺手确认插件实例仍然可建
})

test("dpapiUnprotect refuses a machine that is not Windows, before spawning anything", async () => {
  let spawned = 0
  const spawnImpl = () => {
    spawned += 1
    throw new Error("不该起子进程")
  }
  await assert.rejects(dpapiUnprotect(Buffer.from("blob"), spawnImpl, { platform: "darwin" }), /仅支持 Windows/)
  assert.equal(spawned, 0)
})

test("config hook declares the chat-completions provider without clobbering user config", async () => {
  const plugin = createPlugin()
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider[ID].name, "Agnes Code")
  assert.equal(cfg.provider[ID].npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider[ID].api, CHAT_GATEWAY_BASE)
  assert.ok(cfg.provider[ID].models["agnes-3.0-flash"])

  // 旧默认名升级；用户自定义的名字保留。
  const legacy = { provider: { [ID]: { name: "Agnes" } } }
  await plugin.config(legacy)
  assert.equal(legacy.provider[ID].name, "Agnes Code")
  const legacyCn = { provider: { [SITES.cn.provider]: { name: "Agnes（中国站）" } } }
  await plugin.config(legacyCn)
  assert.equal(legacyCn.provider[SITES.cn.provider].name, "Agnes Code（中国站）")

  const existing = { provider: { [ID]: { name: "mine" } } }
  await plugin.config(existing)
  assert.deepEqual(existing.provider[ID], { name: "mine" })
})

test("loader hands the token to the openai-compatible provider; no auth yields empty", async () => {
  const plugin = createPlugin()
  assert.deepEqual(await plugin.auth.loader(async () => undefined), {})
  assert.deepEqual(await plugin.auth.loader(async () => ({ type: "api", key: "k" })), { baseURL: CHAT_GATEWAY_BASE, apiKey: "k" })
})

const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

test("models hook maps the live catalog and keeps the old list on network failure", async () => {
  const plugin = createPlugin({
    fetchImpl: async (url) => {
      assert.equal(String(url), MODELS_URL)
      return jsonRes({ data: [MODEL_ENTRY, { id: "kimi-k3", max_input_tokens: 1048576, max_output_tokens: 131072 }] })
    },
  })
  const rows = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: "k" } })
  assert.deepEqual(Object.keys(rows), ["agnes-3.0-flash", "kimi-k3"])
  assert.equal(rows["kimi-k3"].reasoning, false)

  const keep = createPlugin({ fetchImpl: async () => { throw new Error("down") } })
  const previousProvider = { models: { kept: true } }
  assert.deepEqual(
    await keep.provider.models(previousProvider, { auth: { type: "api", key: "k" } }),
    previousProvider.models,
  )

  const expired = createPlugin({ fetchImpl: async () => jsonRes({}, 401) })
  await assert.rejects(
    expired.provider.models({ models: {} }, { auth: { type: "api", key: "k" } }),
    (e) => e.signIn === "expired",
  )

  // 5xx 是「未知」，保留上次目录，不当作凭据失效。
  const down = createPlugin({ fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({}) }) })
  assert.deepEqual(
    await down.provider.models({ models: { kept: true } }, { auth: { type: "api", key: "k" } }),
    { kept: true },
  )

  const malformed = createPlugin({ fetchImpl: async () => jsonRes({ data: {} }) })
  await assert.rejects(malformed.provider.models({ models: {} }, { auth: { type: "api", key: "k" } }))
})

test("models hook asks the China gateway for China-site accounts", async () => {
  let seen
  const plugin = createPlugin({
    fetchImpl: async (url) => {
      seen = String(url)
      return jsonRes({ data: [MODEL_ENTRY] })
    },
  })
  const rows = await plugin.provider.models({ api: SITES.cn.gateway, models: {} }, { auth: { type: "api", key: "k" } })
  assert.equal(seen, `${SITES.cn.gateway}/models`)
  assert.ok(rows["agnes-3.0-flash"])
})

const BALANCE = { total_balance: 600, time_sensitive_balance: 600, permanent_balance: 0, level: 0, level_name: "" }

test("usage maps the balance into quota windows", async () => {
  const plugin = createPlugin({ fetchImpl: async (url) => {
    assert.match(String(url), /credits-balance/)
    return jsonRes({ code: "000000", message: "success", data: BALANCE })
  } })
  const out = await plugin.auth.usage(async () => ({ type: "api", key: "k" }))
  assert.equal(out.plan, "Free")
  assert.deepEqual(out.windows[0], { name: "积分", balance: 600, aside: false })
  assert.deepEqual(out.windows[1], { name: "限时积分", balance: 600, aside: true })

  const named = createPlugin({ fetchImpl: async () => jsonRes({ code: "000000", data: { ...BALANCE, level_name: "Plus", permanent_balance: 50, time_sensitive_balance: 0 } }) })
  const out2 = await named.auth.usage(async () => ({ type: "api", key: "k" }))
  assert.equal(out2.plan, "Plus")
  assert.deepEqual(out2.windows.map((w) => w.name), ["积分", "永久积分"])

  const expired = createPlugin({ fetchImpl: async () => jsonRes({}, 401) })
  const err = await expired.auth.usage(async () => ({ type: "api", key: "k" }))
  assert.equal(err.signIn, "expired")
})

// 上游标准：读失败/解析失败 = 未知，不是「登录失效」。只有明确的鉴权答复才让用户重登。
test("a 5xx or a cut-off body is an error, not a dead sign-in", async () => {
  const gatewayDown = createPlugin({ fetchImpl: async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("Unexpected token <") } }) })
  const out = await gatewayDown.auth.usage(async () => ({ type: "api", key: "k" }))
  assert.equal(out.signIn, undefined)
  assert.match(out.error, /HTTP 502/)
  assert.deepEqual(out.windows, [])

  const cutOff = createPlugin({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected end of JSON input") } }) })
  const out2 = await cutOff.auth.usage(async () => ({ type: "api", key: "k" }))
  assert.equal(out2.signIn, undefined)
  assert.ok(out2.error)

  const down = createPlugin({ fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }), sleepImpl: async () => {} })
  const checked = await down.auth.checkin(async () => ({ type: "api", key: "k" }))
  assert.equal(checked.outcome, "failed")
  assert.match(checked.message, /HTTP 500/)
})

test("usage asks the China points host for China-site accounts", async () => {
  let seen
  const plugin = createPlugin({ fetchImpl: async (url) => {
    seen = String(url)
    return jsonRes({ code: "000000", message: "success", data: BALANCE })
  } })
  await plugin.auth.usage(async () => ({ type: "api", key: "k", metadata: { site: "cn" } }))
  assert.equal(seen, `${SITES.cn.points}/api/v2/subscription/credits-balance`)
})

test("outbound requests pin redirect:error, a timeout signal and the bearer header", async () => {
  const seen = []
  const plugin = createPlugin({ fetchImpl: async (url, init) => {
    seen.push({ url: String(url), init })
    return String(url).includes("credits-balance")
      ? jsonRes({ code: "000000", message: "success", data: BALANCE })
      : jsonRes({ data: [MODEL_ENTRY] })
  } })
  await plugin.provider.models({ models: {} }, { auth: { type: "api", key: "k" } })
  await plugin.auth.usage(async () => ({ type: "api", key: "k" }))
  assert.equal(seen.length, 2)
  for (const { url, init } of seen) {
    assert.equal(init.redirect, "error", url)
    assert.ok(init.signal, `${url} 缺少超时 signal`)
    assert.equal(init.headers.authorization, "Bearer k", url)
    assert.match(String(init.headers.accept), /json/, url)
  }
})

const checkinFetch = (balanceSequence) => {
  let calls = 0
  return async (input) => {
    const url = String(input)
    if (url.includes("credits-balance")) {
      calls += 1
      return jsonRes({ code: "000000", data: { ...BALANCE, total_balance: balanceSequence[Math.min(calls - 1, balanceSequence.length - 1)] } })
    }
    if (url.includes("/v1/models")) return jsonRes({ data: [] })
    throw new Error(`unexpected ${url}`)
  }
}

test("check-in observes the balance delta around the session touch", async () => {
  const claimed = createPlugin({ fetchImpl: checkinFetch([600, 1200]), sleepImpl: async () => {} })
  const out = await claimed.auth.checkin(async () => ({ type: "api", key: "k" }))
  assert.deepEqual(out, { outcome: "claimed", credit: 600, message: "每日登录积分 +600" })

  const unobserved = createPlugin({ fetchImpl: checkinFetch([600, 600]), sleepImpl: async () => {} })
  const out2 = await unobserved.auth.checkin(async () => ({ type: "api", key: "k" }))
  // 余额没涨不谎称 done（宿主渲染成「今日已签到」）：inactive + 实情 message。
  assert.equal(out2.outcome, "inactive")
  assert.match(out2.message, /未观测到新发放/)
})

test("check-in propagates dead sessions as signIn expired", async () => {
  const dead = createPlugin({ fetchImpl: async () => jsonRes({}, 401), sleepImpl: async () => {} })
  await assert.rejects(
    dead.auth.checkin(async () => ({ type: "api", key: "k" })),
    (e) => e.signIn === "expired",
  )
})

// 按状态等：余额一涨就收工；等不到才用完轮询预算。数的是代码里的轮询/等待次数，
// 不是墙钟（负载下的时间断言会假红，见上游 #1948）。
test("check-in stops polling once the grant lands and gives up after the budget", async () => {
  const make = (sequence) => {
    let balanceCalls = 0
    let sleeps = 0
    const plugin = createPlugin({
      fetchImpl: async (input) => {
        const url = String(input)
        if (url.includes("credits-balance")) {
          balanceCalls += 1
          const value = sequence[Math.min(balanceCalls - 1, sequence.length - 1)]
          return jsonRes({ code: "000000", data: { ...BALANCE, total_balance: value } })
        }
        if (url.includes("/v1/models")) return jsonRes({ data: [] })
        throw new Error(`unexpected ${url}`)
      },
      sleepImpl: async () => { sleeps += 1 },
    })
    return { plugin, counts: () => ({ balanceCalls, sleeps }) }
  }

  // before=600、touch=600、poll1=600、poll2=1200 → 2 次轮询后收工。
  const early = make([600, 600, 600, 1200])
  const out = await early.plugin.auth.checkin(async () => ({ type: "api", key: "k" }))
  assert.deepEqual(out, { outcome: "claimed", credit: 600, message: "每日登录积分 +600" })
  assert.deepEqual(early.counts(), { balanceCalls: 4, sleeps: 2 })

  // 一直不涨 → 用完 GRANT_POLLS 次轮询才报 inactive。
  const budget = make([600])
  const out2 = await budget.plugin.auth.checkin(async () => ({ type: "api", key: "k" }))
  assert.equal(out2.outcome, "inactive")
  assert.deepEqual(budget.counts(), { balanceCalls: 2 + GRANT_POLLS, sleeps: GRANT_POLLS })
})

test("module export is a plugin factory", async () => {
  const plugin = await AgnesPlugin()
  assert.equal(typeof plugin.config, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(plugin.auth.methods.length, 4)
})

// ---------------------------------------------------------------- 浏览器登录

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const jwt = (claims) => `${b64({ alg: "HS256", typ: "JWT" })}.${b64(claims)}.sig`

function fakeBrowserModule({ token, username, uid, reject, profilePath = "/tmp/profile-1", borrowed } = {}) {
  const calls = { startUrl: undefined, deadlineMs: undefined, aborted: 0, close: 0, release: 0, borrowDeadlineMs: undefined }
  const cleaned = []
  const close = async () => { calls.close++ }
  const release = async () => { calls.release++ }
  return {
    calls,
    cleaned,
    browserExecutable: async () => "/fake/edge",
    borrowBrowserSession: async ({ deadlineMs }) => {
      calls.borrowDeadlineMs = deadlineMs
      if (borrowed instanceof Error) throw borrowed
      return borrowed
    },
    startBrowserHarvest: ({ deadlineMs, startUrl }) => {
      calls.startUrl = startUrl
      calls.deadlineMs = deadlineMs
      return {
        abort: async () => { calls.aborted++ },
        promise: reject
          ? Promise.reject(reject)
          : Promise.resolve({ session: { token, username, uid }, profilePath, release, close }),
      }
    },
    removeProfile: async (path) => { cleaned.push(path) },
  }
}

test("borrow method is listed first; the window login hands the host no url to open", async () => {
  const browserModule = fakeBrowserModule({ token: jwt({ exp: 0 }) })
  const plugin = createPlugin({ browserModule })
  const method = browserMethod(plugin)
  assert.ok(method, "缺少浏览器登录方式")
  assert.equal(plugin.auth.methods[0], borrowMethod(plugin))
  assert.equal(method.type, "oauth")
  assert.equal(method.prompts, undefined)
  const out = await method.authorize({}, {})
  assert.equal(out.url, "")
  assert.equal(out.opened, true)
  assert.equal(out.method, "auto")
  assert.match(out.instructions, /专用浏览器窗口/)
  assert.equal(browserModule.calls.startUrl, AGNES_WEB_URL)
  assert.equal(browserModule.calls.deadlineMs, WEB_SIGNIN_WAIT_MS)
  await out.callback()
})

test("borrowing the daily browser session signs in without any window when the account is live", async () => {
  const token = jwt({ username: "alice", uid: "u1", exp: Math.floor(Date.now() / 1000) + 3600 })
  const borrowed = { session: { token, username: "alice", uid: "u1" }, browserName: "Edge" }
  const browserModule = fakeBrowserModule({ borrowed })
  const fetchImpl = async (url) => new Response(JSON.stringify({ data: [] }), { status: 200 })
  const plugin = createPlugin({ browserModule, fetchImpl })
  const method = borrowMethod(plugin)
  assert.equal(method.type, "oauth")
  const out = await method.authorize({}, {})
  // 宿主契约：authorize 只返回 { url, opened?, instructions, method, callback }，
  // 结果必须由 callback 交回（同步返回 success 会被宿主拒收）。
  assert.equal(out.type, undefined)
  assert.equal(out.method, "auto")
  assert.equal(typeof out.callback, "function")
  assert.match(out.instructions, /已从日常浏览器读到 Agnes 账号（alice）/)
  const result = await out.callback()
  assert.equal(result.type, "success")
  assert.equal(result.key, token)
  assert.equal(result.accountId, "alice")
  assert.equal(result.metadata.source, "borrowed")
  assert.equal(browserModule.calls.borrowDeadlineMs, BORROW_READ_WAIT_MS)
  assert.equal(browserModule.calls.startUrl, undefined, "借到会话就不该再开窗口")
})

test("borrowing falls back to a window login when the daily browser has no Agnes session", async () => {
  const browserModule = fakeBrowserModule({ token: jwt({ exp: 0 }), borrowed: undefined })
  const plugin = createPlugin({ browserModule })
  const out = await borrowMethod(plugin).authorize({}, {})
  assert.equal(out.opened, true)
  assert.match(out.instructions, /没有找到已登录的 Agnes 网页账号/)
  assert.equal(browserModule.calls.startUrl, AGNES_WEB_URL)
  await out.callback()
})

test("borrowing falls back to a window login when the copy or browser launch fails", async () => {
  const browserModule = fakeBrowserModule({ token: jwt({ exp: 0 }), borrowed: new Error("copy failed: EBUSY") })
  const plugin = createPlugin({ browserModule })
  const out = await borrowMethod(plugin).authorize({}, {})
  assert.equal(out.opened, true)
  assert.equal(browserModule.calls.startUrl, AGNES_WEB_URL)
  await out.callback()
})

test("browser login harvests the web session, validates it and cleans the profile", async () => {
  const token = jwt({ username: "alice", uid: "u1", exp: Math.floor(Date.now() / 1000) + 3600 })
  const browserModule = fakeBrowserModule({ token, username: "alice", uid: "u1" })
  const seen = []
  const plugin = createPlugin({
    browserModule,
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init?.headers?.authorization })
      return jsonRes({ data: [] })
    },
  })
  const out = await browserMethod(plugin).authorize({}, {})
  const result = await out.callback()
  assert.equal(result.type, "success")
  assert.equal(result.key, token)
  assert.equal(result.accountId, "alice")
  assert.equal(result.metadata.source, "browser")
  assert.equal(result.metadata.method, "browser")
  assert.deepEqual(seen.map((s) => s.auth), [`Bearer ${token}`])
  assert.deepEqual(browserModule.cleaned, ["/tmp/profile-1"])
  assert.equal(browserModule.calls.close, 1)
  assert.equal(browserModule.calls.release, 1)
})

test("browser login fails when the web credential is refused and still removes the profile", async () => {
  const token = jwt({ uid: "u1", exp: Math.floor(Date.now() / 1000) + 3600 })
  const browserModule = fakeBrowserModule({ token })
  const plugin = createPlugin({ browserModule, fetchImpl: async () => jsonRes({}, 401) })
  const out = await browserMethod(plugin).authorize({}, {})
  const result = await out.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /拒绝了这份网页凭据（HTTP 401）/)
  assert.deepEqual(browserModule.cleaned, ["/tmp/profile-1"])
})

test("browser login reports an expired token without calling the gateway", async () => {
  const token = jwt({ username: "alice", exp: Math.floor(Date.now() / 1000) - 10 })
  const browserModule = fakeBrowserModule({ token, username: "alice" })
  let fetched = 0
  const plugin = createPlugin({ browserModule, fetchImpl: async () => { fetched++; return jsonRes({ data: [] }) } })
  const out = await browserMethod(plugin).authorize({}, {})
  const result = await out.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /登录已过期/)
  assert.equal(fetched, 0)
})

test("browser login surfaces a timeout as a failure", async () => {
  const browserModule = fakeBrowserModule({ reject: new Error("登录超时（5 分钟内没有检测到 Agnes Code 登录）") })
  const plugin = createPlugin({ browserModule })
  const out = await browserMethod(plugin).authorize({}, {})
  const result = await out.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /登录超时/)
})

test("browser login aborts the harvest when the host cancels", async () => {
  const controller = new AbortController()
  const browserModule = fakeBrowserModule({ reject: new Error("登录已取消") })
  const plugin = createPlugin({ browserModule })
  const out = await browserMethod(plugin).authorize({}, { signal: controller.signal })
  controller.abort()
  assert.equal(browserModule.calls.aborted, 1)
  const result = await out.callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /登录已取消/)
})

test("browser login fails fast when no browser is installed", async () => {
  const browserModule = {
    browserExecutable: async () => { throw new Error("找不到 Edge/Chrome；请安装其中一个，或用 AGNES_CODE_BROWSER 指到可执行文件") },
    startBrowserHarvest: () => { throw new Error("不该开浏览器") },
    removeProfile: async () => {},
  }
  const plugin = createPlugin({ browserModule })
  await assert.rejects(() => browserMethod(plugin).authorize({}, {}), /找不到 Edge\/Chrome/)
})

test("signing the same account in twice yields the same accountId", async () => {
  const token = jwt({ username: "alice", exp: Math.floor(Date.now() / 1000) + 3600 })
  const plugin = createPlugin({
    browserModule: fakeBrowserModule({ token, username: "alice" }),
    fetchImpl: async () => jsonRes({ data: [] }),
  })
  const first = await (await browserMethod(plugin).authorize({}, {})).callback()
  const second = await (await browserMethod(plugin).authorize({}, {})).callback()
  assert.equal(first.accountId, "alice")
  assert.equal(second.accountId, first.accountId)
})

test("harvestAgnesCodeSession only trusts the app origin", async () => {
  const { harvestAgnesCodeSession } = await import("./browser.mjs")
  const page = (href, store) => ({
    send: async (_method, { expression }) => {
      if (String(expression).includes("location.href")) return { result: { value: href } }
      const key = String(expression).match(/localStorage\.getItem\("([^"]+)"\)/)?.[1]
      return { result: { value: key ? store[key] : undefined } }
    },
  })
  assert.equal(await harvestAgnesCodeSession(page("https://evil.example/login", { token: "t" })), undefined)
  const found = await harvestAgnesCodeSession(page("https://app.agnes-ai.com/login", {
    token: "jwt.web",
    userinfo: JSON.stringify({ username: "alice", uid: 42 }),
  }))
  assert.deepEqual(found.session, { token: "jwt.web", username: "alice", uid: "42" })
})

test("published files include every module index.mjs imports", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
  // magpie 按 files 白名单装包：漏了 browser.mjs，运行时 import 会直接失败。
  assert.deepEqual(pkg.files.filter((f) => f.endsWith(".mjs")).sort(), ["browser.mjs", "index.mjs"])
})

test("harvest ignores the Google credential blob (it is not an Agnes session)", async () => {
  const { harvestAgnesCodeSession } = await import("./browser.mjs")
  const page = (store) => ({
    send: async (_method, { expression }) => {
      if (String(expression).includes("location.href")) return { result: { value: "https://app.agnes-ai.com/" } }
      const key = String(expression).match(/localStorage\.getItem\("([^"]+)"\)/)?.[1]
      return { result: { value: key ? store[key] : undefined } }
    },
    connection: { send: async () => ({ cookies: [] }) },
  })
  const found = await harvestAgnesCodeSession(page({
    credential: JSON.stringify({ access_token: "google-token" }),
    userinfo: JSON.stringify({ username: "bob" }),
  }))
  assert.equal(found, undefined)
})

test("harvest falls back to the token cookie when nothing is in localStorage", async () => {
  const { harvestAgnesCodeSession } = await import("./browser.mjs")
  const page = {
    send: async (method, params) => {
      if (method === "Storage.getCookies") {
        return { cookies: [{ name: "token", value: "jwt.cookie", domain: ".agnes-ai.com" }] }
      }
      if (String(params?.expression ?? "").includes("location.href")) return { result: { value: "https://app.agnes-ai.com/chat" } }
      return { result: { value: undefined } }
    },
    connection: { send: async (method) => (method === "Storage.getCookies"
      ? { cookies: [{ name: "token", value: "jwt.cookie", domain: ".agnes-ai.com" }] }
      : {}) },
  }
  const found = await harvestAgnesCodeSession(page)
  assert.equal(found.session.token, "jwt.cookie")
})

test("harvest prefers the bearer token captured from Agnes API requests", async () => {
  const { watchBearerTokens, harvestAgnesCodeSession } = await import("./browser.mjs")
  let listener
  const page = {
    send: async () => ({}),
    on: (method, fn) => { listener = fn; return () => {} },
    connection: { send: async () => ({ cookies: [] }) },
  }
  const watcher = watchBearerTokens(page)
  listener({ request: { url: "https://api-agnes-code.agnes-ai.com/v2/models", headers: { authorization: "Bearer net-token" } } })
  listener({ request: { url: "https://evil.example/x", headers: { authorization: "Bearer evil" } } })
  assert.equal(watcher.token, "net-token")

  page.send = async (_method, params) => {
    if (String(params?.expression ?? "").includes("location.href")) return { result: { value: "https://app.agnes-ai.com/login" } }
    return { result: { value: undefined } }
  }
  const found = await harvestAgnesCodeSession(page, watcher)
  assert.equal(found.session.token, "net-token")
})
