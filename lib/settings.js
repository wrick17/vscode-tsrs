'use strict';
// Durable record of the settings tsrs-vscode changed, kept outside VS Code storage so the uninstall hook can undo them.
// No VS Code API here: uninstall.js runs as plain Node after the extension is gone.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const USE_TSGO = 'js/ts.experimental.useTsgo';
const TSDK_PATH = 'js/ts.tsdk.path';
const IGNORED = 'settingsSync.ignoredSettings';
const OWNED = [TSDK_PATH, USE_TSGO];

// TSRS_VSCODE_STATE_DIR exists so tests can keep receipts out of the real home folder.
const stateDir = () => process.env.TSRS_VSCODE_STATE_DIR || path.join(os.homedir(), '.tsrs-vscode');
const receiptsFile = () => path.join(stateDir(), 'receipts.json');

/**
 * Receipts keyed by settings.json path:
 * { baseline: { [id]: value }, wrote: { [id]: [value] }, addedIgnored: [id] }. A key missing from baseline was unset.
 * wrote lists every value that counts as ours: the last confirmed one plus any write VS Code has not confirmed yet.
 */
function readReceipts() {
  try {
    return JSON.parse(fs.readFileSync(receiptsFile(), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

function writeReceipts(receipts) {
  const file = receiptsFile();
  if (Object.keys(receipts).length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(receipts, null, 2));
  fs.renameSync(tmp, file);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Older receipts stored a single value instead of a list.
const owned = (receipt, id) => (id in receipt.wrote ? [].concat(receipt.wrote[id]) : []);
const isOwned = (receipt, id, value) => owned(receipt, id).some((v) => same(v, value));

/** Top-level properties of a JSONC object with their offsets. Throws on anything it does not fully understand. */
function scanTopLevel(text) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const fail = (msg) => { throw new Error(`cannot parse settings.json (${msg} at offset ${i})`); };
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text.startsWith('//', i)) {
        const n = text.indexOf('\n', i);
        i = n < 0 ? text.length : n + 1;
      } else if (text.startsWith('/*', i)) {
        const n = text.indexOf('*/', i + 2);
        if (n < 0) fail('unterminated comment');
        i = n + 2;
      } else return;
    }
  };
  const string = () => {
    if (text[i] !== '"') fail('expected a string');
    for (i++; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '"') { i++; return; } else if (text[i] === '\n') fail('newline in string');
    }
    fail('unterminated string');
  };
  const value = () => {
    const open = text[i];
    if (open === '"') return string();
    if (open === '{' || open === '[') {
      const close = open === '{' ? '}' : ']';
      i++;
      for (;;) {
        skip();
        if (text[i] === close) { i++; return; }
        if (open === '{') {
          string();
          skip();
          if (text[i] !== ':') fail("expected ':'");
          i++;
          skip();
        }
        value();
        skip();
        if (text[i] === ',') i++;
        else if (text[i] !== close) fail(`expected ',' or '${close}'`);
      }
    }
    const literal = /^(true|false|null|-?\d+(\.\d+)?([eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
    if (!literal) fail('unexpected token');
    i += literal[0].length;
  };

  skip();
  if (text[i] !== '{') fail("expected '{'");
  i++;
  const props = [];
  for (;;) {
    skip();
    if (text[i] === '}') { i++; break; }
    const start = i;
    string();
    const key = JSON.parse(text.slice(start, i));
    skip();
    if (text[i] !== ':') fail("expected ':'");
    i++;
    skip();
    const valueStart = i;
    value();
    const prop = { key, start, valueStart, valueEnd: i, comma: -1 };
    props.push(prop);
    skip();
    if (text[i] === ',') { prop.comma = i; i++; } else if (text[i] !== '}') fail("expected ',' or '}'");
  }
  skip();
  if (i !== text.length) fail('content after the object');
  return props;
}

function findProp(text, key) {
  const props = scanTopLevel(text);
  const matches = props.filter((p) => p.key === key);
  if (matches.length > 1) throw new Error(`settings.json sets ${key} more than once`);
  return matches[0] && { prop: matches[0], props };
}

function removeProp(text, { prop, props }) {
  let from = prop.start;
  let to = prop.comma >= 0 ? prop.comma + 1 : prop.valueEnd;
  // Drop the line too when the property was alone on it.
  while (from > 0 && (text[from - 1] === ' ' || text[from - 1] === '\t')) from--;
  const rest = /^[ \t]*\r?\n/.exec(text.slice(to));
  if ((from === 0 || text[from - 1] === '\n') && rest) to += rest[0].length;
  let out = text.slice(0, from) + text.slice(to);
  // The last property has no comma of its own: remove the one before it instead.
  const prev = props[props.indexOf(prop) - 1];
  if (prop.comma < 0 && prev && prev.comma >= 0) out = out.slice(0, prev.comma) + out.slice(prev.comma + 1);
  return out;
}

const replaceValue = (text, { prop }, value) => text.slice(0, prop.valueStart) + JSON.stringify(value) + text.slice(prop.valueEnd);

/**
 * Restores receipt baselines in settings.json text. Touches only keys whose current value is still what the
 * extension wrote. Throws, leaving the caller to keep the file as is, when the text cannot be parsed safely.
 */
function restoreSettingsText(text, receipt, warn = () => {}) {
  let out = text;
  for (const key of OWNED) {
    if (!(key in receipt.wrote)) continue;
    const found = findProp(out, key);
    if (!found) continue;
    let current;
    try { current = JSON.parse(out.slice(found.prop.valueStart, found.prop.valueEnd)); } catch { continue; }
    if (!isOwned(receipt, key, current) || same(current, receipt.baseline[key])) continue;
    out = receipt.baseline[key] === undefined ? removeProp(out, found) : replaceValue(out, found, receipt.baseline[key]);
  }
  const found = (receipt.addedIgnored ?? []).length ? findProp(out, IGNORED) : undefined;
  if (found) {
    let current;
    try {
      current = JSON.parse(out.slice(found.prop.valueStart, found.prop.valueEnd));
    } catch {
      // Comments or a trailing comma inside the array: the extra entries are harmless, so leave them.
      warn(`left ${IGNORED} unchanged because it has comments or a trailing comma; remove ${receipt.addedIgnored.join(', ')} by hand if you like`);
    }
    if (Array.isArray(current)) {
      const next = current.filter((id) => !receipt.addedIgnored.includes(id));
      if (next.length !== current.length) {
        out = next.length === 0 && receipt.baseline[IGNORED] === undefined ? removeProp(out, found) : replaceValue(out, found, next);
      }
    }
  }
  return out;
}

const realOrResolved = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Receipts whose settings.json lives under userDir (one VS Code installation's <user-data-dir>/User). */
function receiptsUnder(receipts, userDir) {
  const root = realOrResolved(userDir) + path.sep;
  // Resolve the folder only: settings.json itself is often a symlink into a dotfiles repository.
  return Object.keys(receipts).filter((file) => (realOrResolved(path.dirname(file)) + path.sep).startsWith(root));
}

/**
 * Applies restoreSettingsText to a settings.json on disk. Writes through a symlink to its target, keeps the file mode,
 * and throws without writing if the file changed while it was being read. Returns true when it wrote the file.
 */
function restoreSettingsFile(file, receipt, warn) {
  const real = fs.realpathSync(file);
  const before = fs.statSync(real);
  const text = fs.readFileSync(real, 'utf8');
  const next = restoreSettingsText(text, receipt, warn);
  if (next === text) return false;
  const tmp = path.join(path.dirname(real), `.${path.basename(real)}.tsrs-vscode.tmp`);
  fs.writeFileSync(tmp, next, { mode: before.mode & 0o7777 });
  fs.chmodSync(tmp, before.mode & 0o7777); // the umask narrows the mode passed to writeFileSync
  const now = fs.statSync(real);
  if (now.mtimeMs !== before.mtimeMs || now.size !== before.size || fs.readFileSync(real, 'utf8') !== text) {
    fs.rmSync(tmp, { force: true });
    throw new Error('settings.json changed while it was being restored');
  }
  fs.renameSync(tmp, real);
  return true;
}

module.exports = {
  USE_TSGO, TSDK_PATH, IGNORED, OWNED, stateDir, readReceipts, writeReceipts, restoreSettingsText, restoreSettingsFile,
  receiptsUnder, same, owned, isOwned,
};
