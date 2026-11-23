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
- **断线自动重连实测**：直接 `Stop-Process` 杀掉隧道 ssh（pid 44384）后，监督进程记下 `SSH tunnel exited after 382 seconds`，退避 5 秒重连，**21 秒后新隧道（pid 3328）建立**；服务器侧重新出现 `127.0.0.1:17381` 监听，`curl http://127.0.0.1:17381/health` 返回 `{"ok":true,"protocol":1}`，`/audio/1.wav` 无令牌仍是 401。手机端 force-stop 后重新启动也能自动连回「阿岚 · 已连接」。
- **公网仍不可用，但服务器侧是好的；原因是入站 TLS 被 RST。**（2026-11-24 深夜由服务器部署方复核查证，纠正了本轮早先的错误判断）
  - 80/443 由 **`alan-caddy`**（caddy v2.11.9 改名后的二进制，PID 3708617）占用，以 `alan-relay` 用户的 **systemd --user** 单元 `alan-caddy.service` 运行（`Restart=always`），配置 `/var/www/alan/config/Caddyfile`，数据与证书在 `/var/www/alan/data`。系统级 `caddy.service`、`/etc/caddy`、`/usr/bin/caddy` **本来就没有**，所以 `systemctl is-active caddy` 返回 inactive 属正常，不代表服务丢失。
  - 服务器上 `127.0.0.1:17381` 的监听是 sshd 的远程转发端口，反向隧道本身正常。
  - 早先"服务器本地 `curl -k` 报 `tlsv1 alert internal error`"是**假警报**：没带 SNI 时 Caddy 就回这个 alert。带 SNI 访问自己的公网 IP 返回 200，证书 `alan.evanyuepersonalagent.site` 有效期到 2027-02-19。
  - 真实现象：ClientHello 发出约 16 ms 后就收到源 IP 为服务器 `:443` 的 TCP RST，握手根本没开始。`qq.com / tencent.com / aliyun.com / taobao.com / 163.com / bing.com` 能过（拿到 Caddy 的 alert），`google.com / cloudflare.com / github.com / foo.bar / example.com` 和本域名全部 RST；境外节点（`r.jina.ai`、`hackertarget`）测同一 URL 也是 `ERR_CONNECTION_RESET`。
  - 结论：**入站侧按 SNI 触发的重置**，与"未备案域名"高度吻合（服务器在腾讯云上海境内，`*.site` 没有 ICP 备案）。证书 11-21 能签下来是因为 tls-alpn-01 走 443 且当时还没被拦。这一点尚未证实为定论。
  - 附带一个真配置缺口：`ufw` 只放行了 443，没放行 `80/tcp`，所以外部 http 不通；之前看到的 308 是回环测试的结果。
  - 可选出路（都要用户拍板，本仓库不擅自动服务器）：A 给域名做 ICP 备案；B 换香港/海外机器；C Cloudflare Tunnel 出口反连；D 临时用非标准端口（如 8443）绕 SNI 过滤。本仓库不改服务器用户、防火墙、Caddy、systemd，也不动 `22/25565/25575`、`mc.service` 和 `new-api`。
