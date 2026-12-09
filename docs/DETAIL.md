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

## 4. Deleting a session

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

## 5. Safety rules

- Keep: the invoking session, plus everything `ctx.sessions.list()` /
  `ctx.agents.list()` still knows about (running turns, parked subagents).
- If neither of those yields a current session, **refuse** (`blocked`) rather than
  deleting everything.
- `--dry-run` prints the plan without touching the disk; the tests use it.

## 6. Tests

`test/unit-host.mjs` builds a fake sessions tree in `os.tmpdir()` plus a fake cordis
`ctx`, then asserts: encoding round trip, keep-current / keep-live / delete-unused,
non-session directories untouched, CJK project directories removed, decoded ids in the
`api-session/removed` payload, `blocked` deletes nothing, preview deletes nothing and
scans once, `keepLatest`, and a missing sessions root not being an error.

```bash
npm test        # or: node test/unit-host.mjs
```

Activation itself (fiber `active`, both commands registered) was verified against the
application's own cordis by mounting the module in a fresh `Context` with a stub
`commands` service.