import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { buildInstallCommand } from '../src/install-command.js'

const options = { origin: 'https://ui.example.com', scheme: 'https', host: 'panel.example.com:8443', token: 'node-token', version: 'v1.14.3-2', mode: 'docker' }

for (const mode of ['docker', 'compose', 'binary']) {
  test(`${mode}: copied command passes literal arguments and cleans up its downloaded script`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'sm-install-command-'))
    try {
      const token = `quoted'$(touch ${dir}/injected); token`
      const payload = '#!/bin/sh\nprintf "%s\\n" "$0" "$@" > "$CAPTURE"\n'
      writeFileSync(join(dir, 'payload'), payload)
      writeFileSync(join(dir, 'curl'), '#!/bin/sh\nfor arg; do previous=$last; last=$arg; done\ncp "$PAYLOAD" "$last"\n', { mode: 0o700 })
      const result = spawnSync('sh', ['-c', buildInstallCommand({ ...options, mode, token })], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CAPTURE: join(dir, 'args'), PAYLOAD: join(dir, 'payload') }, encoding: 'utf8'
      })
      assert.equal(result.status, 0, result.stderr)
      const [script, ...args] = readFileSync(join(dir, 'args'), 'utf8').trimEnd().split('\n')
      assert.deepEqual(args, ['--mode', mode, '--master-url', 'https://panel.example.com:8443', '--token', token, '--version', '1.14.3-2'])
      assert.equal(existsSync(script), false)
      assert.equal(existsSync(join(dir, 'injected')), false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
}

test('a partial download is never executed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sm-install-failure-'))
  try {
    writeFileSync(join(dir, 'curl'), '#!/bin/sh\nfor arg; do last=$arg; done\nprintf \'touch "%s"\\n\' "$MARKER" > "$last"\nexit 18\n', { mode: 0o700 })
    const result = spawnSync('sh', ['-c', buildInstallCommand(options)], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, MARKER: join(dir, 'executed') }, encoding: 'utf8'
    })
    assert.notEqual(result.status, 0)
    assert.equal(existsSync(join(dir, 'executed')), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('invalid controller addresses and unavailable versions cannot produce an install command', () => {
  for (const host of ['bad host', 'panel.example.com/path', '$(whoami)', 'user@panel.example.com', 'host:99999']) {
    assert.throws(() => buildInstallCommand({ ...options, host }))
  }
  for (const version of ['', 'latest', '1.14.3; echo test']) {
    assert.throws(() => buildInstallCommand({ ...options, version }))
  }
  assert.match(buildInstallCommand({ ...options, host: '[2001:db8::1]:8443', scheme: 'http' }), /http:\/\/\[2001:db8::1\]:8443/)
})
