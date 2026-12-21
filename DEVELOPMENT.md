# 开发笔记

Node.js ≥22.19，Pi 1.10+（1.x），入口 `src/index.ts`。独立 Pi 目录，`auth.json` 留空，不设代理或凭据覆盖。默认模型用 Pi 的 `defaultProvider: openai-codex` 和 `defaultModel`。

`npm ci` 后运行 `npm run typecheck && npm test && git diff --check`。临时目录、禁网、模拟 OAuth 和 HTTP；集成测试用真实模型注册表。

## 会话

- `PI_ACCOUNT` 优先，不写会话。否则按会话 ID、账户名和身份摘要恢复，`null` 表示未绑定。仅无历史（含 `usage`）、存在会话头且无 `header.parentSession`、无选择（含异 `sessionId`/损坏/数组 `pi-codex-selection`）、无 `PI_ACCOUNT` 的 `startup` / `new` 可首次分配（`newSession({ parentSession })` 也不自动分配）。
- `fork`、`clone`、`resume`、`reload` 不继承异会话的 `pi-codex-selection`，也不自动分配（避免 Pi `createBranchedSession` 仅复制目标分支导致切号后分叉静默回退旧账户）；无自身选择时 fail-closed 提示 `/codex`。
- `session_before_tree` 仅在 Codex 模型且请求分支摘要（`userWantsSummary` 且 `entriesToSummarize` 非空）时检查当前会话是否已激活且凭据已核验（必要时等待或汇合启动同步，不在未绑定或选择错误态触发认证）；未绑定或 fail-closed 时提示 `/codex`（`PI_ACCOUNT` 格式无效时提示取消环境变量并重启 Pi）并取消，不拦截无摘要的普通 `/tree` 导航。此钩子仅做未绑定/错误态早退提示，不等同于已激活会话的 `turn_start` 全量复核。
- 按 JWT 身份去重，要求 5h、7d 和当前模型适用的窗口均有效且有余量，无共享退避。依次比较 5h、7d 余量、是否全部实测、最近实测时间，最后按名称升序。刷新 TTL 不影响排序。
- 占用锁内预占首个空闲身份，写会话后激活。失败释放，重试重新占用。手动共享仅对本次打开有效。
- 分配与绑定共用目标模型：当前模型 → 分支记录 → Pi 设置。`unknown/unknown` 视为未选。目录重试间隔 0.5/1/2/4 秒。初始化外调用 `setModel`，避免 `model_select` 重入。仅过滤可识别的 GPT <6.2。
- 仅 `openai-codex-responses`。到期前 5 分钟内刷新 OAuth，限时 15 秒；账户锁串行轮换，不嵌套占用或额度锁。登录、刷新、激活核对 JWT 账户 ID。检查原始与解析后的端点，拒绝冲突认证头。
- `before_agent_start` 准备认证，`turn_start` 复核连接、模型、端点和凭据。模型 403/429 停止运行，不写额度退避。关闭时取消任务、释放占用、清理监听器和自己的覆盖层。

## 本地状态

同机同 Pi 目录，普通文件 `0600`，跨进程加锁、原子替换。无锁快照仅供显示。遇到冲突文件或锁时禁止另建预算或占用表。

