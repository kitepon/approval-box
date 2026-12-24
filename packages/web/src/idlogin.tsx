import type { Provider, RedirectOptions } from "@kitepon/login-billing/web";

/** The public client ids of /v1/auth/config (not secret). The browser signs in with them itself; no id token reaches the server. */
export type Config = { google_client_id?: string; apple_services_id?: string };

/** login-billing 1.67: this tab goes to the provider and comes back to the registered callback address, which serves this app (GET falls to the static handler). */
export const redirectOptions = (config: Config, provider: Provider): RedirectOptions => ({
  provider,
  clientId: provider === "google" ? config.google_client_id! : config.apple_services_id!,
  redirectUri: `${location.origin}/auth/${provider}/callback`,
});

let configPromise: Promise<Config> | null = null;
/** Unsigned (it is public and the sign-in page has no key yet). A failure is not kept: the next call asks again. */
export const loginConfig = (): Promise<Config> => (configPromise ??= fetch("/v1/auth/config").then((r) => {
  if (!r.ok) throw new Error(`auth config ${r.status}`);
  return r.json() as Promise<Config>;
}).catch((error: unknown) => { configPromise = null; throw error; }));
