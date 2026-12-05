// Agnes Code 网页登录的浏览器收割（CDP 管道客户端，移植自 astudio/browser.mjs，
// 后者整体移植自 mclaw/browser.mjs 与 gcp-ai 插件，MIT）。
//
// Edge/Chrome 以 --remote-debugging-port（随机端口，仅绑 127.0.0.1）启动，CDP
// 走本机回环的 WebSocket。不能用 --remote-debugging-pipe：那个通道会让页面里的
// navigator.webdriver 变成 true，Google 账号登录会被判「浏览器或应用可能不安全」
// 而拒登。每次登录用全新 profile（随机子目录），绝不复用旧登录态——换账号登录、
// 会话被吊销后重登都不会捡到上一次的 Cookie；登录收尾后目录即删（会话已进
// magpie 的账号凭据，浏览器目录只是第二份凭据副本）。
//
// Agnes Code 网页版（app.agnes-ai.com，Next.js）登录成功后把会话写进
// localStorage：token（Bearer 用的 JWT）、userinfo（JSON，含显示名/uid）。
import { spawn } from "node:child_process"
import { access, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, dirname, resolve } from "node:path"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const configRoot = () => process.env.XDG_CONFIG_HOME
  || (process.platform === "win32" && process.env.APPDATA ? process.env.APPDATA : join(homedir(), ".config"))
const cacheRoot = () => process.env.XDG_CACHE_HOME
  || (process.platform === "win32" && process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA : join(homedir(), ".cache"))

// 登录态 profile 的根（AGNES_CODE_BROWSER_PROFILE 可覆盖）。
export const profilesRoot = () => process.env.AGNES_CODE_BROWSER_PROFILE
  ? resolve(process.env.AGNES_CODE_BROWSER_PROFILE.startsWith("~") ? join(homedir(), process.env.AGNES_CODE_BROWSER_PROFILE.slice(2)) : process.env.AGNES_CODE_BROWSER_PROFILE)
  : join(cacheRoot(), "magpie", "agnes-code", "browser-profiles")

// 一次新登录的专属 profile：随机子目录，绝不带旧票。
export const freshSigninProfile = () => join(profilesRoot(), `signin-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`)

// 删掉一个登录用过的 profile：成功、失败、取消、超时都不留——会话已进账号凭据，
// 浏览器目录只是第二份凭据副本。
export async function removeProfile(profilePath) {
  if (profilePath) await rm(profilePath, { recursive: true, force: true }).catch(() => {})
}

// ---------------------------------------------------------------- profile 锁
// 同一 profile 的多个操作串行化：mkdir 原子抢锁，抢不到就排队。锁从抢到那一刻
// 一直持到 release() 被调（浏览器关掉之后）。
const LOCK_TIMEOUT = 180_000

async function claimProfileLock(profilePath) {
  const lockDir = join(cacheRoot(), "magpie", "agnes-code", "profiles",
    createHash("sha256").update(profilePath).digest("hex").slice(0, 16))
  await mkdir(dirname(lockDir), { recursive: true }).catch(() => {})
  const deadline = Date.now() + LOCK_TIMEOUT
  for (;;) {
    try {
      await mkdir(lockDir)
      await writeFile(join(lockDir, "pid"), String(process.pid)).catch(() => {})
      break
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      // 持锁进程已经死了（上次没来得及清理）就偷走这把锁。
      const holder = await readFile(join(lockDir, "pid"), "utf8").then((t) => Number(t.trim())).catch(() => NaN)
      if (Number.isFinite(holder) && holder !== process.pid) {
        let alive = true
        try { process.kill(holder, 0) } catch (e) { alive = e.code === "EPERM" }
        if (!alive) {
          await rm(lockDir, { recursive: true, force: true }).catch(() => {})
          continue
        }
      }
      if (Date.now() >= deadline) throw new Error("Agnes Code 浏览器 profile 被其他操作占用，请稍后重试")
      await sleep(500)
    }
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    await rm(lockDir, { recursive: true, force: true }).catch(() => {})
  }
}

// ---------------------------------------------------------------- CDP 端口客户端

const timeoutError = (message) => Object.assign(new Error(message), { name: "TimeoutError" })
// 超时提示按量级选单位：不足 1 分钟说「45 秒」，别渲染成「0 分钟」。
const durationLabel = (ms) => (ms >= 60_000
  ? `${Math.round(ms / 60_000)} 分钟`
  : `${Math.max(1, Math.round(ms / 1000))} 秒`)

