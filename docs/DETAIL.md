# Implementation notes / 实现细节

This file records the DSH contracts this plugin depends on, and the traps that were
hit while building it. Useful if you want to write your own local DSH plugin.

## 1. Anatomy of a DSH profile bundle

A bundle is a normal package whose `package.json` carries a `dsh` field:

```json
{
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "inject": ["…"], "external": ["…"] }
  }
}
```

- `dsh.bundle.patch` points at a cordis patch that inserts the plugin into the tree:
  ```yaml
  - insert:
      - id: session-purge
        name: "@local/dsh-session-purge"
        config: {}
  ```
- `dsh.client` declares the browser half. DSH imports `exports["./client"]` and evaluates
  it in the web app.

## 2. Host half: services must be declared

`lib/index.js` exports `apply` **and** `inject`:

```js
const inject = ["commands"];
export { apply, inject };
```

Without `inject`, every `ctx.commands` read throws through the cordis proxy:

```
cannot get property "commands" without inject
```

…the fiber goes to `failed`, and the slash commands silently never exist. There is no
visible error in the GUI — this is the bug that made the button "do nothing" even
though the client half was fine. Check with `plugin_manager` / `list_plugins`: the
entry shows `fiberPhase: "failed"` plus the diagnostic.

Service lookup that must not throw uses the safe channel:

```js
const sessions = ctx.get("sessions")?.list?.() ?? [];
```

`ctx.get(name)` returns `undefined` instead of throwing when the service is absent.

### Slash command contract

`ctx.commands.register({ name, description, recordInput: false, handler })`; the name
must match `/^[a-z][a-z0-9_-]*$/u`. The handler receives a `CommandInvocation`:

```ts
{ commandId, agent: Session, rawInput: string, attachments: [], signal: AbortSignal }
```

`invocation.agent.session.id` is the session that invoked the command — the reliable
way to know "which session am I in" on the host side. The return value must be
`{ kind: "success" | "error", text: string }`.

## 3. Client half: the button

- Slot: `sidebar.footer.action` (list slot). The owner passes only `{ wide }`, but the
  slot also passes standard hooks, notably `useSessions`. The active session id is:

  ```js
  useSessions((state) =>
    Object.values(state.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id
  )
  ```

  `window.location.pathname` is **not** reliable: the app keeps `/` as the URL even
  after opening a session, so a route regex always yields `undefined`.
- The remote call takes **positional** arguments:

  ```js
  await ctx.remote.commands.execute(sessionId, "/purge-old", [])
  ```

  The first parameter is the wire `agentId`, typed as a session id — passing an
  unknown one yields `undefined` instead of an error, so always check for that.
- The returned value is `{ commandId, result: { kind, text } }`.

### ASCII only

The GUI concatenates local client bundles and does not survive non-ASCII bytes: a
Chinese string literal in `lib/client.js` becomes mojibake and the whole script dies
with `SyntaxError`, making the plugin silently inactive. All Chinese text in
`lib/client.js` is written as `\uXXXX` escapes; keep it that way.

## 4. Where a session lives on disk

A session on disk is `$DSH_HOME/sessions/<projectKey(cwd)>/<encodeSegment(sessionId)>/`
containing `session.v<N>.jsonl[.zstd]` files.

- `encodeSegment` escapes every non-alphanumeric code unit as `~XXXX` (uppercase hex)
  and separators as `--`; `decodeSegment` reverses it. **Compare against the decoded
  id**, never against the directory name.
- `$DSH_HOME` is `process.env.DSH_HOME` or `~/.dsh`.
- `projectKey` produces names like `--D-~5DE5~4F5C--`, so a "safe segment" regex that
  only allows `[A-Za-z0-9._-]` will silently skip every CJK working directory — that
  was a real bug here. Reject only `""`, `"."`, `".."` and names containing
  `/`, `\`, `\0`.
- After `rm -rf`, emit the relayed event so the sidebar drops the row:

  ```js
  ctx.emit("api-session/removed", sessionId)
  ```

  Declared in `dsh-api-remotes` as `{ mode: "emit", resources: { session: (id) => id } }`
  and handled on the client by the session controller.

## 5. The trash, and why it is a `rename()`

A session directory can be large, and `rm -rf` is not undoable. Since the session dir
and the trash dir live on the same volume, the plugin moves a whole session directory
with one `rename()` — cheap and atomic enough — and records the move in
`<trashRoot>/<stamp>/manifest.json`:

```json
{ "stamp": "20261220-211503-812", "createdAt": 1766235603812,
  "items": [{ "sessionId": "session-ccc", "projectDir": "…", "dirName": "…", "bytes": 4096 }] }
