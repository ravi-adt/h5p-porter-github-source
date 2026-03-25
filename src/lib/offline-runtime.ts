let offlineRuntimePromise: Promise<void> | null = null;

export function ensureOfflineRuntimeReady() {
  if (offlineRuntimePromise) {
    return offlineRuntimePromise;
  }

  offlineRuntimePromise = (async () => {
    if (!("serviceWorker" in navigator)) {
      throw new Error("This browser does not support the offline runtime needed for previews.");
    }

    const registration = await navigator.serviceWorker.register("/offline-runtime-sw.js", {
      scope: "/",
    });

    await navigator.serviceWorker.ready;

    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) => {
        const onControllerChange = () => {
          navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
          resolve();
        };

        navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

        void registration.update();
      });
    }
  })();

  return offlineRuntimePromise;
}
