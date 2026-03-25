const DB_NAME = "h5p-porter";
const DB_VERSION = 1;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("projects")) {
        database.createObjectStore("projects", { keyPath: "id" });
      }

      if (!database.objectStoreNames.contains("projectFiles")) {
        const projectFiles = database.createObjectStore("projectFiles", { keyPath: "key" });
        projectFiles.createIndex("byProjectId", "projectId");
      }
    };

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function getStoredProjectFile(projectId, filePath) {
  const database = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = database.transaction("projectFiles", "readonly");
    const request = transaction.objectStore("projectFiles").get(`${projectId}:${filePath}`);

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result || null);
  });
}

function buildTextResponse(message, status) {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=UTF-8",
    },
  });
}

function normalizeOfflinePath(value) {
  const normalized = value.replace(/^\/+/, "").replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);

  if (segments.some((segment) => segment === "..")) {
    return null;
  }

  return segments.join("/");
}

function createBlobResponse(blob) {
  return new Response(blob, {
    status: 200,
    headers: {
      "Content-Type": blob.type || "application/octet-stream",
      "Cache-Control": "no-store",
    },
  });
}

async function handleOfflineProjectRequest(request) {
  const requestUrl = new URL(request.url);
  const match = requestUrl.pathname.match(/^\/offline\/projects\/([^/]+)\/(.*)$/);

  if (!match) {
    return null;
  }

  const projectId = decodeURIComponent(match[1]);
  const relativePath = normalizeOfflinePath(decodeURIComponent(match[2]));

  if (!relativePath) {
    return buildTextResponse("Invalid offline project path.", 400);
  }

  if (relativePath.startsWith("libraries-proxy/")) {
    const libraryRelativePath = relativePath.slice("libraries-proxy/".length);
    const projectLibraryFile = await getStoredProjectFile(projectId, libraryRelativePath);

    if (projectLibraryFile) {
      return createBlobResponse(projectLibraryFile.blob);
    }

    const fallbackUrl = new URL(`/libraries/${libraryRelativePath}`, self.location.origin);
    return fetch(new Request(fallbackUrl, request));
  }

  const projectFile = await getStoredProjectFile(projectId, relativePath);
  if (!projectFile) {
    return buildTextResponse("Offline project asset not found.", 404);
  }

  return createBlobResponse(projectFile.blob);
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }

  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin) {
    return;
  }

  if (!requestUrl.pathname.startsWith("/offline/projects/")) {
    return;
  }

  event.respondWith(
    handleOfflineProjectRequest(event.request).then((response) => response || fetch(event.request)),
  );
});
