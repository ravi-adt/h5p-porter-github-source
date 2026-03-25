import express, { type NextFunction, type Request, type Response } from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer as createViteServer } from "vite";
import path from "path";
import fs from "fs-extra";
import multer from "multer";
import { v4 as uuidv4 } from "uuid";
import AdmZip from "adm-zip";
import {
  H5PDependency,
  H5PLibrary,
  H5PJson,
  ProjectCompatibility,
  ProjectDependencyReport,
  ProjectMetadata,
} from "./src/types";

const PORT = (() => {
  const configuredValue = Number(process.env.PORT);
  return Number.isFinite(configuredValue) && configuredValue > 0 ? configuredValue : 3000;
})();
const DEFAULT_MAX_UPLOAD_MB = 512;
const UPLOADS_DIR = path.join(process.cwd(), "uploads");
const PROJECTS_DIR = path.join(process.cwd(), "projects");
const SHARED_LIBRARIES_DIR = path.join(process.cwd(), "libraries");
const DIST_DIR = path.join(process.cwd(), "dist");
const H5P_PLAYER_DIST_DIR = path.join(process.cwd(), "node_modules", "h5p-standalone", "dist");
const MAX_UPLOAD_SIZE_MB = (() => {
  const configuredValue = Number(process.env.H5P_PORTER_MAX_UPLOAD_MB);
  return Number.isFinite(configuredValue) && configuredValue > 0 ? configuredValue : DEFAULT_MAX_UPLOAD_MB;
})();
const MAX_UPLOAD_SIZE_BYTES = Math.floor(MAX_UPLOAD_SIZE_MB * 1024 * 1024);
const MAX_UPLOAD_SIZE_LABEL = `${Number.isInteger(MAX_UPLOAD_SIZE_MB) ? MAX_UPLOAD_SIZE_MB : MAX_UPLOAD_SIZE_MB.toFixed(1).replace(/\.0$/, "")}MB`;
const ZIP_ENTRY_LIST_BUFFER_BYTES = 64 * 1024 * 1024;
const H5P_PLAYER_IS_AVAILABLE = [
  "main.bundle.js",
  "frame.bundle.js",
  path.join("styles", "h5p.css"),
].every((file) => fs.existsSync(path.join(H5P_PLAYER_DIST_DIR, file)));
const execFileAsync = promisify(execFile);

// Ensure directories exist
fs.ensureDirSync(UPLOADS_DIR);
fs.ensureDirSync(PROJECTS_DIR);
fs.ensureDirSync(SHARED_LIBRARIES_DIR);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, _file, cb) => cb(null, `${uuidv4()}.h5p`),
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_SIZE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() === ".h5p") {
      cb(null, true);
    } else {
      cb(new Error("Only .h5p files are allowed"));
    }
  },
});

function removeFileIfExists(filePath?: string | null) {
  if (filePath && fs.existsSync(filePath)) {
    fs.removeSync(filePath);
  }
}

type CommandError = Error & {
  code?: number | string;
  stdout?: string;
  stderr?: string;
};

function getCommandErrorMessage(error: unknown) {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const commandError = error as CommandError;
  const output = [commandError.stderr, commandError.stdout]
    .find((value) => typeof value === "string" && value.trim())
    ?.trim();

  return output || error.message;
}

function validateArchiveEntries(entryNames: string[]) {
  for (const entryName of entryNames) {
    const normalizedEntry = entryName.replaceAll("\\", "/");
    const segments = normalizedEntry.split("/").filter(Boolean);

    if (
      normalizedEntry.includes("\0") ||
      normalizedEntry.startsWith("/") ||
      normalizedEntry.startsWith("\\") ||
      /^[A-Za-z]:[\\/]/.test(normalizedEntry) ||
      segments.some((segment) => segment === "..")
    ) {
      throw new Error("Invalid archive: path traversal detected");
    }
  }
}