// 不用 --remote-debugging-pipe：pipe 会让 navigator.webdriver === true，Google
// OAuth 据此判定「此浏览器或应用可能不安全」直接拒登（2026-12-02 A/B 实测：同一套
// 启动参数换成 --remote-debugging-port 后 webdriver === false）。端口只绑 127.0.0.1、
// 每次随机，浏览器一关端口随之消失。
const freePort = () => new Promise((resolve, reject) => {
  const server = createServer()
  server.once("error", reject)
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address()
    server.close(() => resolve(port))
  })
})

class CdpSocket {
  constructor(url) {
    this.nextId = 1
    this.pending = new Map()
    this.events = new Map()
    this.closed = false
    this.closedReason = "浏览器已关闭"
    this.socket = new WebSocket(url)
    this.socket.addEventListener("message", (event) => this.read(event.data))
    this.socket.addEventListener("close", () => this.shut("浏览器关闭了调试连接"))
    this.socket.addEventListener("error", () => this.shut("浏览器关闭了调试连接"))
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener("open", () => resolve(), { once: true })
      this.socket.addEventListener("error", () => reject(new Error("调试端口连接失败")), { once: true })
    })
    this.ready.catch(() => {})
  }

  read(data) {
    const raw = typeof data === "string" ? data : Buffer.from(data).toString("utf8")
    let message
    try { message = JSON.parse(raw) } catch { return }
    if (message.id === undefined) {
      for (const listener of this.events.get(`${message.sessionId ?? ""}:${message.method}`) ?? []) listener(message.params ?? {})
      return
    }
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    if (message.error) pending.reject(new Error(message.error.message ?? "浏览器拒绝了该命令"))
    else pending.resolve(message.result ?? {})
  }

  shut(reason) {
    if (this.closed) return
    this.closed = true
    this.closedReason = reason
    this.socket.close()
    for (const { reject } of this.pending.values()) reject(new Error(reason))
    this.pending.clear()
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error(this.closedReason))
    const id = this.nextId++
    const message = { id, method, params, ...(sessionId ? { sessionId } : {}) }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ready.then(() => {
        if (this.closed) return reject(new Error(this.closedReason))
        try { this.socket.send(JSON.stringify(message)) } catch (error) { this.pending.delete(id); reject(error) }
      }, reject)
    })
  }
}

class Page {
  constructor(connection, sessionId, targetId) {
    this.connection = connection
    this.sessionId = sessionId
    this.targetId = targetId
    this.closed = false
  }

  send(method, params) {
    return this.connection.send(method, params, this.sessionId)
  }

  isClosed() {
    return this.closed || this.connection.closed
  }

  // 订阅该页面会话的 CDP 事件；返回退订函数。
  on(method, listener) {
    const key = `${this.sessionId}:${method}`
    const list = this.connection.events.get(key) ?? []
    list.push(listener)
    this.connection.events.set(key, list)
    return () => {
      const current = this.connection.events.get(key) ?? []
      this.connection.events.set(key, current.filter((item) => item !== listener))
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    if (this.connection.closed) return
    await this.connection.send("Target.closeTarget", { targetId: this.targetId }).catch(() => {})
  }
}

export class Browser {
  constructor(child, connection) {
    this.child = child
    this.connection = connection
    this.pages = new Set()
  }

  async firstPage(timeout = 15000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const { targetInfos = [] } = await this.connection.send("Target.getTargets").catch(() => ({}))
      const found = targetInfos.find((target) => target.type === "page")
      if (found) {
        const { sessionId } = await this.connection.send("Target.attachToTarget", { targetId: found.targetId, flatten: true })
        const page = new Page(this.connection, sessionId, found.targetId)
        this.pages.add(page)
        page.send("Page.enable").catch(() => {})
        return page
      }
      if (this.connection.closed) throw new Error(this.connection.closedReason)
      await sleep(100)
    }
    throw new Error("浏览器没有打开页面")
  }

