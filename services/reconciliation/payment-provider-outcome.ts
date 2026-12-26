// The signed mobile-money pilot is the only provider/event contract exercised
// end to end. Signature verification establishes origin independently of outcome.
export function isFinalProviderSuccess(providerCode: string, eventType: string): boolean {
  return providerCode === "mtn-momo" && eventType === "PAYMENT_SUCCEEDED"
}
