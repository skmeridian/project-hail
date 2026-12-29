import type {
  BuildCheckout,
  BuildCheckoutPort,
  BuildCheckoutRequest,
} from "../../src/pipeline/handlers/buildPorts.js";

/** Configurable handler fake; requests are retained in acquisition order. */
export class FakeBuildCheckouts implements BuildCheckoutPort {
  readonly requests: BuildCheckoutRequest[] = [];
  answer: BuildCheckout | null = null;

  acquire(request: BuildCheckoutRequest): Promise<BuildCheckout | null> {
    this.requests.push(request);
    return Promise.resolve(this.answer);
  }

  restore(request: BuildCheckoutRequest, commit: string): Promise<BuildCheckout | null> {
    this.requests.push(request);
    void commit;
    return Promise.resolve(this.answer);
  }
}
