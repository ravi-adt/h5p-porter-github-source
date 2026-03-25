import fs from "fs-extra";
import path from "node:path";
import AdmZip from "adm-zip";

const rootDir = process.cwd();
const releaseDir = path.join(rootDir, "releases");
const archiveName = "h5p-porter-github-source.zip";
const archivePath = path.join(releaseDir, archiveName);
const archiveRoot = "h5p-porter-github-source";

const EXCLUDED_TOP_LEVEL_NAMES = new Set([
  ".git",
  "dist",
  "node_modules",
  "projects",
  "releases",
  "uploads",
]);

const EXCLUDED_PUBLIC_CHILDREN = new Set([
  "h5p-player",
  "libraries",
  "shared-library-manifest.json",
]);

function shouldExclude(relativePath) {
  if (!relativePath) {
    return false;
  }

  const normalized = relativePath.replaceAll(path.sep, "/");
  const segments = normalized.split("/").filter(Boolean);

  if (segments.some((segment) => segment === ".DS_Store")) {
    return true;
  }

  if (segments.some((segment) => segment === "node_modules")) {
    return true;
  }

  if (EXCLUDED_TOP_LEVEL_NAMES.has(segments[0])) {
    return true;
  }

  if (segments[0] === "public" && EXCLUDED_PUBLIC_CHILDREN.has(segments[1])) {
    return true;
  }

  return false;
}

function addDirectoryContents(zip, sourceDir, relativeDir = "") {
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });

  for (const entry of entries) {
    const relativePath = relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name;

    if (shouldExclude(relativePath)) {
      continue;
    }

    const sourcePath = path.join(sourceDir, entry.name);
    const archivePathForEntry = path.posix.join(archiveRoot, relativePath);

    if (entry.isDirectory()) {
      addDirectoryContents(zip, sourcePath, relativePath);
      continue;
    }

    zip.addFile(archivePathForEntry, fs.readFileSync(sourcePath));
  }
}

fs.ensureDirSync(releaseDir);
fs.removeSync(archivePath);

const zip = new AdmZip();
addDirectoryContents(zip, rootDir);
zip.addFile(
  path.posix.join(archiveRoot, "DEPLOY.txt"),
  Buffer.from(
    [
      "H5P Porter Source Archive",
      "",
      "Use this archive for GitHub/source-based hosting, not for drag-and-drop static deploys.",
      "",
      "Netlify source builds are configured through netlify.toml:",
      "- Build command: npm run build",
      "- Publish directory: dist",
      "",
      "For manual static uploads, use releases/h5p-porter-static.zip instead.",
    ].join("\n"),
    "utf8",
  ),
);

zip.writeZip(archivePath);

console.log(`Created ${archivePath}`);
