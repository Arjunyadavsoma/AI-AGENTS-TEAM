/** Registry error types (kept separate so both the registry and callers can import them without cycles). */

export class ModelNotFoundError extends Error {
  constructor(providerId: string, modelId: string, availableModels: string[]) {
    const listing = availableModels.length > 0 ? availableModels.join(", ") : "(none discovered)";
    super(`Model "${modelId}" is not registered for provider "${providerId}". Available: ${listing}`);
    this.name = "ModelNotFoundError";
  }
}

export class CapabilityNotSupportedError extends Error {
  constructor(providerId: string, modelId: string, missingCapabilities: string[]) {
    super(
      `Model "${modelId}" on provider "${providerId}" does not support: ${missingCapabilities.join(", ")}. ` +
        "The request was rejected before contacting the provider — pick a model whose capabilities match.",
    );
    this.name = "CapabilityNotSupportedError";
  }
}
