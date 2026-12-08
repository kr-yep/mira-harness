/**
 * Host-owned Pi child-agent extension for Mira's drafting `pi-agent`.
 *
 * Loaded explicitly via `pi --no-extensions -e <this-file>` ONLY when the host
 * has already granted same-provider subscription helper models (e.g., Astra & Luna
 * alongside Sol on `openai-codex`). Never crosses providers, never touches paid
 * OpenRouter routes, and enforces strict per-session call caps.
 */

import { Type } from "typebox";

type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const THINKING = new Set<Thinking>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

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
		if (msg.stopReason === "error" || msg.stopReason === "aborted") {
			throw new Error(String(msg.errorMessage || `tier-helper-${msg.stopReason}`));
		}
		const text = extractText(msg.content);
		if (!text) throw new Error("tier-helper-empty-response");
		return {
			text,
			model: `${spec.provider}/${spec.modelId}:${spec.thinking}`,
			usage: msg.usage && typeof msg.usage === "object" ? msg.usage : undefined,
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
					content: [{ type: "text", text: `[Advisor ${res.model}]\n\n${res.text}` }],
					details: { model: res.model, usage: res.usage },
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
					content: [{ type: "text", text: `[Fast ${res.model}]\n\n${res.text}` }],
					details: { model: res.model, usage: res.usage },
				};
			},
		});
	}
}
