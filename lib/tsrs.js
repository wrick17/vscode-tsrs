'use strict';
// Downloads tsrs from npm and keeps versioned tsdk folders under one storage directory. No VS Code API here.
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const zlib = require('node:zlib');

const REGISTRY = 'https://registry.npmjs.org';
const MAX_TARBALL = 200 * 1024 * 1024;
const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64-gnu', 'linux-x64-musl', 'linux-arm64-gnu', 'linux-arm64-musl', 'win32-x64', 'win32-arm64'];

function isMusl() {
  const excludeNetwork = process.report?.excludeNetwork;
  try {
    process.report.excludeNetwork = true;
    return !process.report.getReport().header.glibcVersionRuntime;
  } catch {
    return false;
  } finally {
    if (process.report) process.report.excludeNetwork = excludeNetwork;
  }
}

/** The @tsrs/<target> suffix for this machine, or null when tsrs has no build for it. */
function platformTarget(platform = process.platform, arch = process.arch, musl = platform === 'linux' && isMusl()) {
  const target = platform === 'linux' ? `linux-${arch}-${musl ? 'musl' : 'gnu'}` : `${platform}-${arch}`;
  return TARGETS.includes(target) ? target : null;
}

const exeName = (name, platform = process.platform) => (platform === 'win32' ? `${name}.exe` : name);

function get(url, maxBytes) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'registry.npmjs.org') {
      reject(new Error(`refusing to download from ${url}; only ${REGISTRY} is allowed`));
      return;
    }
    const req = https.get(u, { headers: { 'user-agent': 'tsrs-vscode' }, timeout: 60_000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`GET ${url}: HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) req.destroy(new Error(`GET ${url}: larger than ${maxBytes} bytes`));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`GET ${url}: timed out`)));
    req.on('error', reject);
  });
}

const getJson = async (url) => JSON.parse((await get(url, 10 * 1024 * 1024)).toString('utf8'));

async function latestVersion() {
  const { version } = await getJson(`${REGISTRY}/tsrs/latest`);
  // The version becomes a folder name, so accept only plain semver.
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`npm returned an unexpected tsrs version: ${JSON.stringify(version)}`);
  }
  return version;
}

function verifyIntegrity(data, integrity) {
  const expected = String(integrity ?? '').split(/\s+/).find((s) => s.startsWith('sha512-'));
  if (!expected) throw new Error('the npm package has no sha512 integrity');
  const actual = `sha512-${crypto.createHash('sha512').update(data).digest('base64')}`;
  if (actual !== expected) throw new Error(`integrity mismatch: expected ${expected}, got ${actual}`);
}

/**
 * Writes the regular files of a .tgz for which pick(entryName) returns a plain file name into destDir.
 * Throws on absolute paths, `..` segments, links and other special entries anywhere in the archive.
 */
function extractTarGz(tgz, destDir, pick) {
  const tar = zlib.gunzipSync(tgz, { maxOutputLength: 2 * MAX_TARBALL });
  const written = [];
  const zeroBlock = (at) => at + 512 <= tar.length && tar.subarray(at, at + 512).every((b) => b === 0);
  let paxPath = null;
  let ended = false;
  for (let off = 0; off + 512 <= tar.length;) {
    if (zeroBlock(off)) {
      // The end-of-archive marker is two zero blocks.
      ended = zeroBlock(off + 512);
      break;
    }
    const header = tar.subarray(off, off + 512);
    const field = (start, end) => header.toString('utf8', start, end).replace(/\0[\s\S]*$/, '');
    const sizeField = /^ *([0-7]{1,11})[ \0]*$/.exec(header.toString('latin1', 124, 136));
    if (!sizeField) throw new Error('corrupt tar header: bad size field');
    const size = parseInt(sizeField[1], 8);
    const next = off + 512 + Math.ceil(size / 512) * 512;
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const prefix = header.toString('latin1', 257, 262) === 'ustar' ? field(345, 500) : '';
    const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    if (next > tar.length) throw new Error(`truncated tar entry ${name}`);
    const data = tar.subarray(off + 512, off + 512 + size);
    off = next;

    if (type === 'x') {
      paxPath = /^\d+ path=(.*)$/m.exec(data.toString('utf8'))?.[1] ?? null;
      continue;
    }
    paxPath = null;
    if (type === 'g') continue;
    if (path.posix.isAbsolute(name) || /^[A-Za-z]:|\\/.test(name) || name.split('/').includes('..')) {
      throw new Error(`unsafe path in tarball: ${name}`);
    }
    if (type === '5') continue;
    if (type !== '0') throw new Error(`unsupported tar entry type '${type}' (links are rejected): ${name}`);
    const out = pick(name);
    if (!out) continue;
    if (out !== path.basename(out) || out === '.' || out === '..') throw new Error(`bad output name ${out}`);
    fs.writeFileSync(path.join(destDir, out), data, { mode: 0o644 });
    written.push(out);
  }
  if (!ended) throw new Error('tarball has no end-of-archive marker');
  return written;
}

// tsdk folder layout that TypeScriptTeam.native-preview accepts: no package.json in the folder or its parent,
// and a `tsgo` (`tsgo.exe` on Windows) executable in it. tsrs reads lib.*.d.ts from the folder of its binary.
const tsdkDir = (storage, version) => path.join(storage, 'versions', version);

function pickPlatformFile(name, platform = process.platform) {
  const file = /^package\/([^/]+)$/.exec(name)?.[1];
  if (!file) return null;
  if (file === exeName('tsrs', platform)) return exeName('tsgo', platform);
  if (/^lib(\.[\w-]+)*\.d\.ts$/.test(file) || file === 'LICENSE' || file === 'NOTICE.txt') return file;
  return null;
}

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(file)} ${args.join(' ')} failed: ${stderr || err.message}`));
      else resolve(stdout.trim());
    });
  });
}

