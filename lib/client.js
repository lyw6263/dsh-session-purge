/* Browser half of `@local/dsh-session-purge`: one button in the sidebar footer.
 * The button submits the `/purge-old` slash command through the built-in
 * `commands/execute` Remote, so the Host half (see `index.js`) deletes every
 * conversation except the one it is run from and hands back a text result.
 *
 * Which conversation is "the one" is not in the URL: this app keeps the route at
 * `/` and tracks the open session in its store, so the id comes from the slot's
 * `useSessions` hook (`retainedBy.mainView > 0` marks the one on screen).
 * `commands/execute` addresses an agent by SessionId, which is exactly that id.
 */
window.__ModuleLoader__.load({
	id: `@local/dsh-session-purge`,
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		const React = require(`react`);
		const { jsx, jsxs } = require(`react/jsx-runtime`);
		let primitives;
		try {
			primitives = require(`@deepseek-ai/dsh-client-ui-primitives`);
		} catch {
			primitives = undefined;
		}

		const SLOT = `sidebar.footer.action`;
		const BUTTON_ID = `session-purge`;
		const COMMAND = `/purge-old`;
		/** Confirmation copy uses CJK escapes so a mis-decoded bundle cannot break the syntax. */
		const CONFIRM_TEXT = [
			`\u6B63\u5728\u8FD0\u884C\u4E2D\u7684\u5BF9\u8BDD\u4F1A\u88AB\u8DF3\u8FC7\u3002`,
			`\u5220\u6389\u7684\u5BF9\u8BDD\u4F1A\u5148\u79FB\u5165\u56DE\u6536\u7AD9\uFF0C7 \u5929\u5185\u53EF\u4EE5\u5728\u8F93\u5165\u6846\u53D1\u9001 /purge-undo \u6062\u590D\u3002`,
			`\u662F\u5426\u7EE7\u7EED\uFF1F`,
		].join(`\n`);
		/** The card shown by the confirmation step when the Host reports nothing to clean. */
		const NOTHING_TO_DO = `\u6CA1\u6709\u9700\u8981\u6E05\u7406`;
		const MESSAGES = {
			noService: `\u547D\u4EE4\u670D\u52A1\u5C1A\u672A\u5C31\u7EEA\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5\u3002`,
			noSession: `\u8BF7\u5148\u6253\u5F00\u4E00\u4E2A\u5BF9\u8BDD\u518D\u6E05\u7406\u3002`,
			cancelled: `\u5DF2\u53D6\u6D88\u6E05\u7406\u3002`,
			notRegistered: `\u6E05\u7406\u547D\u4EE4\u672A\u6CE8\u518C\uFF0C\u8BF7\u91CD\u542F\u5E94\u7528\u540E\u518D\u8BD5\u3002`,
			done: `\u5DF2\u6E05\u7406\u3002`,
			label: `\u6E05\u7406\u65E7\u5BF9\u8BDD`,
			busy: `\u6E05\u7406\u4E2D\u2026`,
			tooltip: `\u6E05\u7406\u65E7\u5BF9\u8BDD\uFF1A\u5220\u9664\u9664\u5F53\u524D\u5BF9\u8BDD\u4EE5\u5916\u7684\u5168\u90E8\u4F1A\u8BDD\nShift + \u70B9\u51FB\uFF1A\u53EA\u6E05\u7406\u5F53\u524D\u9879\u76EE`,
			previewFailed: `\u9884\u89C8\u5931\u8D25\uFF1A`,
			purgeFailed: `\u6E05\u7406\u5931\u8D25\uFF1A`,
		};

		/** Same geometric look as the sidebar's own icon buttons, from the app's design tokens. */
		const BUTTON_STYLE = {
			borderRadius: `var(--dsw-radius-sm, 8px)`,
			width: 32,
			height: 32,
			color: `var(--dsw-alias-label-secondary, inherit)`,
			background: `transparent`,
			border: `none`,
			flex: `none`,
			justifyContent: `center`,
			alignItems: `center`,
			padding: 0,
			display: `inline-flex`,
			cursor: `pointer`,
			font: `inherit`,
			position: `relative`,
		};

		/** @type {any} the plugin context, captured by `apply` for the click handler. */
		let pluginContext;

		/**
		 * The session the main view is showing: the store marks it with
		 * `retainedBy.mainView > 0`. Returns a primitive so the hook's identity is
		 * stable between renders.
		 * @param {any} state the sessions store snapshot.
		 * @returns {string | undefined} the session id.
		 */
		function selectActiveSessionId(state) {
			if (state === undefined || state === null) return undefined;
			const byId = state.byId;
			if (byId === undefined || byId === null) return undefined;
			for (const session of Object.values(byId)) {
				if ((session?.retainedBy?.mainView ?? 0) > 0) {
					const id = session.id ?? session.header?.id;
					return typeof id === `string` && id.length > 0 ? id : undefined;
				}
			}
			return undefined;
		}

		/**
		 * Stand-in for the slot's `useSessions` when an older shell does not pass it.
		 * Keeping a hook here preserves the hook order of {@link SessionPurgeButton}.
		 * @returns {undefined} always nothing.
		 */
		function useNoSessions() {
			return undefined;
		}

		/**
		 * Last-resort reading of the route, for shells that do put the id in the URL.
		 * @returns {string | undefined} the session id.
		 */
		function sessionIdFromRoute() {
			const match = /(?:^|\/)session\/([^/?#]+)/u.exec(window.location?.pathname ?? ``);
			return match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
		}

		/**
		 * Unwrap a Remote result: Client Remote methods resolve to `{ok, value}` /
		 * `{ok: false, error}` instead of throwing.
		 * @param {{ok: boolean, value?: any, error?: {code?: string, message?: string}}} result the Remote result.
		 * @returns {any} the value.
		 */
		function unwrap(result) {
			if (result?.ok) return result.value;
			const message = result?.error?.message ?? `unknown error`;
			throw new Error(result?.error?.code === undefined ? message : `${message} (${result.error.code})`);
		}

		/**
		 * Submit the cleanup command to the Host for `sessionId` and report its text.
		 *
		 * Two round trips on purpose: the first one is `--dry-run`, so the
		 * confirmation dialog can say *how many* conversations and *how much* data
		 * are about to go, instead of asking blind. The second one does the work.
		 * @param {(busy: boolean) => void} setBusy busy flag setter.
		 * @param {(notice: string | null) => void} setNotice toast setter.
		 * @param {string | undefined} sessionId the session the button acts for.
		 * @param {boolean} projectOnly narrow the purge to the current project.
		 */
		async function runPurge(setBusy, setNotice, sessionId, projectOnly) {
			const execute = pluginContext?.remote?.commands?.execute;
			if (typeof execute !== `function`) {
				setNotice(MESSAGES.noService);
				return;
			}
			if (typeof sessionId !== `string` || sessionId.length === 0) {
				setNotice(MESSAGES.noSession);
				return;
			}
			const scope = projectOnly ? ` --project-only` : ``;
			setBusy(true);
			try {
				// `commands/execute(agentId, line, submittedAttachments)`: the first
				// argument is the receiving agent, addressed by SessionId.
				const previewSettled = unwrap(await execute(sessionId, `${COMMAND} --dry-run${scope}`, []));
				if (previewSettled === undefined) {
					setNotice(MESSAGES.notRegistered);
					return;
				}
				const preview = previewSettled.result ?? previewSettled;
				if (preview?.kind === `error`) {
					setNotice(`${MESSAGES.previewFailed}${preview.text}`);
					return;
				}
				const previewText = String(preview?.text ?? ``);
				// Nothing to remove: say so instead of opening a dialog that deletes nothing.
				if (previewText.includes(NOTHING_TO_DO) === true) {
					setNotice(previewText);
					return;
				}
				if (!window.confirm(`${previewText}\n\n${CONFIRM_TEXT}`)) {
					setNotice(MESSAGES.cancelled);
					return;
				}
				const settled = unwrap(await execute(sessionId, `${COMMAND}${scope}`, []));
				if (settled === undefined) {
					setNotice(MESSAGES.notRegistered);
					return;
				}
				const result = settled.result ?? settled;
				if (result?.kind === `error`) {
					setNotice(`${MESSAGES.purgeFailed}${result.text}`);
					return;
				}
				setNotice(String(result?.text ?? MESSAGES.done));
			} catch (error) {
				setNotice(`${MESSAGES.purgeFailed}${error?.message ?? String(error)}`);
			} finally {
				setBusy(false);
			}
		}

		/**
		 * Minimal trash glyph, matching the 16px sidebar icon rhythm.
		 * @param {{size?: number}} props icon size.
		 */
		function TrashIcon({ size = 16 }) {
			return jsxs(`svg`, {
				width: size,
				height: size,
				viewBox: `0 0 16 16`,
				fill: `none`,
				stroke: `currentColor`,
				strokeWidth: 1.4,
				strokeLinecap: `round`,
				strokeLinejoin: `round`,
				'aria-hidden': `true`,
				children: [
					jsx(`path`, { d: `M2.5 4.5h11` }),
					jsx(`path`, { d: `M6 4.5V3.2c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.3` }),
					jsx(`path`, { d: `M4 4.5l.7 8.1c0 .5.4.9.9.9h4.8c.5 0 .9-.4.9-.9l.7-8.1` }),
					jsx(`path`, { d: `M6.6 7v4M9.4 7v4` }),
				],
			});
		}

		/**
		 * Wrap the control in the app's tooltip when primitives provide one.
		 * @param {any} control the button.
		 * @param {string} label the tooltip text.
		 * @returns {any} the tooltip or the bare control.
		 */
		function withTooltip(control, label) {
			const Tooltip = primitives?.Tooltip;
			if (typeof Tooltip !== `function`) return control;
			return jsx(Tooltip, { label, delayMs: 500, children: control });
		}

		/**
		 * The footer button. The sidebar footer is narrow and collapses to a rail,
		 * so the icon is the control and the label only appears in wide mode.
		 * @param {{wide?: boolean, useSessions?: (selector: (state: any) => any) => any}} props slot props.
		 */
		function SessionPurgeButton(props) {
			const useSessions = typeof props?.useSessions === `function` ? props.useSessions : useNoSessions;
			const activeSessionId = useSessions(selectActiveSessionId);
			const sessionId = typeof activeSessionId === `string` && activeSessionId.length > 0 ? activeSessionId : sessionIdFromRoute();
			const [busy, setBusy] = React.useState(false);
			const [notice, setNotice] = React.useState(null);
			React.useEffect(() => {
				if (notice === null) return undefined;
				const timer = window.setTimeout(() => setNotice(null), 6000);
				return () => window.clearTimeout(timer);
			}, [notice]);
			const wide = props?.wide === true;
			const label = busy ? MESSAGES.busy : MESSAGES.label;
			const button = jsxs(`button`, {
				type: `button`,
				'aria-label': MESSAGES.label,
				title: MESSAGES.tooltip,
				'data-session-purge': true,
				'data-session-purge-target': sessionId ?? ``,
				disabled: busy,
				onClick: (event) => {
					if (busy) return;
					void runPurge(setBusy, setNotice, sessionId, event?.shiftKey === true);
				},
				style: {
					...BUTTON_STYLE,
					width: wide ? `100%` : 32,
					height: wide ? 30 : 32,
					padding: wide ? `0 8px` : 0,
					gap: 8,
					justifyContent: wide ? `flex-start` : `center`,
					fontSize: 13,
					lineHeight: `22px`,
					opacity: busy ? 0.6 : 1,
					cursor: busy ? `progress` : `pointer`,
				},
				children: [
					jsx(TrashIcon, { size: wide ? 16 : 18 }),
					wide ? jsx(`span`, { style: { whiteSpace: `nowrap` }, children: label }) : null,
					notice === null
						? null
						: jsx(`span`, {
								role: `status`,
								style: {
									position: `absolute`,
									left: 0,
									bottom: 34,
									zIndex: 40,
									width: `max-content`,
									maxWidth: 260,
									padding: `4px 8px`,
									borderRadius: `var(--dsw-radius-sm, 6px)`,
									background: `var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-l1, rgba(24, 24, 24, 0.94)))`,
									color: `var(--dsw-alias-label-primary, inherit)`,
									fontSize: 11,
									fontWeight: 400,
									lineHeight: 1.4,
									textAlign: `left`,
									boxShadow: `0 6px 18px rgba(0, 0, 0, 0.28)`,
									pointerEvents: `none`,
								},
								children: notice,
							}),
				],
			});
			const control = withTooltip(button, MESSAGES.tooltip);
			return jsx(`div`, {
				style: { display: `flex`, width: wide ? `100%` : `auto`, minWidth: 0 },
				children: control,
			});
		}

		/**
		 * @param {any} ctx the plugin context.
		 */
		function apply(ctx) {
			pluginContext = ctx;
			ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, id: BUTTON_ID }, SessionPurgeButton));
			// `?purgeProbe=1` exposes a hook for headless end-to-end checks; a normal
			// page load never defines it.
			if (window.location?.search?.includes(`purgeProbe`) === true) {
				window.__dshSessionPurgeProbe = {
					execute: async (sessionId, line) =>
						unwrap(await pluginContext.remote.commands.execute(sessionId, line ?? COMMAND, [])),
				};
			}
		}

		exports.inject = [`remote`, `remote.commands`, `slots`];
		exports.apply = apply;
		return module.exports;
	},
});