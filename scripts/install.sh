#!/bin/sh
# One installer for Docker, Compose and systemd. Legacy MASTER_URL/NODE_TOKEN
# environment-variable invocations still default to the binary installation.
set -eu
umask 077

fail() { printf '[sm-node] %s\n' "$*" >&2; exit 1; }
info() { printf '[sm-node] %s\n' "$*"; }

usage() {
  cat <<'HELP'
用法: sh install.sh --mode docker|compose|binary --master-url https://panel.example.com --token TOKEN --version 1.14.3-4

自动检测 Linux amd64/arm64、安装依赖、设置自启动并等待节点配置生效。
纳管成功后，内核支持时自动开启并持久化宿主机 TCP BBR，否则跳过。
Docker/Compose 数据目录为 /opt/sm-node/data，二进制沿用 /var/lib/sm-ui。
重复执行相同命令可恢复未完成的安装。已有不同凭据、版本或部署方式时退出。
兼容 MASTER_URL、NODE_TOKEN、SM_NODE_VERSION 环境变量，默认 binary 模式。
HELP
}

install_packages() {
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get -o DPkg::Lock::Timeout=120 update -qq
    apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends "$@"
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y "$@"
  elif command -v yum >/dev/null 2>&1; then
    yum install -y "$@"
  else
    fail "无法自动安装依赖，请使用 Debian/Ubuntu 或提供 dnf/yum 的 Linux 发行版。"
  fi
}

fetch() {
  curl --fail --location --silent --show-error --connect-timeout 15 --max-time 300 --retry 2 "$1" -o "$2"
}

ensure_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    info '安装 Docker...'
    if command -v apt-get >/dev/null 2>&1; then
      install_packages docker.io
      # Recent Ubuntu releases package the CLI separately from the daemon.
      command -v docker >/dev/null 2>&1 || install_packages docker-cli
    else
      fetch https://get.docker.com "$work/docker-install.sh"
      sh "$work/docker-install.sh"
    fi
  fi
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    systemctl enable --now docker
  fi
  docker info >/dev/null 2>&1 || fail 'Docker 服务不可用，请检查 systemctl status docker 后重试。'
}

