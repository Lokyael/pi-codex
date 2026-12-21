# pi-codex

```sh
pi install git:github.com/Lokyael/pi-codex
pi update git:github.com/Lokyael/pi-codex  # 重启 Pi
PI_ACCOUNT=work pi
```

`/codex` 管理账户 · `/model` 选模型

新会话按本地 5h、7d 余量选空闲账户，之后不自动换号。额度窗口首次消费后才开始倒计时，`≈` 表示估算值。

- `K` / `E`：本地参考指标，仅用于显示。`K` 为周额度折合 5h 的估算倍率；`E` 为受周额度折算后的有效余量（按 5h 百分比计）。
- `模型探测`（`P`）：仅对当前活跃账户手动触发，不写入对话历史、会消耗额度。路由指纹首次使用需确认下载参考库（之后离线使用），结果仅供参考；智力检测对比同模型与推理档位的历史基线。
