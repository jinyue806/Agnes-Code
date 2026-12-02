#!/usr/bin/env node
// 质量门禁：覆盖率 / 函数圈复杂度 / 单次变更行数。数值与例外见仓根 CONSTRAINTS.md。
// 用法：
//   node scripts/gate.mjs                     # 全部：复杂度 + 覆盖率 + 暂存区行数
//   node scripts/gate.mjs complexity [--files a.mjs,b.mjs] [--emit-baseline]
//   node scripts/gate.mjs coverage [--min-line 90]
//   node scripts/gate.mjs size [--base <ref>]
// 退出码：0 通过，1 违规，2 用法错误。
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

const CONFIG = {
  // 参与复杂度检查的源文件，相对 ROOT
  sourceFiles: ["index.mjs"],
  // 覆盖率门槛：只卡纯逻辑文件
  coverageGates: [{ file: "index.mjs", minLine: 90 }],
  maxComplexity: 15,
  maxChangeLines: 1000,
  // 覆盖率之外还要跑的检查（`node --test` 不覆盖的仓内脚本）
  extraCommands: [["node", "scripts/any-os.mjs"]],
  // 计行为「有效变更」的扩展名（测试与文档不算）
  countExtensions: [".mjs", ".js", ".cjs", ".json", ".yml", ".yaml", ".sh", ".toml"],
  excludeFiles: [/\.test\.mjs$/, /(^|\/)node_modules\//, /(^|\/)package-lock\.json$/],
  // 复杂度只管插件源码；仓内工具脚本不参与
  complexityExclude: [/^scripts\//],
};

const BASELINE_FILE = path.join(ROOT, "scripts", "gate-baseline.json");

const NOT_A_NAME = new Set([
  "if", "for", "while", "switch", "catch", "function", "return", "typeof", "void", "delete",
  "new", "await", "yield", "do", "else", "try", "finally", "throw", "instanceof", "in", "of",
  "with", "class", "super", "this", "async", "const", "let", "var",
]);

// 把注释、字符串、正则的内容抹成空格，保持原文偏移（行号/列号可追溯到原文件）
function blank(src) {
  const a = src.split("");
  const n = src.length;
  let i = 0;
  let prev = "";
  const wipe = (from, to) => {
    for (let k = from; k < to; k++) if (a[k] !== "\n") a[k] = " ";
  };
  while (i < n) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const s = i;
      while (i < n && src[i] !== "\n") i++;
      wipe(s, i);
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const s = i;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      wipe(s, i);
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      const s = i + 1;
      i++;
      let depth = 0;
      while (i < n) {
        if (src[i] === "\\") { i += 2; continue; }
        if (quote === "`" && src[i] === "$" && src[i + 1] === "{") { depth++; i += 2; continue; }
        if (quote === "`" && depth > 0 && src[i] === "}") { depth--; i++; continue; }
        if (src[i] === quote && depth === 0) break;
        i++;
      }
      wipe(s, Math.min(i, n));
      i++;
      prev = "s";
      continue;
    }
    if (c === "/" && (prev === "" || "(,=:[!&|?{};".includes(prev))) {
      const s = i + 1;
      i++;
      let inClass = false;
      while (i < n) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        else if (src[i] === "/" && !inClass) break;
        else if (src[i] === "\n") break;
        i++;
      }
      wipe(s, Math.min(i, n));
      i++;
      while (i < n && /[a-z]/.test(src[i])) i++;
      prev = "r";
      continue;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return a.join("");
}

const matchBack = (code, closeIdx) => {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = code[i];
    if (ch === ")" || ch === "]") depth++;
    else if (ch === "(" || ch === "[") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
};

const matchForward = (code, openIdx) => {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return code.length - 1;
};

function deriveName(code, start) {
  // 匿名箭头：向前找 `const NAME =` / `NAME:` / `NAME =`，跳过 async 与包在外面的一层括号
  let p = start - 1;
  while (p >= 0 && /\s/.test(code[p])) p--;
  if (code[p] === "(") {
    p--;
    while (p >= 0 && /\s/.test(code[p])) p--;
  }
  for (const kw of ["async"]) {
    const end = p + 1;
    if (code.slice(end - kw.length, end) === kw) {
      p = end - kw.length - 1;
      while (p >= 0 && /\s/.test(code[p])) p--;
    }
  }
  if (code[p] === "=" || code[p] === ":") {
    p--;
    while (p >= 0 && /\s/.test(code[p])) p--;
    const end = p + 1;
    while (p >= 0 && /[\w$#]/.test(code[p])) p--;
    const word = code.slice(p + 1, end);
    if (word && !NOT_A_NAME.has(word)) return word;
  }
  return null;
}

function findFunctions(code) {
  const list = [];
  let m;

  const arrowRe = /=>/g;
  while ((m = arrowRe.exec(code))) {
    let p = m.index - 1;
    while (p >= 0 && /\s/.test(code[p])) p--;
    let start;
    if (code[p] === ")") {
      const open = matchBack(code, p);
      if (open < 0) continue;
      start = open;
    } else if (/[\w$#]/.test(code[p])) {
      let q = p;
      while (q >= 0 && /[\w$#]/.test(code[q])) q--;
      start = q + 1;
    } else continue;
    let j = m.index + 2;
    while (j < code.length && /\s/.test(code[j])) j++;
    let end;
    if (code[j] === "{") end = matchForward(code, j);
    else {
      let depth = 0;
      let k = j;
      for (; k < code.length; k++) {
        const ch = code[k];
        if ("({[".includes(ch)) depth++;
        else if (")}]".includes(ch)) {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && (ch === ";" || ch === ",")) break;
      }
      end = k;
    }
    list.push({ start, end, kind: "arrow", name: deriveName(code, start) });
  }

  const fnRe = /\bfunction\b\s*\*?\s*([\w$]*)\s*\(/g;
  while ((m = fnRe.exec(code))) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let i = open;
    for (; i < code.length; i++) {
      if (code[i] === "(") depth++;
      else if (code[i] === ")") {
        depth--;
        if (depth === 0) { i++; break; }
      }
    }
    while (i < code.length && /\s/.test(code[i])) i++;
    if (code[i] !== "{") continue;
    list.push({ start: m.index, end: matchForward(code, i), kind: "function", name: m[1] || null });
  }

  const methodRe = /(?:^|[\n;{}])\s*(?:async\s+)?(?:static\s+)?([\w$#]+)\s*\(/g;
  while ((m = methodRe.exec(code))) {
    if (NOT_A_NAME.has(m[1])) continue;
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let i = open;
    for (; i < code.length; i++) {
      if (code[i] === "(") depth++;
      else if (code[i] === ")") {
        depth--;
        if (depth === 0) { i++; break; }
      }
    }
    while (i < code.length && /\s/.test(code[i])) i++;
    if (code[i] !== "{") continue;
    list.push({ start: m.index, end: matchForward(code, i), kind: "method", name: m[1] });
  }

  return list.filter((f) => f.end > f.start + 1);
}

function branchPositions(code) {
  const pos = [];
  const re = /\b(if|for|while|case|catch)\b/g;
  let m;
  while ((m = re.exec(code))) pos.push(m.index);
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "&" && code[i + 1] === "&") pos.push(i);
    else if (code[i] === "|" && code[i + 1] === "|") pos.push(i);
    else if (code[i] === "?") {
      const nx = code[i + 1];
      if (nx === "?" || nx === ".") continue;
      if (code[i - 1] === "?" || code[i - 1] === ".") continue;
      pos.push(i);
    }
  }
  return pos;
}

function measure(file) {
  const raw = readFileSync(path.join(ROOT, file), "utf8");
  const code = blank(raw);
  const fns = findFunctions(code);
  const cc = new Map(fns.map((f) => [f, 1]));
  for (const p of branchPositions(code)) {
    let best = null;
    for (const f of fns) {
      if (p > f.start && p < f.end && (!best || (f.start >= best.start && f.end <= best.end))) best = f;
    }
    if (best) cc.set(best, cc.get(best) + 1);
  }
  const anon = new Map();
  return [...cc.entries()].map(([f, value]) => {
    let name = f.name;
    if (!name) {
      // 用函数头部内容做稳定键，行号漂移与重排都不影响
      name = `anon-${createHash("sha1").update(code.slice(f.start, f.start + 400).replace(/\s+/g, "")).digest("hex").slice(0, 8)}`;
    }
    anon.set(f.start, name);
    return {
      file,
      name,
      cc: value,
      line: raw.slice(0, f.start).split("\n").length,
    };
  });
}

function loadBaseline() {
  if (!existsSync(BASELINE_FILE)) return [];
  return JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
}

// 本次变更里新增/修改的源文件也要过复杂度：否则新文件里的巨型函数能绕过门禁
function changedSourceFiles(baseRef) {
  const args = baseRef ? ["diff", "--name-only", `${baseRef}...HEAD`] : ["diff", "--cached", "--name-only"];
  if (CONFIG.pathspec) args.push("--", CONFIG.pathspec);
  let out;
  try {
    out = execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
  } catch {
    return [];
  }
  let top;
  try {
    top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return [];
  }
  return out
    .split("\n")
    .map((s) => s.trim())
    .filter((f) => f && /\.(mjs|js|cjs)$/.test(f) && !/\.test\.mjs$/.test(f))
    .map((f) => path.relative(ROOT, path.join(top, f)).replace(/\\/g, "/"))
    .filter((f) => f && !f.startsWith("..") && existsSync(path.join(ROOT, f)))
    .filter((f) => !CONFIG.complexityExclude.some((re) => re.test(f)));
}

function checkComplexity(files, emitBaseline) {
  const results = files.flatMap(measure);
  const over = results.filter((r) => r.cc > CONFIG.maxComplexity).sort((a, b) => b.cc - a.cc);

  if (emitBaseline) {
    const baseline = over.map(({ file, name, cc }) => ({ file, name, cc }));
    console.log(JSON.stringify(baseline, null, 2));
    return 0;
  }

  const baseline = loadBaseline();
  const byKey = new Map(baseline.map((b) => [`${b.file}#${b.name}`, b]));
  const violations = [];
  for (const r of over) {
    const key = `${r.file}#${r.name}`;
    const known = byKey.get(key);
    if (!known) violations.push(`${r.file}:${r.line} ${r.name} 圈复杂度 ${r.cc} > ${CONFIG.maxComplexity}，且不在基线里`);
    else if (r.cc > known.cc) violations.push(`${r.file}:${r.line} ${r.name} 圈复杂度 ${known.cc} -> ${r.cc}（基线只许收紧不许放宽）`);
  }
  const tightened = baseline.filter((b) => {
    const now = results.find((r) => r.file === b.file && r.name === b.name);
    return now && now.cc <= CONFIG.maxComplexity;
  });

  if (violations.length) {
    for (const v of violations) console.error("FAIL " + v);
    console.error(`复杂度门禁：${violations.length} 处违规`);
    return 1;
  }
  console.log(`ok 复杂度：${results.length} 个函数，${over.length} 个在基线内`);
  if (tightened.length) {
    console.log(`提示 可收紧基线（已降到 ${CONFIG.maxComplexity} 以内）：${tightened.map((t) => `${t.file}#${t.name}`).join(", ")}`);
  }
  return 0;
}

function checkCoverage(minLineOverride) {
  const run = spawnSync(process.execPath, ["--test", "--experimental-test-coverage"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const out = `${run.stdout || ""}${run.stderr || ""}`;
  if (run.status !== 0) {
    console.error(out.trimEnd());
    console.error("FAIL 测试未通过，覆盖率门禁不生效");
    return 1;
  }
  const rows = new Map();
  for (const line of out.split("\n")) {
    const m = line.match(/([\w./-]+\.mjs)\s*\|\s*([\d.]+)\s*\|/);
    if (m) rows.set(m[1], Number(m[2]));
  }
  const violations = [];
  for (const gate of CONFIG.coverageGates) {
    const min = minLineOverride ?? gate.minLine;
    const actual = rows.get(gate.file);
    if (actual === undefined) {
      violations.push(`${gate.file} 不在覆盖率报告里`);
    } else if (actual < min) {
      violations.push(`${gate.file} 行覆盖 ${actual}% < ${min}%`);
    }
  }
  for (const command of CONFIG.extraCommands) {
    const extra = spawnSync(command[0], command.slice(1), { cwd: ROOT, encoding: "utf8" });
    if (extra.status !== 0) {
      violations.push(`${command.join(" ")} 退出码 ${extra.status}`);
      console.error((extra.stdout || "") + (extra.stderr || ""));
    }
  }
  if (violations.length) {
    for (const v of violations) console.error("FAIL " + v);
    return 1;
  }
  console.log(`ok 覆盖率：${CONFIG.coverageGates.map((g) => `${g.file} ≥${minLineOverride ?? g.minLine}%`).join("，")}`);
  return 0;
}

function checkSize(baseRef) {
  const args = baseRef ? ["diff", "--numstat", `${baseRef}...HEAD`] : ["diff", "--cached", "--numstat"];
  let out;
  try {
    out = execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
  } catch (error) {
    console.error(`FAIL git ${args.join(" ")} 执行失败：${String(error.stderr || error.message).trim()}`);
    return 2;
  }
  let total = 0;
  const rows = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const [add, del, file] = line.split("\t");
    if (add === "-" || del === "-") continue; // 二进制
    if (CONFIG.excludeFiles.some((re) => re.test(file))) continue;
    if (!CONFIG.countExtensions.some((ext) => file.endsWith(ext))) continue;
    const n = Number(add) + Number(del);
    total += n;
    rows.push({ file, n });
  }
  if (rows.length === 0) {
    console.log(baseRef ? `ok 变更行数：${baseRef}...HEAD 无可计变更` : "ok 变更行数：暂存区无可计变更");
    return 0;
  }
  if (total > CONFIG.maxChangeLines) {
    rows.sort((a, b) => b.n - a.n);
    console.error(`FAIL 单次变更 ${total} 行 > ${CONFIG.maxChangeLines} 行`);
    for (const r of rows.slice(0, 5)) console.error(`  ${r.n}\t${r.file}`);
    return 1;
  }
  console.log(`ok 变更行数：${total} / ${CONFIG.maxChangeLines} 行`);
  return 0;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const mode = process.argv[2] || "all";
if (mode === "complexity") {
  const files = arg("--files")
    ? arg("--files").split(",")
    : [...new Set([...CONFIG.sourceFiles, ...changedSourceFiles(arg("--base", ""))])];
  process.exit(checkComplexity(files, process.argv.includes("--emit-baseline")));
} else if (mode === "coverage") {
  process.exit(checkCoverage(arg("--min-line") ? Number(arg("--min-line")) : undefined));
} else if (mode === "size") {
  process.exit(checkSize(arg("--base", "")));
} else if (mode === "all") {
  const files = [...new Set([...CONFIG.sourceFiles, ...changedSourceFiles("")])];
  const results = [checkComplexity(files, false), checkCoverage(undefined), checkSize("")];
  process.exit(results.some((r) => r !== 0) ? 1 : 0);
} else {
  console.error(`未知模式 ${mode}；用 all|complexity|coverage|size`);
  process.exit(2);
}
