import { mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionPurge, encodeSegment, decodeSegment, projectKey, formatBytes, parseFlags, apply } from "../lib/index.js";

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`PASS ${name}`); return; }
  failures += 1;
  console.log(`FAIL ${name}`, extra === undefined ? "" : extra);
}

function makeCtx({ sessions = [], agents = [], current, workspaces = [] } = {}) {
  const emitted = [];
  const registered = [];
  const detachedCalls = [];
  const attachedCalls = [];
  const commands = { register: (def) => registered.push(def) };
  const workspaceEntities = workspaces.map((ws) => {
    const entity = {
      id: ws.id ?? `ws-${Math.random().toString(16).slice(2)}`,
      path: ws.path,
      sessionIds: [...(ws.sessionIds ?? [])],
      async detachSession(id) {
        detachedCalls.push([entity.id, id]);
        entity.sessionIds = entity.sessionIds.filter((value) => value !== id);
      },
      async attachSession(id) {
        attachedCalls.push([entity.id, id]);
        if (!entity.sessionIds.includes(id)) entity.sessionIds = [...entity.sessionIds, id];
      },
    };
    return entity;
  });
  const services = {
    sessions: { list: () => sessions.map((id) => ({ id })) },
    agents: {
      list: () => agents.map((id) => ({ session: { id } })),
      current: () => (current === undefined ? undefined : { session: { id: current } }),
    },
    commands,
    logger: { info: () => {} },
    workspaceRegistry: { list: () => workspaceEntities },
  };
  // The plugin reaches sibling services through ctx.get(name, false), the
  // cordis-safe path that cannot throw the "without inject" proxy error.
  const ctx = {
    ...services,
    get: (name) => services[name],
    emit: (event, payload) => emitted.push([event, payload]),
    effect: (fn) => fn(),
  };
  return { ctx, emitted, registered, detachedCalls, attachedCalls, workspaceEntities };
}

const root = join(tmpdir(), `purge-unit-${Date.now()}`);
const projectA = join(root, projectKey("D:/work/proj-a"));
const projectB = join(root, projectKey("D:/工作 目录"));

async function seed() {
  await mkdir(projectA, { recursive: true });
  await mkdir(projectB, { recursive: true });
  for (const [dir, id, bytes] of [
    [projectA, "session-aaa", 120],
    [projectA, "session-bbb", 240],
    [projectA, "session-ccc", 360],
    [projectB, "session-ff space", 480],
  ]) {
    const target = join(dir, encodeSegment(id));
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "session.v1.jsonl"), "x".repeat(bytes));
  }
  await mkdir(join(projectA, "not-a-session"), { recursive: true });
  await writeFile(join(projectA, "not-a-session", "notes.txt"), "keep me");
}

await seed();
delete process.env.DSH_SESSION_ID;

// 1. encoding round trip
check("encode/decode round trip CJK", decodeSegment(encodeSegment("会话 1")) === "会话 1", decodeSegment(encodeSegment("会话 1")));
check("decode plain id", decodeSegment("session-aaa") === "session-aaa");
check("formatBytes", formatBytes(1536) === "1.5 KB", formatBytes(1536));

// 2. normal purge: keep the invoking session and the live one
{
  const { ctx, emitted, registered } = makeCtx({ sessions: ["session-bbb"], agents: ["session-bbb"] });
  apply(ctx, { sessionsRoot: root });
  const purge = new SessionPurge(ctx, { sessionsRoot: root });
  const result = await purge.run({ agent: { session: { id: "session-aaa" } } });
  check("run reports success", result.kind === "success", result);
  check("run text mentions 2 cleaned", /2/.test(result.text), result.text);
  const left = (await readdir(projectA)).sort();
  check("current session kept", left.includes("session-aaa"), left);
  check("live session kept", left.includes("session-bbb"), left);
  check("unused session deleted", !left.includes("session-ccc"), left);
  check("non-session dir untouched", left.includes("not-a-session"), left);
  check("escaped session deleted", (await readdir(projectB)).length === 0, await readdir(projectB));
  check("two removal events", emitted.filter(([e]) => e === "api-session/removed").length === 2, emitted);
  check("decoded id in event", emitted.some(([, p]) => p === "session-ff space"), emitted);
  check("four commands registered", registered.length === 4, registered.map((r) => r.name));
  check("undo and empty registered", ["purge-undo", "purge-empty"].every((name) => registered.some((r) => r.name === name)), registered.map((r) => r.name));
  check("recordInput false", registered.every((r) => r.recordInput === false));
}

