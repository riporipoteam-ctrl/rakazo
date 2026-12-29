type ServiceWorkerHost = Pick<Window, "addEventListener" | "navigator" | "rakazoDesktop"> & {
  document?: Pick<Document, "addEventListener" | "visibilityState">;
  setInterval?: (callback: () => void, ms: number) => unknown;
};

/** How often a long-lived tab asks the server whether a new service worker exists. */
export const SERVICE_WORKER_UPDATE_CHECK_MS = 60 * 60_000;
/** Returning to the tab re-checks at most this often. */
const VISIBLE_RECHECK_MS = 15 * 60_000;

/**
 * Production browsers only. Dev must always reach Vite, and Electron serves the
 * renderer itself, so a worker there would shadow the bundled assets.
 *
 * Browsers only look for a new worker on navigation, and this app can stay
 * open for days without one, so registration also re-checks hourly and when
 * the tab becomes visible again. A found worker installs and waits; it takes
 * over on the next navigation (see service-worker.ts), and the client-update
 * tracker reloads the tab onto the new deployment at a safe moment, so no
 * stale shell can trap the user.
 */
export function registerServiceWorker(
  target: ServiceWorkerHost = window,
  production: boolean = import.meta.env.PROD,
): void {
  if (
    !production ||
    target.rakazoDesktop ||
    typeof target.navigator?.serviceWorker?.register !== "function"
  ) {
    return;
  }
  target.addEventListener(
    "load",
    () => {
      const serviceWorker = target.navigator?.serviceWorker;
      if (typeof serviceWorker?.register !== "function") return;
      serviceWorker
        .register("/sw.js")
        .then((registration) => watchForUpdates(target, registration))
        .catch(() => undefined);
    },
    { once: true },
  );
}

function watchForUpdates(
  target: ServiceWorkerHost,
  registration: Pick<ServiceWorkerRegistration, "update">,
): void {
  if (typeof registration.update !== "function") return;
  let lastCheck = Date.now();
  const check = () => {
    lastCheck = Date.now();
    registration.update().catch(() => undefined);
  };
  const setIntervalFn = target.setInterval ?? ((callback, ms) => window.setInterval(callback, ms));
  setIntervalFn(check, SERVICE_WORKER_UPDATE_CHECK_MS);
  const doc = target.document ?? (typeof document === "undefined" ? undefined : document);
  doc?.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "visible" && Date.now() - lastCheck >= VISIBLE_RECHECK_MS) {
      check();
    }
  });
}