  // 新开一个页面：借来的 profile 会让 Edge 先开自己的新标签页（ntp.msn.cn），
  // 在那种页面上 Page.navigate 会被它的脚本中止（net::ERR_ABORTED），必须另开。
  async newPage(url = "about:blank") {
    const { targetId } = await this.connection.send("Target.createTarget", { url })
    const { sessionId } = await this.connection.send("Target.attachToTarget", { targetId, flatten: true })
    const page = new Page(this.connection, sessionId, targetId)
    this.pages.add(page)
    page.send("Page.enable").catch(() => {})
    return page
  }

  // 关进程 = 收掉 profile 会话：Cookie 留在磁盘上，也不会留下无主浏览器。
  async close() {
    for (const page of this.pages) page.closed = true
    const exited = new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) resolve()
      else this.child.once("exit", resolve)
    })
    await this.connection.send("Browser.close").catch(() => {})
    this.connection.shut("浏览器已关闭")
    const gone = await Promise.race([
      exited.then(() => true),
      sleep(5000).then(() => false),
    ])
    if (!gone) {
      this.child.kill("SIGTERM")
      const stopped = await Promise.race([exited.then(() => true), sleep(3000).then(() => false)])
      if (!stopped) {
        this.child.kill("SIGKILL")
        await Promise.race([exited, sleep(2000)])
      }
    }
  }
}

async function endpointFor(port, child, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`浏览器已退出（${child.exitCode ?? child.signalCode}）`)
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })
      if (res.ok) {
        const info = await res.json()
        if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl
      }
    } catch {}
    await sleep(100)
  }
  throw timeoutError("浏览器调试端口没有就绪")
}

async function launch(executable, args, { timeout = 30000 } = {}) {
  const port = await freePort()
  const child = spawn(executable, [
    ...args,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
  ], { stdio: "ignore", detached: false })
  const failed = new Promise((_, reject) => {
    child.once("error", (error) => {
      reject(error.code === "ENOENT"
        ? new Error("找不到浏览器；请安装 Edge/Chrome，或用 AGNES_CODE_BROWSER 指到可执行文件")
        : new Error(`浏览器无法启动：${error.message}`))
    })
  })
  failed.catch(() => {})
  try {
    const endpoint = await Promise.race([endpointFor(port, child, timeout), failed])
    const connection = new CdpSocket(endpoint)
    await Promise.race([connection.ready, failed])
    child.once("exit", (code) => connection.shut(`浏览器已退出（${code ?? "signal"}）`))
    const browser = new Browser(child, connection)
    return await Promise.race([browser.firstPage(timeout).then((page) => ({ browser, page })), failed])
  } catch (error) {
    child.kill("SIGKILL")
    throw error
  }
}

// ---------------------------------------------------------------- 浏览器定位

// Edge 优先：用户的日常登录态多在 Edge；找不到再回落 Chrome/Chromium。
export async function browserExecutable() {
  const override = process.env.AGNES_CODE_BROWSER
  if (override) return resolve(override.startsWith("~") ? join(homedir(), override.slice(2)) : override)
  const candidates = process.platform === "win32"
    ? [
      process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
      process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Microsoft", "Edge", "Application", "msedge.exe"),
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
      process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
      process.env["PROGRAMFILES(X86)"] && join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Chromium", "Application", "chrome.exe"),
    ].filter(Boolean)
    : process.platform === "darwin"
      ? [
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      ]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"]
  for (const path of candidates) {
    try { await access(path); return path } catch {}
  }
  throw new Error("找不到 Edge/Chrome；请安装其中一个，或用 AGNES_CODE_BROWSER 指到可执行文件")
}

// ---------------------------------------------------------------- 打开/收割

/** 用专属 profile 开浏览器（登录用 headless: false，用户手动操作窗口）。
 *  返回 { browser, page, profilePath, release }：release() 在 close() 之后调用才放锁。 */
export async function openBrowser({ headless = false, startUrl = "about:blank", profilePath = freshSigninProfile() } = {}) {
  const release = await claimProfileLock(profilePath)
  try {
    await mkdir(profilePath, { recursive: true, mode: 0o700 })
    const args = [
      `--user-data-dir=${profilePath}`,
      "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-sync", "--disable-default-apps",
      "--disable-component-update", "--disable-client-side-phishing-detection",
      "--disable-domain-reliability",
      "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider",
      "--metrics-recording-only", "--no-service-autorun",
      // Cookie 存储用 mock keychain，不碰 macOS 钥匙串 / Linux keyring。
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : process.platform === "linux" ? ["--password-store=basic"] : []),
      "--window-size=1280,900",
      ...(headless ? ["--headless=new", "--disable-gpu"] : []),
      "--crash-dumps-dir=" + tmpdir(),
      startUrl,
    ]
    const started = await launch(await browserExecutable(), args)
    return { ...started, profilePath, release }
  } catch (error) {
    await release()
    await removeProfile(profilePath)
    throw error
  }
}

