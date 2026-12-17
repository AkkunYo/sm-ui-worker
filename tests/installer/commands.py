#!/usr/local/bin/python3
"""System command doubles inside a disposable container, running the real installer."""
import hashlib
import fcntl
import gzip
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile

FIXTURE = Path('/fixtures/commands.py')
CONTAINER = Path('/tmp/container.json')
CALLS = Path('/tmp/calls.jsonl')
ALGORITHM = Path('/tmp/tcp_congestion_control')
MODULE = Path('/tmp/tcp_bbr_loaded')
BBR_SYSCTL = '/etc/sysctl.d/99-sm-node-bbr.conf'
BBR_MODULE = '/etc/modules-load.d/sm-node-bbr.conf'
VERSION = '1.14.3-2'
TOKEN = 'test-node-token'
MASTER = 'https://panel.example.com'


def environment(path):
    return dict(line.split('=', 1) for line in Path(path).read_text().splitlines())


def ready(path):
    if os.getenv('NO_STATE'):
        return
    path = Path(path)
    path.mkdir(parents=True, exist_ok=True)
    (path / 'agent-state.json').write_text(json.dumps({
        'desired_state': 'active', 'applied_config_version': 1,
        'applied_config_hash': 'test-hash', 'last_apply_error': ''
    }))


def container(compose=False):
    env = environment('/opt/sm-node/node.env')
    labels = {'com.docker.compose.project': 'sm-node'} if compose else {}
    data = [{'Config': {'Image': 'ghcr.io/akkunyo/sm-node:' + VERSION,
                        'Env': [k + '=' + v for k, v in env.items()], 'Labels': labels},
             'HostConfig': {'NetworkMode': 'host'},
             'Mounts': [{'Type': 'bind', 'Source': '/opt/sm-node/data', 'Destination': '/var/lib/sm-ui'}]}]
    CONTAINER.write_text(json.dumps(data))
    ready('/opt/sm-node/data')


def agent_archive():
    data = ('#!/bin/sh\necho "sm-node version ' + VERSION + ' (commit: fixture, built: fixture)"\n').encode()
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w') as tar:
        entry = tarfile.TarInfo('sm-node')
        entry.size = len(data)
        entry.mode = 0o755
        tar.addfile(entry, io.BytesIO(data))
    return gzip.compress(output.getvalue(), mtime=0)


def curl(args):
    url = next(a for a in args if a.startswith('https://'))
    dest = args[args.index('-o') + 1]
    if os.getenv('FAIL_DOWNLOAD'):
        return 22
    if url.endswith('/latest'):
        print(url.replace('/latest', '/tag/v2.39.4' if 'docker/compose' in url else '/tag/v' + VERSION), end='')
        return 0
    if 'docker/compose' in url:
        binary = b'#!/bin/sh\necho "Docker Compose version v2.39.4"\n'
        data = (hashlib.sha256(binary).hexdigest() + '  docker-compose-linux-aarch64\n').encode() if url.endswith('.sha256') else binary
    elif url.endswith('sha256sums.txt'):
        checksum = '0' * 64 if os.getenv('BAD_CHECKSUM') else hashlib.sha256(agent_archive()).hexdigest()
        data = ''.join(checksum + '  sm-node-linux-' + arch + '.tar.gz\n' for arch in ('amd64', 'arm64')).encode()
    else:
        data = agent_archive()
    Path(dest).write_bytes(data)
    return 0


def docker(args):
    if args[0] == 'info':
        return 1 if os.getenv('BROKEN_DOCKER') else 0
    if args[:2] == ['container', 'inspect']:
        if not CONTAINER.exists():
            return 1
        print(CONTAINER.read_text())
    elif args[0] == 'compose':
        if args[1] == 'version':
            return int(bool(os.getenv('MISSING_COMPOSE')) and not Path('/usr/local/lib/docker/cli-plugins/docker-compose').exists())
        assert args[1:] == ['--project-name', 'sm-node', '-f', '/opt/sm-node/compose.yaml', 'up', '-d']
        container(compose=True)
    elif args[0] == 'run':
        if os.getenv('FAIL_CREATE_ONCE') and not Path('/tmp/create-failed').exists():
            Path('/tmp/create-failed').touch()
            return 1
        assert '--network' in args and args[args.index('--network') + 1] == 'host'
        assert args[args.index('--restart') + 1] == 'always'
        assert 'max-size=10m' in args and 'max-file=3' in args
        container()
    elif args[0] == 'top':
        # Docker requires a PID field to match host processes to the container.
        if args[-1] != 'pid,comm':
            print("Couldn't find PID field in ps output", file=sys.stderr)
            return 1
        if CONTAINER.exists() and not os.getenv('CORE_FAIL'):
            print('PID COMMAND\n1000 sm-node\n1001 sing-box')
    elif args[0] in ('pull', 'start'):
        pass
    else:
        raise AssertionError(args)
    return 0


