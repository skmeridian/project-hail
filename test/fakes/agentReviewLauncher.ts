import type { AgentReviewLauncher, AgentReviewRequest } from "../../src/reviewers/agent.js";

/**
 * Records launch requests and keeps the first per `(reviewerId, head,
 * attempt)`, modelling the idempotency the real launcher must provide.
 */
export class FakeAgentReviewLauncher implements AgentReviewLauncher {
  readonly launched: AgentReviewRequest[] = [];

  launch(request: AgentReviewRequest): Promise<void> {
    const seen = this.launched.some(
      (r) =>
        r.reviewerId === request.reviewerId &&
        r.head === request.head &&
        r.attempt === request.attempt,
    );
    if (!seen) this.launched.push(request);
    return Promise.resolve();
  }
}