// 在当前页面求值；页面还在加载时 localStorage 可能抛 SecurityError，交给轮询重试。
async function evaluate(page, expression) {
  const reply = await page.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (reply.exceptionDetails) {
    const details = reply.exceptionDetails
    const text = details?.exception?.description || details?.exception?.value || details?.text || "页面求值失败"
    throw Object.assign(new Error(String(text)), { fatal: true })
  }
  return reply.result?.value
}

const AGNES_WEB_ORIGIN = /^https:\/\/app\.agnes-ai\.com\//i
// 登录页（不带 client=agnes-code：那个参数会把登录后的标签页甩给 agnes:// 桌面端协议）。
export const AGNES_WEB_URL = "https://app.agnes-ai.com/login"

const isText = (value) => typeof value === "string" && value.length > 0
const parseJson = (raw) => {
  if (!isText(raw)) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}
const isAgnesCookie = (domain) => {
  const d = String(domain ?? "").replace(/^\./, "").toLowerCase()
  return d === "app.agnes-ai.com" || d === "agnes-ai.com" || d.endsWith(".agnes-ai.com")
}

const AGNES_API = /^https:\/\/api(-agnes-code)?\.agnes-ai\.com\//i

/** 从页面发出的 API 请求里截 Bearer token。登录成功后页面一定会带 token 调
 *  Agnes API，这比盯某个 localStorage 键名稳——键名是登录页的实现细节，改版即失效。 */
export function watchBearerTokens(page) {
  const state = { token: "" }
  page.send("Network.enable").catch(() => {})
  page.on("Network.requestWillBeSent", ({ request } = {}) => {
    if (!AGNES_API.test(String(request?.url ?? ""))) return
    const headers = request?.headers ?? {}
    const raw = headers.Authorization ?? headers.authorization ?? headers.AUTHORIZATION
    const match = typeof raw === "string" ? raw.match(/^Bearer\s+(\S+)\s*$/i) : null
    if (match) state.token = match[1]
  })
  return state
}

// 网页登录成功后由持久化包装器写入 Agnes 会话：localStorage 的 token 键与 cookie
// token 各一份（换发 Google/Apple 凭据之后才写）。注意 localStorage 的 credential
// 键存的是**登录方的**凭据（Google 的 access_token），不是 Agnes 会话，不能当凭据用。
async function readStoredToken(page) {
  const direct = String(await evaluate(page, 'localStorage.getItem("token")').catch(() => "") ?? "").trim()
  if (direct) return direct
  const { cookies = [] } = await page.connection.send("Storage.getCookies").catch(() => ({}))
  const cookie = cookies.find((c) => c?.name === "token" && isAgnesCookie(c?.domain) && isText(c?.value))
  return cookie ? String(cookie.value).trim() : ""
}

/** 读 Agnes Code 网页会话（token + userinfo）。
 *  返回 { session: { token, username?, uid? } } 或 undefined（还没登录）。
 *  优先用网络请求里截到的 Bearer（不依赖存储键名）；没有再看 app.agnes-ai.com
 *  这个源上的 localStorage / cookie。别的源上的同名 key 不算。 */
export async function harvestAgnesCodeSession(page, watcher) {
  const href = String(await evaluate(page, "location.href").catch(() => "") ?? "")
  const onApp = AGNES_WEB_ORIGIN.test(href)
  const token = watcher?.token || (onApp ? await readStoredToken(page) : "")
  if (!token) return undefined
  const info = onApp
    ? parseJson(await evaluate(page, 'localStorage.getItem("userinfo")').catch(() => undefined))
    : {}
  const username = typeof info?.username === "string" && info.username.trim() ? info.username.trim() : undefined
  const uid = info?.uid ?? info?.userId ?? info?.id
  return {
    session: {
      token,
      ...(username ? { username } : {}),
      ...(uid !== undefined && uid !== null ? { uid: String(uid) } : {}),
    },
  }
}

