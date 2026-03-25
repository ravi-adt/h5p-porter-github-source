export interface H5PDependency {
  machineName: string;
  majorVersion: number | string;
  minorVersion: number | string;
}

export interface H5PLibrary {
  machineName: string;
  majorVersion: number;
  minorVersion: number;
  patchVersion?: number;
  title?: string;
  runnable?: boolean;
  preloadedJs?: { path: string }[];
  preloadedCss?: { path: string }[];
  preloadedDependencies?: H5PDependency[];
  dynamicDependencies?: H5PDependency[];
  editorDependencies?: H5PDependency[];
}

export interface H5PJson {
  title: string;
  mainLibrary: string;
  language?: string;
  authors?: { name: string; role: string }[];
  license?: string;
  embedTypes?: string[];
  preloadedDependencies?: H5PDependency[];
}

export interface ProjectDependencyStatus extends H5PDependency {
  key: string;
  present: boolean;
  source?: 'project' | 'shared' | 'missing';
}

export interface ProjectDependencyReport {
  required: ProjectDependencyStatus[];
  missing: string[];
  extractedCount: number;
  sharedCount?: number;
  sharedIssues?: string[];
  hasMainLibrary: boolean;
  mainLibrarySource?: 'project' | 'shared' | null;
}

export interface ProjectCompatibility {
  preview: 'full' | 'partial' | 'none';
  htmlExport: 'full' | 'partial' | 'none';
  scorm12: 'full' | 'partial' | 'none';
  scorm2004: 'full' | 'partial' | 'none';
}

export interface ProjectMetadata {
  id: string;
  title: string;
  mainLibrary: string;
  createdAt: string;
  h5pJson: H5PJson;
  contentJson: any;
  libraries: Record<string, H5PLibrary>;
  validationReport: {
    status: 'valid' | 'warning' | 'error';
    messages: string[];
  };
  dependencyReport?: ProjectDependencyReport;
  compatibility?: ProjectCompatibility;
}

export interface Project {
  id: string;
  metadata: ProjectMetadata;
  path: string;
}
