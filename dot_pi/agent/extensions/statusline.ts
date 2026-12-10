/**
 * Statusline footer for Pi, kept in sync with the Claude Code / agy / codex status lines.
 *
 *   Row 1: model (effort) | ~/…/cwd | branch*[ REBASE][ ⇡n ⇣n] | +added −removed
 *   Row 2: Context: ▰▰▱▱… used/size (pct)
 *   Row 3: statuses other extensions set via ctx.ui.setStatus() (only when present)
 *
 * Row 2 also carries `5h: x% (reset) | 7d: x%` when the active provider is openai-codex: Pi does not
 * expose subscription limits, so they come from ChatGPT's wham/usage endpoint (the one Codex uses),
 * cached on disk for 3 minutes so concurrent Pi sessions do not hammer it.
 * Palette: Tokyo Night truecolor, identical to ~/.config/claude/statusline.sh.
 */
import { homedir } from "node:os";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

const RESET = "\x1b[0m";
const rgb = (r: number, g: number, b: number) => `\x1b[38;2;${r};${g};${b}m`;
const C_MODEL = rgb(187, 154, 247);
const C_META = rgb(169, 177, 214);
const C_TRACK = rgb(65, 72, 104);
const C_GIT = rgb(115, 218, 202);
const C_DIRTY = rgb(255, 139, 82);
const C_CTX = rgb(122, 162, 247);
const C_WARN = rgb(224, 175, 104);
const C_CRIT = rgb(247, 118, 142);
const C_OK = rgb(158, 206, 106);
const SEP = ` \x1b[2m|${RESET} `;

const fmtTokens = (n: number): string => {
	if (n >= 999_500) return `${(Math.round(n / 100_000) / 10).toString()}M`;
	if (n >= 1000) return `${Math.round(n / 1000)}K`;
	return `${Math.round(n)}`;
};

function shortenPath(cwd: string, depth = 2): string {
	const home = homedir();
	const p = cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
	const prefix = p.startsWith("~/") ? "~/" : p.startsWith("/") ? "/" : "";
	const parts = p.slice(prefix.length).split("/").filter(Boolean);
	if (!prefix || parts.length <= depth) return p;
	return `${prefix}…/${parts.slice(-depth).join("/")}`;
}

const urlEncodePath = (s: string) => s.replace(/[^a-zA-Z0-9/._~-]/g, (c) => encodeURIComponent(c));

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const USAGE_CACHE = join(homedir(), ".cache", "pi-statusline", "codex-usage.json");
const USAGE_TTL_MS = 180_000;
const USAGE_BACKOFF_MS = 900_000;

interface LimitWindow {
	label: string;
	pct: number;
	resetsAt: number | null; // epoch seconds
}
interface UsageInfo {
	capturedAt: number;
	windows: LimitWindow[];
}

const windowLabel = (seconds: unknown): string => {
	const m = typeof seconds === "number" && seconds > 0 ? Math.ceil(seconds / 60) : 0;
	if (m >= 1440 && m % 1440 === 0) return `${m / 1440}d`;
	if (m >= 1440) return `${Math.round(m / 1440)}d`;
	if (m >= 60) return `${Math.round(m / 60)}h`;
	return m ? `${m}m` : "";
};

function parseWindow(w: any, fallback: string): LimitWindow | null {
	if (!w || typeof w.used_percent !== "number") return null;
	let resetsAt: number | null = null;
	if (typeof w.reset_at === "number") resetsAt = w.reset_at > 1e12 ? Math.round(w.reset_at / 1000) : w.reset_at;
	else if (typeof w.reset_after_seconds === "number") resetsAt = Math.round(Date.now() / 1000 + w.reset_after_seconds);
	return {
		label: windowLabel(w.limit_window_seconds) || fallback,
		pct: Math.min(100, Math.max(0, w.used_percent)),
		resetsAt,
	};
}

// 3h20m / 2d4h / 45m: same shape as the Claude statusline's fmt_reset
function fmtReset(resetsAt: number | null, now: number): string {
	if (resetsAt == null) return "";
	const m = Math.floor((resetsAt - now) / 60);
	if (m <= 0) return "now";
	const d = Math.floor(m / 1440);
	const h = Math.floor((m % 1440) / 60);
	const min = m % 60;
	if (d > 0) return `${d}d${h > 0 ? `${h}h` : ""}`;
	if (h > 0) return `${h}h${min > 0 ? `${min}m` : ""}`;
	return `${Math.max(1, min)}m`;
}

function readUsageCache(): { usage: UsageInfo | null; blockedUntil: number } {
	try {
		const c = JSON.parse(readFileSync(USAGE_CACHE, "utf8"));
		return { usage: c.usage ?? null, blockedUntil: Number(c.blockedUntil) || 0 };
	} catch {
		return { usage: null, blockedUntil: 0 };
	}
}

