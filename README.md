<div align="center">
  <h1>⚡️ SM-UI Worker (SingBox Matrix Worker Edition)</h1>
  <p><strong>基于 Cloudflare Workers + D1 的无服务器（Serverless）多 VPS 代理矩阵管理系统</strong></p>
  <p>主控零服务器成本 · 全球 Anycast 边缘高可用 · 节点 HTTP Pull 轮询免长连 · 订阅全协议秒级分发</p>

  <p>
    <a href="https://github.com/AkkunYo/sm-ui-worker/actions/workflows/release.yml"><img src="https://github.com/AkkunYo/sm-ui-worker/actions/workflows/release.yml/badge.svg" alt="CI Status" /></a>
    <a href="https://github.com/AkkunYo/sm-ui-worker/releases"><img src="https://img.shields.io/github/v/release/AkkunYo/sm-ui-worker?color=emerald" alt="Release" /></a>
    <a href="https://github.com/AkkunYo/sm-ui-worker/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License" /></a>
  </p>
</div>

---

## 🌟 核心架构设计

传统的 X-UI 或多节点面板需要租用一台常驻的 Master VPS 运行面板与数据库，存在**单点故障、易被封锁、服务器续费成本高**的问题。

**SM-UI Worker** 采用纯 Serverless 架构：
1. **控制面 (Master)**：100% 运行于 **Cloudflare Workers** 边缘运行时，搭配 **Cloudflare D1** (分布式边缘 SQLite) 与 **Workers Static Assets** 托管 Vue 3 仪表盘。**主控完全免费，永不掉线，自带免费 SSL 与 DDoS 盾。**
2. **通信协议 (方案 A: HTTP Pull)**：各 VPS 节点作为 Worker Node，默认每 30 秒向 Cloudflare Worker 发起一次轻量 HTTP 同步汇报负载（CPU/RAM/Uptime）。只有该节点自身配置变化时才下发新配置：Node 先停止旧核心、启动新配置并做约 3 秒健康检查，失败则恢复上一份正常配置，整个过程约 3~8 秒。**无需 WebSocket 挂载，完全跑在免费 Worker 额度内。**
3. **单端口协议模板**：1 个主模板 = 1 种协议 = 1 个端口，端口与参数只由管理员在主模板中修改，主机只能勾选挂载。默认模板 **VLESS-Reality (TCP)** 与 **Hysteria 2 (UDP)** 共用端口 2096，另可选 TUIC v5、Trojan Reality、AnyTLS。
4. **全客户端自适应订阅**：`/sub/:username/:token` 或 `/sub/:token` 走 Cloudflare Anycast 全球 CDN 边缘缓存，自动嗅探或显式分发 Mihomo/Clash YAML、Sing-box JSON 及 Base64 URI。
5. **租户级安全隔离**：每个租户独立拥有 X25519 密钥对，私钥仅下发给所属节点。流量按批次去重记账。

### 流量统计与 D1 用量

从 `1.14.3-5` 开始，节点默认每 30 秒采集流量并保存到本地 `agent-state.json`，每 3 分钟将有流量的记录合并上报。状态、BBR 和配置仍每 30 秒同步一次。流量统计和额度判断通常会延迟约 3 分钟，断网时延迟会增加。节点重启后继续处理未结算的流量，未收到确认的批次沿用原编号重试。

总控通过 Cloudflare Cron Triggers 每 15 分钟清理一次超过 3 天的流量凭证，每次最多删除 500 条，保留累计流量。使用仓库中的 Wrangler 配置部署即可启用。此版本无需新增数据库迁移，旧节点需升级后才能合并上报。

---

## 🚀 部署指南 (Cloudflare Worker 主控)

### 方式一：Cloudflare 原生 Git 持续部署 (推荐，彻底免 API Token)

1. **准备 D1 数据库**：
   在 Cloudflare 控制台左侧点击 **D1 SQL Database** -> **Create database**（名称为 `sm-ui-db`），在 **Console** 中粘贴执行 `schema.sql` 完成初始化建表。
2. **在 Cloudflare 关联 GitHub 仓库**：
   * 打开 Cloudflare 控制台 -> **Workers & Pages** -> 选择 `sm-ui-worker`。
   * 进入 **Settings** -> **Builds** (构建) -> 点击 **Connect to Git** 绑定 `AkkunYo/sm-ui-worker` 仓库。
   * 构建设置：
     * **Build command**：`npm run build`
     * **Deploy command**：`node scripts/validate-deploy-config.js && npx wrangler deploy --config .wrangler.generated.jsonc`
     * **Root directory**：`/`
     * **Build variables**：添加 `D1_DATABASE_ID`，填入 `sm-ui-db` 的真实数据库 ID
3. **绑定 D1 数据库**：
   进入 Worker 项目设置 **Settings** -> **Bindings** -> 确认已有或添加 D1 绑定：
   * **Variable name**：`DB`
   * **D1 database**：选择 `sm-ui-db`
4. **一键自动持续交付**：
   后续本地任意 `git push origin main`，Cloudflare 云端原生容器秒级拉取、构建前端 Vue 3 SPA 并部署上线。彻底免去任何 Cloudflare API Token 与 GitHub Secrets 配置，纯净开源安全！

   > **注意**：
   > 1. push `main` 即触发上线：若有新增数据库迁移，请务必先本地执行 `npx wrangler d1 migrations apply sm-ui-db --remote` 后再 push。
   > 2. 版本号提交 push 后到 GitHub Actions 完成 `sm-node:<版本>` 镜像发布前，控制台生成的 Docker 接入命令会短暂指向尚未发布的镜像标签。

