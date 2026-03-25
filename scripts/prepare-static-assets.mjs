import fs from "fs-extra";
import path from "node:path";

const rootDir = process.cwd();
const publicDir = path.join(rootDir, "public");
const sourceLibrariesDir = path.join(rootDir, "libraries");
const publicLibrariesDir = path.join(publicDir, "libraries");
const sourcePlayerDir = path.join(rootDir, "node_modules", "h5p-standalone", "dist");
const publicPlayerDir = path.join(publicDir, "h5p-player");
const runtimeManifestPath = path.join(publicDir, "shared-library-manifest.json");

const excludedDirectoryNames = new Set([
  ".git",
  ".github",
  "coverage",
  "Documentation",
  "node_modules",
  "src",
]);

const excludedFilePatterns = [
  /^\.git/i,
  /^\.h5pignore$/i,
  /^crowdin\.yml$/i,
  /^eslint\.config\./i,
  /^package(-lock)?\.json$/i,
  /^README(\..*)?$/i,
  /^tsconfig(\..*)?$/i,
  /^webpack\.config\./i,
];

const allowedExtensions = new Set([
  ".css",
  ".eot",
  ".gif",
  ".html",
  ".ico",
  ".jpeg",
  ".jpg",
  ".js",
  ".json",
  ".otf",
  ".png",
  ".svg",
  ".ttf",
  ".webp",
  ".woff",
  ".woff2",
  ".xml",
]);

function toVersionNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getDependencyKey(dependency) {
  return `${dependency.machineName}-${toVersionNumber(dependency.majorVersion)}.${toVersionNumber(dependency.minorVersion)}`;
}

function listFilesRecursive(directoryPath) {
  const filePaths = [];

  for (const entry of fs.readdirSync(directoryPath, { withFileTypes: true })) {
    const absolutePath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      filePaths.push(...listFilesRecursive(absolutePath));
      continue;
    }

    if (entry.isFile()) {
      filePaths.push(absolutePath);
    }
  }

  return filePaths;
}

function shouldIncludeLibraryFile(relativePath) {
  const normalizedPath = relativePath.replaceAll(path.sep, "/");
  const segments = normalizedPath.split("/").filter(Boolean);

  if (segments.length < 2) {
    return false;
  }

  const innerSegments = segments.slice(1);
  const fileName = innerSegments[innerSegments.length - 1];
  if (!fileName || fileName.startsWith(".")) {
    return false;
  }

  if (innerSegments.slice(0, -1).some((segment) => excludedDirectoryNames.has(segment))) {
    return false;
  }

  if (excludedFilePatterns.some((pattern) => pattern.test(fileName))) {
    return false;
  }

  return allowedExtensions.has(path.extname(fileName).toLowerCase());
}

function getMissingLibraryAssets(library, fileSet) {
  const requiredAssets = [...(library.preloadedJs ?? []), ...(library.preloadedCss ?? [])];
  return requiredAssets
    .map((asset) => asset.path)
    .filter((assetPath) => !fileSet.has(assetPath.replaceAll(path.sep, "/")));
}

fs.ensureDirSync(publicDir);
fs.removeSync(publicLibrariesDir);
fs.removeSync(publicPlayerDir);
fs.removeSync(runtimeManifestPath);

fs.copySync(sourcePlayerDir, publicPlayerDir);

const playerFiles = listFilesRecursive(publicPlayerDir)
  .map((filePath) => path.relative(publicPlayerDir, filePath).replaceAll(path.sep, "/"))
  .sort();

const manifest = {
  generatedAt: new Date().toISOString(),
  playerFiles,
  libraries: {},
  invalidDirectories: [],
};

if (fs.existsSync(sourceLibrariesDir)) {
  for (const entry of fs.readdirSync(sourceLibrariesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }

    const sourceDirectoryName = entry.name;
    const sourceDirectoryPath = path.join(sourceLibrariesDir, sourceDirectoryName);
    const libraryJsonPath = path.join(sourceDirectoryPath, "library.json");

    if (!fs.existsSync(libraryJsonPath)) {
      manifest.invalidDirectories.push(`${sourceDirectoryName} (missing library.json)`);
      continue;
    }

    try {
      const library = fs.readJsonSync(libraryJsonPath);
      const dependencyKey = getDependencyKey(library);
      const sourceFiles = listFilesRecursive(sourceDirectoryPath);
      const includedFiles = sourceFiles
        .map((filePath) => path.relative(sourceLibrariesDir, filePath))
        .filter((relativePath) => shouldIncludeLibraryFile(relativePath))
        .map((relativePath) => relativePath.split(path.sep).slice(1).join("/"))
        .sort();
      const includedFileSet = new Set(includedFiles);
      const missingAssets = getMissingLibraryAssets(library, includedFileSet);

      if (missingAssets.length > 0) {
        manifest.invalidDirectories.push(`${sourceDirectoryName} (missing assets: ${missingAssets.join(", ")})`);
        continue;
      }

      manifest.libraries[dependencyKey] = {
        key: dependencyKey,
        library,
        files: includedFiles,
        missingAssets,
      };

      for (const filePath of includedFiles) {
        const sourceFilePath = path.join(sourceDirectoryPath, filePath);
        const destinationFilePath = path.join(publicLibrariesDir, dependencyKey, filePath);
        fs.ensureDirSync(path.dirname(destinationFilePath));
        fs.copyFileSync(sourceFilePath, destinationFilePath);
      }
    } catch (_error) {
      manifest.invalidDirectories.push(`${sourceDirectoryName} (invalid library.json)`);
    }
  }
}

fs.writeJsonSync(runtimeManifestPath, manifest, { spaces: 2 });

console.log(`Prepared static runtime assets in ${publicDir}`);
