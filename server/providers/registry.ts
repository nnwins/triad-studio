import { agyAdapter } from "./agy.js";
import { codexAdapter } from "./codex.js";
import type { ProviderAdapter, ProviderId } from "./types.js";

export const providers: Record<ProviderId, ProviderAdapter> = {
  codex: codexAdapter,
  agy: agyAdapter
};

/** Jobs written before providers were recorded have no `provider` field and were all Codex. */
export function providerFor(id: string | undefined): ProviderAdapter {
  return id && Object.hasOwn(providers, id) ? providers[id as ProviderId] : codexAdapter;
}