ensure_compose() {
  if docker compose version >/dev/null 2>&1; then return; fi
  info '安装 Docker Compose 插件...'
  compose_url=$(curl -fLsS --connect-timeout 15 --max-time 30 --retry 2 -o /dev/null -w '%{url_effective}' https://github.com/docker/compose/releases/latest)
  compose_tag=${compose_url##*/}
  printf '%s\n' "$compose_tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || fail '无法解析 Compose 发布版本。'
  compose_asset="docker-compose-$machine"
  compose_base="https://github.com/docker/compose/releases/download/$compose_tag"
  fetch "$compose_base/$compose_asset" "$work/$compose_asset"
  fetch "$compose_base/$compose_asset.sha256" "$work/compose.sha256"
  verify_checksum "$work/$compose_asset" "$(awk 'NR==1 {print $1}' "$work/compose.sha256")"
  install -d -m 0755 /usr/local/lib/docker/cli-plugins
  install -m 0755 "$work/$compose_asset" /usr/local/lib/docker/cli-plugins/docker-compose
  docker compose version >/dev/null 2>&1 || fail 'Compose 插件安装失败。'
}

verify_checksum() {
  expected=$2
  printf '%s\n' "$expected" | grep -Eq '^[0-9a-fA-F]{64}$' || fail '下载文件缺少有效的 SHA256 校验值。'
  actual=$(sha256sum "$1" | cut -d ' ' -f 1)
  [ "$actual" = "$expected" ] || fail '下载文件 SHA256 校验失败，请重新执行安装命令。'
}

install_container() {
  ensure_docker
  if systemctl cat sm-node.service >/dev/null 2>&1; then
    fail '已有 sm-node systemd 服务，请使用原部署方式管理，避免重复启动。'
  fi
  image="ghcr.io/akkunyo/sm-node:$version"
  if docker container inspect sm-node > "$work/container.json" 2>/dev/null; then
    # Reuse only an identical node, including its bind mount and deployment mode.
    jq -e --arg image "$image" --arg master "MASTER_URL=$master" --arg token "NODE_TOKEN=$token" --arg mode "$mode" '
      .[0] | .Config.Image == $image and .HostConfig.NetworkMode == "host"
      and (.Config.Env | index($master) != null and index($token) != null)
      and all(.Config.Env[]; (startswith("BASE_DIR=") | not) or . == "BASE_DIR=/var/lib/sm-ui")
      and any(.Mounts[]; .Type == "bind" and .Destination == "/var/lib/sm-ui")
      and (if $mode == "compose" then .Config.Labels["com.docker.compose.project"] == "sm-node"
           else (.Config.Labels["com.docker.compose.project"] // "") == "" end)
    ' "$work/container.json" >/dev/null || fail '已存在不同配置的 sm-node 容器，请使用原安装方式管理。'
    data_dir=$(jq -r '.[0].Mounts[] | select(.Destination == "/var/lib/sm-ui") | .Source' "$work/container.json")
    docker start sm-node >/dev/null
    info '已复用现有节点容器，检查运行状态...'
    return
  fi
  pgrep -x sm-node >/dev/null && fail '发现独立运行的 sm-node 进程，请先检查其管理方式。'
  if [ "$mode" = compose ]; then ensure_compose; fi
  # Pull before changing local configuration, so download failures are safe to retry.
  docker pull "$image"
  install -d -m 0700 /opt/sm-node "$data_dir"
  install -m 0600 "$work/node.env" /opt/sm-node/node.env
  if [ "$mode" = docker ]; then
    docker run -d --name sm-node --restart always --network host \
      --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
      --mount "type=bind,source=$data_dir,target=/var/lib/sm-ui" \
      --env-file /opt/sm-node/node.env "$image" >/dev/null
  else
    cat > "$work/compose.yaml" <<COMPOSE
services:
  sm-node:
    image: $image
    container_name: sm-node
    restart: always
    network_mode: host
    env_file:
      - /opt/sm-node/node.env
    volumes:
      - $data_dir:/var/lib/sm-ui
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
COMPOSE
    install -m 0600 "$work/compose.yaml" /opt/sm-node/compose.yaml
    docker compose --project-name sm-node -f /opt/sm-node/compose.yaml up -d
  fi
}

install_binary() {
  [ -d /run/systemd/system ] || fail '二进制方式需要运行中的 systemd。'
  if command -v docker >/dev/null 2>&1; then
    docker info >/dev/null 2>&1 || fail 'Docker 不可用，无法检查是否已有节点容器。请先启动 Docker 再重试。'
    if docker container inspect sm-node >/dev/null 2>&1; then
      fail '已有 sm-node 容器，请使用原部署方式管理，避免重复启动。'
    fi
  fi
  if systemctl cat sm-node.service >/dev/null 2>&1; then
    if ! cmp -s "$work/node.env" /etc/sm-node.env; then
      # Earlier installers put these environment entries directly in the unit.
      systemctl cat sm-node.service > "$work/existing.service"
      if ! grep -Fxq "Environment=\"MASTER_URL=$master\"" "$work/existing.service" ||
        ! grep -Fxq "Environment=\"NODE_TOKEN=$token\"" "$work/existing.service" ||
        ! grep -Fxq "Environment=\"BASE_DIR=$data_dir\"" "$work/existing.service"; then
        fail '已有不同配置的 sm-node 服务，请使用原安装方式管理。'
      fi
    fi
    /usr/local/bin/sm-node -version | grep -Fq "sm-node version $version (" || fail '已有不同版本的 sm-node 服务。'
    systemctl enable --now sm-node
    info '已复用现有节点服务，检查运行状态...'
    return
  fi
  pgrep -x sm-node >/dev/null && fail '发现独立运行的 sm-node 进程，请先检查其管理方式。'
  info "下载 sm-node $version ($arch)..."
  asset="sm-node-linux-$arch.tar.gz"
  release_url="https://github.com/AkkunYo/sm-ui-worker/releases/download/v$version"
  fetch "$release_url/$asset" "$work/$asset"
  fetch "$release_url/sha256sums.txt" "$work/sha256sums.txt"
  verify_checksum "$work/$asset" "$(awk -v name="$asset" '$2 == name {print $1}' "$work/sha256sums.txt")"
  tar -xzf "$work/$asset" -C "$work" sm-node
  if [ ! -f "$work/sm-node" ] || [ -L "$work/sm-node" ]; then
    fail '发布包中缺少 sm-node 可执行文件。'
  fi
  chmod 0755 "$work/sm-node"
  "$work/sm-node" -version | grep -Fq "sm-node version $version (" || fail '下载的 sm-node 版本与请求版本不一致。'
  install -d -m 0700 "$data_dir"
  install -m 0755 "$work/sm-node" /usr/local/bin/sm-node
  install -m 0600 "$work/node.env" /etc/sm-node.env
  cat > /etc/systemd/system/sm-node.service <<SERVICE
[Unit]
Description=SM-UI Node Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=$data_dir
EnvironmentFile=/etc/sm-node.env
ExecStart=/usr/local/bin/sm-node
Restart=always
RestartSec=5
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
SERVICE
  chmod 0644 /etc/systemd/system/sm-node.service
  systemctl daemon-reload
  systemctl enable --now sm-node
}

core_running() {
  if [ "$mode" = binary ]; then
    systemctl is-active --quiet sm-node && pgrep -P "$(systemctl show sm-node -p MainPID --value)" -x sing-box >/dev/null
  else
    docker top sm-node -eo pid,comm 2>/dev/null | awk '$2 == "sing-box" { found=1 } END { exit !found }'
  fi
}

bbr_available() {
  sysctl -n net.ipv4.tcp_available_congestion_control 2>/dev/null |
    grep -Eq '(^|[[:space:]])bbr([[:space:]]|$)'
}

# Publish complete drop-ins without replacing local edits or following symlinks.
ensure_bbr_file() (
  target=$1
  [ ! -L "$target" ] || return 1
  if [ -e "$target" ]; then
    [ -f "$target" ] && printf '%s\n' "$2" | cmp -s - "$target"
    return
  fi
  [ -d "${target%/*}" ] || mkdir -m 0755 "${target%/*}" || return 1
  tmp=$(mktemp "$target.XXXXXX") || return 1
  trap 'rm -f "$tmp"' EXIT
  printf '%s\n' "$2" > "$tmp" && chmod 0644 "$tmp" && ln -T "$tmp" "$target"
)

persist_bbr() {
  modules=/etc/modules-load.d/sm-node-bbr.conf
  added_module=false
  if [ "$modular" = true ]; then
    if [ ! -e "$modules" ]; then added_module=true; fi
    ensure_bbr_file "$modules" tcp_bbr || return 1
  fi
  if ! ensure_bbr_file /etc/sysctl.d/99-sm-node-bbr.conf "$key = bbr"; then
    if [ "$added_module" = true ]; then rm -f "$modules"; fi
    return 1
  fi
}

configure_bbr() (
  key=net.ipv4.tcp_congestion_control
  previous=$(sysctl -n "$key" 2>/dev/null) || previous=''
  if [ -z "$previous" ]; then
    info '无法读取 TCP 拥塞控制算法，跳过 BBR。'
    return
  fi
  modular=false
  if [ "$previous" != bbr ] && ! bbr_available; then
    # Some kernels only list BBR after its module has been loaded.
    modprobe tcp_bbr >/dev/null 2>&1 || true
    if ! bbr_available; then
      info '内核未提供可用的 tcp_bbr，跳过 BBR。'
      return
    fi
    modular=true
  elif [ -f /sys/module/tcp_bbr/initstate ]; then
    modular=true
  fi
  if [ "$previous" != bbr ] && ! sysctl -w "$key=bbr" >/dev/null 2>&1; then
    info '无法设置 TCP 拥塞控制算法，跳过 BBR。'
    return
  fi
  if [ "$(sysctl -n "$key" 2>/dev/null)" = bbr ] && persist_bbr; then
    info 'TCP BBR 已开启并写入开机配置。'
    return
  fi
  info 'BBR 生效检查或持久化失败，保留原有配置。'
  if [ "$previous" != bbr ]; then
    sysctl -w "$key=$previous" >/dev/null 2>&1 || info "恢复 TCP 算法 $previous 失败，请检查 $key。"
  fi
)

wait_for_config() {
  info '等待节点接入并应用总控配置（最多 90 秒）...'
  attempt=0
  while [ "$attempt" -lt 45 ]; do
    if core_running && jq -e '
      .desired_state == "active" and .applied_config_version > 0
      and (.applied_config_hash | length > 0) and ((.last_apply_error // "") == "")
    ' "$data_dir/agent-state.json" >/dev/null 2>&1; then
      configure_bbr || info 'BBR 配置未完成，继续纳管。'
      info "安装完成，sm-node $version 已启动，sing-box 已应用总控配置。"
      info "数据目录 $data_dir"
      if [ "$mode" = binary ]; then
        info '查看日志可执行 journalctl -u sm-node -f'
      else
        info '查看日志可执行 docker logs --tail 100 sm-node'
      fi
      info '总控会在下一次心跳（约 30 秒）显示最新状态。请在云安全组放行所选协议端口。'
      return
    fi
    attempt=$((attempt + 1))
    sleep 2
  done
  fail '纳管未完成。请检查总控地址、节点凭据和服务日志，修正后可重新执行同一命令。'
}

main() {
  mode=binary
  master=${MASTER_URL:-}
  token=${NODE_TOKEN:-}
  version=${SM_NODE_VERSION:-}
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -h|--help) usage; return ;;
      --mode|--master-url|--token|--version)
        if [ "$#" -lt 2 ] || [ -z "$2" ]; then
          fail "$1 缺少参数值。"
        fi
        case "$1" in
          --mode) mode=$2 ;;
          --master-url) master=$2 ;;
          --token) token=$2 ;;
          --version) version=$2 ;;
        esac
        shift 2 ;;
      *) fail "未知参数 $1，请使用 --help。" ;;
    esac
  done
  case "$mode" in docker|compose|binary) ;; *) fail '部署方式必须为 docker、compose 或 binary。' ;; esac
  master=${master%/}
  case "$master$version" in *'
