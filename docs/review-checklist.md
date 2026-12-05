# 交付自检清单（agnes-code）

来源：`magpie-community/plugins` 作者（yetone）在 PR #780 / #781 上的三轮 review 原文（2026-11-06），
以及 2026-12-06 翻 issue/PR 对话补充的 6 条（#2071 / #2069 / #2053 / #2048 / #2012 / #2064），
连同本仓 2026-12-06 的变异自检实测表。**这些不是风格偏好，是被 blocking 打回来的具体形态。**

执行入口：

```sh
node scripts/delivery-check.mjs      # node --test + bun test + TZ 矩阵 + 质量门禁
```

---

## 0. 作者的验收手法

| 他做的 | 我们的对应动作 |
| --- | --- |
| 独立机器 + 临时 HOME 跑 `bun test` / `node --test`，在 Asia/Shanghai、UTC、America/Los_Angeles 各跑一遍 | `delivery-check.mjs` 跑 TZ 矩阵，结果写进 PR 描述 |
| 真实 Chrome 走启动 / harvest / abort，用一次性 profile | 浏览器类改动附真机 smoke 记录（启动、close、abort、profile 删除） |
| 逐条把代码改坏，看测试是否变红 | 交 PR 前按 §9 自己做一遍，把表贴进 PR |

---

## 1. 每条对外宣称都要有一条「改坏就红」的测试

- 断言落在**调用次数 / 参数 / 副作用**上，不只断言 happy path。
- 断言失败信息要能指回具体行为。

本仓示例：`outbound requests pin redirect:error, a timeout signal and the bearer header`
断言的是每个出站请求的 `init.redirect === "error"`、有超时 `signal`、带 Bearer 头。

## 2. 时间：服务端说北京时间，就整个按北京时间算

本插件目前不构造「按自然日」的查询窗口（签到靠余额差观测），所以没有 `+08:00` 算术。
**一旦新增日期逻辑**：裸时间戳钉 `+08:00`，禁止 `getHours()` / `setHours(0,0,0,0)` /
`toLocaleString()` 参与窗口计算（它们跟机器时区走）；日期差按自然日算。

## 3. 测试时钟可注入

- 所有跟「今天/当前」有关的逻辑走 `nowMsImpl` 注入点；fixture 不写死绝对日期。
- 本仓 `createPlugin({ nowMsImpl })` 已具备，JWT 过期测试即用它。

## 4. 只重试瞬时错误

- 5xx / 网络错误才重试；401/403、`signIn: "expired"` 一律不重试，直接冒泡。
- 重试请求带 `redirect: "error"` 与超时。

## 5. 出站请求卫生

每个 `fetch` 必须：`redirect: "error"`、`AbortSignal.timeout(...)`、显式 `Authorization`/`accept` 头。
测试：`outbound requests pin redirect:error, a timeout signal and the bearer header`（改坏即红，见 §9）。

## 6. 所有退出路径都要清理

成功 / 失败 / abort / 超时 / 用户取消，每条路径都要：关浏览器、放锁、删临时 profile。
- 借用登录态时拷贝出的 profile 目录是凭据副本，收尾即删；会话只留在账号 metadata。
- 测试：`browser login harvests the web session, validates it and cleans the profile`、
  `browser login fails when the web credential is refused and still removes the profile`。

## 7. 文档/注释同源：一次行为改动 = 一次全量同步

同一事实散落在多处，改行为时同一提交里全部改掉：

1. 文件头注释（方法列表、安全性描述）；
2. 函数上方注释；
3. `README.md`：正文 + 对比表格；
4. English 段落（README 里中英各一段）；
5. `registry.json` 的 `summary`；
6. PR 描述。

改完 grep 一遍旧关键词（旧 API 名、旧方法数、旧站点 host）再提交。

## 8. 交 PR 前的命令清单

```sh
node scripts/delivery-check.mjs
```

等价于：

```sh
node --test
bun test
TZ=UTC bun test
TZ=America/Los_Angeles bun test
git -c core.whitespace=blank-at-eol,blank-at-eof,space-before-tab,cr-at-eol diff --check
node scripts/gate.mjs
```

**Windows 坑**：`TZ=... node ...` 不生效，`TZ=... bun test` 生效；TZ 矩阵只能靠 bun。
没有 bun 时 `delivery-check.mjs` 显式跳过并提示，**不把跳过当通过**。

## 9. Mutation 自检（提 PR 前必做）

对每个新增行为，手工把实现改坏一处，确认对应测试变红。本仓 2026-12-06 实测：

