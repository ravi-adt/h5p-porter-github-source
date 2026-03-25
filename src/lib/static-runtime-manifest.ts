import type { H5PLibrary } from "../types";

export interface StaticLibraryManifestEntry {
  key: string;
  library: H5PLibrary;
  files: string[];
  missingAssets: string[];
}

export interface StaticRuntimeManifest {
  generatedAt: string;
  playerFiles: string[];
  libraries: Record<string, StaticLibraryManifestEntry>;
  invalidDirectories: string[];
}

let manifestPromise: Promise<StaticRuntimeManifest> | null = null;

export async function loadStaticRuntimeManifest() {
  if (!manifestPromise) {
    manifestPromise = fetch("/shared-library-manifest.json").then(async (response) => {
      if (!response.ok) {
        throw new Error("The shared runtime manifest could not be loaded.");
      }

      return response.json() as Promise<StaticRuntimeManifest>;
    });
  }

  return manifestPromise;
}
