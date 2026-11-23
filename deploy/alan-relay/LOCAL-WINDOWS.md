# Windows 本地常驻（已安装）

> 2026-11-22 在 `D:\dsh-home\dsh-orb\mobile-deploy` 安装。目标：DSH 与手机网关可用时，受限 SSH 隧道自动连接；断线自动恢复。服务器账号尚未授权时只重试，不改变服务器任何状态。

## 已安装内容

- 计划任务：`AlanMobileLocal`，当前用户登录时启动，仅当前用户权限。
- `Start-AlanLocal.ps1`：
  - DSH 未运行时拉起；不强行重启正在运行的 DSH。
  - 每 15 秒检查 `http://127.0.0.1:17381/health`，网关未就绪时等待。
  - SSH 使用专用 Ed25519 私钥，只允许 `127.0.0.1:17381` 反向监听。
  - `BatchMode` 禁止交互式密码询问，`ExitOnForwardFailure` 防止假成功。
  - 30 秒保活，断线后 5 / 10 / 20 / 40 / 60 秒退避重连；稳定两分钟后重置退避。
  - 使用独立 `known_hosts`，首次接受并固定主机公钥，后续变更会拒绝。
  - 单实例 Mutex，日志超过 1 MiB 自动轮换。
- `power-backup.json`：保存原电源设置。仅把**交流电睡眠**从 300 秒改为 0；电池模式 180 秒保持不变，休眠设置未改。
- `Uninstall-AlanLocal.ps1`：删除任务、只结束专用隧道进程、按备份恢复 AC 睡眠；保留私钥和日志。

## 常用命令

```powershell
# 状态：任务、DSH、网关、隧道数、最近日志
& 'D:\dsh-home\dsh-orb\mobile-deploy\Get-AlanLocalStatus.ps1'

# 手动启动 / 停止任务
Start-ScheduledTask -TaskName 'AlanMobileLocal'
Stop-ScheduledTask -TaskName 'AlanMobileLocal'

# 只读前置检查，不启动或修改任何进程
& 'D:\dsh-home\dsh-orb\mobile-deploy\Start-AlanLocal.ps1' -CheckOnly

# 卸载并恢复电源；不删除私钥或日志
& 'D:\dsh-home\dsh-orb\mobile-deploy\Uninstall-AlanLocal.ps1'
```

`LastTaskResult = 267009` 是 Task Scheduler 的“任务当前正在运行”，不是错误。

## 当前边界

- 专用服务器账号未完成公钥授权时，日志出现 `Permission denied (publickey)` 是预期等待状态；脚本会持续重试。
- 任务在当前用户登录后运行，不是 Windows Session 0 服务；DSH 是桌面应用，不能靠这个任务实现未登录启动。
- 电脑关机、断电、断网或模型服务不可用时，服务器只能显示离线，不能由中继代替阿岚回答。
- 私钥、known_hosts、日志和电源备份只留在本机，不进入 Git 或源码包。

## 2026-11-24 复验

- 计划任务只在登录时触发，没有周期触发器。DSH 或机器重启后如果任务显示 `Ready`、`tunnelProcessCount` 为 0，手动 `Start-ScheduledTask -TaskName 'AlanMobileLocal'` 即可恢复；恢复后实测 `{"taskState":"Running","dshRunning":true,"gatewayHealthy":true,"tunnelProcessCount":1}`，服务器侧能看到 `127.0.0.1:17381` 在监听。
- 私钥口令问题已修好：`alan-relay-ed25519` 现在是真正的空口令（`ProcessStartInfo.ArgumentList` 传空串，避免 `""` 被当成两个字面量字符），公钥没变（`SHA256:Y8IfYnNdchhGHyA2jkjyU/9ZdY2lMEmlA8Crz7V24+Y`）。`alan-relay-ed25519.pre-empty-passphrase.bak` 是带口令的旧私钥，继续保密。
- **公网仍不可用，且不是本机隧道的问题。** 服务器只读排查结果：
  - `ss -ltn`：`*:80` 和 `*:443` 都有监听，但 `127.0.0.1:17381` 的反向转发同时存在且正常。
  - `systemctl is-active caddy` → `inactive`，`Unit caddy.service could not be found`，`caddy version` → `command not found`，`/etc/caddy` 不存在。
  - 本机 `curl -vk https://alan.evanyuepersonalagent.site/health` → `Recv failure: Connection was reset`；服务器上 `curl -k https://127.0.0.1/health` → `tlsv1 alert internal error`；`openssl s_client` 能拿到签给 `alan.evanyuepersonalagent.site` 的 Let's Encrypt 证书（CN=YE2）。
  - 结论：443 已被**另一个进程**接管（证书还是这个域名的，说明 Caddy 曾经部署过），它对握手直接回内部错误。需要服务器部署方确认谁占用 80/443、Caddy 去哪了；本仓库不改服务器用户、防火墙、Caddy、systemd，也不动 `22/25565/25575`、`mc.service` 和 `new-api`。