- `pi-codex.json`：OAuth 登录，替换和删除前在锁内复核身份。
- `pi-codex-runtime.json`：实例 UUID、PID、身份摘要。仅回收死进程，不可读不算空闲。
- `pi-codex-quota.json`：按身份保存窗口、消费、租约和共享限制。读写同校验，损坏时禁用查询和兑换，不重置预算。可选 `capacity` 统计独立校验，无效时只丢弃该项。
- `pi-codex-probes.json`：按 `(accountKey, modelId, effectiveEffort, kind, scorerVersion)` 分桶保存手动探测摘要（每桶最多 20 条滚动历史、最多 100 桶，IQ 分桶额外独立保存不可变 `baseline`）。独立于额度缓存，损坏时面板明确提示并在运行前告警，不影响额度或选号。
- `pi-codex-dubias/`：可选的 Dubias 参考数据目录（非符号链接目录、`0700`/`0600`）。仅在用户手动确认后从 HTTPS 源下载（`lm.ikale.io` 优先），要求显式 `expectedSha256`（首次下载与损坏修复钉死 `PINNED_DUBIAS_DATA.sha256`；手动更新先拉取 manifest 并在确认框展示完整 64 位 SHA-256，与本地摘要相同则提示已最新，确认后作为 `expectedSha256` 传入），限总压缩体积、异步 `zstdDecompress`、加跨进程锁（含 `onCompromised` 保护，复用 `src/shared/storage.ts` 与 `src/shared/http.ts` 的锁/目录监听/私有读写/有界读取辅助函数）并在暂存目录经 `lmfpd-sdk` 的 `loadDetector`（含 `supportsSharedDetector` 对 `built_at`、`models[].id` 与 `response_count` 的校验）验证后再执行带回滚的双步备份/替换；面板展示和打开探测子菜单仅做无写副作用的轻量元数据读取 `readLocalDubiasMeta`（不 `fchmodSync`，`readLocalDubiasData` 同样只读验哈希），面板打开期间通过目录监听刷新 `[no data]`/`[old]` 标记，实际加载探测前经 `readVerifiedDubiasBytesAsync` 在 `${dir}.tx` 锁内校验全量哈希（目标与锁均不存在时不建父目录或锁文件；存在时按需收敛权限）并写入一次性临时快照（复用注入时钟清理超过 1 小时的孤儿快照目录）以消除 TOCTOU。无后台自动下载。

## 额度

- GET、响应头和流事件在入口统一为毫秒，按窗口 ID 和采集时间合并。部分观测不覆盖其他窗口或兑换信息。GET 只确认请求前的消费。
- 有效消费在 `turn_end` 记账，缺失时 `agent_end` 补记。未确认快照仅供本回合预览。消费无快照时，之前的窗口在新实测或后续重置前视为未知。
- 分配、面板和状态栏共用本地估算。实测用量为 0 的窗口尚未启动，保留原始观测，但不按其重置时间倒计时、推算重置或消除后续未确认消费。判断用量时不取整。
- 计时器只重绘。TUI 按名称排序，选中行补充额外窗口；刷新期间只允许浏览和取消。RPC 原生选择器共用可用操作列表。
- 被动查询：下次交互请求（10 分钟新鲜期）或持续运行 20 分钟后的回合边界（20 分钟新鲜期）。等待 1.5–4.5 秒，等待后及锁内复核。全局间隔 10 分钟 + 0–3 分钟抖动，滚动 24 小时最多 30 次。输入、运行结束或收到可用快照时取消等待。
- 手动查询：每身份冷却 60 秒。全部刷新当前账户优先，串行跳过新鲜数据（当前 10 分钟、其他 15 分钟），三角分布间隔 4–9 秒，等待后重新核验；403/429 停止。
- GET 共享一份租约（超时 + 5 秒），预占计费，失败或取消不退还。仅释放匹配租约，不持锁请求。进程内按身份和认证指纹合并，最后一个等待者离开才取消请求。
- 查询及重置仅用官方 HTTPS，禁止重定向和自动重试。默认 10 秒、成功响应 ≤64 KiB。收到响应头即处理限流。403/429 按 `Retry-After`（最多 24 小时）或 15/30/60/120 分钟 + 0–5 分钟抖动退避；网络错误、5xx、超时退避 5/15/30 分钟。并发成功不能清除有效退避。
- 兑换核对运行时令牌、存储、JWT 账户 ID 及可用列表。列出和消费前检查退避，确认后复核模型与身份。同一实例按身份、额度项复用未确认请求 ID。仅实际重置后允许一次立即 GET，不绕过退避或租约。

## K 与 E（仅显示）

- 只用同一份 GET、响应头或流事件中同时实测、已启动的基础 300/10080 分钟窗口。模型侧单独保留本回合最后一对，确认消费才在额度锁内记账，不从合并缓存或重置投影取样。重复、倒序观测不计入。
- 同一双窗口周期用首个有效观测作锚点，更新累计消耗而非叠加重叠区间。自然重置、兑换或余量增加中断区间。单窗口观测不取样，但若发现余量回升或重置时间变化，丢弃未结束的区间，等待下一对实测重新建立锚点。
- 套餐或窗口规格变化废弃旧倍率。套餐随最新完成的 GET 更新，即使其窗口观测早于模型响应，也要废弃不兼容的统计，不回写过时窗口。每身份最多保留最近 8 个 5h 周期摘要，不用超过 30 天的样本。
- `K = Σ5h 消耗 / Σ7d 消耗`。至少 3 个有效周期，累计消耗分别达到 150、15 个百分点。每窗口消耗容许 1 个百分点量化误差，按总量和各周期偏差检查稳定性，误差指标超过 15% 不显示。这是经验阈值，不是官方容量或统计置信区间。
- `E = min(5h 余量, 7d 余量 × K)`，单位为完整 5h 容量的百分比。任一窗口明确耗尽即为 0；否则需可信 K、同期余量和明确的限制窗口。周折算余量再计入 1 个百分点的周余量误差，区间触及零或与 5h 重叠、误差过大时不报数。E 不持久化，独立模型额度不套用基础倍率。状态栏只追加周额度限制的 E。
- 不新增请求、计时器或配置，不影响分配、刷新、预算或重置判断。

