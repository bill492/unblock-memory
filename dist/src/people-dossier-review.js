import { DEFAULTS } from "./defaults.js";
import { abortable } from "./abortable.js";
import { isInteractionCategory } from "./people-background.js";
import { resolveDecisionCredential } from "./decision-client.js";
export function peopleCitationLimits(options = {}) {
    return {
        maxCitationLines: options.maxCitationLines ?? DEFAULTS.review.maxCitationLines,
        maxCitations: options.maxCitations ?? DEFAULTS.review.maxCitations,
    };
}
/** Review every saved assertion against its own evidence, including interaction lessons. */
export async function reviewPersonDossier(params) {
    const unavailable = (reason) => ({ status: "unavailable", needsReview: true, reason });
    const { config, runtime, active, person, dossier } = params;
    const { maxCitationLines, maxCitations } = peopleCitationLimits(params.limits);
    if (!config.peoplePrimer.enabled || !config.decisionModel.enabled) {
        return unavailable("decision model background review is disabled; verify manually before saving");
    }
    const checks = [
        { statement: dossier.blurb, kind: undefined, inferred: false,
            evidence: dossier.sections.filter(s => s.category === "role" || s.category === "relationship").flatMap(s => s.claims.flatMap(c => c.evidence)) },
        ...dossier.sections.flatMap(section => section.claims.map(claim => ({
            statement: claim.statement + (claim.scope ? ` [Scope: ${claim.scope}]` : ""),
            kind: isInteractionCategory(section.category) ? "interaction" : undefined,
            inferred: claim.epistemicType === "agent_assessment", evidence: claim.evidence,
        }))),
    ];
    const reviews = new Map();
    for (const check of checks) {
        const citations = new Map();
        for (const ref of check.evidence) {
            const match = /^(qmd:\/\/[^#]+)#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(ref.locator);
            if (!match)
                return unavailable("Every assertion needs exact qmd://path#Lstart-Lend evidence or explicit manual verification");
            const from = Number(match[2]), end = Number(match[3] ?? match[2]);
            if (!Number.isSafeInteger(from) || !Number.isSafeInteger(end) || end < from || end - from >= maxCitationLines)
                return unavailable(`Evidence ranges must contain 1–${maxCitationLines} lines`);
            const citation = { path: match[1], from, lines: end - from + 1 };
            citations.set(JSON.stringify(citation), citation);
        }
        if (!citations.size || (maxCitations > 0 && citations.size > maxCitations)) {
            return unavailable(`Each assertion needs ${maxCitations > 0 ? `1–${maxCitations}` : "at least one"} distinct indexed evidence range${maxCitations === 1 ? "" : "s"} or manual verification`);
        }
        const review = { statement: check.statement, kind: check.kind, inferred: check.inferred, citations: [...citations.values()] };
        reviews.set(JSON.stringify(review), review);
    }
    const deadline = AbortSignal.timeout(DEFAULTS.people.primerTimeoutMs);
    const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
    try {
        signal.throwIfAborted();
        const apiKey = await abortable(params.credential ? params.credential() : resolveDecisionCredential(config.decisionModel), signal);
        if (!apiKey)
            return unavailable("Decision model API key not configured; verify manually before saving");
        const { manager } = await abortable(runtime.getMemorySearchManager(active), signal);
        if (!manager)
            return unavailable("Memory index unavailable; verify manually before saving");
        const agentName = params.agentName?.trim() || "the assistant";
        for (const check of reviews.values()) {
            const review = await abortable(manager.reviewClaim({
                claim: check.statement, citations: check.citations,
                personBackground: { name: person.preferredName ?? person.displayName,
                    agentName,
                    ...(check.kind ? { kind: check.kind, inferred: check.inferred } : {}) },
                corpora: config.peoplePrimer.corpora, apiKey, endpoint: config.decisionModel.endpoint, model: config.decisionModel.model,
                timeoutMs: config.peoplePrimer.timeoutMs, signal,
            }), signal);
            if (review.status !== "ok" || review.needsReview)
                return review;
        }
        return { status: "ok", needsReview: false, assertionsReviewed: reviews.size };
    }
    catch {
        return unavailable("Background review failed or was cancelled; no dossier written");
    }
}
