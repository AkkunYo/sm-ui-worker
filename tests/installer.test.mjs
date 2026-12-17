import assert from 'node:assert/strict';
import { test, before } from 'node:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parse } from 'yaml';

const image = 'sm-node-installer-test:local';
const bbrSysctl = '/etc/sysctl.d/99-sm-node-bbr.conf';
const bbrModule = '/etc/modules-load.d/sm-node-bbr.conf';
const bbrSetting = 'net.ipv4.tcp_congestion_control = bbr\n';
before(() => {
  const result = spawnSync('docker', ['build', '-t', image, 'tests/installer'], { encoding: 'utf8', timeout: 300000 });
  assert.equal(result.status, 0, result.stderr);
});

function install(mode, env = {}, args = []) {
  const result = spawnSync('docker', ['run', '--rm', '--network', 'none',
    '-v', `${resolve('scripts/install.sh')}:/installer.sh:ro`,
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), image,
    ...(mode ? ['--mode', mode, '--master-url', 'https://panel.example.com', '--token', 'test-node-token', '--version', 'v1.14.3-2'] : []), ...args
  ], { encoding: 'utf8', timeout: 60000 });
  const line = result.stdout?.split('\n').find(line => line.startsWith('RESULT='));
  assert.ok(line, `${result.error || ''}\n${result.stdout}\n${result.stderr}`);
  return { ...JSON.parse(line.slice(7)), status: result.status, output: result.stdout + result.stderr };
}

for (const mode of ['docker', 'compose', 'binary']) {
  test(`${mode}: installs and retries without duplicating the node`, () => {
    const result = install(mode, { REPEATS: 2, BBR: 'module' });
    assert.deepEqual(result.outcomes, [0, 0], result.output);
    assert.equal(result.algorithm, 'bbr');
    assert.deepEqual(result.files[bbrSysctl], { mode: '0o644', content: bbrSetting });
    assert.deepEqual(result.files[bbrModule], { mode: '0o644', content: 'tcp_bbr\n' });
    assert.equal(result.calls.filter(c => c[0] === 'modprobe').length, 1);
    assert.equal(result.calls.filter(c => c[0] === 'sysctl' && c[1] === '-w').length, 1);
    assert.equal(result.output.match(/TCP BBR 已开启/g)?.length, 2);
    assert.match(result.output, /sing-box 已应用总控配置/);
    assert.ok(!result.output.split('RESULT=')[0].includes('test-node-token'));
    if (mode === 'binary') {
      assert.equal(result.files['/etc/sm-node.env'].mode, '0o600');
      assert.match(result.files['/etc/systemd/system/sm-node.service'].content, /EnvironmentFile=\/etc\/sm-node.env/);
      assert.match(result.files['/etc/sm-node.env'].content, /BASE_DIR=\/var\/lib\/sm-ui/);
    } else {
      assert.equal(result.files['/opt/sm-node/node.env'].mode, '0o600');
      assert.equal(result.calls.filter(c => c[0] === 'docker' && (c[1] === 'run' || c.includes('up'))).length, 1);
    }
    if (mode === 'compose') {
      const config = parse(result.files['/opt/sm-node/compose.yaml'].content).services['sm-node'];
      assert.equal(config.image, 'ghcr.io/akkunyo/sm-node:1.14.3-2');
      assert.equal(config.network_mode, 'host');
      assert.equal(config.restart, 'always');
      assert.equal(config.logging.options['max-size'], '10m');
    }
  });
  test(`${mode}: a running process without an applied config fails verification`, () => {
    const result = install(mode, { NO_STATE: 1 });
    assert.notEqual(result.status, 0);
    assert.match(result.output, /纳管未完成/);
    assert.ok(!result.calls.some(c => ['sysctl', 'modprobe'].includes(c[0])));
  });
}

for (const initial of ['cubic', 'bbr']) {
  test(`built-in BBR is persisted from ${initial} without requiring modprobe`, () => {
    const result = install('docker', { BBR: 'builtin', INITIAL_ALGORITHM: initial });
    assert.equal(result.status, 0, result.output);
    assert.equal(result.algorithm, 'bbr');
    assert.equal(result.files[bbrSysctl].content, bbrSetting);
    assert.ok(!result.calls.some(c => c[0] === 'modprobe'));
    assert.equal(result.calls.some(c => c[1] === '-w'), initial !== 'bbr');
  });
}

for (const env of [{ BBR: 'unsupported' }, { BBR: 'unregistered' }, { NO_SYSCTL: 1 },
  { BBR: 'module', DENY_SYSCTL: 1 }, { BBR: 'module', IGNORE_SYSCTL: 1 }]) {
  test(`unavailable BBR does not affect onboarding: ${JSON.stringify(env)}`, () => {
    const result = install('compose', env);
    assert.equal(result.status, 0, result.output);
    assert.equal(result.algorithm, 'cubic');
    assert.match(result.output, /跳过 BBR|BBR 生效检查或持久化失败/);
    assert.equal(result.files[bbrSysctl], undefined);
    assert.equal(result.files[bbrModule], undefined);
    if (env.BBR !== 'module') assert.ok(!result.calls.some(c => c[1] === '-w'));
  });
}

