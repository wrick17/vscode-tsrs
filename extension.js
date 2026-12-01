'use strict';
// Makes VS Code serve TypeScript and JavaScript with tsrs through the TypeScript 7 (native-preview) extension.
const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const tsrs = require('./lib/tsrs');
const settings = require('./lib/settings');

const NATIVE_ID = 'TypeScriptTeam.native-preview';
const NATIVE_URL = 'https://marketplace.visualstudio.com/items?itemName=TypeScriptTeam.native-preview';
const POLL_MS = 60_000;
const CHECK_MS = 60 * 60_000;
const { USE_TSGO, TSDK_PATH, IGNORED, same } = settings;

// 'js/ts.tsdk.path' -> getConfiguration('js/ts') + 'tsdk.path'
const configOf = (id) => [vscode.workspace.getConfiguration(id.slice(0, id.indexOf('.'))), id.slice(id.indexOf('.') + 1)];
const getGlobal = (id) => { const [cfg, key] = configOf(id); return cfg.inspect(key)?.globalValue; };
const setGlobal = async (id, value) => { const [cfg, key] = configOf(id); await cfg.update(key, value, vscode.ConfigurationTarget.Global); };
const nativeOn = () => vscode.workspace.getConfiguration('js/ts').get('experimental.useTsgo') === true;

