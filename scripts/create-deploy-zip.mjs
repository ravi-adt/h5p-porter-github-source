import fs from "fs-extra";
import path from "node:path";
import AdmZip from "adm-zip";

const rootDir = process.cwd();
const releaseDir = path.join(rootDir, "releases");
const archiveName = "h5p-porter-static.zip";
const archivePath = path.join(releaseDir, archiveName);
const distDir = path.join(rootDir, "dist");
const archiveRoot = "h5p-porter-static";

if (!fs.existsSync(distDir)) {
  throw new Error("Missing dist directory. Run `npm run build` before creating the deployment archive.");
}

fs.ensureDirSync(releaseDir);
fs.removeSync(archivePath);

const zip = new AdmZip();
zip.addLocalFolder(distDir, archiveRoot);
zip.addFile(
  path.posix.join(archiveRoot, "DEPLOY.txt"),
  Buffer.from(
    [
      "H5P Porter Static Deployment",
      "",
      "Upload the contents of this folder to any static host or VPS web root.",
      "No Node.js backend is required for this build.",
      "",
      "Imported H5P projects are stored locally in each browser via IndexedDB.",
    ].join("\n"),
    "utf8",
  ),
);

zip.writeZip(archivePath);

console.log(`Created ${archivePath}`);
