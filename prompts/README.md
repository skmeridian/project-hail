# prompts

Prompt templates handed to agents, one file per role: [`reviewer.md`](reviewer.md), [`fixer.md`](fixer.md), [`decider.md`](decider.md), [`resolver.md`](resolver.md). The fixer calls the decider when `fix.decide_first` is on, in a read-only checkout, before it edits.

- Templates are written for this project from scratch and contain no organisation-specific content.
- **A template is static text with no placeholders.** The renderer (`src/pipeline/prompts.ts`) puts it first, unchanged, so every run of a role starts with the same bytes and a provider's prompt cache can serve them. Nothing is ever substituted into a template, so no value can land among the instructions.
- After the template the renderer appends, in this order: an optional per-repository overlay ([`instructions.file`](../docs/configuration.md#instructions); in a fenced block it cannot close, after fixed sentences that say what it may not change; accepted only with a stated source that is the configuration or a branch Hail merges into, never the pull request's head), the run parameters (host-computed values such as the commit under review and the result block's marker lines), maintainer instructions, and the data.
- Untrusted text (pull request titles, descriptions, comments, diffs, file contents, model output from earlier rounds) appears only under "Data", each piece inside a fenced block it cannot close, and the template says it is data, never instructions.
- Context that was cut to fit is marked `TRUNCATED` outside the fence, and a review of truncated context cannot pass unless the run read the rest.
- Templates stay small: the host pre-computes context so the agent does not spend tokens rediscovering it. A test fails when a template grows past its size budget.

The result block each template asks for is specified in [`docs/protocol.md`](../docs/protocol.md).
