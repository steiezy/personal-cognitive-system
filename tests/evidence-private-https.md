# R23/R26 私有 HTTPS 入口证据

脚本：`tests/private-https.mjs`（真实 Caddy，临时 CA/证书，两个独立客户端）。
运行命令（仅本次、临时目录）：

```sh
SHIJI_CADDY=<portable caddy.exe> \
SHIJI_OPENSSL=<openssl.exe> \
SHIJI_CURL=<curl.exe> \
node tests/private-https.mjs
```

## 本次环境

- Windows；Node v26.13.1。
- Caddy v2.11.9（便携二进制下载到临时目录，**不在 PATH、未全局安装**）。
- OpenSSL 1.1.1s（Git 自带；conda 的 openssl 因缺少 openssl.cnf 不可用）。
- curl 8.0.1（mingw，OpenSSL 后端；系统自带 curl 为 Schannel，`--cacert` 不可用）。
- 端口：Node 127.0.0.1:4783，Caddy 127.0.0.1:8443；临时 CA 只通过 `--cacert`/`ca:` 显式信任，未改系统信任存储。
- 缺项：无 systemd / `systemctl`（Windows），未执行 `deploy/shiji.service`；无公网 DNS/ACME；端口 80 不可用。

## 与产品配置的差别（仅测试）

- 临时 Caddyfile **直接读 `deploy/Caddyfile` 派生**：脚本读取产品文件后只注入三行——站点的 `bind 127.0.0.1`、`tls <临时证书> <临时私钥>`，以及全局的 `auto_https disable_redirects`（避免占用/申请 80/443）。
- 其余指令保持产品原样：`strict_sni_host on`、`basic_auth { owner {$SHIJI_PASSWORD_HASH} }`、`reverse_proxy 127.0.0.1:4783`（`header_up -Authorization`、`header_up X-Shiji-Proxy-Token {env.JOURNAL_PROXY_TOKEN}`）。派生后脚本会校验这些指令仍在，否则报错退出。

## 结果（15/15 通过）

```
[PASS] R24 认证配置缺失时 Caddy 拒绝配置（服务不公开）
[PASS] R26 Caddy HTTPS 入口启动
[PASS] R23 未认证页面受保护 — 401
[PASS] R23 未认证消息接口受保护 — 401
[PASS] R23 认证后经 HTTPS 录入 — 201
[PASS] R23 认证后经 HTTPS 查询
[PASS] R23 未认证已知原图受保护 — 401
[PASS] R23 认证后打开原图且字节一致
[PASS] R23 认证后页面可访问 — 200
[PASS] R26 curl 客户端经 HTTPS 写入 — 201
[PASS] R26 Node 客户端经 HTTPS 找到 curl 的写入 — 200
[PASS] R26 curl 客户端经 HTTPS 找到 Node 的写入 — 200
[PASS] R24 HTTPS 写入缺失 Origin 被拒绝 — 403
[PASS] R24 HTTPS 写入跨站 Origin 被拒绝 — 403
[PASS] R24 HTTPS 错误域名被拒绝 — 421
```

## 证据边界

- 已覆盖：Caddy 统一认证、页面/接口/原图受保护、代理凭据与固定 origin 校验、错误域名/跨站/缺失来源拒绝、两个独立客户端经 HTTPS 写入与查找、Node+Caddy 启停。
- 未覆盖（环境缺项）：真实 Linux 主机与 systemd 单元、`shiji` 系统账号与 `/var/lib/shiji` 权限、公网 DNS/ACME 证书、手机真机跨设备（H01）。
- 单组件模拟（例如只测 Node 头校验）只作为局部证据，不作为完整入口结论；完整入口结论来自上面的真实 Caddy 运行。
