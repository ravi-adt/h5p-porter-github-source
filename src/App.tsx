import React, { useState, useEffect } from "react";
import { Upload, FileText, Play, Download, Trash2, AlertCircle, CheckCircle2, Info, ChevronRight, Package, Globe, Layers } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { Toaster, toast } from "sonner";
import { ProjectMetadata } from "./types";
import { cn } from "./lib/utils";
import {
  deleteStoredProjectById,
  downloadProjectExport,
  importH5PProject,
  listStoredProjectMetadata,
  type ExportFormat,
  createProjectPreviewUrl,
} from "./lib/h5p-runtime";
import { ensureOfflineRuntimeReady } from "./lib/offline-runtime";

function getErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function getValidationPresentation(status: ProjectMetadata["validationReport"]["status"]) {
  return {
    valid: {
      label: "Ready to Preview",
      icon: CheckCircle2,
      className: "text-green-600",
    },
    warning: {
      label: "Needs Attention",
      icon: AlertCircle,
      className: "text-amber-600",
    },
    error: {
      label: "Import Error",
      icon: AlertCircle,
      className: "text-red-600",
    },
  }[status];
}

function getCompatibility(project: ProjectMetadata) {
  if (project.compatibility) {
    return project.compatibility;
  }

  const fallbackStatus = project.validationReport.status === "valid" ? "full" : "partial";
  return {
    preview: fallbackStatus,
    htmlExport: fallbackStatus,
    scorm12: fallbackStatus,
    scorm2004: fallbackStatus,
  } as const;
}