const REMOTE_ONLY = 'tsrs-vscode works in local windows only. It changes nothing in this remote window.';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function activate(context) {
  // Remote windows read and write nothing; they only explain why.
  if (vscode.env.remoteName !== undefined) {
    if (!context.globalState.get('remoteNoticeShown')) {
      context.globalState.update('remoteNoticeShown', true);
      vscode.window.showInformationMessage(REMOTE_ONLY);
    }
    for (const id of ['tsrs.enable', 'tsrs.disable', 'tsrs.checkForUpdates', 'tsrs.showLog']) {
      context.subscriptions.push(vscode.commands.registerCommand(id, () => vscode.window.showInformationMessage(REMOTE_ONLY)));
    }
    return;
  }
  const log = vscode.window.createOutputChannel('tsrs', { log: true });
  const storage = context.globalStorageUri.fsPath;
  // globalStorage is <profile>/globalStorage/<extension id>; the profile's settings.json sits two levels up.
  const settingsFile = path.join(storage, '..', '..', 'settings.json');
  const settingsLock = path.join(settings.stateDir(), 'settings.lock');
  const state = context.globalState;
  const target = tsrs.platformTarget();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 0);
  status.command = 'tsrs.showLog';
  context.subscriptions.push(log, status);

  const unsupported = `tsrs has no build for ${process.platform}-${process.arch}, so VS Code keeps its own TypeScript.`;
  const isEnabled = () => target !== null && state.get('enabled') === true;
  const hasNative = () => vscode.extensions.getExtension(NATIVE_ID) !== undefined;
  const isOurs = (value) => typeof value === 'string' && value.toLowerCase().includes(context.extension.id.toLowerCase());

  // Settings changes run one at a time in this window and, through the lock, across windows sharing the receipts.
  let queue = Promise.resolve();
  const serialized = (fn) => {
    const run = queue.then(async () => {
      let ran = false;
      const result = await tsrs.withLock(settingsLock, () => { ran = true; return fn(); }, 30_000);
      if (!ran) throw new Error('another VS Code window kept the settings lock for 30 seconds');
      return result;
    });
    queue = run.catch(() => {});
    return run;
  };
  const editReceipt = (fn) => {
    const receipts = settings.readReceipts();
    const result = fn(receipts);
    settings.writeReceipts(receipts);
    return result;
  };
  const baselineReceipt = () => ({
    // A tsdk path into our own storage arrived through Settings Sync; it is not the user's own value.
    baseline: { [USE_TSGO]: getGlobal(USE_TSGO), [TSDK_PATH]: isOurs(getGlobal(TSDK_PATH)) ? undefined : getGlobal(TSDK_PATH), [IGNORED]: getGlobal(IGNORED) },
    wrote: {},
    addedIgnored: [],
  });

  /** Adds our Sync exclusions so Settings Sync never copies this machine's values. Call inside serialized(). */
  async function addExclusions() {
    const ignored = getGlobal(IGNORED) ?? [];
    const missing = [USE_TSGO, TSDK_PATH].filter((id) => !ignored.includes(id));
    if (!missing.length) return;
    editReceipt((r) => { r[settingsFile].addedIgnored = [...new Set([...r[settingsFile].addedIgnored, ...missing])]; });
    await setGlobal(IGNORED, [...ignored, ...missing]);
  }

  /**
   * Saves the user's current values and adds the Sync exclusions before anything (including native-preview's
   * onboarding write of useTsgo) changes a js/ts setting.
   */
  const saveBaseline = () => serialized(async () => {
    editReceipt((r) => { r[settingsFile] ??= baselineReceipt(); });
    await addExclusions();
  });

  /** Brings the js/ts settings in line with the enabled state. Returns true when it changed a setting. */
  const reconcile = () => serialized(async () => {
    const cur = tsrs.readCurrent(storage);
    if (isEnabled() && hasNative() && cur) {
      const dir = tsrs.tsdkDir(storage, cur.version);
      editReceipt((r) => { r[settingsFile] ??= baselineReceipt(); });
      // Sync exclusions first, so Settings Sync never copies this machine's path.
      await addExclusions();
      let changed = false;
      // tsdk.path before useTsgo, so native-preview's own restart on a useTsgo change already finds tsrs.
      for (const [id, value] of [[TSDK_PATH, dir], [USE_TSGO, true]]) {
        if (!same(getGlobal(id), value)) {
          // Until VS Code confirms the write, both the old and the new value count as ours.
          editReceipt((r) => { r[settingsFile].wrote[id] = [...settings.owned(r[settingsFile], id), value]; });
          await setGlobal(id, value);
          changed = true;
        }
        editReceipt((r) => { r[settingsFile].wrote[id] = [value]; });
      }
      return changed;
    }
    const receipt = settings.readReceipts()[settingsFile];
    if (isEnabled() || !receipt) return false;
    let changed = false;
    for (const id of settings.OWNED) {
      // Leave a key the user changed after we wrote it.
      if (settings.isOwned(receipt, id, getGlobal(id)) && !same(getGlobal(id), receipt.baseline[id])) {
        await setGlobal(id, receipt.baseline[id]);
        changed = true;
      }
    }
    const ignored = getGlobal(IGNORED);
    if (Array.isArray(ignored)) {
      const next = ignored.filter((id) => !receipt.addedIgnored.includes(id));
      if (next.length !== ignored.length) await setGlobal(IGNORED, next.length || receipt.baseline[IGNORED] !== undefined ? next : undefined);
    }
    editReceipt((r) => { delete r[settingsFile]; });
    return changed;
  });

  function showStatus() {
    const cur = tsrs.readCurrent(storage);
    status.text = `tsrs ${cur?.version}`;
    status.tooltip = 'TypeScript and JavaScript are served by tsrs. Click to show the log.';
    if (isEnabled() && hasNative() && cur) status.show(); else status.hide();
  }

  // native-preview does not watch tsdk.path, so every window restarts its server when the path changes.
  // A failed restart stays pending and the minute poll retries it.
  let restartTimer;
  let restartPending = false;
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (!e.affectsConfiguration('js/ts.tsdk.path')) return;
    restartPending = true;
    clearTimeout(restartTimer);
    restartTimer = setTimeout(restartServer, 500);
  }), { dispose: () => clearTimeout(restartTimer) });

  async function restartServer() {
    // A stopped or not yet activated native-preview reads the settings when it starts; restarting would start it.
    if (!vscode.extensions.getExtension(NATIVE_ID)?.isActive || !nativeOn()) {
      restartPending = false;
      return;
    }
    try {
      await vscode.commands.executeCommand('typescript.native-preview.restart');
      restartPending = false;
      log.info(`restarted the TypeScript 7 server for ${getGlobal(TSDK_PATH) ?? 'its bundled TypeScript'}`);
    } catch (err) {
      log.warn(`restarting the TypeScript 7 server failed, retrying in a minute: ${err.message}`);
    }
  }

  // Enable, Disable and version switches run one at a time in this window, so Disable waits for an Enable in flight.
  let ops = Promise.resolve();
  const op = (fn) => {
    const run = ops.then(fn);
    ops = run.catch(() => {});
    return run;
  };

  // Each window notices a switch made by any window, and retries until its settings follow it.
  let seen = null; // null: never reconciled in this window
  async function syncCurrentNow() {
    const version = tsrs.readCurrent(storage)?.version;
    if (version !== seen) {
      await reconcile();
      seen = version;
      showStatus();
    }
    const inspected = vscode.workspace.getConfiguration('js/ts').inspect('tsdk.path');
    const local = inspected?.workspaceFolderValue ?? inspected?.workspaceValue;
    if (isEnabled() && local !== undefined && !context.workspaceState.get('overrideWarned')) {
      await context.workspaceState.update('overrideWarned', true);
      vscode.window.showWarningMessage(`This workspace sets "js/ts.tsdk.path" to ${local}, which can override tsrs.`);
    }
  }

  let checking = false;
  let lastCheck = 0;
  let lastResult;
  async function checkForUpdates(manual, inOp = false) {
    if (!target) {
      if (manual) vscode.window.showWarningMessage(unsupported);
      return;
    }
    if (checking) return;
    checking = true;
    lastCheck = Date.now();
    try {
      lastResult = await tsrs.update(storage, target, log);
      log.info(`update check: ${lastResult}`);
      await (inOp ? syncCurrentNow() : op(syncCurrentNow));
      if (manual) {
        vscode.window.showInformationMessage(lastResult === 'busy'
          ? 'Another VS Code window is installing tsrs; this window switches when it finishes.'
          : `tsrs ${tsrs.readCurrent(storage)?.version} is installed.`);
      }
    } catch (err) {
      // The current install stays in use; the next cycle retries.
      lastResult = 'failed';
      log.error(`update check failed: ${err.message}`);
      if (manual) vscode.window.showErrorMessage(`tsrs update failed: ${err.message}`);
    } finally {
      checking = false;
    }
  }

  function waitForNative(timeoutMs) {
    if (hasNative()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (ok) => { clearTimeout(timer); sub.dispose(); resolve(ok); };
      const sub = vscode.extensions.onDidChange(() => { if (hasNative()) done(true); });
      const timer = setTimeout(() => done(hasNative()), timeoutMs);
    });
  }

  async function installNative() {
    // Installing native-preview makes it set useTsgo=true itself; record that as ours so Disable undoes it.
    await serialized(async () => editReceipt((r) => { r[settingsFile] ??= baselineReceipt(); r[settingsFile].wrote[USE_TSGO] = [...settings.owned(r[settingsFile], USE_TSGO), true]; }));
    log.info(`installing ${NATIVE_ID}`);
    try {
      await vscode.commands.executeCommand('workbench.extensions.installExtension', NATIVE_ID);
    } catch (err) {
      log.error(`installing ${NATIVE_ID} failed: ${err.message}`);
    }
    if (!(await waitForNative(120_000))) return false;
    // Let native-preview activate and finish its onboarding write of useTsgo before anything can clear the receipt.
    try { await vscode.extensions.getExtension(NATIVE_ID).activate(); } catch (err) { log.warn(`activating ${NATIVE_ID} failed: ${err.message}`); }
    for (let i = 0; i < 50 && getGlobal(USE_TSGO) === undefined; i++) await sleep(100);
    return true;
  }

  const enable = () => op(enableNow);
  async function enableNow() {
    if (!target) {
      vscode.window.showWarningMessage(unsupported);
      return;
    }
    try {
      await saveBaseline();
      await state.update('enabled', true);
      if (!hasNative() && !(await installNative())) {
        await state.update('enabled', false);
        await reconcile();
        const pick = await vscode.window.showErrorMessage(
          `tsrs needs the "TypeScript 7" extension (${NATIVE_ID}), and it could not be installed. Nothing was changed.`,
          'Open Marketplace');
        if (pick) await vscode.env.openExternal(vscode.Uri.parse(NATIVE_URL));
        return;
      }
      if (!tsrs.readCurrent(storage)) {
        status.text = '$(sync~spin) tsrs: installing';
        status.show();
        await checkForUpdates(false, true);
      }
      await reconcile();
      showStatus();
      await syncCurrentNow(); // also warns about a workspace tsdk.path override
      if (!tsrs.readCurrent(storage) && lastResult !== 'busy') {
        vscode.window.showErrorMessage('tsrs could not be installed. Run "tsrs: Show Log" for details. It retries every minute.');
      }
    } catch (err) {
      log.error(`enable failed: ${err.message}`);
      vscode.window.showErrorMessage(`tsrs could not change your settings: ${err.message}`);
    }
  }

  const disable = () => op(disableNow);
  async function disableNow() {
    try {
      await state.update('enabled', false);
      await reconcile();
      showStatus();
      vscode.window.showInformationMessage('tsrs is off. Your previous TypeScript settings are restored.');
    } catch (err) {
      log.error(`disable failed: ${err.message}`);
      vscode.window.showErrorMessage(`tsrs could not restore your settings: ${err.message}. Run "tsrs: Disable" again.`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('tsrs.enable', enable),
    vscode.commands.registerCommand('tsrs.disable', disable),
    vscode.commands.registerCommand('tsrs.checkForUpdates', () => checkForUpdates(true)),
    vscode.commands.registerCommand('tsrs.showLog', () => log.show()),
    vscode.extensions.onDidChange(() => {
      showStatus();
      if (isEnabled() && !hasNative()) {
        vscode.window.showWarningMessage(`tsrs needs the "TypeScript 7" extension (${NATIVE_ID}). Run "tsrs: Enable" to install it, or "tsrs: Disable".`);
      }
    }),
  );

  const timer = setInterval(() => {
    if (restartPending) restartServer();
    if (!isEnabled()) return;
    op(syncCurrentNow).catch((err) => log.error(`applying the current tsrs version failed: ${err.message}`));
    // Until a first install exists (for example while another window holds the install lock), retry every minute.
    if (!tsrs.readCurrent(storage) || Date.now() - lastCheck >= CHECK_MS) checkForUpdates(false);
  }, POLL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });

  (async () => {
    log.info(`activated; platform target ${target ?? 'unsupported'}; storage ${storage}; settings ${settingsFile}`);
    fs.mkdirSync(storage, { recursive: true });
    if (state.get('enabled') === undefined) {
      if (!target) {
        await state.update('enabled', false);
        vscode.window.showWarningMessage(unsupported);
        return;
      }
      const pick = await vscode.window.showInformationMessage('Use tsrs for TypeScript and JavaScript?', 'Yes', 'Not now');
      if (pick === 'Yes') return enable();
      await state.update('enabled', false);
    }
    // Also rewrites a tsdk.path that Settings Sync copied from another machine before ignoredSettings took effect.
    await op(syncCurrentNow);
    if (isEnabled()) await checkForUpdates(false);
  })().catch((err) => log.error(`activation failed: ${err.message}`));
}

module.exports = { activate, deactivate() {} };
