# dsh-session-purge

> 简体中文说明见 [README.md](README.md)

One-click cleanup for old **DeepSeek Harness (DSH)** sessions: a small button at the
bottom of the sidebar that moves every session **except the one you are currently
using** into a 7-day trash — session directories included — and can put them back if
you clicked too fast.

```
┌ session list ────────────────┐
│  …                           │
│                              │
├──────────────────────────────┤
│  🗑  ⚙  ⋯  ← new button here  │
└──────────────────────────────┘
```

## What it does

- **A button in the sidebar footer** (`sidebar.footer.action` slot) next to settings.
  Hovering shows the title `清理旧对话 / Purge old sessions`.
- **Preview first, delete second.** The first click only asks the host what *would*
  happen; the confirm dialog says how many sessions and how much space are at stake.
  If there is nothing to clean, it says so instead of opening a dialog that does nothing.
- **Nothing is erased immediately.** Removed sessions are moved into
  `$DSH_HOME/sessions/.purge-trash/<stamp>/` and stay there for 7 days:
  `/purge-undo` puts the newest batch back, `/purge-empty` drops the trash for good.
- **Keeps the session you have open.** The id comes from the sessions store
  (`retainedBy.mainView`), so it works no matter which route the app is on.
- **Skips live sessions.** Anything the host still has loaded (running or parked) is
  never touched — that includes parallel subagent sessions.
- **Shift-click narrows the blast radius** to the project you are currently in.
- **Four slash commands** for keyboard/automation use:
  - `/purge-old` — clean up now (the button previews first; the slash command runs
    directly with the same safety rules).
  - `/purge-sessions` — alias.
  - `/purge-undo [--list]` — restore the newest trash batch, or list the batches.
  - `/purge-empty` — empty the trash and actually free the disk space.
  - Flags: `--dry-run` (preview), `--keep=N` (keep the newest N regardless),
    `--project-only` (current project only), `--no-trash` (delete without a trash copy).
- **Safety valve.** If the current session cannot be determined, it deletes **nothing**
  and returns an error instead of wiping everything.

## Install

The plugin is a normal DSH profile bundle (host half + web client half). It is not on
npm — clone it and link it into your profile:

```bash
git clone https://github.com/lyw6263/dsh-session-purge.git
```

1. Link it as a dependency of your profile (default profile: `~/.dsh/profiles/desktop`):

   ```bash
   cd ~/.dsh/profiles/desktop
   pnpm add link:/absolute/path/to/dsh-session-purge
   ```

   A junction/symlink at `profiles/<name>/node_modules/@local/dsh-session-purge`
   works too and lets you `git pull` without reinstalling.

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

To uninstall: disable it in Settings → Plugins (or remove the entry from `bundles`) and
delete the `node_modules` link.

## Usage

- Click the button in the sidebar footer: the first click is a preview, and the confirm
  dialog states how many sessions and how much space are about to go. Cancel to do nothing.
- Shift-click it to clean only the project you are in.
- Or type `/purge-old`, `/purge-undo`, `/purge-empty` in the composer.
- The button reports the result inline for a few seconds, e.g.
  `已清理 12 个旧对话，释放 431.2 MB。已移入回收站，7 天内可用 /purge-undo 恢复。`
- Clicked it too fast? `/purge-undo` restores the newest batch (existing directories are
  never overwritten — those items are reported as failures instead).
- Clicking it with no session open shows `请先打开一个对话再清理。` — nothing is deleted.

## The trash

```text
$DSH_HOME/sessions/
├── --D-work-proj-a--/
├── .purge-trash/
│   ├── 20261220-211503-812/
│   │   ├── manifest.json        ← which sessions, how many bytes
│   │   └── --D-work-proj-a--/
│   │       └── session-ccc/     ← moved verbatim; /purge-undo moves it back
```

- A move across volumes cannot be done with `rename()`, so the plugin **refuses the
  delete and reports an error** rather than silently falling back to `rm`. `--no-trash`
  is the explicit opt-out.
- Retention comes from `trashRetentionDays` (default 7). `0` disables automatic
  pruning — the trash then only shrinks on `/purge-empty`.

## How it works

| Part | File | Role |
| --- | --- | --- |
| Host | `lib/index.js` | Registers the slash commands, scans `$DSH_HOME/sessions`, decides what is safe to delete, moves batches into/out of `.purge-trash`, emits `api-session/removed` so the sidebar drops the rows. |
| Client | `lib/client.js` | Renders the footer button, reads the active session id from the sessions store, calls `commands/execute` twice (preview, then run). |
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
- The button round-trips twice (`--dry-run`, then the real run) so the dialog can show
  real numbers; the slash command is a single call and therefore never prompts.

## Development

```bash
# host-side unit tests: fake sessions tree + fake cordis ctx, no dependencies
npm test        # or: node test/unit-host.mjs
```

`docs/DETAIL.md` documents the contracts this plugin depends on (slot props, Remote
signature, event relay) and the bugs that were fixed along the way.

## License

MIT — see [LICENSE](LICENSE).