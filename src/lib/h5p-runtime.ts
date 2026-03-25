import JSZip from "jszip";
import type {
  H5PDependency,
  H5PJson,
  H5PLibrary,
  ProjectCompatibility,
  ProjectDependencyReport,
  ProjectMetadata,
} from "../types";
import {
  deleteStoredProject,
  getCurrentProjectSessionId,
  getStoredProject,
  getStoredProjectFiles,
  listStoredProjects,
  purgeStoredProjectsOutsideCurrentSession,
  saveStoredProject,
  saveStoredProjectFile,
} from "./project-db";
import { ensureOfflineRuntimeReady } from "./offline-runtime";
import { loadStaticRuntimeManifest, type StaticLibraryManifestEntry, type StaticRuntimeManifest } from "./static-runtime-manifest";

interface ImportedFileRecord {
  path: string;
  blob: Blob;
  text?: string;
}

interface LibraryScanResult {
  libraries: Record<string, H5PLibrary>;
  invalidDirectories: string[];
}

const PLAYER_RUNTIME_REQUIRED_FILES = [
  "main.bundle.js",
  "frame.bundle.js",
  "styles/h5p.css",
];

const RUNTIME_FILE_PREFIX = ".h5p-porter-runtime/";
const PREVIEW_RUNTIME_PATH = `${RUNTIME_FILE_PREFIX}preview.html`;

const TEXT_FILE_EXTENSIONS = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".md",
  ".svg",
  ".txt",
  ".xml",
]);

const CREATIVE_COMMONS_VERSION_LABELS = {
  default: "4.0",
  "4.0": "4.0 International",
  "3.0": "3.0 Unported",
  "2.5": "2.5 Generic",
  "2.0": "2.0 Generic",
  "1.0": "1.0 Generic",
};

const FALLBACK_COPYRIGHT_LICENSES = {
  U: "Undisclosed",
  "CC BY": {
    label: "Attribution",
    link: "http://creativecommons.org/licenses/by/:version",
    versions: CREATIVE_COMMONS_VERSION_LABELS,
  },
  "CC BY-SA": {
    label: "Attribution-ShareAlike",
    link: "http://creativecommons.org/licenses/by-sa/:version",
    versions: CREATIVE_COMMONS_VERSION_LABELS,
  },
  "CC BY-ND": {
    label: "Attribution-NoDerivs",
    link: "http://creativecommons.org/licenses/by-nd/:version",
    versions: CREATIVE_COMMONS_VERSION_LABELS,
  },
  "CC BY-NC": {
    label: "Attribution-NonCommercial",
    link: "http://creativecommons.org/licenses/by-nc/:version",
    versions: CREATIVE_COMMONS_VERSION_LABELS,
  },
  "CC BY-NC-SA": {
    label: "Attribution-NonCommercial-ShareAlike",
    link: "http://creativecommons.org/licenses/by-nc-sa/:version",
    versions: CREATIVE_COMMONS_VERSION_LABELS,
  },
  "CC BY-NC-ND": {
    label: "Attribution-NonCommercial-NoDerivs",
    link: "http://creativecommons.org/licenses/by-nc-nd/:version",
    versions: CREATIVE_COMMONS_VERSION_LABELS,
  },
  "CC0 1.0": {
    label: "CC0 1.0 Universal (CC0 1.0) Public Domain Dedication",
    link: "https://creativecommons.org/publicdomain/zero/1.0/",
  },
  "GNU GPL": {
    label: "General Public License",
    link: "http://www.gnu.org/licenses/gpl-:version-standalone.html",
    linkVersions: {
      v3: "3.0",
      v2: "2.0",
      v1: "1.0",
    },
    versions: {
      default: "v3",
      v3: "Version 3",
      v2: "Version 2",
      v1: "Version 1",
    },
  },
  PD: {
    label: "Public Domain",
    versions: {
      "CC0 1.0": {
        label: "CC0 1.0 Universal (CC0 1.0) Public Domain Dedication",
        link: "https://creativecommons.org/publicdomain/zero/1.0/",
      },
      "CC PDM": {
        label: "Public Domain Mark",
        link: "https://creativecommons.org/publicdomain/mark/1.0/",
      },
    },
  },
  "ODC PDDL": '<a href="http://opendatacommons.org/licenses/pddl/1.0/" target="_blank">Public Domain Dedication and Licence</a>',
  "CC PDM": {
    label: "Public Domain Mark",
    link: "https://creativecommons.org/publicdomain/mark/1.0/",
  },
  C: "Copyright",
};

function getFileExtension(filePath: string) {
  const match = filePath.toLowerCase().match(/(\.[^.]+)$/);
  return match ? match[1] : "";
}

