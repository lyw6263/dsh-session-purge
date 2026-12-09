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
			`\u5c06\u5220\u9664\u9664\u5f53\u524d\u5bf9\u8bdd\u4ee5\u5916\u7684\u5168\u90e8\u65e7\u5bf9\u8bdd\u3002`,
			`\u6b63\u5728\u8fd0\u884c\u4e2d\u7684\u5bf9\u8bdd\u4f1a\u88ab\u8df3\u8fc7\uff0c\u6b64\u64cd\u4f5c\u65e0\u6cd5\u5728\u5e94\u7528\u5185\u64a4\u9500\u3002`,
			`\u662f\u5426\u7ee7\u7eed\uff1f`,
		].join(`\n`);
		const MESSAGES = {
			noService: `\u547d\u4ee4\u670d\u52a1\u5c1a\u672a\u5c31\u7eea\uff0c\u8bf7\u7a0d\u540e\u518d\u8bd5\u3002`,
			noSession: `\u8bf7\u5148\u6253\u5f00\u4e00\u4e2a\u5bf9\u8bdd\u518d\u6e05\u7406\u3002`,
			cancelled: `\u5df2\u53d6\u6d88\u6e05\u7406\u3002`,
			notRegistered: `\u6e05\u7406\u547d\u4ee4\u672a\u6ce8\u518c\uff0c\u8bf7\u91cd\u542f\u5e94\u7528\u540e\u518d\u8bd5\u3002`,
			done: `\u5df2\u6e05\u7406\u3002`,
			label: `\u6e05\u7406\u65e7\u5bf9\u8bdd`,
			busy: `\u6e05\u7406\u4e2d\u2026`,
			tooltip: `\u6e05\u7406\u65e7\u5bf9\u8bdd\uff1a\u5220\u9664\u9664\u5f53\u524d\u5bf9\u8bdd\u4ee5\u5916\u7684\u5168\u90e8\u4f1a\u8bdd`,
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
		 * @param {(busy: boolean) => void} setBusy busy flag setter.
		 * @param {(notice: string | null) => void} setNotice toast setter.
		 * @param {string | undefined} sessionId the session the button acts for.
		 */
		async function runPurge(setBusy, setNotice, sessionId) {
			const execute = pluginContext?.remote?.commands?.execute;
			if (typeof execute !== `function`) {
				setNotice(MESSAGES.noService);
				return;
			}
			if (typeof sessionId !== `string` || sessionId.length === 0) {
				setNotice(MESSAGES.noSession);
				return;
			}
			if (!window.confirm(CONFIRM_TEXT)) {
				setNotice(MESSAGES.cancelled);
				return;
			}
			setBusy(true);
			try {
				// `commands/execute(agentId, line, submittedAttachments)`: the first
				// argument is the receiving agent, addressed by SessionId.
				const settled = unwrap(await execute(sessionId, COMMAND, []));
				if (settled === undefined) {
					setNotice(MESSAGES.notRegistered);
					return;
				}
				const result = settled.result ?? settled;
				if (result?.kind === `error`) {
					setNotice(`\u6e05\u7406\u5931\u8d25\uff1a${result.text}`);
					return;
				}
				setNotice(String(result?.text ?? MESSAGES.done));
			} catch (error) {
				setNotice(`\u6e05\u7406\u5931\u8d25\uff1a${error?.message ?? String(error)}`);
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
				onClick: () => {
					if (busy) return;
					void runPurge(setBusy, setNotice, sessionId);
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