async function listArchiveEntries(zipPath: string) {
  try {
    const { stdout } = await execFileAsync("unzip", ["-Z1", zipPath], {
      encoding: "utf8",
      maxBuffer: ZIP_ENTRY_LIST_BUFFER_BYTES,
    });

    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      const zip = new AdmZip(zipPath);
      return zip.getEntries().map((entry) => entry.entryName);
    }

    throw new Error(`Failed to inspect archive: ${getCommandErrorMessage(error)}`);
  }
}

async function extractUploadedArchive(zipPath: string, destinationPath: string) {
  const entryNames = await listArchiveEntries(zipPath);
  validateArchiveEntries(entryNames);
  fs.ensureDirSync(destinationPath);

  try {
    await execFileAsync("unzip", ["-qq", "-o", zipPath, "-d", destinationPath], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      const zip = new AdmZip(zipPath);
      zip.extractAllTo(destinationPath, true);
      return;
    }

    throw new Error(`Failed to extract archive: ${getCommandErrorMessage(error)}`);
  }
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

interface LibraryScanResult {
  libraries: Record<string, H5PLibrary>;
  invalidDirectories: string[];
}

function getMissingLibraryAssets(library: H5PLibrary, libraryPath: string) {
  const requiredAssets = [...(library.preloadedJs ?? []), ...(library.preloadedCss ?? [])];
  return requiredAssets
    .map((asset) => asset.path)
    .filter((assetPath) => !fs.existsSync(path.join(libraryPath, assetPath)));
}

function collectLibraries(
  directoryPath: string,
  options?: {
    reportInvalidDirectories?: boolean;
  },
): LibraryScanResult {
  const libraries: Record<string, H5PLibrary> = {};
  const invalidDirectories: string[] = [];
  if (!fs.existsSync(directoryPath)) {
    return { libraries, invalidDirectories };
  }

  const items = fs.readdirSync(directoryPath);

  for (const item of items) {
    const libPath = path.join(directoryPath, item);
    const libJsonPath = path.join(libPath, "library.json");

    if (!fs.statSync(libPath).isDirectory()) {
      continue;
    }

    if (!fs.existsSync(libJsonPath)) {
      if (options?.reportInvalidDirectories) {
        invalidDirectories.push(`${item} (missing library.json)`);
      }
      continue;
    }

    try {
      const library = fs.readJsonSync(libJsonPath) as H5PLibrary;
      const missingAssets = getMissingLibraryAssets(library, libPath);
      if (missingAssets.length > 0) {
        if (options?.reportInvalidDirectories) {
          invalidDirectories.push(`${item} (missing assets: ${missingAssets.join(", ")})`);
        }
        continue;
      }

      libraries[getDependencyKey(library)] = library;
    } catch (error) {
      console.warn(`Unable to read shared library metadata for ${item}:`, error);
      if (options?.reportInvalidDirectories) {
        invalidDirectories.push(`${item} (invalid library.json)`);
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

function readStoredCreatedAt(projectPath: string) {
  const metadataPath = path.join(projectPath, "metadata.json");

  if (fs.existsSync(metadataPath)) {
    try {
      const existingMetadata = fs.readJsonSync(metadataPath) as Partial<ProjectMetadata>;
      if (typeof existingMetadata.createdAt === "string") {
        return existingMetadata.createdAt;
      }
    } catch (error) {
      console.warn("Unable to read existing metadata timestamp:", error);
    }
  }

  return fs.statSync(projectPath).birthtime.toISOString();
}

function analyzeProject(
  h5pJson: H5PJson,
  contentJson: unknown,
  projectLibraries: Record<string, H5PLibrary>,
  sharedLibraries: Record<string, H5PLibrary>,
  sharedLibraryIssues: string[],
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

    const present = Boolean(library);

    required.push({
      key,
      machineName: dependency.machineName,
      majorVersion: toVersionNumber(dependency.majorVersion),
      minorVersion: toVersionNumber(dependency.minorVersion),
      present,
      source,
    });

    if (!present) {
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
  const previewReady = hasMainLibrary && missing.length === 0 && H5P_PLAYER_IS_AVAILABLE;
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

  if (!H5P_PLAYER_IS_AVAILABLE) {
    validationMessages.push("The H5P standalone player assets are not installed on this server.");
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

function buildProjectMetadata(projectId: string, createdAtOverride?: string): ProjectMetadata {
  const projectPath = path.join(PROJECTS_DIR, projectId);
  if (!fs.existsSync(projectPath)) {
    throw new Error("Project not found");
  }

  const h5pJsonPath = path.join(projectPath, "h5p.json");
  if (!fs.existsSync(h5pJsonPath)) {
    throw new Error("h5p.json not found");
  }
  const h5pJson = fs.readJsonSync(h5pJsonPath) as H5PJson;

  const contentJsonPath = path.join(projectPath, "content", "content.json");
  if (!fs.existsSync(contentJsonPath)) {
    throw new Error("content/content.json not found");
  }
  const contentJson = fs.readJsonSync(contentJsonPath);

  const libraryScan = collectLibraries(projectPath, {
    reportInvalidDirectories: true,
  });
  const sharedLibraryScan = collectLibraries(SHARED_LIBRARIES_DIR, {
    reportInvalidDirectories: true,
  });
  const analysis = analyzeProject(
    h5pJson,
    contentJson,
    libraryScan.libraries,
    sharedLibraryScan.libraries,
    sharedLibraryScan.invalidDirectories,
  );

  return {
    id: projectId,
    title: h5pJson.title || "Untitled H5P",
    mainLibrary: h5pJson.mainLibrary,
    createdAt: createdAtOverride ?? readStoredCreatedAt(projectPath),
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
  };
}

function persistProjectMetadata(projectId: string, metadata: ProjectMetadata) {
  fs.writeJsonSync(path.join(PROJECTS_DIR, projectId, "metadata.json"), metadata, { spaces: 2 });
}

function getProjectMetadata(projectId: string) {
  return buildProjectMetadata(projectId);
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

function generatePreviewHtml(
  projectId: string,
  metadata: ProjectMetadata,
  mode: "app" | "export",
  offlineJsonManifest?: Record<string, string>,
) {
  if (!H5P_PLAYER_IS_AVAILABLE) {
    return renderPreviewNotice(
      "Preview player unavailable",
      "The standalone H5P player assets are missing on this server.",
      ["Install h5p-standalone and restart the app to enable previews and exports."],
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

    details.push("Import a bundled .h5p file, or add the missing library folders to the shared libraries folder at ./libraries.");

    return renderPreviewNotice(
      "Preview unavailable",
      "This package imported successfully, but it does not currently include everything needed to render the H5P player.",
      details,
    );
  }

  const playerAssetBase = mode === "app" ? "/h5p-player" : "./h5p-player";
  const h5pJsonPath = mode === "app" ? `/projects/${projectId}` : ".";
  const librariesPath = mode === "app" ? `/api/projects/${projectId}/libraries` : ".";
  const safeTitle = escapeHtml(metadata.title);
  const offlineJsonScript =
    mode === "export" && offlineJsonManifest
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
    onerror="(function(){ var status = document.getElementById('preview-status'); if (status) { status.dataset.error = 'true'; status.textContent = 'The standalone H5P player bundle could not be loaded. Check that /h5p-player assets are reachable from this app.'; } })()"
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
              if (!inspectIframeContent(iframe) && mount && mount.childElementCount > 0) {
                clearStatus();
              }
            }, 250);
          };

          iframe.addEventListener("load", finishInspect, { once: true });
          if (iframe.contentDocument?.readyState === "complete") {
            finishInspect();
          }
          return;
        }

        window.setTimeout(function () {
          if (!settled && mount && mount.childElementCount > 0) {
            clearStatus();
          } else if (!settled) {
            setStatusError("The H5P player initialized, but no visible content was rendered.");
          }
        }, 2000);
      }

      window.addEventListener("error", function (event) {
        const message =
          event.error instanceof Error
            ? event.error.message
            : event.message || "The preview encountered an unexpected error.";
        setStatusError(message);
      });

      window.addEventListener("unhandledrejection", function (event) {
        const reason = event.reason;
        setStatusError(reason instanceof Error ? reason.message : String(reason));
      });

      try {
        if (!window.H5PStandalone || !window.H5PStandalone.H5P) {
          throw new Error("The standalone H5P player bundle loaded without exposing H5PStandalone.");
        }

        const player = new window.H5PStandalone.H5P(mount, {
          h5pJsonPath: ${JSON.stringify(h5pJsonPath)},
          librariesPath: ${JSON.stringify(librariesPath)},
          frameJs: ${JSON.stringify(`${playerAssetBase}/frame.bundle.js`)},
          frameCss: ${JSON.stringify(`${playerAssetBase}/styles/h5p.css`)},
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

function addPlayerAssetsToZip(exportZip: AdmZip) {
  if (!H5P_PLAYER_IS_AVAILABLE) {
    return;
  }

  exportZip.addLocalFolder(H5P_PLAYER_DIST_DIR, "h5p-player");
}

function addRequiredSharedLibrariesToZip(exportZip: AdmZip, metadata: ProjectMetadata) {
  const sharedDependencies =
    metadata.dependencyReport?.required.filter((dependency) => dependency.source === "shared") ?? [];

  for (const dependency of sharedDependencies) {
    const libraryPath = path.join(SHARED_LIBRARIES_DIR, dependency.key);
    if (fs.existsSync(libraryPath) && fs.statSync(libraryPath).isDirectory()) {
      exportZip.addLocalFolder(libraryPath, dependency.key);
    }
  }
}

function resolveSafeAssetPath(baseDir: string, relativePath: string) {
  const cleanedPath = relativePath.replace(/^\/+/, "");
  const resolvedPath = path.resolve(baseDir, cleanedPath);
  const resolvedBaseDir = path.resolve(baseDir);

  if (resolvedPath === resolvedBaseDir || resolvedPath.startsWith(`${resolvedBaseDir}${path.sep}`)) {
    return resolvedPath;
  }

  return null;
}

function sendLibraryAsset(res: express.Response, filePath: string | null) {
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return false;
  }

  res.sendFile(filePath);
  return true;
}

function shouldIncludeOfflineJson(relativePath: string) {
  const normalized = relativePath.replaceAll(path.sep, "/");

  return (
    normalized === "h5p.json" ||
    normalized.endsWith("/library.json") ||
    normalized.endsWith("/content.json") ||
    (normalized.startsWith("content/") && normalized.endsWith(".json")) ||
    (normalized.includes("/language/") && normalized.endsWith(".json"))
  );
}

function collectOfflineJsonManifest(baseDir: string, basePathPrefix = "") {
  const manifest: Record<string, string> = {};

  const visit = (currentDir: string, currentPrefix: string) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      const absolutePath = path.join(currentDir, entry.name);
      const relativePath = currentPrefix ? `${currentPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        visit(absolutePath, relativePath);
        continue;
      }

      if (!entry.isFile() || !relativePath.endsWith(".json") || !shouldIncludeOfflineJson(relativePath)) {
        continue;
      }

      manifest[relativePath.replaceAll(path.sep, "/")] = fs.readFileSync(absolutePath, "utf8");
    }
  };

  if (fs.existsSync(baseDir)) {
    visit(baseDir, basePathPrefix);
  }

  return manifest;
}

function buildExportJsonManifest(projectId: string, metadata: ProjectMetadata) {
  const projectPath = path.join(PROJECTS_DIR, projectId);
  const manifest = collectOfflineJsonManifest(projectPath);
  const sharedDependencies =
    metadata.dependencyReport?.required.filter((dependency) => dependency.source === "shared") ?? [];

  for (const dependency of sharedDependencies) {
    const libraryPath = path.join(SHARED_LIBRARIES_DIR, dependency.key);
    Object.assign(manifest, collectOfflineJsonManifest(libraryPath, dependency.key));
  }

  return manifest;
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

async function startServer() {
  const app = express();
  app.use(express.json());

  if (H5P_PLAYER_IS_AVAILABLE) {
    app.use("/h5p-player", express.static(H5P_PLAYER_DIST_DIR));
  }

  // API: Upload H5P
  app.post("/api/projects/upload", upload.single("file"), async (req: any, res) => {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const projectId = uuidv4();
    const projectPath = path.join(PROJECTS_DIR, projectId);
    const zipPath = req.file.path;

    try {
      await extractUploadedArchive(zipPath, projectPath);

      const metadata = buildProjectMetadata(projectId, new Date().toISOString());
      persistProjectMetadata(projectId, metadata);

      res.json(metadata);
    } catch (error: any) {
      console.error("Import error:", error);
      res.status(500).json({ error: error.message });

      // Cleanup
      if (fs.existsSync(projectPath)) {
        fs.removeSync(projectPath);
      }
    } finally {
      removeFileIfExists(zipPath);
    }
  });

  // API: List Projects
  app.get("/api/projects", async (_req, res) => {
    const projects = fs
      .readdirSync(PROJECTS_DIR)
      .filter((id) => fs.statSync(path.join(PROJECTS_DIR, id)).isDirectory())
      .map((id) => {
        try {
          return getProjectMetadata(id);
        } catch (error) {
          console.error(`Failed to read project ${id}:`, error);
          return null;
        }
      })
      .filter((project): project is ProjectMetadata => project !== null);

    res.json(projects);
  });

  app.use("/api/projects/:id/libraries", (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return next();
    }

    const projectPath = path.join(PROJECTS_DIR, req.params.id);
    if (!fs.existsSync(projectPath)) {
      return res.status(404).end();
    }

    if (sendLibraryAsset(res, resolveSafeAssetPath(projectPath, req.path))) {
      return;
    }

    if (sendLibraryAsset(res, resolveSafeAssetPath(SHARED_LIBRARIES_DIR, req.path))) {
      return;
    }

    res.status(404).end();
  });

  // API: Preview HTML
  app.get("/api/projects/:id/preview", async (req, res) => {
    const projectPath = path.join(PROJECTS_DIR, req.params.id);
    if (!fs.existsSync(projectPath)) {
      return res.status(404).send(renderPreviewNotice("Project not found", "The requested project does not exist.", []));
    }

    try {
      const metadata = getProjectMetadata(req.params.id);
      res.type("html").send(generatePreviewHtml(req.params.id, metadata, "app"));
    } catch (error: any) {
      console.error("Preview generation error:", error);
      res.status(500).send(
        renderPreviewNotice("Preview failed", "The preview page could not be generated for this project.", [
          error.message,
        ]),
      );
    }
  });

  // API: Get Project
  app.get("/api/projects/:id", async (req, res) => {
    const projectPath = path.join(PROJECTS_DIR, req.params.id);
    if (!fs.existsSync(projectPath)) {
      return res.status(404).json({ error: "Project not found" });
    }

    try {
      res.json(getProjectMetadata(req.params.id));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // API: Delete Project
  app.delete("/api/projects/:id", async (req, res) => {
    const projectPath = path.join(PROJECTS_DIR, req.params.id);
    if (fs.existsSync(projectPath)) {
      fs.removeSync(projectPath);
      return res.json({ success: true });
    }
    res.status(404).json({ error: "Project not found" });
  });

  // API: Export Standalone HTML
  app.get("/api/projects/:id/export/html", async (req, res) => {
    const projectId = req.params.id;
    const projectPath = path.join(PROJECTS_DIR, projectId);
    if (!fs.existsSync(projectPath)) {
      return res.status(404).json({ error: "Project not found" });
    }

    try {
      const metadata = getProjectMetadata(projectId);
      const exportZip = new AdmZip();
      exportZip.addLocalFolder(projectPath);
      exportZip.deleteFile("preview.html");
      addPlayerAssetsToZip(exportZip);
      addRequiredSharedLibrariesToZip(exportZip, metadata);
      const offlineJsonManifest = buildExportJsonManifest(projectId, metadata);
      exportZip.addFile("index.html", Buffer.from(generatePreviewHtml(projectId, metadata, "export", offlineJsonManifest)));

      const buffer = exportZip.toBuffer();
      res.set("Content-Type", "application/zip");
      res.set("Content-Disposition", `attachment; filename="${projectId}-html.zip"`);
      res.send(buffer);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // API: Export SCORM 1.2
  app.get("/api/projects/:id/export/scorm12", async (req, res) => {
    const projectId = req.params.id;
    const projectPath = path.join(PROJECTS_DIR, projectId);
    if (!fs.existsSync(projectPath)) {
      return res.status(404).json({ error: "Project not found" });
    }

    try {
      const metadata = getProjectMetadata(projectId);
      const exportZip = new AdmZip();
      exportZip.addLocalFolder(projectPath);
      exportZip.deleteFile("preview.html");
      addPlayerAssetsToZip(exportZip);
      addRequiredSharedLibrariesToZip(exportZip, metadata);
      const offlineJsonManifest = buildExportJsonManifest(projectId, metadata);

      const manifest = generateScorm12Manifest(metadata);
      exportZip.addFile("imsmanifest.xml", Buffer.from(manifest));

      const scormWrapper = generateScormWrapper();
      exportZip.addFile("scorm_wrapper.js", Buffer.from(scormWrapper));

      const html = generatePreviewHtml(projectId, metadata, "export", offlineJsonManifest).replace(
        "</head>",
        `<script src="scorm_wrapper.js"></script></head>`,
      );
      exportZip.addFile("index.html", Buffer.from(html));

      const buffer = exportZip.toBuffer();
      res.set("Content-Type", "application/zip");
      res.set("Content-Disposition", `attachment; filename="${projectId}-scorm12.zip"`);
      res.send(buffer);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // API: Export SCORM 2004
  app.get("/api/projects/:id/export/scorm2004", async (req, res) => {
    const projectId = req.params.id;
    const projectPath = path.join(PROJECTS_DIR, projectId);
    if (!fs.existsSync(projectPath)) {
      return res.status(404).json({ error: "Project not found" });
    }

    try {
      const metadata = getProjectMetadata(projectId);
      const exportZip = new AdmZip();
      exportZip.addLocalFolder(projectPath);
      exportZip.deleteFile("preview.html");
      addPlayerAssetsToZip(exportZip);
      addRequiredSharedLibrariesToZip(exportZip, metadata);
      const offlineJsonManifest = buildExportJsonManifest(projectId, metadata);

      const manifest = generateScorm2004Manifest(metadata);
      exportZip.addFile("imsmanifest.xml", Buffer.from(manifest));

      const scormWrapper = generateScormWrapper();
      exportZip.addFile("scorm_wrapper.js", Buffer.from(scormWrapper));

      const html = generatePreviewHtml(projectId, metadata, "export", offlineJsonManifest).replace(
        "</head>",
        `<script src="scorm_wrapper.js"></script></head>`,
      );
      exportZip.addFile("index.html", Buffer.from(html));

      const buffer = exportZip.toBuffer();
      res.set("Content-Type", "application/zip");
      res.set("Content-Disposition", `attachment; filename="${projectId}-scorm2004.zip"`);
      res.send(buffer);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.use((error: unknown, req: Request & { file?: { path?: string } }, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error as any);
      return;
    }

    removeFileIfExists(req.file?.path);

    if (error instanceof Error && error.name === "MulterError") {
      const multerError = error as multer.MulterError;

      if (multerError.code === "LIMIT_FILE_SIZE") {
        res.status(413).json({
          error: `This .h5p file exceeds the current upload limit of ${MAX_UPLOAD_SIZE_LABEL}. Set H5P_PORTER_MAX_UPLOAD_MB to allow larger packages.`,
        });
        return;
      }

      res.status(400).json({ error: multerError.message });
      return;
    }

    if (error instanceof Error && error.message === "Only .h5p files are allowed") {
      res.status(400).json({ error: error.message });
      return;
    }

    next(error as any);
  });

  // Static serving for projects (for preview)
  app.use("/projects", express.static(PROJECTS_DIR));

  const shouldUseViteMiddleware =
    process.env.H5P_PORTER_FRONTEND_MODE !== "vite" && !fs.existsSync(DIST_DIR);

  if (shouldUseViteMiddleware) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(DIST_DIR)) {
    app.use(express.static(DIST_DIR));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(DIST_DIR, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res.type("text/plain").send("H5P Porter API server is running. Start the Vite dev server to use the UI.");
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
