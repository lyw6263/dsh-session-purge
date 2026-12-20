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
 * profile plugin cannot mount one. So the Host half is a set of slash commands
 * (`/purge-old`, `/purge-sessions`, `/purge-undo`, `/purge-empty`): the browser
 * button submits the line through the built-in `commands/execute` Remote, and
 * the handler runs here, in process, against the same directories. The text
 * result comes back to the button.
 *
 * Safety model, in order:
 * 1. A session is deleted only when it is neither the session the command runs
 *    from (`invocation.agent.session.id`) nor attached to a live agent. When
 *    neither can be determined, nothing is deleted.
 * 2. Deletion means *moving the directory into a trash folder under the
 *    sessions root*, not `rm`. `/purge-undo` puts the most recent batch back and
 *    `/purge-empty` is the one that really removes bytes. Trash older than
 *    `trashRetentionDays` is dropped automatically on the next purge.
 * @module @local/dsh-session-purge
 */
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** `session.v3.jsonl`, `session.v3.jsonl.zstd` and legacy `session.jsonl` are what the JSONL provider lists. */
const GENERATION_FILE = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/u;

/** The staging directory under the sessions root. Leading dot keeps it out of project listings. */
const TRASH_DIRNAME = ".purge-trash";

/** Default number of days a purged batch stays recoverable. */
const DEFAULT_RETENTION_DAYS = 7;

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

/**
 * The durable workspace registry, when this Host exposes one. Removing the
 * directory alone leaves the registry accounting behind, and that accounting is
 * what keeps a ghost row in the sidebar — so every delete also detaches the id.
 * @param {object} ctx plugin context.
 * @returns {object | undefined} the registry, or undefined when unavailable.
 */
function registryOf(ctx) {
	const registry = ctx.get?.("workspaceRegistry");
	return registry !== undefined && typeof registry.list === "function" ? registry : undefined;
}

/** @param {unknown} value a config value. @returns {number} a usable scan limit. */
function scanLimit(value) {
	const limit = Number(value);
	return Number.isFinite(limit) && limit > 0 ? Math.min(Math.trunc(limit), 5000) : 2000;
}

/** @param {unknown} value a config value. @returns {number} a usable retention in days. */
function retentionDays(value) {
	const days = Number(value);
	return Number.isFinite(days) && days >= 0 ? Math.min(days, 3650) : DEFAULT_RETENTION_DAYS;
}

