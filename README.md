# pi-codex

```sh
pi install git:github.com/Lokyael/pi-codex
pi update git:github.com/Lokyael/pi-codex  # 重启 Pi
PI_ACCOUNT=work pi
```

`/codex` 管理账户 · `/model` 选模型

新会话按本地 5h、7d 余量依次择优选空闲账户，之后不自动换号。各额度窗口首次消费后才开始倒计时。`≈100%` 为重置后估算值。

`/codex` 的两个本地指标只用于显示，不额外查额度，也不参与选号：

- `K≈6.0×`：周总额度约相当于 6 个完整的 5h 额度。按账户从至少 3 个有效周期的同期消耗估算，可靠后才在详情显示。
- `E≈30%`：当前有效余量，按完整 5h 额度折算。例如 5h 剩余 80%、7d 剩余 5%、K≈6 时，周额度只够约 30%。无法可靠判断时显示 `—`，状态栏仅在周额度限制使用时追加 E。

在 `/codex` 中选中当前活跃账户后，可手动运行 `Probe model`（`P`）做模型探测并自动记录统计（不自动启动、不污染对话历史）：

- **Route fingerprint**：调用 `lmfpd-sdk`（Dubias 参考库，首次使用经确认后下载至 `pi-codex-dubias/` 并校验 SHA-256，后续离线使用）做 3 轮无语义整数指纹闭集排名；结果仅供参考，不是绝对权重证明。
- **IQ check**：基于 `ccfingerprint` v2.11 确定性随机种子题单（`quick` 档 12 题）本地判分，并与同账户、同模型、同思考档位的历史基线对比漂移。
- 探测消耗账户额度，统计摘要单独保存在 `pi-codex-probes.json`（不存密钥、原始响应头/事件或模型原文）。