const COMPLETE = '.tsrs-complete';

/** A version folder counts only when its installer finished: the marker is written last. */
const isInstalled = (dir) => [COMPLETE, exeName('tsgo'), 'lib.d.ts'].every((f) => fs.existsSync(path.join(dir, f)));

async function installVersion(storage, target, version, lock, log) {
  const name = `@tsrs/${target}`;
  const meta = await getJson(`${REGISTRY}/${name}/${version}`);
  if (meta.name !== name || meta.version !== version || !meta.dist?.tarball) {
    throw new Error(`npm metadata for ${name}@${version} does not match the request`);
  }
  log.info(`downloading ${meta.dist.tarball}`);
  const tgz = await get(meta.dist.tarball, MAX_TARBALL);
  verifyIntegrity(tgz, meta.dist.integrity);

  // Build in this owner's staging folder next to the final one, then rename, so no window sees a partial install.
  fs.mkdirSync(path.join(storage, 'versions'), { recursive: true });
  const staging = path.join(storage, `tmp-${lock.token}`);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging);
  try {
    extractTarGz(tgz, staging, (entry) => pickPlatformFile(entry));
    const exe = path.join(staging, exeName('tsgo'));
    if (!fs.existsSync(exe) || !fs.existsSync(path.join(staging, 'lib.d.ts'))) {
      throw new Error(`${name}@${version} lacks the tsrs binary or lib.d.ts`);
    }
    fs.chmodSync(exe, 0o755);
    log.info(`installed binary reports: ${await run(exe, ['--version'])}`);
    fs.writeFileSync(path.join(staging, COMPLETE), version);
    const final = tsdkDir(storage, version);
    trash(storage, final, lock, log);
    fs.renameSync(staging, final);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

const currentFile = (storage) => path.join(storage, 'current.json');

/** { version, previous } of the active install, or null. */
function readCurrent(storage) {
  try {
    const cur = JSON.parse(fs.readFileSync(currentFile(storage), 'utf8'));
    return typeof cur.version === 'string' && isInstalled(tsdkDir(storage, cur.version)) ? cur : null;
  } catch {
    return null;
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const LOCK_STALE_MS = 60_000;
const HEARTBEAT_MS = 10_000;
const owns = (file, token) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).token === token; } catch { return false; }
};

