'use strict';
// Polls the updater's `current` symlink; when it moves to a new slot, restarts the TS server in this window.
const vscode = require('vscode');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(os.homedir(), '.local/share/tsrs-editor');
const CURRENT = path.join(ROOT, 'current');
const LOG = path.join(os.homedir(), 'Library/Logs/tsrs-update/autorestart.log');
const POLL_MS = 60_000;

const target = () => { try { return fs.realpathSync(CURRENT); } catch { return null; } };
const log = (msg) => { try { fs.appendFileSync(LOG, `${new Date().toISOString()} [${vscode.workspace.name ?? 'no-workspace'}] ${msg}\n`); } catch {} };

function activate(context) {
  let last = target();
  log(`active, watching ${last}`);
  const timer = setInterval(async () => {
    const now = target();
    // Only act on a complete slot; the updater swaps the link after validating the install.
    if (!now || now === last || !fs.existsSync(path.join(now, 'node_modules/tsrs/tsdk'))) return;
    last = now;
    const commands = await vscode.commands.getCommands(true);
    const cmd = commands.includes('typescript.native-preview.restart') ? 'typescript.native-preview.restart' : 'typescript.restartTsServer';
    try {
      await vscode.commands.executeCommand(cmd);
      log(`restarted via ${cmd} -> ${path.basename(now)}`);
      vscode.window.setStatusBarMessage(`tsrs updated to ${path.basename(now)}; TS server restarted`, 10_000);
    } catch (err) {
      log(`restart via ${cmd} failed: ${err.message}`);
    }
  }, POLL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

module.exports = { activate, deactivate() {} };