/** @returns {boolean} true when the path exists. */
async function exists(path) {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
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
 * Parse the flags a slash command may carry. Unknown words are ignored so a
 * mistyped flag never turns into a different behaviour.
 * @param {string} raw the command line as typed (or as the button built it).
 * @returns {{dryRun: boolean, keep: number, projectOnly: boolean, noTrash: boolean, list: boolean}} flags.
 */
export function parseFlags(raw) {
	const text = String(raw ?? "");
	const keep = /--keep(?:=|:|\s+)(\d+)/u.exec(text);
	return {
		dryRun: /\bdry-run\b/u.test(text),
		keep: keep === null ? 0 : Math.max(0, Math.min(Number.parseInt(keep[1], 10), 1000)),
		projectOnly: /--project-only\b/u.test(text),
		noTrash: /--no-trash\b/u.test(text),
		list: /--list\b/u.test(text),
	};
}

/** @returns {string} a sortable, human-readable batch id. */
function stampNow() {
	const now = new Date();
	const pad = (value, width = 2) => String(value).padStart(width, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
}

/**
 * The cleanup itself: report, then move every session except the one the caller
 * is reading into the trash folder — from where `/purge-undo` restores it.
 */
export class SessionPurge {
	/**
	 * @param {object} ctx plugin context.
	 * @param {{sessionsRoot?: string, maxSessions?: number, trashRetentionDays?: number}} [config] validated config.
	 */
	constructor(ctx, config = {}) {
		this.ctx = ctx;
		this.config = {
			sessionsRoot: config?.sessionsRoot ?? "",
			maxSessions: scanLimit(config?.maxSessions),
			trashRetentionDays: retentionDays(config?.trashRetentionDays),
		};
	}

	/** @returns {string} the absolute sessions root this service deletes under. */
	sessionsRoot() {
		return sessionsRootFor(this.ctx, this.config.sessionsRoot);
	}

	/** @returns {string} the absolute trash folder under the sessions root. */
	trashRoot() {
		return join(this.sessionsRoot(), TRASH_DIRNAME);
	}

	/**
	 * The workspaces the durable registry currently publishes, or none when this
	 * Host has no registry — in which case the plugin still deletes directories.
	 * @returns {Array<object>} workspaces.
	 */
	workspaces() {
		const registry = registryOf(this.ctx);
		if (registry === undefined) return [];
		try {
			return registry.list() ?? [];
		} catch {
			return [];
		}
	}

	/**
	 * @param {string} sessionId the session to look for.
	 * @returns {Array<object>} registered workspaces still accounting for it.
	 */
	workspacesHolding(sessionId) {
		return this.workspaces().filter(
			(workspace) => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId),
		);
	}

	/**
	 * Take `sessionId` out of every workspace that still accounts for it. This is
	 * the step that makes the sidebar drop the row: the registry's session list is
	 * what the client renders, and a directory that is gone proves nothing to it.
	 * @param {string} sessionId the deleted session.
	 * @returns {Promise<{detached: string[], failures: string[]}>} which workspaces were updated.
	 */
	async detachSession(sessionId) {
		const detached = [];
		const failures = [];
		for (const workspace of this.workspacesHolding(sessionId)) {
			try {
				await workspace.detachSession(sessionId);
				detached.push(String(workspace.id ?? ""));
			} catch (error) {
				failures.push(String(error?.message ?? error));
			}
		}
		return { detached, failures };
	}

	/**
	 * Put a restored session back into the workspace that owns `projectDir`. The
	 * project directory name is derivable from the workspace path, so no extra
	 * manifest field is needed.
	 * @param {string} projectDir the on-disk project key.
	 * @param {string} sessionId the restored session.
	 * @returns {Promise<boolean>} true when a workspace took it back.
	 */
	async attachSession(projectDir, sessionId) {
		const wanted = String(projectDir ?? "").toLowerCase();
		if (wanted.length === 0) return false;
		const target = this.workspaces().find(
			(workspace) => projectKey(String(workspace?.path ?? "")).toLowerCase() === wanted,
		);
		if (target === undefined) return false;
		try {
			await target.attachSession(sessionId);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Drop registry accounting for sessions that are no longer on disk. Sessions
	 * deleted by an older build — or by anything that removed a directory without
	 * touching the registry — otherwise come back as ghost rows after a reload.
	 * @returns {Promise<{detached: string[]}>} the ids that were cleaned up.
	 */
	async reconcile() {
		const ids = new Set();
		for (const batch of await this.listTrash()) {
			try {
				const manifest = JSON.parse(await readFile(join(batch.dir, "manifest.json"), "utf8"));
				for (const item of Array.isArray(manifest?.items) ? manifest.items : []) {
					const id = String(item?.sessionId ?? "");
					if (id.length > 0) ids.add(id);
				}
			} catch {
				// A batch without a readable manifest has nothing to reconcile from.
			}
		}
		const detached = [];
		for (const id of ids) {
			const result = await this.detachSession(id);
			if (result.detached.length > 0) detached.push(id);
		}
		// Second pass, for entries deleted by something that kept no manifest at all
		// (an older build's `--no-trash`, a hand-deleted folder): once no directory
		// for the id exists anywhere under the sessions root, the row is a ghost.
		const scanned = await this.scan().catch(() => []);
		if (scanned.length < this.config.maxSessions) {
			const present = new Set(scanned.map((entry) => entry.sessionId));
			const live = liveSessionIds(this.ctx);
			const known = new Set();
			for (const workspace of this.workspaces()) {
				for (const id of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) known.add(id);
			}
			for (const id of known) {
				if (present.has(id) || live.has(id)) continue;
				const result = await this.detachSession(id);
				if (result.detached.length > 0) detached.push(id);
			}
		}
		return { detached };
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
			// The trash folder lives here too; it is not a project.
			if (project.name === TRASH_DIRNAME) continue;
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
	 * @param {{currentSessionId?: string, keepLatest?: number, projectOnly?: boolean} | undefined} request the caller's request.
	 * @returns {Promise<object>} the plan.
	 */
	async plan(request) {
		return this.planOf(await this.scan(), request);
	}

	/**
	 * The pure half of {@link plan}: no I/O, so a caller that already scanned can
	 * reuse the listing instead of walking the disk twice.
	 * @param {Array<object>} sessions the scan result.
	 * @param {{currentSessionId?: string, keepLatest?: number, projectOnly?: boolean} | undefined} request the caller's request.
	 * @returns {object} the plan.
	 */
	planOf(sessions, request) {
		const keepLatest = Number.isFinite(request?.keepLatest) ? Math.max(0, Math.trunc(request.keepLatest)) : 0;
		const currentSessionId = this.currentSessionId(request?.currentSessionId);
		const live = liveSessionIds(this.ctx);
		/** Everything in here survives: the live sessions plus the caller's own session. */
		const keep = new Set(live);
		if (currentSessionId !== undefined) keep.add(currentSessionId);
		const currentProject = request?.projectOnly === true
			? sessions.find((session) => session.sessionId === currentSessionId)?.projectDir
			: undefined;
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
			// `--project-only` narrows the blast radius to the project being read.
			if (currentProject !== undefined && candidate.projectDir !== currentProject) continue;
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
	 * @param {{currentSessionId?: string, keepLatest?: number, projectOnly?: boolean} | undefined} request the caller's request.
	 * @returns {Promise<object>} the plan plus the bytes that would be freed.
	 */
	async preview(request) {
		const plan = await this.plan(request);
		return { ...plan, remains: 0, bytes: plan.deleted.reduce((sum, item) => sum + item.bytes, 0) };
	}

	/**
	 * The trash batches, newest first.
	 * @returns {Promise<Array<{stamp: string, dir: string, createdAt: number, bytes: number, items: number}>>} batches.
	 */
	async listTrash() {
		const root = this.trashRoot();
		let entries;
		try {
			entries = await readdir(root, { withFileTypes: true });
		} catch {
			return [];
		}
		const batches = [];
		for (const entry of entries) {
			if (!entry.isDirectory() || !isSegmentName(entry.name)) continue;
			const dir = join(root, entry.name);
			let manifest = null;
			try {
				manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
			} catch {
				manifest = null;
			}
			const items = Array.isArray(manifest?.items) ? manifest.items : [];
			batches.push({
				stamp: entry.name,
				dir,
				createdAt: Number.isFinite(manifest?.createdAt) ? manifest.createdAt : 0,
				bytes: items.reduce((sum, item) => sum + (Number(item?.bytes) || 0), 0),
				items: items.length,
			});
		}
		batches.sort((left, right) => right.stamp.localeCompare(left.stamp));
		return batches;
	}

	/**
	 * Drop trash batches older than `trashRetentionDays`.
	 * @returns {Promise<{removed: number, bytes: number}>} what was dropped.
	 */
	async pruneTrash() {
		const days = this.config.trashRetentionDays;
		if (!(days > 0)) return { removed: 0, bytes: 0 };
		const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
		let removed = 0;
		let bytes = 0;
		for (const batch of await this.listTrash()) {
			// A batch without a usable timestamp is judged by its directory mtime.
			let created = batch.createdAt;
			if (!(created > 0)) {
				try {
					created = (await stat(batch.dir)).mtimeMs;
				} catch {
					continue;
				}
			}
			if (created >= cutoff) continue;
			try {
				await rm(batch.dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 });
				removed += 1;
				bytes += batch.bytes;
			} catch {
				// A batch that cannot be removed now is retried on the next purge.
			}
		}
		return { removed, bytes };
	}

	/**
	 * Delete every session except `currentSessionId` (and, optionally, the newest
	 * `keepLatest` sessions). Each candidate is one whole session directory; it is
	 * moved into a fresh trash batch unless `trash: false`.
	 * @param {{currentSessionId?: string, keepLatest?: number, projectOnly?: boolean} | undefined} request the caller's request.
	 * @param {{plan?: object, trash?: boolean}} [options] a plan to reuse instead of scanning again.
	 * @returns {Promise<object>} what was deleted.
	 */
	async purge(request, options = {}) {
		const plan = options.plan ?? (await this.plan(request));
		if (plan.blocked) {
			return { ...plan, deleted: [], failures: [], remains: plan.remains, bytes: 0, stamp: undefined, trashed: false };
		}
		const useTrash = options.trash !== false;
		const failures = [];
		const deleted = [];
		const moved = [];
		let stamp;
		if (useTrash && plan.deleted.length > 0) {
			await this.pruneTrash();
			stamp = stampNow();
			try {
				await mkdir(this.trashRoot(), { recursive: true });
			} catch (error) {
				// No writable trash means no recoverable delete: refuse rather than fall
				// back to an irreversible `rm`.
				return {
					...plan,
					deleted: [],
					moved: [],
					failures: [{ sessionId: "", reason: `无法创建回收站 ${this.trashRoot()}：${error?.message ?? error}` }],
					remains: plan.remains,
					bytes: 0,
					stamp: undefined,
					trashed: false,
				};
			}
		}
		for (const candidate of plan.deleted) {
			// The registry is updated first, while the directory still exists: the
			// workspace has to be able to find its own accounting row, and a failed
			// move must leave the sidebar exactly as it was.
			const { detached } = await this.detachSession(candidate.sessionId);
			try {
				if (useTrash && stamp !== undefined) {
					const dest = join(this.trashRoot(), stamp, candidate.projectDir, candidate.dirName);
					await mkdir(dirname(dest), { recursive: true });
					await rename(candidate.dir, dest);
					moved.push({ sessionId: candidate.sessionId, projectDir: candidate.projectDir, dirName: candidate.dirName, bytes: candidate.bytes });
				} else {
					await rm(candidate.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
				}
				deleted.push(candidate);
				// The session controller relays `api-session/removed` to the browser, which
				// drops the row from the sidebar without a reload.
				this.ctx.emit("api-session/removed", candidate.sessionId);
			} catch (error) {
				failures.push({ sessionId: candidate.sessionId, reason: String(error?.message ?? error) });
				// The session is still there, so put its sidebar row back.
				for (const workspaceId of detached) {
					const workspace = this.workspaces().find((entry) => String(entry?.id ?? "") === workspaceId);
					if (workspace === undefined) continue;
					try {
						await workspace.attachSession(candidate.sessionId);
					} catch {
						// Best effort: a row that cannot be re-attached is reported by the
						// failure list above anyway.
					}
				}
			}
		}
		if (stamp !== undefined && moved.length > 0) {
			try {
				await writeFile(
					join(this.trashRoot(), stamp, "manifest.json"),
					JSON.stringify({ stamp, createdAt: Date.now(), items: moved }, null, 2),
					"utf8",
				);
			} catch {
				// Without a manifest the batch can still be restored by listing it.
			}
		}
		if (stamp !== undefined && moved.length === 0) {
			await rm(join(this.trashRoot(), stamp), { recursive: true, force: true }).catch(() => {});
		}
		const remaining = await this.scan();
		return {
			currentSessionId: plan.currentSessionId,
			kept: plan.kept,
			skipped: plan.skipped,
			keptLatest: plan.keptLatest,
			deleted,
			moved,
			failures,
			remains: remaining.length,
			bytes: deleted.reduce((sum, item) => sum + item.bytes, 0),
			stamp: moved.length > 0 ? stamp : undefined,
			trashed: moved.length > 0,
		};
	}

	/**
	 * Put the most recent trash batch (or the one named by `stamp`) back.
	 * @param {{stamp?: string}} [request] which batch.
	 * @returns {Promise<object>} what was restored.
	 */
	async undo(request = {}) {
		const batches = await this.listTrash();
		const batch = request?.stamp === undefined
			? batches[0]
			: batches.find((entry) => entry.stamp === request.stamp);
		if (batch === undefined) return { stamp: request?.stamp, restored: [], failures: [], bytes: 0 };
		/** The manifest is the only record that a batch belongs to which session id. */
		let manifest = null;
		try {
			manifest = JSON.parse(await readFile(join(batch.dir, "manifest.json"), "utf8"));
		} catch {
			manifest = null;
		}
		const restored = [];
		const failures = [];
		let bytes = 0;
		for (const item of Array.isArray(manifest?.items) ? manifest.items : []) {
			const projectDir = String(item?.projectDir ?? "");
			const dirName = String(item?.dirName ?? "");
			if (!isSegmentName(projectDir) || !isSegmentName(dirName)) {
				failures.push({ sessionId: String(item?.sessionId ?? ""), reason: "清单里的路径不合法" });
				continue;
			}
			const from = join(batch.dir, projectDir, dirName);
			const to = join(this.sessionsRoot(), projectDir, dirName);
			try {
				if (!(await exists(from))) {
					failures.push({ sessionId: String(item?.sessionId ?? ""), reason: "回收站里已找不到该目录" });
					continue;
				}
				await mkdir(dirname(to), { recursive: true });
				await rename(from, to);
				restored.push({ sessionId: String(item?.sessionId ?? ""), dirName, projectDir });
				bytes += Number(item?.bytes) || 0;
				// The row was detached when the directory was moved out; put it back so
				// the restore is visible without a reload.
				await this.attachSession(projectDir, String(item?.sessionId ?? ""));
			} catch (error) {
				// Typically a locked file: keep the batch so the caller can retry.
				failures.push({ sessionId: String(item?.sessionId ?? ""), reason: String(error?.message ?? error) });
			}
		}
		if (restored.length > 0) {
			// Restored ids must leave the manifest too, or the startup reconcile would
			// detach them again as if they had never come back.
			const restoredIds = new Set(restored.map((entry) => entry.sessionId));
			const kept = (Array.isArray(manifest?.items) ? manifest.items : []).filter(
				(item) => !restoredIds.has(String(item?.sessionId ?? "")),
			);
			if (kept.length === 0) {
				await rm(batch.dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 }).catch(() => {});
			} else {
				await writeFile(
					join(batch.dir, "manifest.json"),
					JSON.stringify({ stamp: batch.stamp, createdAt: manifest?.createdAt, items: kept }, null, 2),
					"utf8",
				).catch(() => {});
			}
		}
		return { stamp: batch.stamp, restored, failures, bytes };
	}

	/**
	 * Really drop every trash batch.
	 * @returns {Promise<{removed: number, bytes: number}>} what was dropped.
	 */
	async emptyTrash() {
		const batches = await this.listTrash();
		let removed = 0;
		let bytes = 0;
		for (const batch of batches) {
			try {
				await rm(batch.dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 });
				removed += 1;
				bytes += batch.bytes;
			} catch {
				// Reported as not removed; the next call retries.
			}
		}
		return { removed, bytes };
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
		const flags = parseFlags(invocation?.rawInput);
		let plan;
		try {
			// Ghost rows left behind by an older build are cleaned here too, so a
			// single click fixes what it did not delete cleanly before.
			await this.reconcile().catch(() => {});
			plan = this.planOf(await this.scan(), { currentSessionId, keepLatest: flags.keep, projectOnly: flags.projectOnly });
		} catch (error) {
			return { kind: "error", text: String(error?.message ?? error) };
		}
		if (plan.blocked) {
			return {
				kind: "error",
				text: "无法确定当前对话，已取消清理，未删除任何内容。请在某个对话里再试，或直接在输入框发送 /purge-old。",
			};
		}
		const scope = flags.projectOnly ? "（仅当前项目）" : "";
		if (plan.deleted.length === 0) {
			return { kind: "success", text: plan.skipped.length > 0 ? "没有需要清理的旧对话（当前对话与运行中的对话已保留）。" : "没有需要清理的旧对话。" };
		}
		if (flags.dryRun) {
			const bytes = plan.deleted.reduce((sum, item) => sum + item.bytes, 0);
			return {
				kind: "success",
				text: `预览（未删除）：将清理 ${plan.deleted.length} 个旧对话${scope}，释放 ${formatBytes(bytes)}。当前对话与运行中的 ${plan.skipped.length} 个对话会保留。`,
			};
		}
		const result = await this.purge({ currentSessionId }, { plan, trash: !flags.noTrash });
		const undoHint = result.trashed ? `已移入回收站，${this.config.trashRetentionDays} 天内可用 /purge-undo 恢复。` : "";
		const head = result.failures.length === 0
			? `已清理 ${result.deleted.length} 个旧对话${scope}，释放 ${formatBytes(result.bytes)}。${undoHint}`
			: `已清理 ${result.deleted.length} 个旧对话${scope}，${result.failures.length} 个删除失败。`;
		const tail = result.skipped.length > 0 ? `运行中的 ${result.skipped.length} 个对话已保留。` : "";
		const failed = result.failures.length === 0 ? "" : ` 失败：${result.failures.map((item) => item.sessionId || item.reason).join("、")}。`;
		return { kind: result.failures.length === 0 ? "success" : "error", text: `${head}${tail}${failed}` };
	}

	/**
	 * `/purge-undo`: restore the newest trash batch, or list what is recoverable.
	 * @param {object} [invocation] the command invocation.
	 * @returns {Promise<{kind: 'success' | 'error', text: string}>} the settled command result.
	 */
	async runUndo(invocation) {
		const flags = parseFlags(invocation?.rawInput);
		if (flags.list) {
			const batches = await this.listTrash();
			if (batches.length === 0) return { kind: "success", text: "回收站是空的。" };
			const lines = batches.slice(0, 10).map((batch) => `${batch.stamp}：${batch.items} 个对话，${formatBytes(batch.bytes)}`);
			return { kind: "success", text: `回收站里有 ${batches.length} 批（新→旧）：\n${lines.join("\n")}` };
		}
		const result = await this.undo();
		if (result.stamp === undefined) return { kind: "success", text: "回收站是空的，没有可恢复的对话。" };
		if (result.restored.length === 0) {
			const reason = result.failures[0]?.reason ?? "未知原因";
			return { kind: "error", text: `恢复失败：${reason}` };
		}
		const tail = result.failures.length === 0 ? "" : `，${result.failures.length} 个未能恢复`;
		return { kind: result.failures.length === 0 ? "success" : "error", text: `已恢复 ${result.restored.length} 个对话（批次 ${result.stamp}，${formatBytes(result.bytes)}）${tail}。` };
	}

	/**
	 * `/purge-empty`: drop the trash for good.
	 * @returns {Promise<{kind: 'success' | 'error', text: string}>} the settled command result.
	 */
	async runEmpty() {
		const result = await this.emptyTrash();
		if (result.removed === 0) return { kind: "success", text: "回收站已经是空的。" };
		return { kind: "success", text: `已清空回收站：${result.removed} 批，释放 ${formatBytes(result.bytes)}。` };
	}
}

/**
 * Slash commands this plugin owns. The purge commands share one implementation,
 * so the button and the composer never drift apart.
 */
const COMMANDS = [
	{
		name: "purge-old",
		description: "删除除当前对话以外的全部旧对话（移入回收站，可用 /purge-undo 恢复）",
		action: "purge",
	},
	{
		name: "purge-sessions",
		description: "删除除当前对话以外的全部旧对话（purge-old 的别名）",
		action: "purge",
	},
	{
		name: "purge-undo",
		description: "恢复最近一次清理掉的对话（--list 查看回收站批次）",
		action: "undo",
	},
	{
		name: "purge-empty",
		description: "彻底清空回收站，真正释放磁盘空间",
		action: "empty",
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
 * @param {{sessionsRoot?: string, maxSessions?: number, trashRetentionDays?: number}} [config] validated config.
 */
function apply(ctx, config) {
	const purge = new SessionPurge(ctx, config);
	for (const definition of COMMANDS) {
		const { action, ...rest } = definition;
		ctx.effect(() => ctx.commands.register({
			...rest,
			recordInput: false,
			handler: (invocation) => {
				if (action === "undo") return purge.runUndo(invocation);
				if (action === "empty") return purge.runEmpty();
				return purge.run(invocation);
			},
		}), `session-purge: register /${definition.name}`);
	}
	ctx.logger?.info?.(`[session-purge] ready: /${COMMANDS.map((command) => command.name).join(", /")} under ${purge.sessionsRoot()}`);
	// Self-heal on load: an older build deleted directories without touching the
	// registry, which leaves rows in the sidebar for sessions that are gone.
	void purge
		.reconcile()
		.then((result) => {
			if (result.detached.length > 0) {
				ctx.logger?.info?.(`[session-purge] 已清理 ${result.detached.length} 条残留侧边栏条目`);
			}
		})
		.catch(() => {});
}

export { apply, inject };
