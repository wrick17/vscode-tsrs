'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { restoreSettingsText, restoreSettingsFile, receiptsUnder } = require('../lib/settings');

const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsrs-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const receipt = {
  baseline: { 'js/ts.experimental.useTsgo': false },
  wrote: { 'js/ts.tsdk.path': '/s/versions/1.0.0', 'js/ts.experimental.useTsgo': true },
  addedIgnored: ['js/ts.experimental.useTsgo', 'js/ts.tsdk.path'],
};

test('restores owned keys and keeps comments, trailing commas and other settings', () => {
  const text = `{
    // editor
    "editor.fontSize": 13, /* keep */
    "js/ts.experimental.useTsgo": true,
    "js/ts.tsdk.path": "/s/versions/1.0.0", // ours
    "settingsSync.ignoredSettings": ["js/ts.experimental.useTsgo", "js/ts.tsdk.path", "foo"],
    "files.exclude": { "**/x": true, },
}`;
  assert.equal(restoreSettingsText(text, receipt), `{
    // editor
    "editor.fontSize": 13, /* keep */
    "js/ts.experimental.useTsgo": false,
 // ours
    "settingsSync.ignoredSettings": ["foo"],
    "files.exclude": { "**/x": true, },
}`);
});

test('removes keys that were unset, including the last property', () => {
  const text = '{\n  "a": 1,\n  "js/ts.experimental.useTsgo": true,\n  "settingsSync.ignoredSettings": ["js/ts.experimental.useTsgo"]\n}\n';
  const r = { baseline: {}, wrote: { 'js/ts.experimental.useTsgo': true }, addedIgnored: ['js/ts.experimental.useTsgo'] };
  assert.equal(restoreSettingsText(text, r), '{\n  "a": 1\n}\n');
});

test('leaves a key the user changed after the extension wrote it', () => {
  const text = '{ "js/ts.tsdk.path": "/my/own/tsdk", "js/ts.experimental.useTsgo": true }';
  const out = restoreSettingsText(text, receipt);
  assert.match(out, /"\/my\/own\/tsdk"/);
  assert.match(out, /"js\/ts.experimental.useTsgo": false/);
});

test('refuses to edit text it cannot parse with certainty', () => {
  for (const bad of [
    '{ "js/ts.tsdk.path": "/s/versions/1.0.0" ',
    '{ "js/ts.tsdk.path": "/s/versions/1.0.0", "js/ts.tsdk.path": "/s/versions/1.0.0" }',
    '{ "a": 1 } trailing',
    '{ "a": 1 /* open comment }',
  ]) {
    assert.throws(() => restoreSettingsText(bad, receipt), /settings\.json/);
  }
});

test('after a rejected write, the last confirmed value still counts as ours', () => {
  // v2 was recorded as pending, but VS Code never wrote it: settings.json still holds v1.
  const r = { baseline: {}, wrote: { 'js/ts.tsdk.path': ['/s/versions/1', '/s/versions/2'] }, addedIgnored: [] };
  assert.equal(restoreSettingsText('{ "a": 1, "js/ts.tsdk.path": "/s/versions/1" }', r), '{ "a": 1 }');
});

test('leaves an ignoredSettings array with comments alone but still restores the js/ts keys', () => {
  const warnings = [];
  const text = '{ "js/ts.experimental.useTsgo": true, "settingsSync.ignoredSettings": ["js/ts.tsdk.path", /* mine */ "x",] }';
  const out = restoreSettingsText(text, receipt, (m) => warnings.push(m));
  assert.equal(out, '{ "js/ts.experimental.useTsgo": false, "settingsSync.ignoredSettings": ["js/ts.tsdk.path", /* mine */ "x",] }');
  assert.equal(warnings.length, 1);
});

test('writes through a symlinked settings.json and keeps its mode', (t) => {
  const dir = tmpDir(t);
  const target = path.join(dir, 'dotfiles-settings.json');
  const link = path.join(dir, 'settings.json');
  fs.writeFileSync(target, '{ "js/ts.experimental.useTsgo": true }', { mode: 0o600 });
  fs.symlinkSync(target, link);
  assert.equal(restoreSettingsFile(link, receipt), true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, 'utf8'), '{ "js/ts.experimental.useTsgo": false }');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test('leaves settings.json alone when it changes during the restore', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{ "js/ts.experimental.useTsgo": true }');
  const write = fs.writeFileSync;
  // Simulate VS Code saving the file right after the restore prepared its replacement.
  t.mock.method(fs, 'writeFileSync', (f, ...rest) => {
    write(f, ...rest);
    if (f !== file) write(file, '{ "js/ts.experimental.useTsgo": true, "editor.fontSize": 14 }');
  });
  assert.throws(() => restoreSettingsFile(file, receipt), /changed while/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "js/ts.experimental.useTsgo": true, "editor.fontSize": 14 }');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
});

test('the uninstall hook only takes receipts of its own installation', (t) => {
  const dir = tmpDir(t);
  const stable = path.join(dir, 'Code', 'User', 'settings.json');
  const profile = path.join(dir, 'Code', 'User', 'profiles', 'abc', 'settings.json');
  const insiders = path.join(dir, 'Code - Insiders', 'User', 'settings.json');
  const receipts = { [stable]: receipt, [profile]: receipt, [insiders]: receipt };
  assert.deepEqual(receiptsUnder(receipts, path.join(dir, 'Code', 'User')).sort(), [profile, stable].sort());

  // A settings.json symlinked into a dotfiles folder still belongs to this installation.
  fs.mkdirSync(path.dirname(stable), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dotfiles.json'), '{}');
  fs.symlinkSync(path.join(dir, 'dotfiles.json'), stable);
  assert.deepEqual(receiptsUnder({ [stable]: receipt }, path.join(dir, 'Code', 'User')), [stable]);
});
