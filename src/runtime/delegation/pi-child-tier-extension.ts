/**
 * Host-owned Pi child-agent extension for Mira's drafting `pi-agent`.
 *
 * Loaded explicitly via `pi --no-extensions -e <this-file>` ONLY when the host
 * has already granted same-provider subscription helper models (e.g., Astra & Luna
 * alongside Sol on `openai-codex`). Never crosses providers, never touches paid
 * OpenRouter routes, and enforces strict per-session call caps.
 */

import { readFileSync } from "node:fs";
import { Type } from "typebox";

type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const THINKING = new Set<Thinking>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function assertQuotaReserveAllowed(provider: string): void {
	const cacheFile = process.env.MIRA_PI_QUOTA_FILE;
	if (!cacheFile) return;
	const maxUsed = Number(process.env.MIRA_PI_MAX_USED_PERCENT ?? "80");
	const maxAgeMs = Number(process.env.MIRA_PI_MAX_AGE_MS ?? "300000");
	const route = provider === "openai-codex" ? "openai" : provider === "anthropic" ? "claude" : undefined;
	if (!route) return;
	let saved: { lastAttempt?: number; latest?: Record<string, { state?: string; observedAt?: string; windows?: Array<{ id?: string; disabled?: boolean; usedPercent?: number | null }> }> };
	try {
		saved = JSON.parse(readFileSync(cacheFile, "utf8"));
	} catch {
		throw new Error("quota-observation-unavailable");
	}
	const now = Date.now();
	if (typeof saved.lastAttempt === "number" && now < saved.lastAttempt) {
		throw new Error("quota-clock-regressed");
	}
	const row = saved.latest?.[route];
	if (!row || row.state !== "observed" || typeof row.observedAt !== "string") {
		throw new Error(`quota-${row?.state ?? "unconfigured"}`);
	}
	const at = Date.parse(row.observedAt);
	if (!Number.isFinite(at) || now < at || now - at > maxAgeMs) {
		throw new Error("quota-observation-stale");
	}
	const windows = (row.windows ?? []).filter((w) => !w.disabled);
	if (!windows.length) throw new Error("quota-no-windows");
	for (const w of windows) {
		if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) {
			throw new Error(`quota-window-unknown:${w.id ?? "unknown"}`);
		}
		if (w.usedPercent >= maxUsed) {
			throw new Error(`quota-reserve-reached:${w.id ?? "window"}:${w.usedPercent}%>=${maxUsed}%`);
		}
	}
}

function parseModelSpec(raw: string | undefined): { provider: string; modelId: string; thinking: Thinking } | undefined {
	if (!raw || !raw.trim()) return undefined;
	const slash = raw.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = raw.slice(0, slash);
	if (provider === "openrouter") return undefined; // Never allow paid OpenRouter sub-calls.
	const rest = raw.slice(slash + 1);
	const colon = rest.lastIndexOf(":");
	const tail = colon > 0 ? rest.slice(colon + 1) : "";
	if (THINKING.has(tail as Thinking)) {
		return { provider, modelId: rest.slice(0, colon), thinking: tail as Thinking };
	}
	return { provider, modelId: rest, thinking: "high" };
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } =>
			Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"),
		)
		.map((part) => part.text)
		.join("\n")
		.trim();
}