## 模型探测（仅手动）

- 入口仅在 `/codex` 当前活跃已核验账户（无 `error`/`environmentError` 且当前模型可用）操作列表（`P Probe` / `Probe model`，TUI 与 RPC 共用），不新增斜杠命令、别名或子命令，也不轮询或自动启动。
- 先按任务信号等待空闲再弹出确认（展示账户、模型、有效推理档位与预计请求数）；确认后复核 `ctx.isIdle()`，并在确认后和每次请求前复用统一核验逻辑复核 `isCurrent`、选择代次、`accountKey`、`model.id`、`model.baseUrl`、有效推理档位、官方 `https://chatgpt.com` 端点与运行时凭据。切号、切模型、切换思考档位（`thinking_level_select`）、输入、开始新回合、普通回合触发 403/429 或关闭会话时立即中止在途探测。
- 通过 Pi 内置 `ctx.modelRegistry.streamSimple` 固定 `transport: "sse"`、`maxRetries: 0` 发起独立无历史、无工具请求（单次默认超时 180 秒，超时记为 `error`/`timeout` 而非 `cancelled` 并立即停止后续请求；路由探测不传冗余 `systemPrompt`，`maxTokens: 4096`；IQ 探测 `maxTokens: 16384`；不写 `sessionManager`，不注入 `service_tier` 或自定义 User-Agent）。不做 `input_audio` WAV 探针。
- 路由指纹使用 `lmfpd-sdk@0.4.0`（MIT，`Copyright (c) 2026 xqy2006`，零运行时依赖），按 SDK 的 `minimumNumbers` 计有效样本、要求校准概率 `>= 0.6` 才判 `match`/`mismatch`，将 `inconclusive` 与校准运行分离统计，并留存 `sequence` 与精简 `diagnostics`（展示名与模型 ID 按存储上限截断）。本地缺失或无法读取 Dubias 参考库时，面板内联摘要和 `Probe history` 均对既有 Route 结果标记 `[no data]`（版本不一致标记 `[old]`）。IQ 探针移植 `HoneyMeta/ccfingerprint` v2.11 `src/iq.js` 核心（MIT，`quick` 档 12 题），按有效推理档位（`off`/`none`/`unset` 跳过推理 token 惩罚、高正确率不因 Pi 将缺失映射为 `0` 而误判 `untrustworthy`）同时对比不可变 `baseline` 与上一有效记录计算漂移。
- 每次正向消费（含切号/切模型前已派发的请求，记账不绑定 `owner.signal` 以免会话关闭时丢账）复用 `src/quota/windows.ts` 的 `hasCodexConsumption`、`isQuotaHeaderResponse` 与 `observeCodexQuota` 按常规计入 `pi-codex-quota.json`，不触发额外额度 GET；模型 HTTP 403/429 立即停止剩余请求且不写额度退避（`full` 模式下 Route 返回任意非 `ok` 状态均跳过 IQ 以节省额度，等级 `tone` 按 `error > warning > info` 合并）。完成结果（含 `route`、`iq` 或 `full` 部分/全部已落盘后取消）均按语义 `tone` 着色显示在面板 `notice` 中（失败、`environmentError`、`fail-closed` 与刷新错误/异常统一为 `error`），不再重复弹出相同通知；`route`/`full` 触发下载时在操作时重读元数据以准确区分损坏修复与首次下载，并在后续完成/取消/中止退出路径中保留下载或修复结果；取消返回 `cancelled` 且不算认证失败，过期代次不落盘。`pi-codex-probes.json` 仅存脱敏统计摘要，不存密钥、原始响应头、事件或模型原文；UI 输出统一经 `terminalText()` 转义。