/** Takes the lock file, breaking it only when its owner's heartbeat is stale. Returns a token or null. */
function acquire(file) {
  const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token }), { flag: 'wx' });
      return token;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    let mtime;
    try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
    if (Date.now() - mtime < LOCK_STALE_MS) return null;
    const broken = `${file}.${token}.stale`;
    try { fs.renameSync(file, broken); } catch { continue; }
    // Another process may have replaced the stale lock between our stat and rename: hand its live lock back.
    if (Date.now() - fs.statSync(broken).mtimeMs < LOCK_STALE_MS) {
      try { fs.linkSync(broken, file); } catch {}
      fs.rmSync(broken, { force: true });
      return null;
    }
    fs.rmSync(broken, { force: true });
  }
  return null;
}

/**
 * Runs fn({ token }) while holding the cross-process lock `file`, refreshing a heartbeat meanwhile.
 * Waits up to waitMs for a busy lock, then returns undefined without running fn.
 */
async function withLock(file, fn, waitMs = 0) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let token = acquire(file);
  for (const until = Date.now() + waitMs; !token && Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 100));
    token = acquire(file);
  }
  if (!token) return undefined;
  const beat = setInterval(() => {
    if (owns(file, token)) try { const now = new Date(); fs.utimesSync(file, now, now); } catch {}
  }, HEARTBEAT_MS);
  beat.unref?.();
  try {
    return await fn({ token });
  } finally {
    clearInterval(beat);
    if (owns(file, token)) fs.rmSync(file, { force: true });
  }
}

/** Moves dir out of the way, then deletes it. Returns false when it is in use (Windows refuses the rename). */
function trash(storage, dir, lock, log) {
  if (!fs.existsSync(dir)) return true;
  const bin = path.join(storage, `trash-${path.basename(dir)}-${lock.token}`);
  try {
    fs.renameSync(dir, bin);
  } catch (err) {
    log.warn(`could not remove ${path.basename(dir)} yet (in use?): ${err.message}`);
    return false;
  }
  try { fs.rmSync(bin, { recursive: true, force: true }); } catch {}
  return true;
}

function prune(storage, keep, lock, log) {
  for (const entry of fs.readdirSync(storage)) {
    const full = path.join(storage, entry);
    // A staging folder whose owner stopped updating it is abandoned; trash- leftovers are always removable.
    const stale = entry.startsWith('tmp-') && Date.now() - fs.statSync(full).mtimeMs > LOCK_STALE_MS;
    if (stale || entry.startsWith('trash-')) try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
  }
  const versions = path.join(storage, 'versions');
  for (const version of fs.existsSync(versions) ? fs.readdirSync(versions) : []) {
    if (!keep.includes(version) && trash(storage, path.join(versions, version), lock, log)) log.info(`removed old version ${version}`);
  }
}

/**
 * Installs npm's latest tsrs and makes it current, keeping the previous version.
 * Returns 'current' | 'installed' | 'busy' (another process holds the install lock).
 */
async function update(storage, target, log) {
  fs.mkdirSync(storage, { recursive: true });
  const version = await latestVersion();
  if (readCurrent(storage)?.version === version) return 'current';
  const result = await withLock(path.join(storage, 'install.lock'), async (lock) => {
    const cur = readCurrent(storage);
    if (cur?.version === version) return 'current';
    if (!isInstalled(tsdkDir(storage, version))) await installVersion(storage, target, version, lock, log);
    writeAtomic(currentFile(storage), JSON.stringify({ version, previous: cur?.version }));
    log.info(`switched to tsrs ${version}`);
    prune(storage, [version, cur?.version], lock, log);
    return 'installed';
  });
  return result ?? 'busy';
}

module.exports = {
  platformTarget, verifyIntegrity, extractTarGz, pickPlatformFile, tsdkDir, readCurrent, update, exeName, withLock, writeAtomic,
};
