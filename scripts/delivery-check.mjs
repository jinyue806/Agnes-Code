#!/usr/bin/env node
// 交 PR 前的固定命令清单（来源：magpie-community/plugins 作者三轮 review 的验收手法）。
// 用法：node scripts/delivery-check.mjs [--skip-tz]
// 退出码：0 全绿，1 有失败。
//
// Windows 坑：`TZ=... node ...` 在 Windows 上不生效（node 仍按本机时区跑），
// `TZ=... bun test` 生效。所以 TZ 矩阵只能靠 bun；没有 bun 时跳过并显式提示，
// 不把「没跑」当成「通过」。
import { spawnSync } from "node:child_process"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")
const skipTz = process.argv.includes("--skip-tz")
// Windows 上 bun 常是 .cmd 垫片，必须经 shell 才找得到；传单个命令字符串（不传 args 数组）避免 DEP0190。
const runShell = (command, env = {}) =>
  spawnSync(command, { cwd: ROOT, stdio: "inherit", shell: true, env: { ...process.env, ...env } })

const hasBun = spawnSync("bun --version", { cwd: ROOT, stdio: "ignore", shell: true }).status === 0

const steps = [
  { name: "node --test", command: "node --test" },
  hasBun && { name: "bun test", command: "bun test" },
  hasBun && !skipTz && { name: "TZ=UTC bun test", command: "bun test", env: { TZ: "UTC" } },
  hasBun && !skipTz && { name: "TZ=America/Los_Angeles bun test", command: "bun test", env: { TZ: "America/Los_Angeles" } },
  // 本仓工作副本是 CRLF，cr-at-eol 避免把行尾 \r 误报成 trailing whitespace。
  { name: "git diff --check", command: "git -c core.whitespace=blank-at-eol,blank-at-eof,space-before-tab,cr-at-eol diff --check" },
  { name: "node scripts/gate.mjs", command: "node scripts/gate.mjs" },
].filter(Boolean)

if (!hasBun) console.log("⚠️  未找到 bun：跳过 bun 与 TZ 矩阵（Windows 上 TZ 矩阵只能靠 bun，别把跳过当通过）\n")

const results = []
for (const step of steps) {
  const started = Date.now()
  const run = runShell(step.command, step.env)
  results.push({ name: step.name, ok: run.status === 0, ms: Date.now() - started })
}

console.log("\n交付自检汇总")
for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name} (${(r.ms / 1000).toFixed(1)}s)`)
const failed = results.filter((r) => !r.ok)
if (failed.length) {
  console.log(`\n${failed.length} 步失败：${failed.map((r) => r.name).join(" / ")}`)
  process.exit(1)
}
console.log("\n全绿。真机 smoke（浏览器登录/借用/abort/清理）仍需人工做一次并写进 PR 描述。")