---

### 方式二：本地 Wrangler 命令行部署

```bash
# 1. 克隆代码并安装依赖
git clone https://github.com/AkkunYo/sm-ui-worker.git
cd sm-ui-worker
npm install

# 2. 创建 Cloudflare D1 数据库
npx wrangler d1 create sm-ui-db
# 记下终端输出的 database_id

# 3. 初始化数据库表结构
npx wrangler d1 execute sm-ui-db --remote --file=./schema.sql

# 4. 构建前端并发布到 Cloudflare（注入 D1_DATABASE_ID）
D1_DATABASE_ID=<你的 database_id> npm run deploy
```

---

## 🖥️ VPS 边缘节点接入 (Worker Nodes)

1. 准备 Linux VPS，在云安全组放行 SSH 端口和准备挂载的协议端口。
2. 在总控打开「节点主机 → 添加接入主机」，填写节点名称、公网 IP，选择所属租户和协议模板。
3. 点击「生成一键纳管指令」，选择 **Docker / Docker Compose / 二进制**，再点击「复制命令」。
4. 使用 root 或具备 sudo 权限的账号登录 VPS，粘贴整段命令执行一次。
5. 脚本提示安装完成后，等待约 30 秒，在总控确认节点在线、配置已应用，再刷新客户端订阅。

命令自动传递部署方式、总控地址、节点凭据和总控当前版本，安装脚本由当前总控的 `/install.sh` 提供。

脚本支持 Linux amd64/arm64，自动补齐下载工具及运行依赖。Docker/Compose 模式自动安装引擎和插件，二进制模式需要运行中的 systemd，由脚本创建服务。二进制和 Compose 插件下载后验证 SHA256。启动后等待 sing-box 应用总控配置，失败会返回非零退出码。

### 自动开启 TCP BBR

三种方式都在纳管成功后检查宿主机内核。若可用算法中没有 `bbr`，脚本会尝试加载 `tcp_bbr` 并重新检查。内核不支持或权限不足时跳过，不影响节点接入。无需固定 Ubuntu 版本。

脚本仅调整宿主机的默认 TCP 拥塞控制算法，保留原有队列调度设置。新建的 TCP 连接可使用 BBR，Hysteria 2 的 UDP 拥塞控制保持不变。脚本回读确认生效后写入 `/etc/sysctl.d/99-sm-node-bbr.conf`，模块化内核另写入 `/etc/modules-load.d/sm-node-bbr.conf`。遇到同名文件内容冲突时保留原文件，持久化失败时尝试恢复原算法。

在总控「节点主机 → 出口地址 / 延迟」下方查看最近一次心跳上报的 TCP 状态。在线节点显示「BBR 已开启」或「BBR 未开启」及当前算法，离线或停用节点显示上次上报值。旧版 sm-node 或无法读取内核设置时显示「BBR 未上报」。可在 VPS 执行 `sysctl -n net.ipv4.tcp_congestion_control` 核对当前值。

已有总控升级时先应用 D1 迁移 `0010_node_tcp_congestion_control.sql`，再部署总控和支持上报的 sm-node。仅升级节点程序不会修改宿主机 TCP 设置。

### 部署与维护

| 部署方式 | 持久化数据 | 管理方式 |
| --- | --- | --- |
| Docker | `/opt/sm-node/data` | `docker logs --tail 100 sm-node` |
| Docker Compose | `/opt/sm-node/data` | `docker compose -p sm-node -f /opt/sm-node/compose.yaml logs` |
| 二进制 | `/var/lib/sm-ui` | `journalctl -u sm-node -f` |

容器启用 host 网络、开机自启动和 `10m × 3` 日志轮转。Compose 文件保存至 `/opt/sm-node/compose.yaml`，凭据环境文件仅 root 可读。服务器需要能访问总控和 GitHub/GHCR，云安全组需要放行所选协议的端口。

相同命令可重复执行以恢复未完成的安装。检测到已有节点采用不同凭据、版本或部署方式时，会提示使用原部署方式管理。

已下载脚本时，也可直接传参执行。

```sh
sh install.sh --mode compose \
  --master-url 'https://smui.example.com' \
  --token '<节点凭据>' \
  --version '1.14.3-5'
```

旧的 `MASTER_URL=... NODE_TOKEN=... bash install.sh` 用法继续支持，默认采用二进制方式。通过 `SM_NODE_VERSION` 固定版本，省略时解析 GitHub 最新 release。

安装流程回归测试可执行 `npm run test:installer`，需要本机 Docker。测试在独立容器中运行安装脚本，并模拟包管理器、Docker、systemd 和下载服务。

2026-12-08 已在 Ubuntu 26.04（amd64）VPS 上完成二进制、Docker、Compose 三种方式的真机安装及重复执行验收。每种方式均通过 VLESS、Hysteria 2 的外部 HTTPS 连通测试。

`sm-node` 是单个二进制，已内置对应版本的 sing-box 核心（版本号前段即 sing-box 版本），启动后自动释放核心并连上总控，面板中对应主机即显示在线。

---

## 📄 开源许可证

本项目遵循 [MIT License](LICENSE) 开源协议。
