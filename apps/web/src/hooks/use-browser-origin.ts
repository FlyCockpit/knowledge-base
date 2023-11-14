import { useSyncExternalStore } from "react";

const noSubscribe = () => () => undefined;

function getSnapshot(): string {
  return typeof window === "undefined" ? "" : window.location.origin;
}

/**
 * The web app's own origin (the API may live elsewhere in development) on the
 * client; a server render has none and gets ''. An origin is fixed for the
 * page's lifetime, so nothing subscribes. Anything built from it that only
 * renders on interaction (the workspace's "copy link" body) never puts the
 * server's '' in HTML.
 */
export function useBrowserOrigin(): string {
  return useSyncExternalStore(noSubscribe, getSnapshot, () => "");
}
