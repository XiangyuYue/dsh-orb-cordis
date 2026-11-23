# 阿岚公网中继：部署草案（未执行）

> 目标：手机在外也能连接电脑里的同一个阿岚，随后在同一通道上传回阿里云合成的语音。服务器只做 TLS 终止与转发，不运行 Agent、TTS、ASR 或任何模型推理。
>
> 本文只是草案；尚未连接服务器、安装软件、修改 DNS 或启动服务。

## 1. 架构与取舍

```text
阿里云 TTS（合成）
       ↑↓ 文本 / 音频
Windows 电脑：DSH + dsh-orb + 配对令牌 + 17381
       ↑↓ 仅出站 SSH 反向隧道
Ubuntu 服务器：alan-relay 用户级 Caddy
       ↑↓ 公网 HTTPS / WSS
HarmonyOS 手机
```

- 服务器只增加 **一个 Caddy 用户服务**，不使用已有 Node、Python 或 Docker。
- Caddy 只监听公网 `80/tcp` 与 `443/tcp`，自动申请和续期证书。
- 电脑只发起出站 SSH，不需要公网 IP、路由器端口映射或改 Windows 防火墙。
- SSH 远端只允许在服务器 `127.0.0.1:17381` 建立监听；该端口只有本机 Caddy 能访问。
- 现有 Bearer 配对令牌继续校验。TLS 不替代应用层鉴权，DSH 管理端口绝不转发。
- `/audio/*` 预留给后续语音桥接；当前电脑端未实现时自然返回 404。
- Push Kit 以后只增加**出站 HTTPS** 调用，不需要新的入站监听端口。

## 2. 明确不碰

- 不修改 `22 / 25565 / 25575` 端口及任何 UFW 规则。
- 不重启、不读取配置、不修改 `mc.service`。
- 不停止、不更新、不修改 `new-api` 容器或其 `3000` 端口。
- 不在服务器运行任何模型推理，不部署 Agent、模型、TTS 或 ASR。
- 不使用 root 作为运行账号，不把日常账号加入 Docker 或 sudo 组。

## 3. 监听端口

| 位置 | 地址 / 端口 | 用途 | 是否新增 |
| --- | --- | --- | --- |
| 服务器公网 | `0.0.0.0:80/tcp` | ACME HTTP-01 与跳转 HTTPS | 是 |
| 服务器公网 | `0.0.0.0:443/tcp` | 手机 HTTPS/WSS、以后音频下载 | 是 |
| 服务器本机 | `127.0.0.1:17381/tcp` | SSH 反向隧道，Caddy 唯一上游 | 是 |
| Windows 电脑 | `0.0.0.0:17381/tcp` | 现有 dsh-orb 手机网关（局域网与隧道共用） | 已有 |
| 公网 | UDP/443 | 不启用 HTTP/3，避免新增防火墙需求 | 否 |

公网只暴露 `/health`、`/ws`、`/audio/*`；其余路径固定 404。Caddy 访问日志关闭，运行日志只进入 `alan-relay` 的用户 journal。

## 4. 依赖清单

服务器：

| 组件 | 用途 | 备注 |
| --- | --- | --- |
| Caddy 2 静态二进制 | HTTPS/WSS、证书、反向代理 | 唯一新增运行程序 |
| OpenSSH server | 接收受限反向隧道 | 已有，端口与配置不改 |
| systemd / loginctl | 用户服务、开机常驻 | 已有 |
| `curl`、`ca-certificates` | 下载与 TLS 校验 | 缺失才安装 |
| `libcap2-bin`（`setcap`） | 允许普通用户 Caddy 绑定 80/443 | 缺失才安装 |

不需要：nginx、apache、certbot、Docker、Node 服务、Python 服务、数据库、模型运行时。

Windows 电脑：现有 OpenSSH `ssh.exe` 与 dsh-orb，无新增运行依赖。

## 5. 专用账号与公钥授权

建议账号：`alan-relay`，home 为 `/home/alan-relay`，shell 为 `/bin/bash`（部署期需要执行用户级命令）。数据根目录只有 `/var/www/alan`；服务文件只放 `/home/alan-relay/.config/systemd/user/`。

公钥：

```text
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA+z9cJ1soerRE5sH/K7PloP/TFOCBdNCL1RUyEI9VLC alan-mobile-relay@desktop
```

