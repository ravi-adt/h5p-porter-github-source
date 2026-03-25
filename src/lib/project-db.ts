import { openDB, type DBSchema } from "idb";
import type { ProjectMetadata } from "../types";

const DB_NAME = "h5p-porter";
const DB_VERSION = 1;
const SESSION_STORAGE_KEY = "h5p-porter-session-id";

export interface StoredProjectRecord {
  id: string;
  metadata: ProjectMetadata;
  filePaths: string[];
  updatedAt: string;
  sessionId: string;
}

export interface StoredProjectFileRecord {
  key: string;
  projectId: string;
  path: string;
  blob: Blob;
}

interface H5PPorterDatabase extends DBSchema {
  projects: {
    key: string;
    value: StoredProjectRecord;
  };
  projectFiles: {
    key: string;
    value: StoredProjectFileRecord;
    indexes: {
      byProjectId: string;
    };
  };
}

let databasePromise: ReturnType<typeof openDB<H5PPorterDatabase>> | null = null;
let fallbackSessionId: string | null = null;

function getDatabase() {
  if (!databasePromise) {
    databasePromise = openDB<H5PPorterDatabase>(DB_NAME, DB_VERSION, {
      upgrade(database) {
        if (!database.objectStoreNames.contains("projects")) {
          database.createObjectStore("projects", { keyPath: "id" });
        }

        if (!database.objectStoreNames.contains("projectFiles")) {
          const projectFiles = database.createObjectStore("projectFiles", { keyPath: "key" });
          projectFiles.createIndex("byProjectId", "projectId");
        }
      },
    });
  }

  return databasePromise;
}

function createFallbackSessionId() {
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getCurrentProjectSessionId() {
  if (typeof window === "undefined" || !("sessionStorage" in window)) {
    fallbackSessionId ??= createFallbackSessionId();
    return fallbackSessionId;
  }

  try {
    const existingSessionId = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (existingSessionId) {
      return existingSessionId;
    }

    const nextSessionId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : createFallbackSessionId();
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, nextSessionId);
    return nextSessionId;
  } catch (_error) {
    fallbackSessionId ??= createFallbackSessionId();
    return fallbackSessionId;
  }
}

export function createProjectFileKey(projectId: string, filePath: string) {
  return `${projectId}:${filePath}`;
}

export async function listStoredProjects() {
  const database = await getDatabase();
  const records = await database.getAll("projects");
  const currentSessionId = getCurrentProjectSessionId();

  return records
    .filter((record) => record.sessionId === currentSessionId)
    .sort((left, right) => right.metadata.createdAt.localeCompare(left.metadata.createdAt));
}

export async function getStoredProject(projectId: string) {
  const database = await getDatabase();
  return database.get("projects", projectId);
}

export async function getStoredProjectFile(projectId: string, filePath: string) {
  const database = await getDatabase();
  return database.get("projectFiles", createProjectFileKey(projectId, filePath));
}

export async function getStoredProjectFiles(projectId: string) {
  const database = await getDatabase();
  return database.getAllFromIndex("projectFiles", "byProjectId", projectId);
}

export async function saveStoredProject(
  record: StoredProjectRecord,
  files: Array<{ path: string; blob: Blob }>,
) {
  const database = await getDatabase();
  const transaction = database.transaction(["projects", "projectFiles"], "readwrite");

  await transaction.objectStore("projects").put(record);

  for (const file of files) {
    await transaction.objectStore("projectFiles").put({
      key: createProjectFileKey(record.id, file.path),
      projectId: record.id,
      path: file.path,
      blob: file.blob,
    });
  }

  await transaction.done;
}

export async function saveStoredProjectFile(projectId: string, filePath: string, blob: Blob) {
  const database = await getDatabase();
  await database.put("projectFiles", {
    key: createProjectFileKey(projectId, filePath),
    projectId,
    path: filePath,
    blob,
  });
}

export async function deleteStoredProject(projectId: string) {
  const database = await getDatabase();
  const transaction = database.transaction(["projects", "projectFiles"], "readwrite");
  const projectFilesIndex = transaction.objectStore("projectFiles").index("byProjectId");
  let cursor = await projectFilesIndex.openCursor(projectId);

  while (cursor) {
    await cursor.delete();
    cursor = await cursor.continue();
  }

  await transaction.objectStore("projects").delete(projectId);
  await transaction.done;
}

export async function purgeStoredProjectsOutsideCurrentSession() {
  const database = await getDatabase();
  const currentSessionId = getCurrentProjectSessionId();
  const records = await database.getAll("projects");
  const staleProjectIds = records
    .filter((record) => record.sessionId !== currentSessionId)
    .map((record) => record.id);

  for (const projectId of staleProjectIds) {
    await deleteStoredProject(projectId);
  }
}
