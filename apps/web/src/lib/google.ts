"use client";

/** Google's own sign-in script (https://developers.google.com/identity/gsi/web). It must be loaded from Google. */
type Gsi = {
  initialize: (o: { client_id: string; callback: (r: { credential: string }) => void }) => void;
  renderButton: (el: HTMLElement, o: Record<string, string | number>) => void;
};
declare global {
  interface Window { google?: { accounts: { id: Gsi } } }
}

let loading: Promise<Gsi> | undefined;
const loadScript = () => (loading ??= new Promise<Gsi>((resolve, reject) => {
  const s = document.createElement("script");
  s.src = "https://accounts.google.com/gsi/client";
  s.async = true;
  s.onload = () => (window.google ? resolve(window.google.accounts.id) : reject(new Error("blocked")));
  s.onerror = () => { loading = undefined; s.remove(); reject(new Error("blocked")); };
  document.head.append(s);
}));

// Google allows one setup per page load, so the callback forwards to whichever button is on screen.
let handler: (credential: string) => void = () => undefined;
let readyFor: string | undefined;

export async function googleButton(clientId: string, el: HTMLElement, dark: boolean, onCredential: (credential: string) => void) {
  const gsi = await loadScript();
  if (!el.isConnected) return;
  handler = onCredential;
  if (readyFor !== clientId) gsi.initialize({ client_id: readyFor = clientId, callback: (r) => handler(r.credential) });
  el.replaceChildren();
  gsi.renderButton(el, { theme: dark ? "filled_black" : "outline", size: "large", text: "continue_with", width: Math.min(400, el.clientWidth) });
}
