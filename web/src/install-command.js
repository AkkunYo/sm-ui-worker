const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`

export function buildInstallCommand({ origin, scheme, host, token, version, mode }) {
  if (!['docker', 'compose', 'binary'].includes(mode)) throw new Error('请选择部署方式')
  if (!['http', 'https'].includes(scheme)) throw new Error('请选择 HTTP 或 HTTPS')
  if (!/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i.test(host.trim())) {
    throw new Error('总控地址应为域名或 IP，可附加端口')
  }
  const master = new URL(`${scheme}://${host.trim()}`)
  const release = version.replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+-\d+$/.test(release)) throw new Error('总控版本未加载，请刷新后重试')
  if (!token) throw new Error('节点凭据未加载，请重新打开安装窗口')

  // Download completely before executing, with wget as a fallback on minimal VPS images.
  const bootstrap = `set -e
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    as_root apt-get update -qq
    as_root apt-get install -y curl ca-certificates
  elif command -v dnf >/dev/null 2>&1; then
    as_root dnf install -y curl ca-certificates
  else
    as_root yum install -y curl ca-certificates
  fi
fi
f=$(mktemp)
trap 'rm -f "$f"' EXIT
if command -v curl >/dev/null 2>&1; then
  curl -fLSs --connect-timeout 15 --max-time 60 --retry 2 "$1" -o "$f"
else
  wget -T 60 -qO "$f" "$1"
fi
shift
sh "$f" "$@"`
  return `sh -c ${shellQuote(bootstrap)} -- ${shellQuote(new URL('/install.sh', origin).href)} \\\n  --mode ${shellQuote(mode)} \\\n  --master-url ${shellQuote(master.origin)} \\\n  --token ${shellQuote(token)} \\\n  --version ${shellQuote(release)}`
}