export default function App() {
  const [projects, setProjects] = useState<ProjectMetadata[]>([]);
  const [selectedProject, setSelectedProject] = useState<ProjectMetadata | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isExporting, setIsExporting] = useState<ExportFormat | null>(null);
  const [isPreparingPreview, setIsPreparingPreview] = useState(false);
  const [previewUrl, setPreviewUrl] = useState("");
  const [view, setView] = useState<"dashboard" | "inspector" | "preview">("dashboard");

  useEffect(() => {
    void fetchProjects();
    void ensureOfflineRuntimeReady().catch((error) => {
      toast.error(getErrorMessage(error, "Preview support could not be initialized"));
    });
  }, []);

  const fetchProjects = async () => {
    try {
      const data = await listStoredProjectMetadata();
      setProjects(data);
    } catch (err) {
      toast.error(getErrorMessage(err, "Failed to fetch projects"));
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const input = e.target;
    setIsUploading(true);

    try {
      const data = await importH5PProject(file);
      setProjects((prev) => [data, ...prev]);
      setSelectedProject(data);
      setView("inspector");
      if (data.validationReport.status === "valid") {
        toast.success("H5P imported successfully");
      } else {
        toast.warning("H5P imported, but preview/export still need missing libraries.");
      }
    } catch (err) {
      toast.error(`Upload failed: ${getErrorMessage(err, "Unknown error")}`);
    } finally {
      setIsUploading(false);
      input.value = "";
    }
  };

  const deleteProject = async (id: string) => {
    if (!confirm("Are you sure you want to delete this project?")) return;
    try {
      await deleteStoredProjectById(id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
      if (selectedProject?.id === id) {
        setSelectedProject(null);
        setView("dashboard");
      }
      toast.success("Project deleted");
    } catch (err) {
      toast.error(getErrorMessage(err, "Failed to delete project"));
    }
  };

  const handleExport = async (projectId: string, format: ExportFormat) => {
    try {
      setIsExporting(format);
      await downloadProjectExport(projectId, format);
      toast.success("Export downloaded");
    } catch (err) {
      toast.error(getErrorMessage(err, "Failed to export project"));
    } finally {
      setIsExporting(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    let nextPreviewUrl = "";

    if (view !== "preview" || !selectedProject) {
      setPreviewUrl("");
      setIsPreparingPreview(false);
      return;
    }

    setPreviewUrl("");
    setIsPreparingPreview(true);

    void createProjectPreviewUrl(selectedProject)
      .then((url) => {
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }

        nextPreviewUrl = url;
        setPreviewUrl(url);
      })
      .catch((error) => {
        if (!cancelled) {
          toast.error(getErrorMessage(error, "Failed to prepare preview"));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsPreparingPreview(false);
        }
      });

    return () => {
      cancelled = true;
      if (nextPreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(nextPreviewUrl);
      }
    };
  }, [selectedProject, view]);

  const selectedCompatibility = selectedProject ? getCompatibility(selectedProject) : null;

  return (
    <div className="min-h-screen bg-[#F5F5F0] text-[#141414] font-sans selection:bg-[#141414] selection:text-[#F5F5F0]">
      <Toaster position="top-right" />
      
      {/* Header */}
      <header className="border-b border-[#141414]/10 bg-white/50 backdrop-blur-md sticky top-0 z-50">
        <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3 cursor-pointer" onClick={() => setView("dashboard")}>
            <div className="w-8 h-8 bg-[#141414] rounded-lg flex items-center justify-center text-white">
              <Package size={18} />
            </div>
            <h1 className="text-lg font-bold tracking-tight uppercase italic serif">H5P Porter</h1>
          </div>
          
          <div className="flex items-center gap-4">
            <label className={cn(
              "flex items-center gap-2 px-4 py-2 bg-[#141414] text-white rounded-full text-sm font-medium cursor-pointer transition-all hover:scale-105 active:scale-95",
              isUploading && "opacity-50 cursor-not-allowed"
            )}>
              <Upload size={16} />
              {isUploading ? "Importing..." : "Import .h5p"}
              <input type="file" accept=".h5p" className="hidden" onChange={handleUpload} disabled={isUploading} />
            </label>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-6 py-12">
        <AnimatePresence mode="wait">
          {view === "dashboard" && (
            <motion.div
              key="dashboard"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              className="space-y-8"
            >
              <div className="flex flex-col gap-2">
                <h2 className="text-4xl font-light italic serif">Workspace</h2>
                <p className="text-[#141414]/60">Manage H5P packages for this tab session and export them when needed.</p>
              </div>

              {projects.length === 0 ? (
                <div className="border-2 border-dashed border-[#141414]/10 rounded-3xl p-24 flex flex-col items-center justify-center text-center gap-4 bg-white/30">
                  <div className="w-16 h-16 bg-[#141414]/5 rounded-full flex items-center justify-center text-[#141414]/40">
                    <Package size={32} />
                  </div>
                  <div className="space-y-1">
                    <p className="font-medium">No projects yet</p>
                    <p className="text-sm text-[#141414]/60">Upload an .h5p file to get started. Uploads are cleared after the session ends.</p>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                  {projects.map((project) => (
                    <ProjectCard 
                      key={project.id} 
                      project={project} 
                      onSelect={() => { setSelectedProject(project); setView("inspector"); }}
                      onDelete={() => deleteProject(project.id)}
                    />
                  ))}
                </div>
              )}
            </motion.div>
          )}

          {view === "inspector" && selectedProject && (
            <motion.div
              key="inspector"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              className="space-y-8"
            >
              <div className="flex items-center justify-between">
                <button 
                  onClick={() => setView("dashboard")}
                  className="flex items-center gap-2 text-sm font-medium text-[#141414]/60 hover:text-[#141414] transition-colors"
                >
                  <ChevronRight size={16} className="rotate-180" />
                  Back to Workspace
                </button>
                <div className="flex items-center gap-3">
                  <button 
                    onClick={() => setView("preview")}
                    className={cn(
                      "flex items-center gap-2 px-6 py-2 rounded-full text-sm font-medium transition-all hover:scale-105",
                      selectedCompatibility?.preview === "full"
                        ? "bg-[#141414] text-white"
                        : "bg-[#A6452D] text-white"
                    )}
                  >
                    <Play size={16} />
                    {selectedCompatibility?.preview === "full" ? "Preview Content" : "Preview Details"}
                  </button>
                </div>
              </div>

              <InspectorView
                project={selectedProject}
                isExporting={isExporting}
                onExport={handleExport}
              />
            </motion.div>
          )}

          {view === "preview" && selectedProject && (
            <motion.div
              key="preview"
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="space-y-6"
            >
              <div className="flex items-center justify-between">
                <button 
                  onClick={() => setView("inspector")}
                  className="flex items-center gap-2 text-sm font-medium text-[#141414]/60 hover:text-[#141414] transition-colors"
                >
                  <ChevronRight size={16} className="rotate-180" />
                  Back to Inspector
                </button>
                <h3 className="font-bold uppercase tracking-widest text-xs opacity-50">
                  {selectedCompatibility?.preview === "full" ? "Preview Mode" : "Preview Diagnostics"}
                </h3>
              </div>
              
              <div className="space-y-3">
                <p className="text-sm text-[#141414]/60">
                  {selectedCompatibility?.preview === "full"
                    ? "The standalone H5P player is rendering this project from browser storage inside the frame below."
                    : "This package is missing one or more runtime libraries, so the preview explains what needs to be added."}
                </p>
                <div className="bg-white rounded-3xl border border-[#141414]/10 overflow-hidden shadow-2xl shadow-[#141414]/5 aspect-video relative">
                  {previewUrl ? (
                    <iframe
                      src={previewUrl}
                      className="w-full h-full border-none"
                      title="H5P Preview"
                    />
                  ) : (
                    <div className="absolute inset-0 flex items-center justify-center text-sm text-[#141414]/60">
                      {isPreparingPreview ? "Preparing preview..." : "Preview unavailable"}
                    </div>
                  )}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>
    </div>
  );
}

function ProjectCard({ project, onSelect, onDelete }: { project: ProjectMetadata, onSelect: () => void, onDelete: () => void }) {
  return (
    <motion.div 
      whileHover={{ y: -4 }}
      className="group bg-white rounded-3xl border border-[#141414]/10 p-6 flex flex-col gap-6 transition-all hover:shadow-xl hover:shadow-[#141414]/5"
    >
      <div className="flex items-start justify-between">
        <div className="w-12 h-12 bg-[#141414]/5 rounded-2xl flex items-center justify-center text-[#141414]/60 group-hover:bg-[#141414] group-hover:text-white transition-colors">
          <FileText size={24} />
        </div>
        <button 
          onClick={(e) => { e.stopPropagation(); onDelete(); }}
          className="p-2 text-[#141414]/20 hover:text-red-500 transition-colors"
        >
          <Trash2 size={18} />
        </button>
      </div>

      <div className="space-y-1">
        <h3 className="font-bold text-lg line-clamp-1">{project.title}</h3>
        <p className="text-sm text-[#141414]/60 line-clamp-1">{project.mainLibrary}</p>
      </div>

      <div className="flex items-center justify-between pt-4 border-t border-[#141414]/5">
        <span className="text-[10px] uppercase tracking-widest font-bold opacity-30">
          {new Date(project.createdAt).toLocaleDateString()}
        </span>
        <button 
          onClick={onSelect}
          className="flex items-center gap-2 text-sm font-bold uppercase tracking-tighter hover:gap-3 transition-all"
        >
          Inspect <ChevronRight size={14} />
        </button>
      </div>
    </motion.div>
  );
}

function InspectorView({
  project,
  isExporting,
  onExport,
}: {
  project: ProjectMetadata,
  isExporting: ExportFormat | null,
  onExport: (projectId: string, format: ExportFormat) => Promise<void>,
}) {
  const [activeTab, setActiveTab] = useState<"info" | "dependencies" | "export" | "raw">("info");
  const validation = getValidationPresentation(project.validationReport.status);
  const compatibility = getCompatibility(project);
  const extractedLibraries = Object.entries(project.libraries);
  const requiredDependencies = project.dependencyReport?.required ?? [];
  const sharedIssues = project.dependencyReport?.sharedIssues ?? [];

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-12">
      {/* Sidebar */}
      <div className="lg:col-span-4 space-y-8">
        <div className="space-y-6">
          <div className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-[0.2em] font-bold opacity-40">Project ID</span>
            <code className="text-xs font-mono bg-[#141414]/5 px-2 py-1 rounded">{project.id}</code>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-[0.2em] font-bold opacity-40">Main Library</span>
            <p className="text-sm font-medium">{project.mainLibrary}</p>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-[0.2em] font-bold opacity-40">Status</span>
            <div className={cn("flex items-center gap-2 text-sm font-bold", validation.className)}>
              <validation.icon size={16} />
              {validation.label}
            </div>
          </div>
        </div>

        <nav className="flex flex-col gap-2">
          {[
            { id: "info", label: "Metadata", icon: Info },
            { id: "dependencies", label: "Dependencies", icon: Layers },
            { id: "export", label: "Export Options", icon: Download },
            { id: "raw", label: "Raw JSON", icon: FileText },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={cn(
                "flex items-center gap-3 px-4 py-3 rounded-2xl text-sm font-medium transition-all text-left",
                activeTab === tab.id 
                  ? "bg-[#141414] text-white shadow-lg shadow-[#141414]/20" 
                  : "hover:bg-[#141414]/5 text-[#141414]/60"
              )}
            >
              <tab.icon size={18} />
              {tab.label}
            </button>
          ))}
        </nav>
      </div>

      {/* Content */}
      <div className="lg:col-span-8 bg-white rounded-[40px] border border-[#141414]/10 p-10 min-h-[600px]">
        <AnimatePresence mode="wait">
          {activeTab === "info" && (
            <motion.div
              key="info"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="space-y-8"
            >
              <div className="space-y-2">
                <h3 className="text-3xl font-light italic serif">{project.title}</h3>
                <p className="text-[#141414]/60">General package information and metadata.</p>
              </div>

              <div className="grid grid-cols-2 gap-8">
                <MetaItem label="Language" value={project.h5pJson.language || "Not specified"} />
                <MetaItem label="License" value={project.h5pJson.license || "Not specified"} />
                <MetaItem label="Embed Types" value={project.h5pJson.embedTypes?.join(", ") || "None"} />
                <MetaItem label="Authors" value={project.h5pJson.authors?.map(a => a.name).join(", ") || "Unknown"} />
                <MetaItem label="Extracted Libraries" value={String(project.dependencyReport?.extractedCount ?? Object.keys(project.libraries).length)} />
                <MetaItem label="Shared Libraries" value={String(project.dependencyReport?.sharedCount ?? 0)} />
                <MetaItem label="Shared Issues" value={String(sharedIssues.length)} />
              </div>

              <div className="space-y-4 pt-8 border-t border-[#141414]/5">
                <h4 className="text-xs font-bold uppercase tracking-widest opacity-40">Compatibility Engine</h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <CompatibilityBadge label="Preview" status={compatibility.preview} />
                  <CompatibilityBadge label="HTML Export" status={compatibility.htmlExport} />
                  <CompatibilityBadge label="SCORM 1.2" status={compatibility.scorm12} />
                  <CompatibilityBadge label="SCORM 2004" status={compatibility.scorm2004} />
                </div>
              </div>

              <div className="space-y-4 pt-8 border-t border-[#141414]/5">
                <h4 className="text-xs font-bold uppercase tracking-widest opacity-40">Validation Report</h4>
                <div className="bg-[#141414]/5 rounded-2xl p-6 space-y-3">
                  {project.validationReport.messages.map((msg, i) => (
                    <div key={i} className="flex items-start gap-3 text-sm">
                      <validation.icon size={16} className={cn("mt-0.5", validation.className)} />
                      {msg}
                    </div>
                  ))}
                </div>
              </div>
            </motion.div>
          )}

          {activeTab === "raw" && (
            <motion.div
              key="raw"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="space-y-8"
            >
              <div className="space-y-2">
                <h3 className="text-3xl font-light italic serif">Raw Data</h3>
                <p className="text-[#141414]/60">Inspect the underlying JSON structures.</p>
              </div>

              <div className="space-y-6">
                <div className="space-y-2">
                  <h4 className="text-xs font-bold uppercase tracking-widest opacity-40">h5p.json</h4>
                  <pre className="p-6 bg-[#141414] text-green-400 rounded-3xl text-xs font-mono overflow-auto max-h-[300px]">
                    {JSON.stringify(project.h5pJson, null, 2)}
                  </pre>
                </div>
                <div className="space-y-2">
                  <h4 className="text-xs font-bold uppercase tracking-widest opacity-40">content.json</h4>
                  <pre className="p-6 bg-[#141414] text-green-400 rounded-3xl text-xs font-mono overflow-auto max-h-[300px]">
                    {JSON.stringify(project.contentJson, null, 2)}
                  </pre>
                </div>
              </div>
            </motion.div>
          )}

          {activeTab === "dependencies" && (
            <motion.div
              key="dependencies"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="space-y-8"
            >
              <div className="space-y-2">
                <h3 className="text-3xl font-light italic serif">Library Graph</h3>
                <p className="text-[#141414]/60">Declared dependencies and the library folders that were actually extracted.</p>
              </div>

              <div className="space-y-6">
                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-widest opacity-40">Required Dependencies</h4>
                  {requiredDependencies.length === 0 ? (
                    <div className="p-4 bg-[#141414]/5 rounded-2xl text-sm text-[#141414]/60">
                      This package did not declare any preloaded dependencies.
                    </div>
                  ) : (
                    requiredDependencies.map((dependency) => (
                      <div
                        key={dependency.key}
                        className="flex items-center justify-between p-4 bg-[#141414]/5 rounded-2xl border border-transparent hover:border-[#141414]/10 transition-all"
                      >
                        <div className="flex flex-col">
                          <span className="font-bold text-sm">{dependency.machineName}</span>
                          <span className="text-[10px] font-mono opacity-40">
                            v{dependency.majorVersion}.{dependency.minorVersion}
                          </span>
                        </div>
                        <span
                          className={cn(
                            "text-[10px] font-bold uppercase tracking-widest px-3 py-1 rounded-full",
                            dependency.source === "project"
                              ? "bg-green-50 text-green-700"
                              : dependency.source === "shared"
                                ? "bg-sky-50 text-sky-700"
                                : "bg-amber-50 text-amber-700"
                          )}
                        >
                          {dependency.source === "project"
                            ? "Project"
                            : dependency.source === "shared"
                              ? "Shared"
                              : "Missing"}
                        </span>
                      </div>
                    ))
                  )}
                </div>

                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-widest opacity-40">Extracted Library Folders</h4>
                  {extractedLibraries.length === 0 ? (
                    <div className="p-4 bg-[#141414]/5 rounded-2xl text-sm text-[#141414]/60">
                      No `library.json` folders were extracted from this upload.
                    </div>
                  ) : (
                    extractedLibraries.map(([name, lib]) => (
                      <div key={name} className="flex items-center justify-between p-4 bg-[#141414]/5 rounded-2xl border border-transparent hover:border-[#141414]/10 transition-all">
                        <div className="flex flex-col">
                          <span className="font-bold text-sm">{lib.title || lib.machineName}</span>
                          <span className="text-[10px] font-mono opacity-40">{lib.machineName}</span>
                        </div>
                        <span className="text-xs font-mono bg-white px-2 py-1 rounded border border-[#141414]/5">
                          v{lib.majorVersion}.{lib.minorVersion}.{lib.patchVersion || 0}
                        </span>
                      </div>
                    ))
                  )}
                </div>

                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-widest opacity-40">Shared Library Folder Issues</h4>
                  {sharedIssues.length === 0 ? (
                    <div className="p-4 bg-[#141414]/5 rounded-2xl text-sm text-[#141414]/60">
                      Every folder inside `./libraries` that was scanned had a readable `library.json`.
                    </div>
                  ) : (
                    sharedIssues.map((issue) => (
                      <div
                        key={issue}
                        className="flex items-center justify-between p-4 bg-amber-50 rounded-2xl border border-amber-200/60 text-sm text-amber-800"
                      >
                        {issue}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </motion.div>
          )}

          {activeTab === "export" && (
            <motion.div
              key="export"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className="space-y-8"
            >
              <div className="space-y-2">
                <h3 className="text-3xl font-light italic serif">Export Workbench</h3>
                <p className="text-[#141414]/60">Generate portable packages for distribution.</p>
              </div>

              <div className="grid grid-cols-1 gap-4">
                <ExportCard 
                  title="Standalone HTML" 
                  description="A self-contained ZIP with an index.html and all local assets. Works offline."
                  icon={Globe}
                  disabled={isExporting !== null}
                  onClick={() => void onExport(project.id, "html")}
                />
                <ExportCard 
                  title="SCORM 1.2" 
                  description="Standard LMS package. Supports completion and basic scoring."
                  icon={Package}
                  disabled={isExporting !== null}
                  onClick={() => void onExport(project.id, "scorm12")}
                />
                <ExportCard 
                  title="SCORM 2004" 
                  description="Advanced LMS package. Supports detailed tracking and resume state."
                  icon={Package}
                  disabled={isExporting !== null}
                  onClick={() => void onExport(project.id, "scorm2004")}
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

function MetaItem({ label, value }: { label: string, value: string }) {
  return (
    <div className="space-y-1">
      <span className="text-[10px] uppercase tracking-widest font-bold opacity-40">{label}</span>
      <p className="text-sm font-medium">{value}</p>
    </div>
  );
}

function CompatibilityBadge({ label, status }: { label: string, status: "full" | "partial" | "none" }) {
  const config = {
    full: { color: "text-green-600 bg-green-50", icon: CheckCircle2, text: "Fully Supported" },
    partial: { color: "text-amber-600 bg-amber-50", icon: AlertCircle, text: "Needs Attention" },
    none: { color: "text-red-600 bg-red-50", icon: AlertCircle, text: "Unavailable" },
  }[status];

  return (
    <div className={cn("flex items-center justify-between p-4 rounded-2xl border border-transparent", config.color)}>
      <div className="flex flex-col">
        <span className="text-xs font-bold uppercase tracking-tight">{label}</span>
        <span className="text-[10px] opacity-70">{config.text}</span>
      </div>
      <config.icon size={18} />
    </div>
  );
}

function ExportCard({
  title,
  description,
  icon: Icon,
  onClick,
  disabled = false,
}: {
  title: string,
  description: string,
  icon: any,
  onClick: () => void,
  disabled?: boolean,
}) {
  return (
    <button 
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "group flex items-center gap-6 p-6 bg-[#141414]/5 rounded-3xl border border-transparent hover:border-[#141414]/10 hover:bg-white transition-all text-left",
        disabled && "opacity-50 cursor-not-allowed hover:border-transparent hover:bg-[#141414]/5"
      )}
    >
      <div className="w-14 h-14 bg-white rounded-2xl flex items-center justify-center text-[#141414]/60 group-hover:bg-[#141414] group-hover:text-white transition-colors">
        <Icon size={24} />
      </div>
      <div className="flex-1 space-y-1">
        <h4 className="font-bold">{title}</h4>
        <p className="text-xs text-[#141414]/60 leading-relaxed">{description}</p>
      </div>
      <ChevronRight size={20} className="text-[#141414]/20 group-hover:text-[#141414] transition-colors" />
    </button>
  );
}