test('a conflicting sysctl file is preserved and BBR changes are rolled back', () => {
  const result = install('binary', { BBR: 'module', CUSTOM_SYSCTL: 1 });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.algorithm, 'cubic');
  assert.equal(result.files[bbrSysctl].content, '# administrator settings\n');
  assert.equal(result.files[bbrModule], undefined);
  assert.match(result.output, /持久化失败/);
});

test('missing Docker and Compose dependencies are installed automatically', () => {
  const result = install('compose', { MISSING_ENGINE: 1, MISSING_COMPOSE: 1 });
  assert.equal(result.status, 0, result.output);
  assert.ok(result.calls.some(c => c[0] === 'apt-get' && c.includes('docker.io')));
  assert.ok(result.calls.some(c => c[0] === 'curl' && c.some(a => a.includes('/docker/compose/'))));
});

test('a failed container create can be retried', () => {
  const result = install('docker', { FAIL_CREATE_ONCE: 1, REPEATS: 2 });
  assert.deepEqual(result.outcomes, [1, 0], result.output);
});

for (const failure of ['FAIL_DOWNLOAD', 'BAD_CHECKSUM']) {
  test(`binary: ${failure} does not install a service`, () => {
    const result = install('binary', { [failure]: 1 });
    assert.notEqual(result.status, 0);
    assert.equal(result.files['/etc/systemd/system/sm-node.service'], undefined);
  });
}

test('existing containers with different identities are preserved', () => {
  const result = install('docker', { EXISTING_OTHER: 1 });
  assert.notEqual(result.status, 0);
  assert.equal(result.container[0].Config.Image, 'other-image');
  assert.equal(result.calls.some(c => c[0] === 'docker' && ['run', 'rm', 'stop', 'start'].includes(c[1])), false);
});

test('existing native services prevent a second container deployment', () => {
  const result = install('compose', { EXISTING_NATIVE: 1 });
  assert.notEqual(result.status, 0);
  assert.equal(result.container, null);
  assert.equal(result.files['/etc/systemd/system/sm-node.service'].content, 'old service sentinel');
});

test('an unavailable Docker daemon fails before creating node files', () => {
  const result = install('docker', { BROKEN_DOCKER: 1 });
  assert.notEqual(result.status, 0);
  assert.equal(result.files['/opt/sm-node/node.env'], undefined);
});

for (const mode of ['docker', 'binary']) {
  test(`${mode}: an unmanaged sm-node process prevents a duplicate installation`, () => {
    const result = install(mode, { ORPHAN_NODE: 1 });
    assert.notEqual(result.status, 0);
    assert.match(result.output, /独立运行的 sm-node/);
    assert.deepEqual(result.files, {});
  });
}

test('legacy environment invocations and inline systemd credentials remain usable', () => {
  const result = install(null, { MASTER_URL: 'https://panel.example.com', NODE_TOKEN: 'test-node-token', SM_NODE_VERSION: 'v1.14.3-2', LEGACY_SERVICE: 1 });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /已复用现有节点服务/);
  assert.equal(result.calls.some(c => c[0] === 'curl'), false);
});

test('a legacy invocation with no version resolves the release before installation', () => {
  const result = install(null, { MASTER_URL: 'https://panel.example.com', NODE_TOKEN: 'test-node-token' });
  assert.equal(result.status, 0, result.output);
  assert.ok(result.calls.some(c => c.includes('https://github.com/AkkunYo/sm-ui-worker/releases/latest')));
});

test('amd64 downloads use the matching release asset', () => {
  const result = install('binary', { TEST_ARCH: 'x86_64' });
  assert.equal(result.status, 0, result.output);
  assert.ok(result.calls.some(c => c.some(a => a.endsWith('/sm-node-linux-amd64.tar.gz'))));
});

test('unsupported architectures fail before installing dependencies or files', () => {
  const result = install('binary', { TEST_ARCH: 'armv7l' });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.files, {});
});

test('concurrent installers cannot change the same node', () => {
  const result = install('docker', { LOCK_HELD: 1 });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /已有节点安装任务/);
  assert.deepEqual(result.files, {});
});

test('multiline arguments cannot inject environment-file settings', () => {
  const result = install('binary', {}, ['--master-url', 'https://panel.example.com\nNODE_TOKEN=other']);
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.files, {});
});

test('an applied config with a stopped core is not reported as a successful installation', () => {
  const result = install('binary', { CORE_FAIL: 1 });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /纳管未完成/);
});