// 登录超时时的现场：当前地址与存储键名（不含值），下一轮排查不用再猜。
export async function describePage(page) {
  const href = String(await evaluate(page, "location.href").catch(() => "") ?? "")
  const keys = String(await evaluate(page, "Object.keys(localStorage).join(',')").catch(() => "") ?? "")
  return `${href || "(地址读不到)"}｜localStorage: ${keys || "(空)"}`
}

// 轮询直到收割到会话：abort 抛「登录已取消」，窗口被关报中断，到点报超时。
// page 用 { value } 持有，窗口换页时在里面更新。
async function waitForSession({ browser, page, isAborted, deadlineMs }) {
  const deadline = Date.now() + deadlineMs
  let lastHint = ""
  let watcher = { token: "" }
  let watchedPage
  for (;;) {
    if (isAborted()) throw new Error("登录已取消")
    if (browser.connection.closed) throw new Error("浏览器被关闭，登录中断")
    if (!page.value || page.value.isClosed()) {
      page.value = await browser.firstPage().catch(() => undefined)
    }
    // 换页面时重挂网络监听，已截到的 token 带过去。
    if (page.value && page.value !== watchedPage) {
      const next = watchBearerTokens(page.value)
      next.token = watcher.token
      watcher = next
      watchedPage = page.value
    }
    // 地址或存储键变化时打一行日志（宿主记成 plugin: 行），失败时不用另开诊断窗口。
    const hint = page.value ? await describePage(page.value) : "(浏览器没有页面)"
    if (hint !== lastHint) {
      lastHint = hint
      console.error(`[agnes-code] 等待网页登录：${hint}`)
    }
    const found = page.value ? await harvestAgnesCodeSession(page.value, watcher).catch(() => undefined) : undefined
    if (found) return found
    if (Date.now() >= deadline) {
      throw timeoutError(`登录超时（${durationLabel(deadlineMs)}内没有检测到 Agnes Code 登录）；最后页面：${hint}`)
    }
    await sleep(1500)
  }
}

// 日常浏览器里的已登录会话：用从**日常 profile 拷贝**的 extra 目录把它的 Cookie /
// localStorage 借过来（Edge/Chrome 运行中允许复制这样的子目录，主 profile 里正被
// 逐个锁住的 Cookies 库就绕开了）。拷之前先排除 Cache / Code Cache / GPUCache 这类
// 纯缓存，几十 MB 就够。凭据只进临时 profile，收尾随 profile 一起删。
const BORROW_SKIP = /^(Cache|Code Cache|GPUCache|GPUCache\..*|ShaderCache|DawnCache|GrShaderCache|GraphiteDawnCache|Service Worker|CacheStorage|Crashpad|BrowserMetrics.*|component_crx_cache|extensions_crx_cache|Sessions|Current Session|Current Tabs|Last Session|Last Tabs)$/i
const BORROW_CAP_BYTES = 512 * 1024 * 1024
// 凭据就在这几项里，先拷它们，再按上限拷其余：readdir 顺序不定，不能靠运气让
// Network 落进上限内。
const BORROW_PRIORITY = ["Network", "Local Storage", "Session Storage", "Preferences", "Secure Preferences"]

// 逐文件自己拷（不用 fs.cp）：cp 的 recursive/filter 在 Bun 里行为不一致，
// 且整目录一抛等于全丢；这里锁住的单个文件跳过，其余照拷。
async function copyTree(from, to, onSkip) {
  const info = await stat(from).catch(() => undefined)
  if (!info) return
  if (!info.isDirectory()) {
    await copyFile(from, to).catch(() => onSkip())
    return
  }
  await mkdir(to, { recursive: true }).catch(() => {})
  const entries = await readdir(from, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (BORROW_SKIP.test(entry.name)) continue
    await copyTree(join(from, entry.name), join(to, entry.name), onSkip)
  }
}

