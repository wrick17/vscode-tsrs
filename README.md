# tsrs for VS Code

![tsrs banner: "TypeScript in Rust (unofficial)" next to a VS Code editor where tsrs reports a type error and the status bar shows the tsrs version](images/banner.png)

**Run VS Code's TypeScript and JavaScript language features on [tsrs](https://github.com/oxc-project/tsrs) instead of TypeScript.**

tsrs is the oxc project's Rust port of TypeScript 7. This extension downloads tsrs from npm, keeps it up to date, and hands it to Microsoft's TypeScript (Native Preview) extension to serve your editor.

This is an unofficial extension. It is not affiliated with the oxc project or Microsoft.

## Install

The extension is not on the VS Code Marketplace or Open VSX. Install it from a GitHub release:

1. Download `tsrs-vscode-<version>.vsix` from the [latest release](https://github.com/wrick17/vscode-tsrs/releases/latest).
2. Install the file in one of these ways:
   - Drag it into VS Code's Extensions view.
   - Run **Extensions: Install from VSIX...** from the Command Palette.
   - Run `code --install-extension tsrs-vscode-0.1.0.vsix` in a terminal.
3. When VS Code asks **Use tsrs for TypeScript and JavaScript?**, select **Yes**.

The extension changes no settings and installs nothing until you select **Yes**. **Not now** leaves everything as it was. To turn it on later, run **tsrs: Enable**.

### Requirements

| Requirement | Detail |
|---|---|
| VS Code | 1.126 or later |
| TypeScript (Native Preview) | `TypeScriptTeam.native-preview`. The VSIX does not bring it along. When you select **Yes**, the extension installs it from the Marketplace, waits for it, then continues. |
| Network | Access to `registry.npmjs.org` |
| Node.js | Not needed |
| Window | A local window. In a remote window (SSH, WSL, containers, Codespaces), the extension shows a one-time note and changes nothing. |

## How it works

TypeScript (Native Preview) is the language client. It starts the `tsgo` server from the folder in `js/ts.tsdk.path`. This extension puts the tsrs binary in that folder.

When you enable tsrs, the extension changes three settings in your User settings:

| Setting | Value | Effect |
|---|---|---|
| `js/ts.tsdk.path` | The installed tsrs folder in the extension's global storage | TypeScript (Native Preview) runs tsrs. |
| `js/ts.experimental.useTsgo` | `true` | VS Code's built-in TypeScript support steps aside for TypeScript (Native Preview). |
| `settingsSync.ignoredSettings` | Adds the two keys above | Settings Sync stops copying this machine's tsrs path to your other machines. |

Before it writes them, the extension saves your previous values in `~/.tsrs-vscode/receipts.json`, one entry per settings file. **tsrs: Disable** restores those values and removes the two entries it added to `settingsSync.ignoredSettings`. It skips any key you changed yourself after it wrote it.

`settingsSync.ignoredSettings` is an application-wide setting, so Settings Sync exclusions are added to the default profile's settings.

TypeScript (Native Preview) does not watch `js/ts.tsdk.path`. The extension restarts its server in every open window when that path changes, so the switch takes effect without a reload.

The status bar shows `tsrs <version>` while tsrs serves the editor. Click it to open the log.

## Updates

- The extension installs the version that npm tags `latest` for the `tsrs` package.
- It downloads the matching `@tsrs/<platform>` package from `registry.npmjs.org`.
- It checks the download against the package's sha512 integrity from npm and rejects a mismatch.
- It checks for a new version every hour. Run **tsrs: Check for Updates** to check now.
- After an update, every open VS Code window restarts its language server on the new version.
- Only one window downloads at a time. The others pick up the new version when it is ready.
- It keeps the current version and the previous one, and deletes older versions. On Windows, a version that a window still runs stays until a later update.

tsrs is licensed under Apache-2.0. The extension downloads it at run time and does not bundle it.

## Commands

| Command | What it does |
|---|---|
| **tsrs: Enable** | Installs TypeScript (Native Preview) and tsrs if needed, then points TypeScript (Native Preview) at tsrs. |
| **tsrs: Disable** | Restores your previous settings and restarts the language server without tsrs. |
| **tsrs: Check for Updates** | Checks npm for a newer tsrs now. |
| **tsrs: Show Log** | Opens the `tsrs` output channel. |

## Platforms

| Platform | Status |
|---|---|
| macOS arm64 | Tested |
| macOS x64 | Supported, untested |
| Linux x64 and arm64, glibc and musl | Supported, untested |
| Windows x64 and arm64 | Supported, untested |

On any other platform, the extension shows a warning and leaves VS Code's TypeScript in place.

## Troubleshooting

### Find out what happened

Run **tsrs: Show Log**. The log records each update check, download, version switch, and server restart, with the error for any failure.

### Go back to VS Code's TypeScript

Run **tsrs: Disable**.

If you uninstall the extension while tsrs is on, VS Code runs the extension's uninstall script the next time it starts after removing the extension. This can take two restarts. The script restores your previous values in `settings.json`, keeps your comments and other settings, and skips any key you changed yourself. If it cannot parse the file with certainty, or the file changes while it works, it leaves the file as it is.

The script has these limits:

- It restores settings only for the VS Code installation it runs in. Stable and Insiders keep separate settings, so each restores its own.
- If `settingsSync.ignoredSettings` contains comments or a trailing comma, the script leaves the two entries it added there. They are harmless.
- Removing the extension from one profile while other profiles keep it does not run the script. Run **tsrs: Disable** in that profile first.
- If you moved a portable VS Code to another folder after you enabled tsrs, the script does not find the old settings. Restore them by hand.

To restore by hand, open **Preferences: Open User Settings (JSON)** and do the following:

1. Remove `js/ts.tsdk.path` if it points into `wrick17.tsrs-vscode`.
2. Set `js/ts.experimental.useTsgo` back to your previous value, or remove it.
3. Remove `js/ts.experimental.useTsgo` and `js/ts.tsdk.path` from `settingsSync.ignoredSettings`.
4. Delete `~/.tsrs-vscode`.

### tsrs does not install

The extension downloads only from `https://registry.npmjs.org`. It does not read `.npmrc` and does not use a custom registry or mirror. If your network blocks `registry.npmjs.org`, the install fails and the log shows the request error. VS Code keeps its own TypeScript until an install succeeds.

### A workspace overrides tsrs

If a workspace sets its own `js/ts.tsdk.path`, that value can take precedence over tsrs. The extension warns once per workspace. Remove the setting from the workspace's `.vscode/settings.json` to use tsrs there.

### TypeScript (Native Preview) is missing

When you select **Yes** or run **tsrs: Enable**, the extension installs it. If the install fails, for example in a VS Code build without Marketplace access, the extension turns itself off again, changes no settings, and offers **Open Marketplace**.

If you uninstall TypeScript (Native Preview) while tsrs is on, the extension warns you. Run **tsrs: Enable** to reinstall it, or **tsrs: Disable** to go back to VS Code's TypeScript.

### Remote windows

In a remote window, the extension does nothing except show a one-time note. tsrs works in local windows only.

Your User settings also apply to SSH, WSL and container windows. After **tsrs: Enable**, those windows have `js/ts.experimental.useTsgo` set to `true` and a `js/ts.tsdk.path` that does not exist on the remote:

- If TypeScript (Native Preview) is installed on the remote, it falls back to its bundled TypeScript 7.
- If it is not installed there, VS Code's built-in TypeScript keeps serving the window.

Run **tsrs: Disable** if you do not want TypeScript 7 in remote windows.

## Development

```sh
npm test                           # runs the node:test suite in test/
npx -y @vscode/vsce@3 package      # builds tsrs-vscode-<version>.vsix
```

## License

[MIT](LICENSE). tsrs is licensed separately under Apache-2.0.
