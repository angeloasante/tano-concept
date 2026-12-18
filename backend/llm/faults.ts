import {
  ProviderError,
  type CompletionRequest,
  type CompletionResult,
  type ModelProvider,
} from "./provider.js";

export type Fault = "quota" | "server_error" | "timeout" | "gateway_down" | "no_credits";

/** Wraps a real provider so outages can be simulated without touching agent code. */
export class FaultInjectingProvider implements ModelProvider {
  private readonly modelFaults = new Map<string, Fault>();
  private gatewayFault: Fault | null = null;

  constructor(private readonly inner: ModelProvider) {}

  setModelFault(model: string, fault: Fault | null): void {
    if (fault) this.modelFaults.set(model, fault);
    else this.modelFaults.delete(model);
  }

  setGatewayFault(fault: "gateway_down" | "no_credits" | null): void {
    this.gatewayFault = fault;
  }

  faults() {
    return { gateway: this.gatewayFault, models: Object.fromEntries(this.modelFaults) };
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const fault = this.gatewayFault ?? this.modelFaults.get(request.model);
    if (fault) throw toError(fault, request.model);
    return this.inner.complete(request);
  }
}

function toError(fault: Fault, model: string): ProviderError {
  switch (fault) {
    case "quota":
      return new ProviderError("quota", "model", `429: ${model} spending cap exceeded (injected)`);
    case "server_error":
      return new ProviderError("server_error", "model", `503: ${model} unavailable (injected)`);
    case "timeout":
      return new ProviderError("timeout", "model", `${model} timed out (injected)`);
    case "gateway_down":
      return new ProviderError("network", "gateway", "OpenRouter unreachable (injected)");
    case "no_credits":
      return new ProviderError("no_credits", "gateway", "402: out of credits (injected)");
  }
}