export async function snapshotBrowserProfile(userDataDir, dest, { exclude = [], maxBytes = BORROW_CAP_BYTES } = {}) {
  await mkdir(join(dest, "Default"), { recursive: true })
  let skipped = 0
  const onSkip = () => { skipped++ }
  await copyFile(join(userDataDir, "Local State"), join(dest, "Local State")).catch(onSkip)
  const sub = join(userDataDir, "Default")
  const names = (await readdir(sub, { withFileTypes: true }).catch(() => []))
    .filter((entry) => !BORROW_SKIP.test(entry.name) && !exclude.includes(entry.name))
    .map((entry) => entry.name)
    .filter((name) => BORROW_PRIORITY.includes(name))
  let bytes = 0
  for (const name of names) {
    const to = join(dest, "Default", name)
    await copyTree(join(sub, name), to, onSkip)
    bytes += await dirSize(to)
    if (bytes > maxBytes) break
  }
  return { dest, bytes, skipped }
}

async function dirSize(path) {
  const info = await stat(path).catch(() => undefined)
  if (!info) return 0
  if (!info.isDirectory()) return info.size
  const entries = await readdir(path, { withFileTypes: true }).catch(() => [])
  let total = 0
  for (const entry of entries) total += await dirSize(join(path, entry.name))
  return total
}

// 日常浏览器用户数据目录：Windows 上找最近改过的 Edge → Chrome profile。
export async function installedBrowserProfiles({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const candidates = platform === "win32"
    ? [
        ["Edge", join(env.LOCALAPPDATA ?? "", "Microsoft", "Edge", "User Data")],
        ["Chrome", join(env.LOCALAPPDATA ?? "", "Google", "Chrome", "User Data")],
      ]
    : platform === "darwin"
      ? [
          ["Edge", join(home, "Library", "Application Support", "Microsoft Edge")],
          ["Chrome", join(home, "Library", "Application Support", "Google", "Chrome")],
        ]
      : [
          ["Edge", join(env.XDG_CONFIG_HOME || join(home, ".config"), "microsoft-edge")],
          ["Chrome", join(env.XDG_CONFIG_HOME || join(home, ".config"), "google-chrome")],
        ]
  const found = []
  for (const [name, dir] of candidates) {
    const info = await stat(join(dir, "Local State")).catch(() => undefined)
    if (!info?.isFile()) continue
    const modified = await stat(join(dir, "Default", "Network", "Cookies")).then((s) => s.mtimeMs).catch(() => info.mtimeMs)
    found.push({ name, dir, modified })
  }
  return found.sort((a, b) => b.modified - a.modified)
}

/** 借日常浏览器的登录态：有可用的 app.agnes-ai.com 网页会话就返回 { session }，
 *  没有（或读不出来）返回 undefined，由调用方退回去开窗口登录。
 *  按最近使用顺序逐个试（Edge 与 Chrome 都可能装着），任一借到即返回；
 *  只读：日常 profile 一个字节都不写，拷出来的副本用完即删。 */
export async function borrowBrowserSession({ deadlineMs = 45_000, profilePath = freshSigninProfile(), open = openBrowser, profiles = () => installedBrowserProfiles(), snapshot = snapshotBrowserProfile, removeProfileImpl = removeProfile } = {}) {
  let candidates
  try {
    candidates = await profiles()
  } catch (error) {
    console.error(`[agnes-code] 复用登录态：探测浏览器目录失败：${error?.message ?? error}`)
    return undefined
  }
  if (!candidates.length) {
    console.error("[agnes-code] 复用登录态：本机没找到 Edge/Chrome 用户数据目录")
    return undefined
  }
  for (const [index, profile] of candidates.slice(0, 3).entries()) {
    const dest = index === 0 ? profilePath : `${profilePath}-${index}`
    const found = await borrowOne({ profile, dest, deadlineMs, open, snapshot, removeProfileImpl })
    if (found) return { ...found, browserName: profile.name }
  }
  return undefined
}

// 借来的 profile 里 localStorage 有 token，但页面 JS 一加载、发现 cookie 没带上，
// 会立刻把未登录状态的数据清掉（Edge 运行中 Cookies 库读不到，拷不进来）。
// 所以趁文档创建、页面脚本之前把值抄到 window 上，再导航——晚一步就没了。
const BORROW_STORAGE_PROBE = "window.__agnesHarvest={token:localStorage.getItem('token'),userinfo:localStorage.getItem('userinfo')};"

async function harvestBorrowedStorage(page, deadlineMs) {
  await page.send("Page.enable").catch(() => {})
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: BORROW_STORAGE_PROBE }).catch(() => {})
  await page.send("Page.navigate", { url: AGNES_WEB_URL }).catch(() => {})
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const raw = await evaluate(page, "JSON.stringify(window.__agnesHarvest||null)").catch(() => null)
    const seen = raw && raw !== "null" ? parseJson(raw) : {}
    const token = String(seen.token ?? "").trim()
    if (token) {
      const info = parseJson(seen.userinfo)
      const username = typeof info?.username === "string" && info.username.trim() ? info.username.trim() : undefined
      const uid = info?.uid ?? info?.userId ?? info?.id
      return {
        session: {
          token,
          ...(username ? { username } : {}),
          ...(uid !== undefined && uid !== null ? { uid: String(uid) } : {}),
        },
      }
    }
    await sleep(250)
  }
  return undefined
}