// 3. blocked: no current session and no live session means nothing is deleted
{
  await seed();
  const { ctx, emitted } = makeCtx({});
  const purge = new SessionPurge(ctx, { sessionsRoot: root });
  const result = await purge.run(undefined);
  check("blocked returns error", result.kind === "error", result);
  check("blocked deletes nothing", (await readdir(projectA)).length === 4, await readdir(projectA));
  check("blocked emits nothing", emitted.length === 0, emitted);
}

// 4. preview reports without deleting, and only scans once per plan
{
  await seed();
  const { ctx } = makeCtx({ sessions: ["session-bbb"] });
  const purge = new SessionPurge(ctx, { sessionsRoot: root });
  let scans = 0;
  const scan = purge.scan.bind(purge);
  purge.scan = async () => { scans += 1; return scan(); };
  const preview = await purge.preview({ currentSessionId: "session-aaa" });
  check("preview deletes nothing", (await readdir(projectA)).length === 4, await readdir(projectA));
  check("preview lists 2 candidates", preview.deleted.length === 2, preview.deleted.map((d) => d.sessionId));
  check("preview bytes counted", preview.bytes === 360 + 480, preview.bytes);
  check("preview scanned once", scans === 1, scans);
}

// 5. keepLatest
{
  await seed();
  const { ctx } = makeCtx({ sessions: ["session-bbb"] });
  const purge = new SessionPurge(ctx, { sessionsRoot: root });
  const preview = await purge.preview({ currentSessionId: "session-aaa", keepLatest: 1 });
  check("keepLatest keeps one more", preview.deleted.length === 1, preview.deleted.map((d) => d.sessionId));
}

// 6. missing root is not an error
{
  const { ctx } = makeCtx({ current: "session-x" });
  const purge = new SessionPurge(ctx, { sessionsRoot: join(root, "does-not-exist") });
  const result = await purge.run({ agent: { session: { id: "session-x" } } });
  check("missing root success", result.kind === "success", result);
}

// 7. purge moves into the trash, undo puts it back
{
  await seed();
  const { ctx } = makeCtx({ sessions: ["session-bbb"] });
  const purge = new SessionPurge(ctx, { sessionsRoot: root });
  await purge.emptyTrash();
  const result = await purge.run({ agent: { session: { id: "session-aaa" } }, rawInput: "/purge-old" });
  check("purge reports trash hint", result.kind === "success" && result.text.includes("回收站"), result.text);
  const batches = await purge.listTrash();
  check("one trash batch", batches.length === 1, batches);
  check("trash keeps two items", batches[0].items === 2, batches[0]);
  check("trash keeps bytes", batches[0].bytes === 360 + 480, batches[0].bytes);
  check("session moved out of project", !(await readdir(projectA)).includes("session-ccc"));
  const undone = await purge.runUndo({ rawInput: "/purge-undo" });
  check("undo reports restored", undone.kind === "success" && undone.text.includes("已恢复 2"), undone.text);
  const back = (await readdir(projectA)).sort();
  check("undone session is back", back.includes("session-ccc"), back);
  check("other project restored", (await readdir(projectB)).length === 1, await readdir(projectB));
  check("trash emptied after undo", (await purge.listTrash()).length === 0);
}

// 8. purge-empty drops the trash for good
{
  await seed();
  const { ctx } = makeCtx({ sessions: [] });
  const purge = new SessionPurge(ctx, { sessionsRoot: root });
  await purge.run({ agent: { session: { id: "session-aaa" } }, rawInput: "/purge-old" });
  const emptied = await purge.runEmpty();
  check("empty reports batches", emptied.kind === "success" && emptied.text.includes("已清空回收站"), emptied.text);
  check("trash is empty after empty", (await purge.listTrash()).length === 0);
}

// 9. projectOnly narrows the blast radius to the current project
{
  await seed();
  const { ctx } = makeCtx({ sessions: [] });
  const purge = new SessionPurge(ctx, { sessionsRoot: root });
  const scoped = await purge.preview({ currentSessionId: "session-ff space", projectOnly: true });
  check("projectOnly touches only its own project", scoped.deleted.length === 0, scoped.deleted.map((d) => d.sessionId));
  const wide = await purge.preview({ currentSessionId: "session-ff space" });
  check("unscoped plan reaches other projects", wide.deleted.length === 3, wide.deleted.map((d) => d.sessionId));
}

