'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');
const { platformTarget, extractTarGz, pickPlatformFile, verifyIntegrity, withLock, readCurrent, tsdkDir } = require('../lib/tsrs');

function entry(name, data = '', type = '0') {
  const body = Buffer.from(data);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write('0000644\0', 100);
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write(type, 156);
  header.write('ustar\0', 257);
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tgz = (...entries) => zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsrs-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('maps platforms to the targets tsrs publishes', () => {
  assert.equal(platformTarget('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(platformTarget('darwin', 'x64'), 'darwin-x64');
  assert.equal(platformTarget('linux', 'x64', false), 'linux-x64-gnu');
  assert.equal(platformTarget('linux', 'arm64', true), 'linux-arm64-musl');
  assert.equal(platformTarget('win32', 'arm64'), 'win32-arm64');
  assert.equal(platformTarget('linux', 'ia32', false), null);
  assert.equal(platformTarget('freebsd', 'x64'), null);
});

test('extracts the binary as tsgo plus lib files, and nothing else', (t) => {
  const dir = tmpDir(t);
  const archive = tgz(
    entry('package/', '', '5'),
    entry('package/package.json', '{"name":"@tsrs/x","bin":{"tsgo":"x"}}'),
    entry('package/tsrs', 'BINARY'),
    entry('package/lib.d.ts', 'LIB'),
    entry('package/lib.es2015.symbol.wellknown.d.ts', 'LIB2'),
    entry('package/nested/lib.d.ts', 'NESTED'),
  );
  const written = extractTarGz(archive, dir, (name) => pickPlatformFile(name, 'darwin'));
  assert.deepEqual(written.sort(), ['lib.d.ts', 'lib.es2015.symbol.wellknown.d.ts', 'tsgo']);
  assert.deepEqual(fs.readdirSync(dir).sort(), written);
  assert.equal(fs.readFileSync(path.join(dir, 'tsgo'), 'utf8'), 'BINARY');
  assert.equal(fs.readFileSync(path.join(dir, 'lib.d.ts'), 'utf8'), 'LIB');
});

test('on Windows uses tsrs.exe as tsgo.exe and ignores the shipped tsgo.exe', (t) => {
  const dir = tmpDir(t);
  const archive = tgz(entry('package/tsgo.exe', 'OTHER'), entry('package/tsrs.exe', 'TSRS'));
  assert.deepEqual(extractTarGz(archive, dir, (name) => pickPlatformFile(name, 'win32')), ['tsgo.exe']);
  assert.equal(fs.readFileSync(path.join(dir, 'tsgo.exe'), 'utf8'), 'TSRS');
});

test('rejects path traversal, absolute paths and links', (t) => {
  const dir = tmpDir(t);
  const pickAll = (name) => path.basename(name);
  for (const bad of [
    entry('package/../evil', 'x'),
    entry('/etc/evil', 'x'),
    entry('C:/evil', 'x'),
    entry('package/link', '', '2'),
    entry('package/hard', '', '1'),
  ]) {
    assert.throws(() => extractTarGz(tgz(bad), dir, pickAll), /unsafe path|links are rejected/);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(fs.existsSync(path.join(dir, '..', 'evil')), false);
});

test('verifies the npm sha512 integrity', () => {
  const data = Buffer.from('tarball bytes');
  const integrity = `sha512-${crypto.createHash('sha512').update(data).digest('base64')}`;
  verifyIntegrity(data, integrity);
  verifyIntegrity(data, `sha1-abc ${integrity}`);
  assert.throws(() => verifyIntegrity(Buffer.from('tampered'), integrity), /integrity mismatch/);
  assert.throws(() => verifyIntegrity(data, 'sha1-abc'), /no sha512/);
  assert.throws(() => verifyIntegrity(data, undefined), /no sha512/);
});

test('rejects malformed tar framing', (t) => {
  const dir = tmpDir(t);
  const pick = (name) => path.basename(name);
  const badSize = entry('package/a', 'x');
  badSize.write('0000000001x\0', 124);
  assert.throws(() => extractTarGz(tgz(badSize), dir, pick), /bad size field/);
  const full = entry('package/a', 'x'.repeat(600));
  assert.throws(() => extractTarGz(zlib.gzipSync(full.subarray(0, 512 + 600)), dir, pick), /truncated/);
  assert.throws(() => extractTarGz(zlib.gzipSync(entry('package/a', 'x')), dir, pick), /end-of-archive/);
});

test('the install lock excludes a second holder, survives only a live heartbeat, and frees only its own file', async (t) => {
  const dir = tmpDir(t);
  const lock = path.join(dir, 'install.lock');
  await withLock(lock, async () => {
    assert.equal(await withLock(lock, async () => 'second'), undefined);
  });
  assert.equal(fs.existsSync(lock), false);

  fs.writeFileSync(lock, JSON.stringify({ token: 'dead' }));
  const old = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(lock, old, old);
  assert.equal(await withLock(lock, async () => 'took stale'), 'took stale');

  await withLock(lock, async () => {
    // Someone else replaced our lock: releasing must leave theirs alone.
    fs.writeFileSync(lock, JSON.stringify({ token: 'other' }));
  });
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'other');
});

test('a version folder without the completion marker is not current', (t) => {
  const storage = tmpDir(t);
  const dir = tsdkDir(storage, '1.0.0');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['tsgo', 'tsgo.exe', 'lib.d.ts']) fs.writeFileSync(path.join(dir, f), '');
  fs.writeFileSync(path.join(storage, 'current.json'), JSON.stringify({ version: '1.0.0' }));
  assert.equal(readCurrent(storage), null);
  fs.writeFileSync(path.join(dir, '.tsrs-complete'), '1.0.0');
  assert.equal(readCurrent(storage).version, '1.0.0');
});
