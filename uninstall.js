'use strict';
// vscode:uninstall hook: VS Code runs this with plain Node after removing the extension.
// Restores the settings each receipt records, but only keys that still hold a value the extension wrote,
// and only for settings files of the VS Code installation running this hook.
const path = require('node:path');
const { readReceipts, writeReceipts, restoreSettingsFile, receiptsUnder, stateDir } = require('./lib/settings');
const { withLock } = require('./lib/tsrs');

// The shared process that runs this hook passes <user-data-dir>/CachedData/<commit>.
const cache = process.env.VSCODE_CODE_CACHE_PATH;
if (!cache) {
  console.error('tsrs-vscode: cannot tell which VS Code installation runs this hook; leaving settings unchanged');
  process.exit(0);
}
const userDir = path.join(path.dirname(path.dirname(cache)), 'User');

// Running windows of other installations edit the same receipts file, so take the same lock they use.
withLock(path.join(stateDir(), 'settings.lock'), async () => {
  const receipts = readReceipts();
  for (const file of receiptsUnder(receipts, userDir)) {
    try {
      if (restoreSettingsFile(file, receipts[file], (msg) => console.error(`tsrs-vscode: ${file}: ${msg}`))) {
        console.log(`tsrs-vscode: restored settings in ${file}`);
      }
      delete receipts[file];
    } catch (err) {
      if (err.code === 'ENOENT') delete receipts[file];
      else console.error(`tsrs-vscode: left ${file} unchanged: ${err.message}`);
    }
  }
  writeReceipts(receipts);
}, 30_000).catch((err) => console.error(`tsrs-vscode: ${err.message}`));