// 10. flag parsing and trash retention
{
  check("flag keep", parseFlags("/purge-old --keep=3").keep === 3);
  check("flag dry-run", parseFlags("/purge-old --dry-run").dryRun === true);
  check("flag project-only", parseFlags("/purge-old --project-only").projectOnly === true);
  check("flag list", parseFlags("/purge-undo --list").list === true);
  check("flags default off", !parseFlags("/purge-old").dryRun && !parseFlags("/purge-old").keep);
  // `trashRetentionDays: 0` means "never prune automatically", not "drop at once":
  // the trash may only ever grow when the user asks (/purge-empty).
  const { ctx } = makeCtx({ sessions: [] });
  const keepForever = new SessionPurge(ctx, { sessionsRoot: root, trashRetentionDays: 0 });
  await keepForever.emptyTrash();
  await keepForever.run({ agent: { session: { id: "session-aaa" } }, rawInput: "/purge-old" });
  check("zero retention never prunes", (await keepForever.listTrash()).length === 1);

  // Aging batches are dropped by the next purge, older ones only.
  await seed();
  const aged = new SessionPurge(ctx, { sessionsRoot: root, trashRetentionDays: 7 });
  const stale = (await aged.listTrash())[0];
  const manifestPath = join(stale.dir, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.createdAt = Date.now() - 30 * 24 * 60 * 60 * 1000;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await aged.run({ agent: { session: { id: "session-aaa" } }, rawInput: "/purge-old" });
  const afterPrune = await aged.listTrash();
  check("aged batch pruned by next purge", afterPrune.length === 1, afterPrune);
  check("fresh batch survives prune", afterPrune[0].stamp !== stale.stamp, [stale.stamp, afterPrune[0]?.stamp]);
}

// 11. the sidebar row is detached from the workspace registry, and put back on undo
{
  await seed();
  const { ctx, detachedCalls, attachedCalls, workspaceEntities } = makeCtx({
    sessions: [],
    workspaces: [
      {
        id: "ws-a",
        path: "D:/work/proj-a",
        sessionIds: ["session-aaa", "session-bbb", "session-ccc"],
      },
    ],
  });
  const purge = new SessionPurge(ctx, { sessionsRoot: root });
  await purge.emptyTrash();
  const result = await purge.run({ agent: { session: { id: "session-aaa" } }, rawInput: "/purge-old" });
  check("registry: purge success", result.kind === "success", result);
  check(
    "registry: deleted ids detached",
    detachedCalls.some(([, id]) => id === "session-bbb") && detachedCalls.some(([, id]) => id === "session-ccc"),
    detachedCalls,
  );
  check("registry: current session kept", !detachedCalls.some(([, id]) => id === "session-aaa"), detachedCalls);
  check(
    "registry: workspace no longer lists deleted ids",
    !workspaceEntities[0].sessionIds.includes("session-bbb") && !workspaceEntities[0].sessionIds.includes("session-ccc"),
    workspaceEntities[0].sessionIds,
  );
  const undone = await purge.runUndo({ rawInput: "/purge-undo" });
  check("registry: undo success", undone.kind === "success", undone);
  check(
    "registry: undo re-attaches rows",
    attachedCalls.some(([, id]) => id === "session-bbb") && attachedCalls.some(([, id]) => id === "session-ccc"),
    attachedCalls,
  );
  check(
    "registry: restored ids are back in the workspace",
    workspaceEntities[0].sessionIds.includes("session-bbb") && workspaceEntities[0].sessionIds.includes("session-ccc"),
    workspaceEntities[0].sessionIds,
  );

  // A ghost row left by an older build is healed by reconcile().
  await purge.run({ agent: { session: { id: "session-aaa" } }, rawInput: "/purge-old" });
  workspaceEntities[0].sessionIds = ["session-aaa", "session-bbb", "session-ccc"];
  const healed = await purge.reconcile();
  check("registry: reconcile reports ghost", healed.detached.includes("session-bbb"), healed);
  check(
    "registry: reconcile detaches ghost rows",
    !workspaceEntities[0].sessionIds.includes("session-bbb") && !workspaceEntities[0].sessionIds.includes("session-ccc"),
    workspaceEntities[0].sessionIds,
  );

  // Sweep: an id with no directory anywhere under the root is a ghost even when
  // no manifest ever recorded it.
  workspaceEntities[0].sessionIds = ["session-aaa", "session-ghost"];
  const swept = await purge.reconcile();
  check("registry: sweep catches missing directory", swept.detached.includes("session-ghost"), swept);
  check(
    "registry: sweep keeps existing session",
    workspaceEntities[0].sessionIds.includes("session-aaa"),
    workspaceEntities[0].sessionIds,
  );
}

await rm(root, { recursive: true, force: true });
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);