function getContentType(filePath: string) {
  const extension = getFileExtension(filePath);

  return (
    {
      ".css": "text/css; charset=UTF-8",
      ".eot": "application/vnd.ms-fontobject",
      ".gif": "image/gif",
      ".html": "text/html; charset=UTF-8",
      ".jpeg": "image/jpeg",
      ".jpg": "image/jpeg",
      ".js": "text/javascript; charset=UTF-8",
      ".json": "application/json; charset=UTF-8",
      ".md": "text/markdown; charset=UTF-8",
      ".otf": "font/otf",
      ".png": "image/png",
      ".svg": "image/svg+xml",
      ".ttf": "font/ttf",
      ".txt": "text/plain; charset=UTF-8",
      ".woff": "font/woff",
      ".woff2": "font/woff2",
      ".xml": "application/xml; charset=UTF-8",
    }[extension] ?? "application/octet-stream"
  );
}

function toVersionNumber(value: number | string | undefined) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getDependencyKey(dependency: H5PDependency) {
  return `${dependency.machineName}-${toVersionNumber(dependency.majorVersion)}.${toVersionNumber(dependency.minorVersion)}`;
}

function parseLibraryReference(value: string): H5PDependency | null {
  const match = value.match(/^([A-Za-z0-9_.-]+)\s+(\d+)\.(\d+)$/);
  if (!match) {
    return null;
  }

  return {
    machineName: match[1],
    majorVersion: Number(match[2]),
    minorVersion: Number(match[3]),
  };
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function serializeForInlineScript(value: unknown) {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

function isPlayerRuntimeAvailable(runtimeManifest: StaticRuntimeManifest) {
  return PLAYER_RUNTIME_REQUIRED_FILES.every((filePath) => runtimeManifest.playerFiles.includes(filePath));
}

function normalizeArchivePath(entryName: string) {
  const normalized = entryName.replaceAll("\\", "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);

  if (
    !segments.length ||
    entryName.startsWith("/") ||
    entryName.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(entryName) ||
    segments.some((segment) => segment === "..")
  ) {
    throw new Error("Invalid archive: path traversal detected");
  }

  return segments.join("/");
}

function collectContentDependencies(contentJson: unknown): H5PDependency[] {
  const dependencies: H5PDependency[] = [];
  const stack: unknown[] = [contentJson];

  while (stack.length > 0) {
    const current = stack.pop();

    if (Array.isArray(current)) {
      current.forEach((value) => stack.push(value));
      continue;
    }

    if (!current || typeof current !== "object") {
      continue;
    }

    const record = current as Record<string, unknown>;
    if (typeof record.library === "string") {
      const dependency = parseLibraryReference(record.library);
      if (dependency) {
        dependencies.push(dependency);
      }
    }

    Object.values(record).forEach((value) => stack.push(value));
  }

  return dependencies;
}

function getMissingLibraryAssetsFromPaths(
  library: H5PLibrary,
  libraryRoot: string,
  availablePaths: Set<string>,
) {
  const requiredAssets = [...(library.preloadedJs ?? []), ...(library.preloadedCss ?? [])];
  return requiredAssets
    .map((asset) => `${libraryRoot}/${asset.path}`.replaceAll("//", "/"))
    .filter((assetPath) => !availablePaths.has(assetPath));
}

function collectLibrariesFromImportedFiles(
  importedFiles: ImportedFileRecord[],
  options?: {
    reportInvalidDirectories?: boolean;
  },
): LibraryScanResult {
  const libraries: Record<string, H5PLibrary> = {};
  const invalidDirectories: string[] = [];
  const availablePaths = new Set(importedFiles.map((file) => file.path));
  const textByPath = new Map(
    importedFiles
      .filter((file) => typeof file.text === "string")
      .map((file) => [file.path, file.text as string]),
  );
  const rootDirectories = [...new Set(importedFiles.map((file) => file.path.split("/")[0]).filter(Boolean))];

  for (const directoryName of rootDirectories) {
    const libraryJsonPath = `${directoryName}/library.json`;
    const libraryJsonText = textByPath.get(libraryJsonPath);

    if (!libraryJsonText) {
      if (options?.reportInvalidDirectories) {
        invalidDirectories.push(`${directoryName} (missing library.json)`);
      }
      continue;
    }

    try {
      const library = JSON.parse(libraryJsonText) as H5PLibrary;
      const missingAssets = getMissingLibraryAssetsFromPaths(library, directoryName, availablePaths);
      if (missingAssets.length > 0) {
        if (options?.reportInvalidDirectories) {
          invalidDirectories.push(`${directoryName} (missing assets: ${missingAssets.join(", ")})`);
        }
        continue;
      }

      libraries[getDependencyKey(library)] = library;
    } catch (_error) {
      if (options?.reportInvalidDirectories) {
        invalidDirectories.push(`${directoryName} (invalid library.json)`);
      }
    }
  }

  return { libraries, invalidDirectories };
}

function resolveLibrary(
  dependency: H5PDependency,
  projectLibraries: Record<string, H5PLibrary>,
  sharedLibraries: Record<string, H5PLibrary>,
) {
  const key = getDependencyKey(dependency);

  if (projectLibraries[key]) {
    return {
      key,
      library: projectLibraries[key],
      source: "project" as const,
    };
  }

  if (sharedLibraries[key]) {
    return {
      key,
      library: sharedLibraries[key],
      source: "shared" as const,
    };
  }

  return {
    key,
    library: null,
    source: "missing" as const,
  };
}

function findMainLibrarySource(
  mainLibrary: string,
  projectLibraries: Record<string, H5PLibrary>,
  sharedLibraries: Record<string, H5PLibrary>,
) {
  if (Object.values(projectLibraries).some((library) => library.machineName === mainLibrary)) {
    return "project" as const;
  }

  if (Object.values(sharedLibraries).some((library) => library.machineName === mainLibrary)) {
    return "shared" as const;
  }

  return null;
}

function analyzeProject(
  h5pJson: H5PJson,
  contentJson: unknown,
  projectLibraries: Record<string, H5PLibrary>,
  sharedLibraries: Record<string, H5PLibrary>,
  sharedLibraryIssues: string[],
  playerAvailable: boolean,
): {
  validationReport: ProjectMetadata["validationReport"];
  dependencyReport: ProjectDependencyReport;
  compatibility: ProjectCompatibility;
} {
  const embeddedDependencies = collectContentDependencies(contentJson);
  const queue: H5PDependency[] = [...(h5pJson.preloadedDependencies ?? []), ...embeddedDependencies];
  const required: ProjectDependencyReport["required"] = [];
  const missing: string[] = [];
  const seen = new Set<string>();

  const enqueueDependencies = (dependencies?: H5PDependency[]) => {
    dependencies?.forEach((dependency) => queue.push(dependency));
  };

  while (queue.length > 0) {
    const dependency = queue.shift();
    if (!dependency) {
      continue;
    }

    const { key, library, source } = resolveLibrary(dependency, projectLibraries, sharedLibraries);
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);

    required.push({
      key,
      machineName: dependency.machineName,
      majorVersion: toVersionNumber(dependency.majorVersion),
      minorVersion: toVersionNumber(dependency.minorVersion),
      present: Boolean(library),
      source,
    });

    if (!library) {
      missing.push(key);
      continue;
    }

    enqueueDependencies(library.preloadedDependencies);
    enqueueDependencies(library.dynamicDependencies);
  }

  const mainLibraryDependency = h5pJson.preloadedDependencies?.find(
    (dependency) => dependency.machineName === h5pJson.mainLibrary,
  );
  const resolvedMainLibrary = mainLibraryDependency
    ? resolveLibrary(mainLibraryDependency, projectLibraries, sharedLibraries)
    : null;
  const mainLibrarySource =
    resolvedMainLibrary && resolvedMainLibrary.source !== "missing"
      ? resolvedMainLibrary.source
      : findMainLibrarySource(h5pJson.mainLibrary, projectLibraries, sharedLibraries);
  const hasMainLibrary = mainLibrarySource !== null;
  const previewReady = hasMainLibrary && missing.length === 0 && playerAvailable;
  const sharedResolvedCount = required.filter((dependency) => dependency.source === "shared").length;
  const validationMessages = [
    "Package extracted successfully",
    `Main library: ${h5pJson.mainLibrary}`,
    `Extracted library folders: ${Object.keys(projectLibraries).length}`,
    `Shared library folders: ${Object.keys(sharedLibraries).length}`,
  ];

  if (mainLibrarySource === "shared") {
    validationMessages.push(`Main library files for ${h5pJson.mainLibrary} were resolved from the shared libraries folder.`);
  } else if (!hasMainLibrary) {
    validationMessages.push(`Main library files for ${h5pJson.mainLibrary} were not found in the import or shared libraries folder.`);
  }

  if (required.length > 0) {
    validationMessages.push(`Required library dependencies: ${required.length}`);
  }

  if (embeddedDependencies.length > 0) {
    const embeddedKeys = [...new Set(embeddedDependencies.map((dependency) => getDependencyKey(dependency)))];
    validationMessages.push(`Embedded content libraries: ${embeddedKeys.join(", ")}`);
  }

  if (sharedResolvedCount > 0) {
    validationMessages.push(`Dependencies resolved from shared libraries: ${sharedResolvedCount}`);
  }

  if (sharedLibraryIssues.length > 0) {
    validationMessages.push(`Ignored shared library folders: ${sharedLibraryIssues.join(", ")}`);
  }

  if (missing.length > 0) {
    validationMessages.push(`Missing libraries: ${missing.join(", ")}`);
  }

  if (!playerAvailable) {
    validationMessages.push("The H5P standalone player assets are not available for this static build.");
  }

  return {
    validationReport: {
      status: previewReady ? "valid" : "warning",
      messages: validationMessages,
    },
    dependencyReport: {
      required,
      missing,
      extractedCount: Object.keys(projectLibraries).length,
      sharedCount: Object.keys(sharedLibraries).length,
      sharedIssues: sharedLibraryIssues,
      hasMainLibrary,
      mainLibrarySource,
    },
    compatibility: {
      preview: previewReady ? "full" : "none",
      htmlExport: previewReady ? "full" : "none",
      scorm12: previewReady ? "full" : "none",
      scorm2004: previewReady ? "full" : "none",
    },
  };
}

function renderPreviewNotice(title: string, description: string, details: string[]) {
  const safeTitle = escapeHtml(title);
  const safeDescription = escapeHtml(description);
  const detailsMarkup = details.length
    ? `<ul>${details.map((detail) => `<li>${escapeHtml(detail)}</li>`).join("")}</ul>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}</title>
  <style>
    :root {
      color-scheme: light;
      font-family: "Helvetica Neue", Arial, sans-serif;
    }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background:
        radial-gradient(circle at top, rgba(20, 20, 20, 0.08), transparent 40%),
        linear-gradient(135deg, #f6f5ef, #ffffff);
      color: #141414;
    }
    main {
      width: min(760px, calc(100vw - 48px));
      padding: 32px;
      border-radius: 28px;
      border: 1px solid rgba(20, 20, 20, 0.1);
      background: rgba(255, 255, 255, 0.95);
      box-shadow: 0 24px 60px rgba(20, 20, 20, 0.08);
    }
    h1 {
      margin: 0 0 12px;
      font-size: 28px;
      line-height: 1.1;
    }
    p {
      margin: 0 0 20px;
      color: rgba(20, 20, 20, 0.7);
      line-height: 1.6;
    }
    ul {
      margin: 0;
      padding-left: 20px;
      line-height: 1.7;
    }
    li + li {
      margin-top: 8px;
    }
  </style>
</head>
<body>
  <main>
    <h1>${safeTitle}</h1>
    <p>${safeDescription}</p>
    ${detailsMarkup}
  </main>
</body>
</html>`;
}

interface PreviewHtmlOptions {
  metadata: ProjectMetadata;
  playerAssetBase: string;
  h5pJsonPath: string;
  librariesPath: string;
  playerAvailable: boolean;
  embedType?: "div" | "iframe";
  offlineJsonManifest?: Record<string, string>;
}

function generatePreviewHtml({
  metadata,
  playerAssetBase,
  h5pJsonPath,
  librariesPath,
  playerAvailable,
  embedType = "iframe",
  offlineJsonManifest,
}: PreviewHtmlOptions) {
  if (!playerAvailable) {
    return renderPreviewNotice(
      "Preview player unavailable",
      "The standalone H5P player assets are missing from this static build.",
      ["Rebuild the app so the h5p-player assets are copied into the deployed files."],
    );
  }

  if (metadata.compatibility?.preview !== "full") {
    const details: string[] = [];

    if (!metadata.dependencyReport?.hasMainLibrary) {
      details.push(`Main library files for ${metadata.mainLibrary} were not extracted.`);
    }

    if (metadata.dependencyReport?.missing.length) {
      details.push(
        `Missing libraries: ${metadata.dependencyReport.missing
          .map((libraryName) => libraryName.replace("-", " "))
          .join(", ")}`,
      );
    }

    if (!metadata.dependencyReport?.extractedCount) {
      details.push("No H5P library folders were extracted from the uploaded package.");
    }

    if (metadata.dependencyReport?.sharedIssues?.length) {
      details.push(`Ignored shared library folders: ${metadata.dependencyReport.sharedIssues.join(", ")}`);
    }

    details.push("Import a bundled .h5p file, or add the missing library folders to the app's shared libraries bundle.");

    return renderPreviewNotice(
      "Preview unavailable",
      "This package imported successfully, but it does not currently include everything needed to render the H5P player.",
      details,
    );
  }

  const safeTitle = escapeHtml(metadata.title);
  const playerMetadata = {
    title: metadata.title,
    license: metadata.h5pJson.license || "U",
    authors: metadata.h5pJson.authors ?? [],
    language: metadata.h5pJson.language,
  };
  const offlineJsonScript = offlineJsonManifest
    ? `<script>
    (function() {
      var offlineJsonManifest = ${serializeForInlineScript(offlineJsonManifest)};
      var originalFetch = window.fetch ? window.fetch.bind(window) : null;

      function normalizeManifestPath(input) {
        var raw = "";
        if (typeof input === "string") {
          raw = input;
        } else if (input instanceof URL) {
          raw = input.href;
        } else if (input && typeof input.url === "string") {
          raw = input.url;
        } else {
          return null;
        }

        try {
          var url = new URL(raw, window.location.href);
          var pathname = decodeURIComponent(url.pathname);
          var currentPath = decodeURIComponent(window.location.pathname);
          var basePath = currentPath.endsWith("/index.html")
            ? currentPath.slice(0, -"/index.html".length)
            : currentPath.replace(/[^/]*$/, "");

          if (basePath && pathname.startsWith(basePath)) {
            pathname = pathname.slice(basePath.length);
          }

          return pathname.replace(/^\\/+/, "");
        } catch (_error) {
          return String(raw).replace(/^[./]+/, "");
        }
      }

      if (!originalFetch) {
        return;
      }

      window.fetch = function(input, init) {
        var normalizedPath = normalizeManifestPath(input);
        if (normalizedPath && Object.prototype.hasOwnProperty.call(offlineJsonManifest, normalizedPath)) {
          return Promise.resolve(
            new Response(offlineJsonManifest[normalizedPath], {
              status: 200,
              headers: {
                "Content-Type": "application/json; charset=UTF-8"
              }
            })
          );
        }

        return originalFetch(input, init);
      };
    })();
  </script>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}</title>
  <link rel="stylesheet" href="${playerAssetBase}/styles/h5p.css">
  <style>
    :root {
      color-scheme: light;
      font-family: "Helvetica Neue", Arial, sans-serif;
    }
    body {
      margin: 0;
      min-height: 100vh;
      background:
        linear-gradient(180deg, #faf9f3 0%, #f2f1ea 100%);
    }
    .preview-shell {
      min-height: 100vh;
      padding: 24px;
      box-sizing: border-box;
    }
    #preview-status {
      margin-bottom: 16px;
      padding: 12px 16px;
      border-radius: 14px;
      background: rgba(20, 20, 20, 0.06);
      color: rgba(20, 20, 20, 0.72);
      font-size: 14px;
    }
    #preview-status[data-error="true"] {
      background: rgba(214, 69, 69, 0.1);
      color: #8a1f1f;
    }
  </style>
</head>
<body>
  <main class="preview-shell">
    <div id="preview-status">Loading H5P preview...</div>
    <div id="h5p-container"></div>
  </main>

  ${offlineJsonScript}
  <script
    src="${playerAssetBase}/main.bundle.js"
    charset="UTF-8"
    onerror="(function(){ var status = document.getElementById('preview-status'); if (status) { status.dataset.error = 'true'; status.textContent = 'The standalone H5P player bundle could not be loaded. Check that the h5p-player assets are reachable from this app.'; } })()"
  ></script>
  <script>
    document.addEventListener("DOMContentLoaded", function () {
      const mount = document.getElementById("h5p-container");
      const status = document.getElementById("preview-status");
      let settled = false;

      function setStatusError(message) {
        if (!status || settled) {
          return;
        }
        status.dataset.error = "true";
        status.textContent = message;
      }

      function clearStatus() {
        if (!status || settled) {
          return;
        }
        settled = true;
        status.remove();
      }

      function inspectMountedContent() {
        if (!mount) {
          return false;
        }

        const contentRoot = mount.querySelector(".h5p-content[data-content-id]");
        if (!(contentRoot instanceof HTMLElement)) {
          return false;
        }

        const hasVisibleChildren = Array.from(contentRoot.children).some(function (child) {
          return child instanceof HTMLElement;
        });

        if (hasVisibleChildren) {
          clearStatus();
          return true;
        }

        const text = contentRoot.innerText.trim();
        if (text) {
          clearStatus();
          return true;
        }

        return false;
      }

      function pollForRenderedContent(remainingAttempts) {
        if (inspectMountedContent()) {
          return;
        }

        if (remainingAttempts <= 0) {
          setStatusError("The H5P player initialized, but no visible content was rendered.");
          return;
        }

        window.setTimeout(function () {
          pollForRenderedContent(remainingAttempts - 1);
        }, 250);
      }

      function inspectIframeContent(iframe) {
        try {
          const doc = iframe.contentDocument;
          if (!doc || !doc.body) {
            return false;
          }

          const hasVisibleH5P = Boolean(
            doc.querySelector(".h5p-content, .h5p-container, .h5p-question, .h5p-iframe")
          );
          if (hasVisibleH5P) {
            clearStatus();
            return true;
          }

          const text = doc.body.innerText.trim();
          if (text) {
            setStatusError(text);
            return true;
          }
        } catch (error) {
          setStatusError(error instanceof Error ? error.message : String(error));
          return true;
        }

        return false;
      }

      function monitorMount() {
        const iframe = mount ? mount.querySelector("iframe") : null;
        if (iframe instanceof HTMLIFrameElement) {
          const finishInspect = function () {
            window.setTimeout(function () {
              if (!inspectIframeContent(iframe)) {
                pollForRenderedContent(8);
              }
            }, 250);
          };

          iframe.addEventListener("load", finishInspect, { once: true });
          if (iframe.contentDocument?.readyState === "complete") {
            finishInspect();
          }
          return;
        }

        pollForRenderedContent(16);
      }

      window.addEventListener("error", function (event) {
        const target = event.target;
        if (target instanceof HTMLScriptElement && target.src) {
          setStatusError("Failed to load script: " + target.src);
          return;
        }

        if (target instanceof HTMLLinkElement && target.href) {
          setStatusError("Failed to load stylesheet: " + target.href);
          return;
        }

        const message =
          event.error instanceof Error
            ? event.error.message
            : event.message || "The preview encountered an unexpected error.";
        setStatusError(message);
      }, true);

      window.addEventListener("unhandledrejection", function (event) {
        const reason = event.reason;
        setStatusError(reason instanceof Error ? reason.message : String(reason));
      });

      try {
        if (!window.H5PStandalone || !window.H5PStandalone.H5P) {
          throw new Error("The standalone H5P player bundle loaded without exposing H5PStandalone.");
        }

        window.H5P = window.H5P || {};
        if (!window.H5P.copyrightLicenses) {
          window.H5P.copyrightLicenses = ${serializeForInlineScript(FALLBACK_COPYRIGHT_LICENSES)};
        }

        const player = new window.H5PStandalone.H5P(mount, {
          title: ${JSON.stringify(metadata.title)},
          metadata: ${serializeForInlineScript(playerMetadata)},
          h5pJsonPath: ${JSON.stringify(h5pJsonPath)},
          librariesPath: ${JSON.stringify(librariesPath)},
          frameJs: ${JSON.stringify(`${playerAssetBase}/frame.bundle.js`)},
          frameCss: ${JSON.stringify(`${playerAssetBase}/styles/h5p.css`)},
          embedType: ${JSON.stringify(embedType)},
          frame: true,
          copyright: true,
          export: false,
          icon: true,
          fullScreen: true
        });

        Promise.resolve(player)
          .then(function () {
            monitorMount();
          })
          .catch(function (error) {
            setStatusError(error instanceof Error ? error.message : String(error));
          });
      } catch (error) {
        setStatusError(error instanceof Error ? error.message : String(error));
      }
    });
  </script>
</body>
</html>`;
}

function shouldIncludeOfflineJson(relativePath: string) {
  return (
    relativePath === "h5p.json" ||
    relativePath.endsWith("/library.json") ||
    relativePath.endsWith("/content.json") ||
    (relativePath.startsWith("content/") && relativePath.endsWith(".json")) ||
    (relativePath.includes("/language/") && relativePath.endsWith(".json"))
  );
}

function isRuntimeProjectFile(filePath: string) {
  return filePath.startsWith(RUNTIME_FILE_PREFIX);
}

function generateScorm12Manifest(metadata: ProjectMetadata) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="H5P_Porter_Export" version="1.1"
          xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2"
          xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://www.imsproject.org/xsd/imscp_rootv1p1p2 imscp_rootv1p1p2.xsd
                              http://www.adlnet.org/xsd/adlcp_rootv1p2 adlcp_rootv1p2.xsd">
  <metadata>
    <schema>ADL SCORM</schema>
    <schemaversion>1.2</schemaversion>
  </metadata>
  <organizations default="H5P_Org">
    <organization identifier="H5P_Org">
      <title>${metadata.title}</title>
      <item identifier="item_1" identifierref="resource_1">
        <title>${metadata.title}</title>
      </item>
    </organization>
  </organizations>
  <resources>
    <resource identifier="resource_1" type="webcontent" adlcp:scormtype="sco" href="index.html">
      <file href="index.html"/>
    </resource>
  </resources>
</manifest>`;
}

function generateScorm2004Manifest(metadata: ProjectMetadata) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="H5P_Porter_Export" version="1.0"
          xmlns="http://www.imsglobal.org/xsd/imscp_v1p1"
          xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_v1p3"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://www.imsglobal.org/xsd/imscp_v1p1 imscp_v1p1.xsd
                              http://www.adlnet.org/xsd/adlcp_v1p3 adlcp_v1p3.xsd">
  <metadata>
    <schema>ADL SCORM</schema>
    <schemaversion>2004 3rd Edition</schemaversion>
  </metadata>
  <organizations default="H5P_Org">
    <organization identifier="H5P_Org">
      <title>${metadata.title}</title>
      <item identifier="item_1" identifierref="resource_1">
        <title>${metadata.title}</title>
      </item>
    </organization>
  </organizations>
  <resources>
    <resource identifier="resource_1" type="webcontent" adlcp:scormtype="sco" href="index.html">
      <file href="index.html"/>
    </resource>
  </resources>
</manifest>`;
}

function generateScormWrapper() {
  return `
(function() {
  var api = null;
  function findAPI(win) {
    while ((win.API == null && win.API_1484_11 == null) && (win.parent != null) && (win.parent != win)) {
      win = win.parent;
    }
    return win.API || win.API_1484_11;
  }
  api = findAPI(window);
  if (api) {
    if (api.LMSInitialize) api.LMSInitialize("");
    else if (api.Initialize) api.Initialize("");
  }
  window.addEventListener("unload", function() {
    if (api) {
      if (api.LMSFinish) api.LMSFinish("");
      else if (api.Terminate) api.Terminate("");
    }
  });
})();
  `;
}

async function readArchive(file: File) {
  const zip = await JSZip.loadAsync(await file.arrayBuffer(), { checkCRC32: false });
  const importedFiles: ImportedFileRecord[] = [];

  for (const entry of Object.values(zip.files)) {
    if (entry.dir) {
      continue;
    }

    const normalizedPath = normalizeArchivePath(entry.name);
    const contentType = getContentType(normalizedPath);
    const extension = getFileExtension(normalizedPath);
    const isTextFile = TEXT_FILE_EXTENSIONS.has(extension);
    const data = await entry.async(isTextFile ? "string" : "uint8array");

    if (typeof data === "string") {
      importedFiles.push({
        path: normalizedPath,
        blob: new Blob([data], { type: contentType }),
        text: data,
      });
      continue;
    }

    importedFiles.push({
      path: normalizedPath,
      blob: new Blob([data], { type: contentType }),
    });
  }

  return importedFiles;
}

async function parseRequiredJsonFile<T>(
  importedFiles: ImportedFileRecord[],
  requiredPath: string,
  missingMessage: string,
) {
  const targetFile = importedFiles.find((file) => file.path === requiredPath);
  if (!targetFile) {
    throw new Error(missingMessage);
  }

  const text = typeof targetFile.text === "string" ? targetFile.text : await targetFile.blob.text();
  return JSON.parse(text) as T;
}

function getSharedLibraries(manifest: StaticRuntimeManifest) {
  return Object.fromEntries(
    Object.values(manifest.libraries)
      .filter((entry) => entry.missingAssets.length === 0)
      .map((entry) => [entry.key, entry.library]),
  );
}

async function buildProjectMetadata(
  projectId: string,
  createdAt: string,
  importedFiles: ImportedFileRecord[],
  runtimeManifest: StaticRuntimeManifest,
) {
  const h5pJson = await parseRequiredJsonFile<H5PJson>(importedFiles, "h5p.json", "h5p.json not found");
  const contentJson = await parseRequiredJsonFile<unknown>(
    importedFiles,
    "content/content.json",
    "content/content.json not found",
  );

  const libraryScan = collectLibrariesFromImportedFiles(importedFiles, {
    reportInvalidDirectories: true,
  });
  const sharedLibraries = getSharedLibraries(runtimeManifest);
  const analysis = analyzeProject(
    h5pJson,
    contentJson,
    libraryScan.libraries,
    sharedLibraries,
    runtimeManifest.invalidDirectories,
    isPlayerRuntimeAvailable(runtimeManifest),
  );

  return {
    id: projectId,
    title: h5pJson.title || "Untitled H5P",
    mainLibrary: h5pJson.mainLibrary,
    createdAt,
    h5pJson,
    contentJson,
    libraries: libraryScan.libraries,
    validationReport: {
      status: analysis.validationReport.status,
      messages: [
        ...analysis.validationReport.messages,
        ...libraryScan.invalidDirectories.map((issue) => `Ignored extracted library folders: ${issue}`),
      ],
    },
    dependencyReport: analysis.dependencyReport,
    compatibility: analysis.compatibility,
  } satisfies ProjectMetadata;
}

function encodePathSegments(relativePath: string) {
  return relativePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function fetchStaticAsset(assetPath: string) {
  const response = await fetch(assetPath);
  if (!response.ok) {
    throw new Error(`Missing static asset: ${assetPath}`);
  }

  return response.blob();
}

async function addStaticRuntimeToZip(
  zip: JSZip,
  metadata: ProjectMetadata,
  runtimeManifest: StaticRuntimeManifest,
  offlineJsonManifest: Record<string, string>,
) {
  for (const playerFile of runtimeManifest.playerFiles) {
    const blob = await fetchStaticAsset(`/h5p-player/${encodePathSegments(playerFile)}`);
    zip.file(`h5p-player/${playerFile}`, blob);
  }

  const sharedDependencies = [
    ...new Set(
      (metadata.dependencyReport?.required ?? [])
        .filter((dependency) => dependency.source === "shared")
        .map((dependency) => dependency.key),
    ),
  ];

  for (const dependencyKey of sharedDependencies) {
    const manifestEntry = runtimeManifest.libraries[dependencyKey];
    if (!manifestEntry) {
      throw new Error(`Shared library ${dependencyKey} is not available in the static runtime.`);
    }

    for (const filePath of manifestEntry.files) {
      const blob = await fetchStaticAsset(
        `/libraries/${encodePathSegments(dependencyKey)}/${encodePathSegments(filePath)}`,
      );
      const archivePath = `${dependencyKey}/${filePath}`;
      zip.file(archivePath, blob);

      if (shouldIncludeOfflineJson(archivePath)) {
        offlineJsonManifest[archivePath] = await blob.text();
      }
    }
  }
}

export async function importH5PProject(file: File) {
  const runtimeManifest = await loadStaticRuntimeManifest();
  await purgeStoredProjectsOutsideCurrentSession();
  const projectId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const sessionId = getCurrentProjectSessionId();
  const importedFiles = await readArchive(file);
  const metadata = await buildProjectMetadata(projectId, createdAt, importedFiles, runtimeManifest);

  await saveStoredProject(
    {
      id: projectId,
      metadata,
      filePaths: importedFiles.map((entry) => entry.path),
      updatedAt: createdAt,
      sessionId,
    },
    importedFiles.map((entry) => ({
      path: entry.path,
      blob: entry.blob,
    })),
  );

  return metadata;
}

export async function listStoredProjectMetadata() {
  await purgeStoredProjectsOutsideCurrentSession();
  const projects = await listStoredProjects();
  return projects.map((project) => project.metadata);
}

export async function deleteStoredProjectById(projectId: string) {
  await deleteStoredProject(projectId);
}

export async function createProjectPreviewUrl(project: ProjectMetadata) {
  await ensureOfflineRuntimeReady();
  const runtimeManifest = await loadStaticRuntimeManifest();
  const origin = window.location.origin;
  const encodedProjectId = encodeURIComponent(project.id);
  const playerAssetBase = `${origin}/h5p-player`;
  const h5pJsonPath = `${origin}/offline/projects/${encodedProjectId}`;
  const librariesPath = `${origin}/offline/projects/${encodedProjectId}/libraries-proxy`;
  const html = generatePreviewHtml({
    metadata: project,
    playerAssetBase,
    h5pJsonPath,
    librariesPath,
    playerAvailable: isPlayerRuntimeAvailable(runtimeManifest),
    embedType: "div",
  });

  await saveStoredProjectFile(
    project.id,
    PREVIEW_RUNTIME_PATH,
    new Blob([html], { type: "text/html; charset=UTF-8" }),
  );

  return `${origin}/offline/projects/${encodedProjectId}/${encodePathSegments(PREVIEW_RUNTIME_PATH)}?v=${Date.now()}`;
}

async function buildProjectFileManifest(projectId: string) {
  const projectRecord = await getStoredProject(projectId);
  if (!projectRecord) {
    throw new Error("Project not found");
  }

  const files = (await getStoredProjectFiles(projectId)).filter((file) => !isRuntimeProjectFile(file.path));
  if (files.length === 0) {
    throw new Error("Project files are missing from browser storage.");
  }

  return {
    metadata: projectRecord.metadata,
    files,
  };
}

function createDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type ExportFormat = "html" | "scorm12" | "scorm2004";

export async function downloadProjectExport(projectId: string, format: ExportFormat) {
  const runtimeManifest = await loadStaticRuntimeManifest();
  const { metadata, files } = await buildProjectFileManifest(projectId);
  const zip = new JSZip();
  const offlineJsonManifest: Record<string, string> = {};

  for (const file of files) {
    zip.file(file.path, file.blob);

    if (shouldIncludeOfflineJson(file.path)) {
      offlineJsonManifest[file.path] = await file.blob.text();
    }
  }

  await addStaticRuntimeToZip(zip, metadata, runtimeManifest, offlineJsonManifest);

  const indexHtml = generatePreviewHtml({
    metadata,
    playerAssetBase: "./h5p-player",
    h5pJsonPath: ".",
    librariesPath: ".",
    playerAvailable: isPlayerRuntimeAvailable(runtimeManifest),
    offlineJsonManifest,
  });

  if (format === "html") {
    zip.file("index.html", indexHtml);
  } else if (format === "scorm12") {
    zip.file("imsmanifest.xml", generateScorm12Manifest(metadata));
    zip.file("scorm_wrapper.js", generateScormWrapper());
    zip.file("index.html", indexHtml.replace("</head>", `<script src="scorm_wrapper.js"></script></head>`));
  } else {
    zip.file("imsmanifest.xml", generateScorm2004Manifest(metadata));
    zip.file("scorm_wrapper.js", generateScormWrapper());
    zip.file("index.html", indexHtml.replace("</head>", `<script src="scorm_wrapper.js"></script></head>`));
  }

  const archive = await zip.generateAsync({ type: "blob" });
  const suffix =
    format === "html" ? "html" : format === "scorm12" ? "scorm12" : "scorm2004";
  createDownload(archive, `${projectId}-${suffix}.zip`);
}
