# dsh-session-purge

One-click cleanup for old **DeepSeek Harness (DSH)** sessions: a small button at the
bottom of the sidebar that deletes every session **except the one you are currently
using** — including the session directories on disk — so the session list stops
growing forever.

一个给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的清理插件：侧边栏底部多一个
垃圾桶按钮，点一下就把「除当前对话以外」的旧对话（含磁盘上的会话目录）全部删掉。

```
┌ session list ────────────────┐
│  …                           │
│                              │
├──────────────────────────────┤
│  🗑  ⚙  ⋯  ← new button here  │
└──────────────────────────────┘
```

## What it does / 功能

- **A button in the sidebar footer** (`sidebar.footer.action` slot) next to 更多/设置.
  Hovering shows the title `清理旧对话 / Purge old sessions`.
- **Keeps the session you have open.** The id comes from the sessions store
  (`retainedBy.mainView`), so it works no matter which route the app is on.
- **Skips live sessions.** Anything the host still has loaded (running or parked) is
  never touched — that includes parallel subagent sessions.
- **Deletes from disk.** The session *directory* under `$DSH_HOME/sessions/<project>/<session>/`
  is removed recursively, so the data is really gone (the API only removes the row).
- **Two slash commands** for keyboard/automation use:
  - `/purge-old` — clean up now (asks for confirmation when clicked from the button;
    the slash command runs directly).
  - `/purge-sessions` — alias.
  - `/purge-old --dry-run` — preview only: prints how many sessions would go and how
    much space they take, deletes nothing.
- **Safety valve.** If the current session cannot be determined, it deletes **nothing**
  and returns an error instead of wiping everything.

## Install / 安装

The plugin is a normal DSH profile bundle (host half + web client half). It is not on
npm — clone it and link it into your profile:

```bash
git clone https://github.com/lyw6263/dsh-session-purge.git
```

1. Link it as a dependency of your profile (default profile: `~/.dsh/profiles/desktop`):

   ```bash
   cd ~/.dsh/profiles/desktop
   # pnpm/npm/bun — whichever your DSH install uses for the profile
   pnpm add link:/absolute/path/to/dsh-session-purge
   ```

   With pnpm, `link:` copies; a junction/symlink into
   `profiles/<name>/node_modules/@local/dsh-session-purge` works too and lets you
   `git pull` without reinstalling.

2. Add the bundle to `dsh.profile.bundles` in `profiles/<name>/package.json`:

   ```json
   {
     "dsh": {
       "profile": {
         "bundles": [
           "@deepseek-ai/dsh-bundle-core",
           "…",
           "@local/dsh-session-purge"
         ]
       }
     }
   }
   ```

3. Restart the app (host-side plugin code is loaded once at startup; the web half
   hot-reloads on refresh).

To uninstall: disable it in 设置 → 插件 (or remove the entry from `bundles`) and delete
the `node_modules` link.

## Usage / 用法

- Click the button in the sidebar footer. A native confirm dialog lists what will
  happen; cancel to do nothing.
- Or type `/purge-old` in the composer.
- The button reports the result inline for a few seconds, e.g.
  `已清理 12 个旧对话，释放 431.2 MB。`
- Clicking it with no session open shows `请先打开一个对话再清理。` — nothing is deleted.

## How it works / 实现

| Part | File | Role |
| --- | --- | --- |
| Host | `lib/index.js` | Registers the slash commands, scans `$DSH_HOME/sessions`, decides what is safe to delete, removes directories, emits `api-session/removed` so the sidebar drops the rows. |
| Client | `lib/client.js` | Renders the footer button, reads the active session id from the sessions store, calls the `commands/execute` Remote. |
| Config | `cordis.patch.yml` | Inserts the plugin into the profile tree. |

Notes for anyone hacking on it:

- Host code must declare its services: `const inject = ["commands"]` and
  `export { apply, inject }`. Without it cordis fails the fiber with
  `cannot get property "commands" without inject` and the commands silently never
  register. Sibling services are reached through `ctx.get(name)`, which cannot throw
  that proxy error.
- Session directory names are encoded (`~XXXX` per code unit, `--` for separators).
  The plugin decodes them back into ids before comparing, and compares against the
  **session id**, not the directory name.
- `lib/client.js` is intentionally pure ASCII: the GUI concatenates local client
  bundles and non-ASCII bytes get mangled into a `SyntaxError`, which makes the whole
  bundle silently not activate. Chinese strings are written as `\uXXXX` escapes.
- The button text/dialogs live in `MESSAGES` / `CONFIRM_TEXT` at the top of
  `lib/client.js`.

## Development / 开发

```bash
# host-side unit tests: fake sessions tree + fake cordis ctx, no dependencies
npm test        # or: node test/unit-host.mjs
```

`docs/DETAIL.md` documents the contracts this plugin depends on (slot props, Remote
signature, event relay) and the bugs that were fixed along the way.

## License

MIT — see [LICENSE](LICENSE).