```

- `trashRoot()` is `$DSH_HOME/sessions/.purge-trash` (inside the sessions root on
  purpose, so `rename` stays on one volume). `scan()` skips it by name.
- If the trash root cannot be created, the purge **refuses** and returns an error. It
  never falls back to `rm`, because that would silently downgrade "recoverable" to
  "gone". `--no-trash` is the explicit opt-out.
- `undo()` reads the newest batch (or `--stamp`), moves each item back, and only deletes
  the batch directory when **every** item came back. A locked file leaves the batch in
  place so the next `/purge-undo` can retry.
- `pruneTrash()` runs at the start of each purge and drops batches older than
  `trashRetentionDays` (default `7`, clamped to `0…3650`). `0` means *never prune*: the
  plugin should not destroy data on a timer it was not asked to run.
- `listTrash()` reads the manifests, so `/purge-undo --list` can show stamp, count and
  size without walking the payload.

## 6. Flags

`parseFlags(rawInput)` is shared by every command, so the button and the composer cannot
drift apart:

| flag | effect |
| --- | --- |
| `--dry-run` | plan only, print the numbers, touch nothing |
| `--keep=N` | additionally keep the newest N sessions (clamped to 1000) |
| `--project-only` | restrict candidates to the current session's project directory |
| `--no-trash` | skip the trash and `rm` directly |
| `--list` | `/purge-undo` only: list batches instead of restoring |

`projectOnly` is applied inside `planOf()`, after the "keep current + keep live" set is
computed, using `projectDirOf(currentSessionId)`.

## 7. Safety rules

- Keep: the invoking session, plus everything `ctx.sessions.list()` /
  `ctx.agents.list()` still knows about (running turns, parked subagents).
- If neither of those yields a current session, **refuse** (`blocked`) rather than
  deleting everything.
- `--dry-run` prints the plan without touching the disk; the tests use it.
- Prefer the trash. Without it, a mis-click costs the user real conversations, and the
  GUI offers no undo.

## 8. Tests

`test/unit-host.mjs` builds a fake sessions tree in `os.tmpdir()` plus a fake cordis
`ctx`, then asserts: encoding round trip, keep-current / keep-live / delete-unused,
non-session directories untouched, CJK project directories removed, decoded ids in the
`api-session/removed` payload, `blocked` deletes nothing, preview deletes nothing and
scans once, `keepLatest`, a missing sessions root not being an error, four registered
commands, trash batch contents (count + bytes), undo restoring both projects, an emptied
batch after undo, `/purge-empty`, `projectOnly` scoping, flag parsing, retention `0`
keeping the batch, and an aged batch (manifest `createdAt` backdated) being pruned by
the next purge while the fresh one survives.

## 9. Client half notes

- The button does two round trips: `execute(sessionId, "/purge-old --dry-run", [])` for
  the numbers, then `execute(sessionId, "/purge-old", [])` after the user confirms. If
  the preview text contains `没有需要清理`, no dialog is opened at all.
- `event.shiftKey` is read in the slot's `onClick` to add `--project-only`.
- Keep `lib/client.js` pure ASCII after every edit; see §3 "ASCII only".

```bash
npm test        # or: node test/unit-host.mjs
```

Activation itself (fiber `active`, both commands registered) was verified against the
application's own cordis by mounting the module in a fresh `Context` with a stub
`commands` service.

## 10. Registry bookkeeping: the sidebar is a separate list

Moving a session folder away is not enough. The GUI renders the sidebar from the
`workspace` storage unit (`~/.dsh/storages/workspace.json`), whose
`tables.workspaces[<id>].sessionIds` array holds the row list. A folder removed without
touching that array leaves a **ghost row**: it stays visible, and opening it fails.

So `workspaceRegistry` is used, but *optionally* — never in `inject`. Reaching a service
that is not declared throws `cannot get property "…" without inject`, which would take
the whole plugin down on hosts that lack it; `ctx.get?.("workspaceRegistry")` returns
`undefined` there and purging still works (the row then disappears on the next DSH
restart, which drops ids whose folder is gone).

- Before the rename, `detachSession(id)` on every workspace holding the id; if the
  rename then throws, `attachSession(id)` puts it back.
- `/purge-undo` re-attaches each restored id to the workspace whose `path` matches the
  batch's project directory (`projectKey(path)`), and drops restored ids from the
  manifest so the next start-up does not re-detach them.
- `reconcile()` runs on `apply()` and at the start of every `run()`. It removes rows for
  ids recorded in any trash manifest, and — for folders deleted by something that left
  no manifest at all — rows whose directory exists nowhere under the sessions root. The
  second pass is skipped when `scan()` hit `maxSessions`, because a truncated listing
  would look like "missing" and detach live rows.