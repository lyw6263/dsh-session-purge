/**
 * `@local/dsh-session-purge` — one-click cleanup for old DSH sessions.
 *
 * DSH has no "delete one session" remote: the shipped lifecycle is archive /
 * unarchive / pin. A session on disk is a directory
 * (`<DSH_HOME>/sessions/<projectKey(cwd)>/<encodeSegment(id)>`) holding one or
 * more `session.v<N>.jsonl[.zstd]` generation files, so deleting a session means
 * removing that directory.
 *
 * The Host contributes no Remote namespace of its own — the browser can only
 * reach the namespaces a Host plugin mounts through the API Gateway, and a
 * profile plugin cannot mount one. So the Host half is a slash command
 * (`/purge-old`, `/purge-sessions`): the browser button submits the line through
 * the built-in `commands/execute` Remote, and the handler runs here, in process,
 * against the same directories. The text result comes back to the button.
 *
 * Safety model: a session is deleted only when it is neither the session the
 * command runs from (`invocation.agent.session.id`) nor attached to a live
 * agent in this process. When neither can be determined, nothing is deleted.
 * @module @local/dsh-session-purge
 */
import { readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** `session.v3.jsonl`, `session.v3.jsonl.zstd` and legacy `session.jsonl` are what the JSONL provider lists. */
const GENERATION_FILE = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/u;

/**
 * Whether a `readdir` entry name is usable as one path segment. Names come from
 * the directory listing itself, so the only names to reject are the two traversal
 * segments and anything a filesystem could not have produced — notably not `~`,
 * which is how the provider escapes non-ASCII: a project under `D:/工作` is
 * `--D-~5DE5~4F5C--`, and skipping it would silently leave that project alone.
 * @param {string} name the entry name.
 * @returns {boolean} true when the name is one safe segment.
 */
function isSegmentName(name) {
	return name !== "" && name !== "." && name !== ".." && !/[/\\\u0000]/u.test(name);
}

/**
 * Mirrors `encodeSegment` from `@deepseek-ai/dsh-session-persistence-jsonl`.
 * @param {string} raw a directory segment.
 * @returns {string} the on-disk directory name.
 */
export function encodeSegment(raw) {
	if (raw === "") return "~";
	if (raw === ".") return "~002E";
	if (raw === "..") return "~002E~002E";
	return raw.replaceAll(/[^A-Za-z0-9._-]/gu, (char) => `~${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
}

/**
 * Inverse of {@link encodeSegment}. Session ids are usually plain ASCII and pass
 * through unchanged; the round trip matters because ids are compared against the
 * ones the session service reports, and a directory name is not an id.
 * @param {string} encoded an on-disk directory name.
 * @returns {string} the decoded segment.
 */
export function decodeSegment(encoded) {
	if (encoded === "~") return "";
	return encoded.replaceAll(/~([0-9A-Fa-f]{4})/gu, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/**
 * Mirrors `projectKey` from `@deepseek-ai/dsh-session-persistence-jsonl`: the
 * separator run is collapsed into a single `-`, so `D:\work\proj` is
 * `--D-work-proj--` and every character outside ASCII survives as `~XXXX`
 * (CJK and spaces included).
 * @param {string} cwd the session working directory.
 * @returns {string} the project directory name under the sessions root.
 */
export function projectKey(cwd) {
	const readable = cwd
		.replaceAll(/[\\/:]+/gu, "-")
		.replaceAll(/[^A-Za-z0-9._-]/gu, (char) => `~${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
	return `--${readable.replace(/^-+/u, "") || "root"}`.slice(0, 251) + "--";
}

/**
 * Sessions that must never be deleted: the ones agents are attached to right now,
 * which this process still holds open.
 * @param {object} ctx plugin context.
 * @returns {Set<string>} live session ids.
 */
function liveSessionIds(ctx) {
	const live = new Set();
	for (const entry of ctx.get?.("sessions")?.list?.() ?? []) {
		const id = entry?.header?.id ?? entry?.id;
		if (typeof id === "string") live.add(id);
	}
	for (const agent of ctx.get?.("agents")?.list?.() ?? []) {
		const id = agent?.session?.id ?? agent?.sessionId;
		if (typeof id === "string") live.add(id);
	}
	return live;
}

/**
 * Where session directories live: the configured root, else the JSONL
 * provider's own location, else `<DSH_HOME>/sessions`.
 * @param {object} ctx plugin context.
 * @param {string | undefined} configured the `sessionsRoot` config entry.
 * @returns {string} an absolute path.
 */
function sessionsRootFor(ctx, configured) {
	const trimmed = configured?.trim();
	if (trimmed) return resolve(trimmed);
	const fromProvider = ctx.get?.("sessionPersistence")?.location?.path;
	if (typeof fromProvider === "string" && fromProvider.length > 0) return resolve(fromProvider);
	return join(process.env.DSH_HOME?.trim() || join(homedir(), ".dsh"), "sessions");
}

/** @param {unknown} value a config value. @returns {number} a usable scan limit. */
function scanLimit(value) {
	const limit = Number(value);
	return Number.isFinite(limit) && limit > 0 ? Math.min(Math.trunc(limit), 5000) : 2000;
}

/**
 * Human-readable size for the result text.
 * @param {number} bytes the byte count.
 * @returns {string} e.g. `14.6 MB`.
 */
export function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${unit === 0 ? String(Math.round(value)) : value.toFixed(1)} ${units[unit]}`;
}

/**
 * The cleanup itself: report, then delete, every session except the one the
 * caller is reading.
 */
export class SessionPurge {
	/**
	 * @param {object} ctx plugin context.
	 * @param {{sessionsRoot?: string, maxSessions?: number}} [config] validated config.
	 */
	constructor(ctx, config = {}) {
		this.ctx = ctx;
		this.config = { sessionsRoot: config?.sessionsRoot ?? "", maxSessions: scanLimit(config?.maxSessions) };
	}

	/** @returns {string} the absolute sessions root this service deletes under. */
	sessionsRoot() {
		return sessionsRootFor(this.ctx, this.config.sessionsRoot);
	}

	/**
	 * Every session directory under the sessions root, newest first.
	 * No Agent is ever resumed here: only directory names and mtimes are read.
	 * @returns {Promise<Array<{sessionId: string, dirName: string, projectDir: string, dir: string, bytes: number, updatedAt: number}>>} sessions.
	 */
	async scan() {
		const sessionsRoot = this.sessionsRoot();
		const found = [];
		let projects;
		try {
			projects = await readdir(sessionsRoot, { withFileTypes: true });
		} catch (error) {
			if (error?.code === "ENOENT") return [];
			throw new Error(`无法读取会话目录 ${sessionsRoot}：${error?.message ?? error}`);
		}
		for (const project of projects) {
			if (!project.isDirectory() || !isSegmentName(project.name)) continue;
			const projectDir = join(sessionsRoot, project.name);
			let entries;
			try {
				entries = await readdir(projectDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!entry.isDirectory() || !isSegmentName(entry.name)) continue;
				const dir = join(projectDir, entry.name);
				let files;
				try {
					files = await readdir(dir, { withFileTypes: true });
				} catch {
					continue;
				}
				const logs = files.filter((file) => file.isFile() && GENERATION_FILE.test(file.name));
				if (logs.length === 0) continue;
				let bytes = 0;
				let updatedAt = 0;
				for (const log of logs) {
					try {
						const info = await stat(join(dir, log.name));
						bytes += info.size;
						updatedAt = Math.max(updatedAt, info.mtimeMs);
					} catch {
						// A generation file removed between readdir and stat simply stops counting.
					}
				}
				found.push({
					sessionId: decodeSegment(entry.name),
					dirName: entry.name,
					projectDir: project.name,
					dir,
					bytes,
					updatedAt: Math.round(updatedAt),
				});
			}
		}
		found.sort((left, right) => right.updatedAt - left.updatedAt);
		return found.slice(0, this.config.maxSessions);
	}

	/**
	 * @param {string | undefined} requested the caller's active session.
	 * @returns {string | undefined} the session to protect from deletion.
	 */
	currentSessionId(requested) {
		if (typeof requested === "string" && requested.length > 0) return requested;
		const fromEnv = process.env.DSH_SESSION_ID?.trim();
		if (fromEnv) return fromEnv;
		const active = this.ctx.get?.("agents")?.current?.()?.session?.id;
		return typeof active === "string" && active.length > 0 ? active : undefined;
	}

	/**
	 * Split the scanned sessions into "delete" and "keep".
	 * @param {{currentSessionId?: string, keepLatest?: number} | undefined} request the caller's request.
	 * @returns {Promise<object>} the plan.
	 */
	async plan(request) {
		return this.planOf(await this.scan(), request);
	}

	/**
	 * The pure half of {@link plan}: no I/O, so a caller that already scanned can
	 * reuse the listing instead of walking the disk twice.
	 * @param {Array<object>} sessions the scan result.
	 * @param {{currentSessionId?: string, keepLatest?: number} | undefined} request the caller's request.
	 * @returns {object} the plan.
	 */
	planOf(sessions, request) {
		const keepLatest = Number.isFinite(request?.keepLatest) ? Math.max(0, Math.trunc(request.keepLatest)) : 0;
		const currentSessionId = this.currentSessionId(request?.currentSessionId);
		const live = liveSessionIds(this.ctx);
		/** Everything in here survives: the live sessions plus the caller's own session. */
		const keep = new Set(live);
		if (currentSessionId !== undefined) keep.add(currentSessionId);
		const kept = [];
		const skipped = [...live];
		const keptLatest = [];
		const deleted = [];
		let latest = 0;
		for (const session of sessions) {
			if (keep.has(session.sessionId)) {
				if (session.sessionId === currentSessionId) kept.push(session.sessionId);
				continue;
			}
			const candidate = {
				sessionId: session.sessionId,
				dirName: session.dirName,
				bytes: session.bytes,
				updatedAt: session.updatedAt,
				projectDir: session.projectDir,
				dir: session.dir,
			};
			if (latest < keepLatest) {
				latest += 1;
				keptLatest.push(candidate);
				continue;
			}
			deleted.push(candidate);
		}
		return {
			currentSessionId,
			// Nothing to protect means the caller/agent identity was unreadable: refuse
			// rather than treat "unknown" as "delete everything".
			blocked: keep.size === 0,
			kept,
			skipped,
			keptLatest,
			deleted,
			failures: [],
			remains: sessions.length,
			bytes: 0,
		};
	}

	/**
	 * Report what a purge would remove, without touching anything.
	 * @param {{currentSessionId?: string, keepLatest?: number} | undefined} request the caller's request.
	 * @returns {Promise<object>} the plan plus the bytes that would be freed.
	 */
	async preview(request) {
		const plan = await this.plan(request);
		return { ...plan, remains: 0, bytes: plan.deleted.reduce((sum, item) => sum + item.bytes, 0) };
	}

	/**
	 * Delete every session except `currentSessionId` (and, optionally, the newest
	 * `keepLatest` sessions). Each candidate is one whole session directory.
	 * @param {{currentSessionId?: string, keepLatest?: number} | undefined} request the caller's request.
	 * @param {{plan?: object}} [options] a plan to reuse instead of scanning again.
	 * @returns {Promise<object>} what was deleted.
	 */
	async purge(request, options = {}) {
		const plan = options.plan ?? (await this.plan(request));
		if (plan.blocked) {
			return { ...plan, deleted: [], failures: [], remains: plan.remains, bytes: 0 };
		}
		const failures = [];
		const deleted = [];
		for (const candidate of plan.deleted) {
			try {
				await rm(candidate.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
				deleted.push(candidate);
				// The session controller relays `api-session/removed` to the browser, which
				// drops the row from the sidebar without a reload.
				this.ctx.emit("api-session/removed", candidate.sessionId);
			} catch (error) {
				failures.push({ sessionId: candidate.sessionId, reason: String(error?.message ?? error) });
			}
		}
		const remaining = await this.scan();
		return {
			currentSessionId: plan.currentSessionId,
			kept: plan.kept,
			skipped: plan.skipped,
			keptLatest: plan.keptLatest,
			deleted,
			failures,
			remains: remaining.length,
			bytes: deleted.reduce((sum, item) => sum + item.bytes, 0),
		};
	}

	/**
	 * One command's worth of cleanup: delete every session except the one the
	 * command runs from.
	 * @param {object} [invocation] the command invocation; `agent.session.id` is authoritative.
	 * @returns {Promise<{kind: 'success' | 'error', text: string}>} the settled command result.
	 */
	async run(invocation) {
		const requested = invocation?.agent?.session?.id ?? invocation?.agent?.id;
		const currentSessionId = this.currentSessionId(
			typeof requested === "string" && requested.length > 0 ? requested : undefined,
		);
		/** `/purge-old --dry-run` reports the same plan and deletes nothing. */
		const dryRun = /\bdry-run\b/u.test(String(invocation?.rawInput ?? ""));
		let plan;
		try {
			plan = this.planOf(await this.scan(), { currentSessionId });
		} catch (error) {
			return { kind: "error", text: String(error?.message ?? error) };
		}
		if (plan.blocked) {
			return {
				kind: "error",
				text: "无法确定当前对话，已取消清理，未删除任何内容。请在某个对话里再试，或直接在输入框发送 /purge-old。",
			};
		}
		if (plan.deleted.length === 0) {
			return { kind: "success", text: plan.skipped.length > 0 ? "没有需要清理的旧对话（当前对话与运行中的对话已保留）。" : "没有需要清理的旧对话。" };
		}
		if (dryRun) {
			const bytes = plan.deleted.reduce((sum, item) => sum + item.bytes, 0);
			return {
				kind: "success",
				text: `预览（未删除）：将清理 ${plan.deleted.length} 个旧对话，释放 ${formatBytes(bytes)}。当前对话与运行中的 ${plan.skipped.length} 个对话会保留。`,
			};
		}
		const result = await this.purge({ currentSessionId }, { plan });
		const head = result.failures.length === 0
			? `已清理 ${result.deleted.length} 个旧对话，释放 ${formatBytes(result.bytes)}。`
			: `已清理 ${result.deleted.length} 个旧对话，${result.failures.length} 个删除失败。`;
		const tail = result.skipped.length > 0 ? `运行中的 ${result.skipped.length} 个对话已保留。` : "";
		const failed = result.failures.length === 0 ? "" : ` 失败：${result.failures.map((item) => item.sessionId).join("、")}。`;
		return { kind: result.failures.length === 0 ? "success" : "error", text: `${head}${tail}${failed}` };
	}
}

/**
 * Slash commands this plugin owns. Both delete every session but the one they
 * are run from, so the button and the composer share one implementation.
 */
const COMMANDS = [
	{
		name: "purge-old",
		description: "删除除当前对话以外的全部旧对话（同时移除磁盘上的会话目录）",
	},
	{
		name: "purge-sessions",
		description: "删除除当前对话以外的全部旧对话（purge-old 的别名）",
	},
];

/**
 * Cordis refuses `ctx.commands` unless the plugin declares it: without this the
 * fiber fails with "cannot get property \"commands\" without inject" and every
 * slash command silently stays unregistered.
 */
const inject = ["commands"];

/**
 * @param {object} ctx plugin context.
 * @param {{sessionsRoot?: string, maxSessions?: number}} [config] validated config.
 */
function apply(ctx, config) {
	const purge = new SessionPurge(ctx, config);
	for (const definition of COMMANDS) {
		ctx.effect(() => ctx.commands.register({
			...definition,
			recordInput: false,
			handler: (invocation) => purge.run(invocation),
		}), `session-purge: register /${definition.name}`);
	}
	ctx.logger?.info?.(`[session-purge] ready: /${COMMANDS.map((command) => command.name).join(", /")} under ${purge.sessionsRoot()}`);
}

export { apply, inject };