async function borrowOne({ profile, dest, deadlineMs, open, snapshot, removeProfileImpl }) {
  try {
    const snap = await snapshot(profile.dir, dest)
    console.error(`[agnes-code] 复用登录态：已拷贝 ${profile.name} profile（${Math.round(snap.bytes / 1024 / 1024)} MB，跳过 ${snap.skipped ?? 0} 个被占用的文件）`)
    const result = await open({ headless: true, startUrl: "about:blank", profilePath: dest })
    try {
      const page = await result.browser.newPage()
      const found = await harvestBorrowedStorage(page, Math.min(8000, deadlineMs))
      if (found) return { ...found, browserName: profile.name }
      // localStorage 没抄到（可能是真的没登录，也可能是旧数据已被清）：再按常规
      // 收割等一会儿，cookie 能拷到时仍可命中。
      const late = await waitForSession({ browser: result.browser, page: { value: page }, isAborted: () => false, deadlineMs }).catch((error) => {
        if (!/登录超时/.test(String(error?.message))) throw error
        return undefined
      })
      if (!late) console.error(`[agnes-code] 复用登录态：${profile.name} 里没有已登录的 Agnes 网页会话`)
      return late
    } finally {
      await result.browser.close().catch(() => {})
      await result.release().catch(() => {})
    }
  } catch (error) {
    console.error(`[agnes-code] 复用登录态（${profile.name}）失败，试下一个：${error?.message ?? error}`)
    return undefined
  } finally {
    // 借不到也得关掉：这个窗口是临时副本，不是给用户登录用的一半成品。
    await removeProfileImpl(dest)
  }
}

/** 浏览器登录全流程：有头浏览器（全新 profile）→ 用户在窗口里完成 Agnes 登录 →
 *  收割 localStorage 会话。返回 { promise, abort }：promise resolve { session,
 *  profilePath, release, close }。abort() 随时可调（宿主取消）；成功/失败/取消/
 *  超时都删掉 profile 目录——会话已进账号凭据，浏览器目录不留第二份。
 *  removeProfileImpl / open 只为测试能观测与替换，生产不传。 */
export function startBrowserHarvest({ deadlineMs = 600_000, startUrl, profilePath = freshSigninProfile(), open = openBrowser, removeProfileImpl = removeProfile } = {}) {
  const harvest = { promise: undefined, abort: async () => {} }
  harvest.promise = (async () => {
    let aborted = false
    let opened // { browser, release }：浏览器开出后持有，成功时移交 callback
    let usedPath = profilePath
    // 宿主取消时 callback 不会再被调，profile 没人认领；成功路径下 callback
    // 自己也会删（rm 幂等），所以这里一律删。
    harvest.abort = async () => {
      if (aborted) return
      aborted = true
      if (opened) {
        await opened.browser.close().catch(() => {})
        await opened.release()
      }
      await removeProfileImpl(usedPath)
    }
    const page = { value: undefined }
    try {
      const result = await open({ headless: false, startUrl, profilePath })
      page.value = result.page
      opened = { browser: result.browser, release: result.release }
      usedPath = result.profilePath
      if (aborted) throw new Error("登录已取消")
      const found = await waitForSession({ browser: result.browser, page, isAborted: () => aborted, deadlineMs })
      return { ...found, profilePath: usedPath, release: result.release, close: () => result.browser.close() }
    } catch (error) {
      if (opened) {
        await opened.browser.close().catch(() => {})
        await opened.release()
      }
      await removeProfileImpl(usedPath)
      throw error
    }
  })()
  return harvest
}
