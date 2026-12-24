import { accountById, isKeyActive, state } from "./app-core.js";
import { PROVIDERS } from "./app-render-shared.js";

// Mirrors findRoutingCandidates and selectRoutedAccount on the server: a key's
// pins for a provider win over its primary account, even while disabled.
function keyRoutes(key) {
  const pins = (key.accountScopes || []).map(accountById).filter(Boolean);
  const providers = key.providerScopes?.length
    ? PROVIDERS.filter((provider) => key.providerScopes.includes(provider))
    : PROVIDERS;
  return providers.map((provider) => {
    const pinned = pins.filter((account) => account.provider === provider);
    const account = pinned.length
      ? (pinned.find((pin) => pin.enabled !== false) ?? pinned[0])
      : state.accounts.find(
          (candidate) => candidate.provider === provider && candidate.isPrimary
        );
    return { provider, account: account ?? null, pinned: pinned.length > 0 };
  });
}

const keysUsing = (accountId) =>
  state.keys.filter(
    (key) =>
      isKeyActive(key) &&
      keyRoutes(key).some((route) => route.account?.id === accountId)
  );

export { keyRoutes, keysUsing };