'*) fail '地址和版本不能包含换行。' ;; esac
  printf '%s\n' "$master" | grep -Eq '^https?://(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(:[0-9]{1,5})?$' || fail '总控地址须为 HTTP/HTTPS 域名或 IP，可附加端口。'
  case "$token" in ''|*[!a-zA-Z0-9_-]*) fail '缺少或无效的 NODE_TOKEN / --token。' ;; esac
  version=${version#v}
  if [ -n "$version" ]; then
    printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$' || fail '版本格式应为 1.14.3-4（可带 v 前缀）。'
  fi
  [ "$(uname -s)" = Linux ] || fail '安装脚本仅支持 Linux。'
  case "$(uname -m)" in
    x86_64) arch=amd64; machine=linux-x86_64 ;;
    aarch64|arm64) arch=arm64; machine=linux-aarch64 ;;
    *) fail '仅支持 amd64 和 arm64 架构。' ;;
  esac
  if [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || fail '请使用 root 或具备 sudo 权限的账号执行。'
    [ -f "$0" ] || fail '通过管道运行脚本时，请使用 sudo -E sh。'
    if [ -n "$version" ]; then
      exec sudo sh "$0" --mode "$mode" --master-url "$master" --token "$token" --version "$version"
    fi
    exec sudo sh "$0" --mode "$mode" --master-url "$master" --token "$token"
  fi

  packages=''
  for dependency in curl jq tar sha256sum flock pgrep; do
    if ! command -v "$dependency" >/dev/null 2>&1; then
      case "$dependency" in
        sha256sum) package=coreutils ;;
        flock) package=util-linux ;;
        pgrep)
          package=procps-ng
          if command -v apt-get >/dev/null 2>&1; then package=procps; fi ;;
        *) package=$dependency ;;
      esac
      packages="$packages $package"
    fi
  done
  if [ ! -f /etc/ssl/certs/ca-certificates.crt ] && [ ! -f /etc/pki/tls/certs/ca-bundle.crt ]; then
    packages="$packages ca-certificates"
  fi
  if [ -n "$packages" ]; then
    info '安装下载、校验及状态检查依赖...'
    # Package names are selected from the fixed list above.
    # shellcheck disable=SC2086
    install_packages $packages
  fi
  # Serialize installers after dependency bootstrapping (package managers have their own locks).
  exec 9>/run/sm-node-install.lock
  flock -n 9 || fail '已有节点安装任务正在运行，请等待完成。'
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  if [ -z "$version" ]; then
    release=$(curl -fLsS --connect-timeout 15 --max-time 30 --retry 2 -o /dev/null -w '%{url_effective}' https://github.com/AkkunYo/sm-ui-worker/releases/latest)
    version=${release##*/}
    version=${version#v}
    printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$' || fail '无法解析 sm-node 发布版本。'
  fi
  info "安装方式 $mode，版本 $version，架构 $arch"
  data_dir=/opt/sm-node/data
  runtime_dir=/var/lib/sm-ui
  [ "$mode" != binary ] || data_dir=$runtime_dir
  printf 'MASTER_URL=%s\nNODE_TOKEN=%s\nBASE_DIR=%s\n' "$master" "$token" "$runtime_dir" > "$work/node.env"
  if [ "$mode" = binary ]; then install_binary; else install_container; fi
  wait_for_config
}

main "$@"