指纹：

```text
SHA256:Y8IfYnNdchhGHyA2jkjyU/9ZdY2lMEmlA8Crz7V24+Y
```

把 `authorized_keys.example` 中**完整一行**放到 `/home/alan-relay/.ssh/authorized_keys`：

```text
restrict,port-forwarding,permitlisten="127.0.0.1:17381" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA+z9cJ1soerRE5sH/K7PloP/TFOCBdNCL1RUyEI9VLC alan-mobile-relay@desktop
```

这些选项禁止 PTY、Agent/X11 转发、user-rc 与其他转发，只允许远端监听 `127.0.0.1:17381`。不需要修改 `sshd_config`，保持默认 `GatewayPorts no` 即可。

私钥只保存在 Windows 的 `D:\dsh-home\dsh-orb\mobile-deploy\alan-relay-ed25519`，已限制为当前 Windows 账号可读；不要复制到服务器、聊天、Git 或源码包。

## 6. 需要管理员代为执行的操作

账号与目录创建阶段（由现有管理员一次性执行）：

```bash
sudo useradd --create-home --shell /bin/bash alan-relay
sudo install -d -o alan-relay -g alan-relay -m 0750 /var/www/alan
```

运行前只需：

```bash
sudo loginctl enable-linger alan-relay
sudo setcap 'cap_net_bind_service=+ep' /var/www/alan/bin/caddy
```

仅在工具缺失时：

```bash
sudo apt-get update
sudo apt-get install -y curl ca-certificates libcap2-bin
```

说明：

- `enable-linger` 让用户级 Caddy 在开机后启动，不要求该账号保持 SSH 登录。
- `setcap` 让普通用户 Caddy 能绑定 80/443；**每次替换 Caddy 二进制后都要重新执行**。
- 不需要 `sudo systemctl`、不需要 Docker 权限、不需要 UFW 权限、不需要读取其他服务文件。

## 7. 文件布局

```text
/var/www/alan/
├── bin/caddy
├── Caddyfile
├── caddy/
│   ├── config/
│   └── data/           # ACME 账号、证书与私钥，仅该账号可写
└── logs/

/home/alan-relay/.config/systemd/user/
└── alan-caddy.service
```

仓库草案：[`Caddyfile`](./Caddyfile)、[`alan-caddy.service`](./alan-caddy.service)。

## 8. DNS 与上线顺序

计划使用 `alan.evanyuepersonalagent.site`，避免占用根域名以后可能的网站。

1. 在 DNSPod 添加 **A 记录**：主机记录 `alan`，值 `124.220.25.171`。暂不添加 AAAA，除非确认 IPv6 同样可用。
2. 注册局委派尚未生效时，只写配置，**不要启动 Caddy 做 ACME 申请**，避免无意义的失败与速率限制。
3. 专用账号下载 Caddy、放置配置，管理员执行上面的 `setcap` 与 `enable-linger`。
4. 电脑建立隧道（下一步再执行）：

```powershell
ssh.exe -N -T `
  -i 'D:\dsh-home\dsh-orb\mobile-deploy\alan-relay-ed25519' `
  -p 22 -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes `
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 `
  -R 127.0.0.1:17381:127.0.0.1:17381 `
  alan-relay@124.220.25.171
```

5. 先在服务器本机验证：`curl --fail http://127.0.0.1:17381/health`。
6. DNS 已生效且 80/443 可达后，账号自行启动：

```bash
systemctl --user daemon-reload
systemctl --user enable --now alan-caddy
systemctl --user status alan-caddy
```

7. 最后验证：`curl --fail https://alan.evanyuepersonalagent.site/health`，再把手机地址改为 `wss://alan.evanyuepersonalagent.site/ws`。

## 9. 运维与回滚

- 查状态：`systemctl --user status alan-caddy`
- 查运行日志：`journalctl --user -u alan-caddy -n 100 --no-pager`
- 改配置后：`systemctl --user reload alan-caddy`
- 回滚：`systemctl --user disable --now alan-caddy`，再停止电脑上的 SSH 隧道；不会影响其他服务。
- Caddy 升级后：重新 `systemctl --user restart alan-caddy`，并由管理员重新执行一次 `setcap`。

服务器阶段验证通过后，再实现 `/audio/*` 的电脑端语音桥接与 AGC Push Kit，不提前开放这些功能。