function writeUsageCache(usage: UsageInfo | null, blockedUntil: number) {
	try {
		mkdirSync(dirname(USAGE_CACHE), { recursive: true });
		const tmp = `${USAGE_CACHE}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ usage, blockedUntil }));
		renameSync(tmp, USAGE_CACHE);
	} catch {
		// cache is best effort
	}
}

interface GitInfo {
	branch: string;
	dirty: boolean;
	op: string;
	sync: string;
	added: number;
	removed: number;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;

		ctx.ui.setFooter((tui, _theme, footerData) => {
			let git: GitInfo | null = null;
			let busy = false;
			let disposed = false;

			const refreshGit = async () => {
				if (busy || disposed) return;
				busy = true;
				try {
					const cwd = ctx.cwd;
					const st = await pi.exec(
						"git",
						["--no-optional-locks", "-C", cwd, "status", "--porcelain=v2", "--branch", "-uno"],
						{ timeout: 3000 },
					);
					let next: GitInfo | null = null;
					if (st.code === 0 && st.stdout.trim()) {
						let oid = "";
						let head = "";
						let ahead = 0;
						let behind = 0;
						let dirty = false;
						for (const line of st.stdout.split("\n")) {
							if (line.startsWith("# branch.oid ")) oid = line.slice(13);
							else if (line.startsWith("# branch.head ")) head = line.slice(14);
							else if (line.startsWith("# branch.ab ")) {
								const m = line.slice(12).match(/\+(\d+) -(\d+)/);
								if (m) [ahead, behind] = [Number(m[1]), Number(m[2])];
							} else if (line && !line.startsWith("#")) dirty = true;
						}
						const branch = head === "(detached)" ? (oid && oid !== "(initial)" ? oid.slice(0, 7) : "") : head;
						if (branch) {
							let op = "";
							const gd = await pi.exec("git", ["--no-optional-locks", "-C", cwd, "rev-parse", "--absolute-git-dir"], {
								timeout: 2000,
							});
							const dir = gd.code === 0 ? gd.stdout.trim() : "";
							if (dir) {
								if (existsSync(`${dir}/rebase-merge`) || existsSync(`${dir}/rebase-apply`)) op = " REBASE";
								else if (existsSync(`${dir}/MERGE_HEAD`)) op = " MERGING";
								else if (existsSync(`${dir}/CHERRY_PICK_HEAD`)) op = " CHERRY-PICKING";
								else if (existsSync(`${dir}/BISECT_LOG`)) op = " BISECTING";
							}
							let added = 0;
							let removed = 0;
							if (dirty && oid !== "(initial)") {
								const nd = await pi.exec("git", ["--no-optional-locks", "-C", cwd, "diff", "HEAD", "--numstat"], {
									timeout: 2000,
								});
								for (const l of nd.stdout.split("\n")) {
									const [a, r] = l.split("\t");
									if (/^\d+$/.test(a ?? "")) added += Number(a);
									if (/^\d+$/.test(r ?? "")) removed += Number(r);
								}
							}
							const sync = [ahead > 0 ? `⇡${ahead}` : "", behind > 0 ? `⇣${behind}` : ""].filter(Boolean).join(" ");
							next = { branch, dirty, op, sync: sync ? ` ${sync}` : "", added, removed };
						}
					}
					if (JSON.stringify(next) !== JSON.stringify(git)) {
						git = next;
						tui.requestRender();
					}
				} catch {
					// git missing or timed out: keep the last known state
				} finally {
					busy = false;
				}
			};

			let usage: UsageInfo | null = readUsageCache().usage;
			let usageBusy = false;

			const refreshUsage = async () => {
				if (usageBusy || disposed) return;
				const model = ctx.model;
				if (!model || model.provider !== "openai-codex") {
					if (usage) {
						usage = null;
						tui.requestRender();
					}
					return;
				}
				const cached = readUsageCache();
				const now = Date.now();
				if (cached.usage && now - cached.usage.capturedAt < USAGE_TTL_MS) {
					if (JSON.stringify(cached.usage) !== JSON.stringify(usage)) {
						usage = cached.usage;
						tui.requestRender();
					}
					return;
				}
				if (now < cached.blockedUntil) return;
				usageBusy = true;
				try {
					const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
					if (!auth.ok) throw new Error("no auth");
					const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "pi-statusline" };
					for (const [k, v] of Object.entries(auth.headers ?? {})) if (typeof v === "string") headers[k] = v;
					if (!Object.keys(headers).some((k) => k.toLowerCase() === "authorization") && auth.apiKey)
						headers.Authorization = `Bearer ${auth.apiKey}`;
					if (!Object.keys(headers).some((k) => k.toLowerCase() === "chatgpt-account-id")) {
						try {
							const id = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8"))["openai-codex"]?.accountId;
							if (id) headers["ChatGPT-Account-ID"] = id;
						} catch {
							// header is optional
						}
					}
					const res = await fetch(USAGE_URL, { headers, signal: AbortSignal.timeout(8000) });
					if (!res.ok) {
						writeUsageCache(cached.usage, Date.now() + (res.status === 429 ? USAGE_BACKOFF_MS : 60_000));
						return;
					}
					const body: any = await res.json();
					const windows = [
						parseWindow(body?.rate_limit?.primary_window, "5h"),
						parseWindow(body?.rate_limit?.secondary_window, "7d"),
					].filter((w): w is LimitWindow => w !== null);
					const next: UsageInfo | null = windows.length ? { capturedAt: Date.now(), windows } : null;
					writeUsageCache(next ?? cached.usage, next ? 0 : Date.now() + 60_000);
					if (next) {
						usage = next;
						tui.requestRender();
					}
				} catch {
					writeUsageCache(cached.usage, Date.now() + 60_000);
				} finally {
					usageBusy = false;
				}
			};

			void refreshGit();
			void refreshUsage();
			const usageTimer = setInterval(() => void refreshUsage(), 30_000);
			const timer = setInterval(() => void refreshGit(), 3000);
			const unsubBranch = footerData.onBranchChange(() => void refreshGit());

			return {
				dispose() {
					disposed = true;
					clearInterval(timer);
					clearInterval(usageTimer);
					unsubBranch();
				},
				invalidate() {},
				render(width: number): string[] {
					const row1: string[] = [];

					const base = ctx.model?.name ?? ctx.model?.id ?? "Pi";
					const level = ctx.thinkingLevel;
					const model =
						level && level !== "off" && !base.toLowerCase().includes(`(${level.toLowerCase()})`)
							? `${base} (${level[0].toUpperCase()}${level.slice(1).toLowerCase()})`
							: base;
					row1.push(`${C_MODEL}${model}${RESET}`);

					const cwd = ctx.cwd;
					if (cwd) {
						const link = `\x1b]8;;file://${urlEncodePath(cwd)}\x1b\\${shortenPath(cwd)}\x1b]8;;\x1b\\`;
						row1.push(`${C_CTX}\x1b[4m${link}${RESET}`);
					}

					if (git) {
						const branch = git.branch.length > 28 ? `${git.branch.slice(0, 27)}…` : git.branch;
						const dirty = git.dirty ? `${C_DIRTY}*` : "";
						const op = git.op ? `${C_DIRTY}${git.op}` : "";
						const sync = git.sync ? `${C_GIT}${git.sync}` : "";
						row1.push(`${C_GIT}${branch}${dirty}${op}${sync}${RESET}`);

						const changes: string[] = [];
						if (git.added > 0) changes.push(`${C_OK}+${git.added}`);
						if (git.removed > 0) changes.push(`${C_CRIT}−${git.removed}`);
						if (changes.length) row1.push(`${C_GIT}${changes.join(" ")}${RESET}`);
					}

					const lines = [truncateToWidth(row1.join(SEP), width)];

					const row2: string[] = [];
					const cu = ctx.getContextUsage();
					if (cu) {
						const size = cu.contextWindow;
						const pct = cu.percent == null ? null : Math.min(100, Math.max(0, cu.percent));
						const filled = pct == null ? 0 : Math.round((pct * 12) / 100);
						const color = pct != null && pct >= 85 ? C_CRIT : pct != null && pct >= 60 ? C_WARN : C_CTX;
						const info =
							pct == null
								? size > 0
									? `?/${fmtTokens(size)}`
									: "?"
								: size > 0
									? `${fmtTokens((pct * size) / 100)}/${fmtTokens(size)} (${Math.round(pct)}%)`
									: `${Math.round(pct)}%`;
						row2.push(
							`${C_META}Context: ${color}${"▰".repeat(filled)}${C_TRACK}${"▱".repeat(12 - filled)}${RESET} ${color}${info}${RESET}`,
						);
					}

					// Subscription limits: warn from 70%, critical from 90%, reset time only once usage reaches 60%
					const nowSec = Math.floor(Date.now() / 1000);
					for (const w of usage?.windows ?? []) {
						const color = w.pct >= 90 ? C_CRIT : w.pct >= 70 ? C_WARN : C_OK;
						const reset = w.pct >= 60 ? fmtReset(w.resetsAt, nowSec) : "";
						row2.push(`${C_META}${w.label}: ${color}${Math.round(w.pct)}%${reset ? ` (${reset})` : ""}${RESET}`);
					}
					if (row2.length) lines.push(truncateToWidth(row2.join(SEP), width));

					const statuses = [...footerData.getExtensionStatuses().values()].filter(Boolean);
					if (statuses.length) lines.push(truncateToWidth(`${C_META}${statuses.join(SEP)}${RESET}`, width));

					return lines;
				},
			};
		});
	});
}
