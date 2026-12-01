# tsrs-autorestart

A local VS Code extension that restarts the TypeScript server when a new tsrs build goes live.

## How it fits together

| Piece | Role |
|---|---|
| Updater LaunchAgent `com.pratyush.tsrs-update` | Runs `~/.local/bin/update-tsrs-editor` every hour. It installs tsrs into `~/.local/share/tsrs-editor/versions/<version>-<timestamp>`, checks the binary, then atomically points `~/.local/share/tsrs-editor/current` at the new folder. |
| VS Code settings | `"js/ts.experimental.useTsgo": true` and `"js/ts.tsdk.path": "~/.local/share/tsrs-editor/current/node_modules/tsrs/tsdk"` (written as an absolute path). The `TypeScriptTeam.native-preview` extension serves it. |
| This extension | Restarts the server in each window after `current` moves, so the window picks up the new build. |

The updater and the settings are not part of this repository.

## Behavior

- Activates on `onStartupFinished`.
- Every 60 seconds, resolves the real path of `current`.
- Acts only when that path has changed and contains `node_modules/tsrs/tsdk`.
- Runs `typescript.native-preview.restart` when available, otherwise `typescript.restartTsServer`.
- Shows a status-bar message for 10 seconds.
- Logs to `~/Library/Logs/tsrs-update/autorestart.log`, one line per event, tagged with the workspace name.

## Install

```sh
npx -y @vscode/vsce@3 package --allow-missing-repository --skip-license -o tsrs-autorestart.vsix
code --install-extension tsrs-autorestart.vsix --force
```

A running window starts the extension without a reload.

## Test a swap

Move the link with `fs.renameSync`, the same way the updater does. macOS `mv` follows a link that points to a directory and moves the file into it.

```sh
node -e '
const fs = require("fs"), p = require("path"), os = require("os");
const root = p.join(os.homedir(), ".local/share/tsrs-editor");
const tmp = p.join(root, "current.tmp");
fs.symlinkSync("versions/<other-version-folder>", tmp);
fs.renameSync(tmp, p.join(root, "current"));
'
```

Within a minute, `autorestart.log` shows `restarted via ... -> <other-version-folder>`. Point `current` back the same way.

## Limits

- macOS paths only (`~/Library/Logs`).
- A restart can take up to 60 seconds after the swap.
- The extension checks that the `tsdk` folder exists, not that the binary runs. The updater validates the binary before it swaps the link.
