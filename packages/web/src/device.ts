import { BrowserDevice, IndexedDbKeyStore, type Provider, type Role } from "@kitepon/login-billing/web";

// The browser is a child device of the account (Owner 2026-11-28): one non-extractable key in this origin's IndexedDB, admitted by a phone of
// the same account that reads its QR (login-billing browser part). Every /v1 request is signed with it (api.ts).
export const APP_ID = "dev.kitepon.approvalbox";

function makeDevice(audiences?: Record<Provider, string[]>) {
  return new BrowserDevice(APP_ID, new IndexedDbKeyStore(APP_ID), {
    keysUrl: `${location.origin}/v1/keys/`,
    ...(audiences && { identity: { audiences } }),
  });
}
let device: BrowserDevice | undefined;
export const browserDevice = (audiences?: Record<Provider, string[]>) => audiences ? makeDevice(audiences) : (device ??= makeDevice());

/** The entry (account) and role keys/me answered for the kept key; undefined while signed out. */
let current: { entry: string; role: Role } | undefined;
export const setAccount = (who: { entry: string; role: Role } | undefined) => { current = who; };
export const account = () => current;
