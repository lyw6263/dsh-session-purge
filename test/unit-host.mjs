import { mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionPurge, encodeSegment, decodeSegment, projectKey, formatBytes, apply } from "../lib/index.js";

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`PASS ${name}`); return; }
  failures += 1;
  console.log(`FAIL ${name}`, extra === undefined ? "" : extra);
}

function makeCtx({ sessions = [], agents = [], current } = {}) {
  const emitted = [];
  const registered = [];
  const commands = { register: (def) => registered.push(def) };
  const services = {
    sessions: { list: () => sessions.map((id) => ({ id })) },
    agents: {
      list: () => agents.map((id) => ({ session: { id } })),
      current: () => (current === undefined ? undefined : { session: { id: current } }),
    },
    commands,
    logger: { info: () => {} },
  };
  // The plugin reaches sibling services through ctx.get(name, false), the
  // cordis-safe path that cannot throw the "without inject" proxy error.
  const ctx = {
    ...services,
    get: (name) => services[name],
    emit: (event, payload) => emitted.push([event, payload]),
    effect: (fn) => fn(),
  };
  return { ctx, emitted, registered };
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
  check("two commands registered", registered.length === 2, registered.map((r) => r.name));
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

await rm(root, { recursive: true, force: true });
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);