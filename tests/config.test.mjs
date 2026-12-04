import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, existsSync, linkSync, readFileSync, statSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { defaultConfig, ensureRuntimeState, loadConfig } from '../src/config.ts';

test('default configuration enables the loopback web host on port 3052', () => {
  assert.deepEqual(defaultConfig('/home/demo').rest, { enabled: true, port: 3052 });
  assert.equal('roomIdentity' in defaultConfig('/home/demo'), false);
});

test('protected configuration preserves only explicit supported REST hosts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-config-rest-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const base = {
    version: 1,
    stateDir: join(dir, 'state'),
    rest: { enabled: true, port: 3052 },
  };

  writeFileSync(path, JSON.stringify(base), { mode: 0o600 });
  assert.deepEqual(loadConfig({ OURS_COWORK_CONFIG: path }).rest, base.rest);

  for (const host of ['127.0.0.1', '0.0.0.0']) {
    writeFileSync(path, JSON.stringify({
      ...base, rest: { ...base.rest, host },
    }), { mode: 0o600 });
    assert.deepEqual(loadConfig({ OURS_COWORK_CONFIG: path }).rest, {
      ...base.rest, host,
    });
  }

  for (const host of ['localhost', '192.168.1.20']) {
    writeFileSync(path, JSON.stringify({
      ...base, rest: { ...base.rest, host },
    }), { mode: 0o600 });
    assert.throws(() => loadConfig({ OURS_COWORK_CONFIG: path }), /invalid cowork config/i);
  }
});

test('removed room identity naming configuration is rejected', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-config-room-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const base = {
    version: 1,
    stateDir: join(dir, 'state'),
    rest: { enabled: false, port: 3052 },
  };

  writeFileSync(path, JSON.stringify(base), { mode: 0o600 });
  assert.equal('roomIdentity' in loadConfig({ OURS_COWORK_CONFIG: path }), false);

  for (const nameMode of ['stable_id', 'friendly']) {
    writeFileSync(path, JSON.stringify({ ...base, roomIdentity: { nameMode } }), { mode: 0o600 });
    assert.throws(() => loadConfig({ OURS_COWORK_CONFIG: path }), /invalid cowork config/i);
  }
});

test('runtime state does not create or expose a management token', (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'cowork-runtime-no-token-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const config = { ...defaultConfig('/home/demo'), stateDir };

  const runtime = ensureRuntimeState(config);

  assert.equal('tokenPath' in runtime, false);
  assert.equal('token' in runtime, false);
  assert.equal(existsSync(join(stateDir, 'management-token')), false);
});

test('an explicitly disabled REST configuration remains disabled', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-config-disabled-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({
    version: 1,
    stateDir: join(dir, 'state'),
    rest: { enabled: false, port: 3052 },
  }), { mode: 0o600 });

  const config = loadConfig({ OURS_COWORK_CONFIG: path });

  assert.deepEqual(config.rest, { enabled: false, port: 3052 });
});

 test('hardlinked config loads without changing either path', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-config-linked-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json'), alias = join(dir, 'config-alias.json');
  const text = JSON.stringify({ version: 1, stateDir: join(dir, 'state'), rest: { enabled: false, port: 3052 } });
  writeFileSync(path, text, { mode: 0o600 }); linkSync(path, alias);
  assert.equal(loadConfig({ OURS_COWORK_CONFIG: path }).stateDir, join(dir, 'state'));
  assert.equal(loadConfig({ OURS_COWORK_CONFIG: alias }).rest.enabled, false);
  assert.equal(readFileSync(alias, 'utf8'), text);
  assert.equal(statSync(alias).ino, statSync(path).ino);
  assert.equal(statSync(alias).mode & 0o777, 0o600);
 });

test('existing config and runtime directories accept ordinary shared modes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-config-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json'), stateDir = join(dir, 'state');
  mkdirSync(stateDir); mkdirSync(join(stateDir, 'rooms'));
  chmodSync(stateDir, 0o775); chmodSync(join(stateDir, 'rooms'), 0o755);
  writeFileSync(path, JSON.stringify({ version: 1, stateDir, rest: { enabled: false, port: 3052 } })); chmodSync(path, 0o666);
  const config = loadConfig({ OURS_COWORK_CONFIG: path }); ensureRuntimeState(config);
  assert.equal(statSync(path).mode & 0o777, 0o666);
  assert.equal(statSync(stateDir).mode & 0o777, 0o775);
});