export default function miraChildTierExtension(pi: {
	registerTool: (def: Record<string, unknown>) => void;
}) {
	const advisorSpec = parseModelSpec(process.env.MIRA_PI_ADVISOR_MODEL);
	const fastSpec = parseModelSpec(process.env.MIRA_PI_FAST_MODEL);
	let advisorCalls = 0;
	let fastCalls = 0;
	const MAX_ADVISOR_CALLS = 2;
	const MAX_FAST_CALLS = 6;

	async function callHelper(
		ctx: {
			model?: { provider?: string };
			modelRegistry: {
				find: (provider: string, id: string) => unknown;
				hasConfiguredAuth: (model: unknown) => boolean;
				streamSimple: (model: unknown, context: unknown, options: unknown) => { result: () => Promise<Record<string, unknown>> };
			};
		},
		spec: { provider: string; modelId: string; thinking: Thinking },
		systemPrompt: string,
		userPrompt: string,
		signal?: AbortSignal,
	) {
		if (ctx.model?.provider && ctx.model.provider !== spec.provider) {
			throw new Error(`tier-helper-cross-provider-blocked:${spec.provider}`);
		}
		assertQuotaReserveAllowed(spec.provider);
		const model = ctx.modelRegistry.find(spec.provider, spec.modelId);
		if (!model) throw new Error(`tier-helper-model-unavailable:${spec.provider}/${spec.modelId}`);
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`tier-helper-auth-missing:${spec.provider}/${spec.modelId}`);
		const stream = ctx.modelRegistry.streamSimple(
			model,
			{
				systemPrompt,
				messages: [{ role: "user", content: [{ type: "text", text: userPrompt }], timestamp: Date.now() }],
			},
			{ reasoning: spec.thinking, signal },
		);
		const msg = await stream.result();
		const usage = msg.usage && typeof msg.usage === "object" ? msg.usage : undefined;
		const modelLabel = `${spec.provider}/${spec.modelId}:${spec.thinking}`;
		if (msg.stopReason === "error" || msg.stopReason === "aborted") {
			// Return structured error result (instead of throwing) so Pi RPC still emits details.usage for ledger accounting.
			return {
				isError: true as const,
				text: `[Helper error ${modelLabel}] ${String(msg.errorMessage || `tier-helper-${msg.stopReason}`)}`,
				model: modelLabel,
				usage,
			};
		}
		const text = extractText(msg.content);
		if (!text) {
			return {
				isError: true as const,
				text: `[Helper error ${modelLabel}] tier-helper-empty-response`,
				model: modelLabel,
				usage,
			};
		}
		return {
			isError: false as const,
			text,
			model: modelLabel,
			usage,
		};
	}

	if (advisorSpec) {
		pi.registerTool({
			name: "ask_advisor",
			label: "Ask Same-Provider Advisor",
			description:
				`Consult ${advisorSpec.modelId} (${advisorSpec.thinking}) once for hard architectural choices, subtle bugs after 2 failed tries, or high-stakes verification (max ${MAX_ADVISOR_CALLS} calls per session; tool-less, same subscription pool).`,
			promptSnippet: `Ask ${advisorSpec.modelId} once when stuck twice or facing a hard design/security choice`,
			promptGuidelines: [
				`Use ask_advisor ONLY when stuck on the same failure twice or facing a non-trivial design/security invariant; do not use it for routine edits (max ${MAX_ADVISOR_CALLS} calls).`,
			],
			parameters: Type.Object({
				question: Type.String({ description: "Self-contained question with exact file excerpts, constraints, and error details." }),
				why: Type.String({ description: "One-line reason this needs senior advisor review." }),
			}),
			async execute(_id: string, params: { question: string; why: string }, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: never) {
				if (advisorCalls >= MAX_ADVISOR_CALLS) {
					throw new Error(`advisor-call-cap-reached:${MAX_ADVISOR_CALLS}`);
				}
				advisorCalls++;
				const res = await callHelper(
					ctx,
					advisorSpec,
					[
						"You are a concise, single-shot senior advisor with no tools.",
						"1. Give your clear recommendation first.",
						"2. List at most 3 concrete, high-impact flaws or risks with file:line citations if provided (no style nits).",
						"3. Name one concrete check that settles the doubt.",
					].join("\n"),
					`Why asking: ${params.why}\n\nQuestion:\n${params.question.slice(0, 48_000)}`,
					signal,
				);
				return {
					content: [{ type: "text", text: res.isError ? res.text : `[Advisor ${res.model}]\n\n${res.text}` }],
					...(res.isError ? { isError: true } : {}),
					details: { model: res.model, usage: res.usage, ...(res.isError ? { failed: true } : {}) },
				};
			},
		});
	}

	if (fastSpec) {
		pi.registerTool({
			name: "explore_fast",
			label: "Fast Same-Provider Triage",
			description:
				`Offload noisy log triage, large file summarization, or structured extraction to fast ${fastSpec.modelId} (max ${MAX_FAST_CALLS} calls per session; tool-less, same subscription pool).`,
			promptSnippet: `Offload bulky text/log summarization or extraction to fast ${fastSpec.modelId}`,
			promptGuidelines: [
				`Use explore_fast to condense bulky files, logs, or search dumps on ${fastSpec.modelId} instead of burning main-model context.`,
			],
			parameters: Type.Object({
				task: Type.String({ description: "Exact extraction, classification, or summary instruction." }),
				material: Type.String({ description: "Text or excerpts to condense." }),
			}),
			async execute(_id: string, params: { task: string; material: string }, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: never) {
				if (fastCalls >= MAX_FAST_CALLS) {
					throw new Error(`explore-fast-call-cap-reached:${MAX_FAST_CALLS}`);
				}
				fastCalls++;
				const res = await callHelper(
					ctx,
					fastSpec,
					"You are a fast, exact extraction assistant with no tools. Return concise structured facts only; never invent missing details.",
					`Task: ${params.task}\n\nMaterial:\n${params.material.slice(0, 80_000)}`,
					signal,
				);
				return {
					content: [{ type: "text", text: res.isError ? res.text : `[Fast ${res.model}]\n\n${res.text}` }],
					...(res.isError ? { isError: true } : {}),
					details: { model: res.model, usage: res.usage, ...(res.isError ? { failed: true } : {}) },
				};
			},
		});
	}
}
