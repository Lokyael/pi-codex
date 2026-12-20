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