| 改坏什么 | 预期变红的测试 | 实测 |
| --- | --- | --- |
| 删 `fetchModels` 的 `redirect: "error"` | `outbound requests pin redirect:error...` | 红 1 条 ✓ |
| `provider.models` 固定打国际站网关 | `models hook asks the China gateway for China-site accounts` | 红 1 条 ✓ |
| `authResult` 不再把中国站账号归到 `agnes-code-cn` | `China-site accounts are saved under the agnes-code-cn provider` | 红 1 条 ✓ |
| 去掉旧默认名 `Agnes → Agnes Code` 升级 | `config hook declares the chat-completions provider without clobbering user config` | 红 1 条 ✓ |
| 401 不再映射成 `signIn: "expired"` | `usage maps the balance into quota windows`、`check-in propagates dead sessions as signIn expired` | 红 2 条 ✓ |
| 收尾不删 profile（`closeHarvest` 去掉 `removeProfile`） | 浏览器登录成功 / 凭据被拒两条清理测试 | 红 2 条 ✓ |
| 网页登录不再检查 JWT 过期 | `browser login reports an expired token without calling the gateway` | 红 1 条 ✓ |
| `usage` 把任何非 2xx 都当凭据失效 | `a 5xx or a cut-off body is an error, not a dead sign-in` | 红 1 条 ✓ |
| 签到退回固定 sleep + 单次读 | `check-in stops polling once the grant lands and gives up after the budget` | 红 1 条 ✓ |

只写结论不写实测 = 不算做过。改完必须恢复并复跑一遍全绿。

## 10. PR 形态

- 不 stack 未 review 的 PR；被 superseded 就关掉旧的。
- `registry.json` 只加一条 entry，无尾逗号；改动后跑仓库的 `check` 脚本。
- PR 描述给可复核锚点：head sha、测试通过数、TZ 矩阵结果、真机 smoke 命令与时点。
- 没真做过的事如实写。

## 11. 失败读取 = 未知，不是「登录失效」

来源：#2071（mimo 的 5xx 页 / 截断 body 被当成 sign-out）、#2069 评审。

- 只有明确的鉴权答复才标记 `expired`：401/403、重定向落到登录页、`code: 401`。
- 5xx、非 JSON、截断 body、网络错误 = 普通错误（带上服务端状态），**保留已存登录态**。
- 本仓落点：`readBalance` 与 `provider.models` 只把 401/403 映射成 `signIn: "expired"`；
  测试 `a 5xx or a cut-off body is an error, not a dead sign-in` 锁住这一点。

## 12. 测试纪律：断言区分值、按状态等、不留残留

来源：#2012（200ms 墙钟断言在 CI 负载下假红）、#2064（测试超时后把 fetch 桩留在
`globalThis`，拖垮后面约 50 个测试）、#2069 评审（"the 401 retry test doesn't test the
retry"：断言了 cookie 名字存在，而新旧两条路径都满足）。

- 断言落在能区分新旧行为的那个值上（新鲜 token 的值、调用次数、参数），不要断言「形状存在」。
- 等状态 / 数次数，不等墙钟；需要延迟就注入 `sleepImpl` 并断言轮询次数
  （本仓 `check-in stops polling once the grant lands...`）。
- 桩只走注入点；必须改全局时（如 `Atomics.wait`）在 `finally` 里恢复。
- 套件退出码必须 0 且无隐藏报错（上游出现过 `exit 1 / 0 fail`）。

## 13. Issue / PR 对话形态

来源：#2071、#2053、#2012、#2069。

- 标题：`package: 现象 — 量化证据`，不写 "bug:"；数量、耗时、状态码进标题。
- Issue 正文：Environment（magpie 版本、OS、provider、日志路径与时间窗）/
  What happens（原始日志行）/ 根因（`file:line (origin/main <sha>)`）/ 建议修法 /
  交叉引用发现它的 PR 或 issue。
- PR 正文：`## Problem` / `## Change` / `## Verification`；Verification 给命令 + 通过数 +
  bun/node 版本 + 注入表（改坏什么 → main 的测试 vs 本 PR 的测试）；`Fixes #NNN`。
- 没实测的明说（"has not been exercised against a real account"），实测过的给测量值。
- 自报有误就公开更正（"Correction to the commit body:"），不改写历史。

## 14. 版本与发布闭环

来源：#2071 关闭语 "Fixed in 61bcd724 (mimo 0.1.13), pushed to main"。

- 每个包的改动 bump `package.json` version（修复 patch、新功能 minor）；
  纯测试改动不 bump，并在 PR 里写明。
- PR 描述写版本；合并后以 npm 上线的版本关闭 issue / 回复报告者。

## 15. 实测优先于文档与配置

来源：#2048（"measure the endpoint's real window"）、#2069 评审（README 与代码矛盾、
UA/sid 未实测却写成事实）。

- 模型窗口、header、cookie 名、端点行为都以实测为准；README 的每个数字要有出处
  （日期 + 实测），没实测的标注为未验证。
- README 与代码矛盾是 blocking；改行为时按 §7 同步六处。

## 16. 不复制已有逻辑

来源：#2069（新包是现有包的 region，被要求并入原包）。

- 同一产品多 region / 多站点 → 同一包内按站点分支（本仓 `agnes-code` / `agnes-code-cn` 即此形态）。
- 共享逻辑只有一份；发现复制就合并，改动同时覆盖两边。