def systemctl(args):
    service = Path('/etc/systemd/system/sm-node.service')
    if args[0] == 'cat':
        if service.exists():
            print(service.read_text())
            return 0
        return 1
    if args[:2] == ['enable', '--now'] and args[-1] == 'sm-node':
        ready('/var/lib/sm-ui')
    if args[0] == 'show':
        print('4242')
    return 0


def sysctl(args):
    if os.getenv('NO_SYSCTL'):
        return 1
    key = 'net.ipv4.tcp_congestion_control'
    if args == ['-n', key]:
        print(ALGORITHM.read_text())
    elif args == ['-n', 'net.ipv4.tcp_available_congestion_control']:
        available = os.getenv('BBR') == 'builtin' or MODULE.exists()
        print('reno cubic bbr' if available else 'reno cubic bbr2')
    elif args[0] == '-w':
        assert args[1] in [key + '=bbr', key + '=cubic']
        if os.getenv('DENY_SYSCTL'):
            return 1
        if not os.getenv('IGNORE_SYSCTL'):
            ALGORITHM.write_text(args[1].split('=')[1])
    else:
        raise AssertionError(args)
    return 0


def run():
    CALLS.touch()
    ALGORITHM.write_text(os.getenv('INITIAL_ALGORITHM', 'cubic'))
    if os.getenv('CUSTOM_SYSCTL'):
        Path(BBR_SYSCTL).parent.mkdir(parents=True, exist_ok=True)
        Path(BBR_SYSCTL).write_text('# administrator settings\n')
    for name in ['curl', 'systemctl', 'pgrep', 'sleep', 'apt-get', 'docker', 'sysctl', 'modprobe']:
        target = Path('/usr/local/bin') / name
        if name == 'docker' and os.getenv('MISSING_ENGINE'):
            continue
        target.symlink_to(FIXTURE)
    Path('/run/systemd/system').mkdir(parents=True, exist_ok=True)
    args = sys.argv[2:]
    if os.getenv('TEST_ARCH'):
        Path('/usr/local/bin/uname').symlink_to(FIXTURE)
    if os.getenv('LOCK_HELD'):
        lock = open('/run/sm-node-install.lock', 'w')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if os.getenv('LEGACY_SERVICE'):
        unit = '\n'.join('Environment="' + key + '=' + value + '"' for key, value in {
            'MASTER_URL': MASTER, 'NODE_TOKEN': TOKEN, 'BASE_DIR': '/var/lib/sm-ui'
        }.items())
        Path('/etc/systemd/system/sm-node.service').write_text(unit)
        binary = Path('/usr/local/bin/sm-node')
        binary.write_text('#!/bin/sh\necho "sm-node version ' + VERSION + ' (commit: legacy)"\n')
        binary.chmod(0o755)
    if os.getenv('EXISTING_OTHER'):
        CONTAINER.write_text(json.dumps([{'Config': {'Image': 'other-image'}, 'Mounts': []}]))
    if os.getenv('EXISTING_NATIVE'):
        Path('/etc/systemd/system/sm-node.service').write_text('old service sentinel')
    outcomes = []
    for _ in range(int(os.getenv('REPEATS', '1'))):
        outcomes.append(subprocess.run(['sh', '/installer.sh', *args]).returncode)
    paths = ['/etc/sm-node.env', '/etc/systemd/system/sm-node.service', '/opt/sm-node/node.env', '/opt/sm-node/compose.yaml',
             BBR_SYSCTL, BBR_MODULE]
    files = {path: {'mode': oct(Path(path).stat().st_mode & 0o777), 'content': Path(path).read_text()}
             for path in paths if Path(path).exists()}
    calls = [json.loads(line) for line in CALLS.read_text().splitlines()]
    print('RESULT=' + json.dumps({'outcomes': outcomes, 'files': files, 'calls': calls,
                                'algorithm': ALGORITHM.read_text(),
                                'container': json.loads(CONTAINER.read_text()) if CONTAINER.exists() else None}))
    return outcomes[-1]


if Path(sys.argv[0]).name == 'commands.py':
    sys.exit(run())
name = Path(sys.argv[0]).name
args = sys.argv[1:]
with CALLS.open('a') as stream:
    stream.write(json.dumps([name, *args]) + '\n')
if name == 'uname':
    print('Linux' if args == ['-s'] else os.environ['TEST_ARCH'])
    sys.exit(0)
if name == 'curl':
    sys.exit(curl(args))
if name == 'docker':
    sys.exit(docker(args))
if name == 'systemctl':
    sys.exit(systemctl(args))
if name == 'sysctl':
    sys.exit(sysctl(args))
if name == 'modprobe':
    assert args == ['tcp_bbr']
    if os.getenv('BBR') == 'module':
        MODULE.touch()
    sys.exit(0 if os.getenv('BBR') in ('module', 'unregistered') else 1)
if name == 'apt-get' and 'docker.io' in args:
    Path('/usr/local/bin/docker').symlink_to(FIXTURE)
if name == 'pgrep':
    if args == ['-x', 'sm-node']:
        sys.exit(0 if os.getenv('ORPHAN_NODE') else 1)
    sys.exit(1 if os.getenv('CORE_FAIL') else 0)
sys.exit(0)
