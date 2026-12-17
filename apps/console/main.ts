import { compose, type CompositionResult, type ModulePackage } from "../../src/foundations/host.ts";
import { CROSS_POLICY, createCrossBackend } from "../../src/foundations/cross-backend.ts";
import { callService } from "../../src/foundations/dispatch.ts";
import { resolveProfile, validateProfile } from "../../src/foundations/profile.ts";
import { captureSave, restoreSave, type SaveDocument } from "../../src/foundations/save.ts";
import { createBrowserWasmBackend } from "../../src/foundations/wasm-browser.ts";
import { CATALOG, moduleIdOf, toPackage, type CatalogEntry } from "../../src/modules/registry.ts";
import { PROFILES } from "../../src/modules/profiles.ts";
import { advanceSimulation, readSimulation, seedSimulation } from "../../src/modules/sim.ts";
import { clockIntervalMs, takeFixedSteps, type RuntimeClock } from "../../src/modules/schedule.ts";
import { frameError, type Frame } from "../../src/modules/frame.ts";
import { paintFrame } from "./frame-view.ts";
import { renderWorld } from "./world-view.ts";
import { editScene, entityAt, historyOf, sceneError, scenePreview, type SceneDocument, type SceneHistory } from "../../src/modules/scene.ts";
import { providerChoices, type ManifestLike, type ModuleSurface } from "../../src/modules/provider-select.ts";
import { afterLaunchFailure, stopAvailable } from "../../src/modules/launch-guard.ts";
import { audibleGain, emptyMix, releaseVoice, setPaused, startVoice, type MixBus } from "../../src/modules/audio-mix.ts";
import { actionFromGamepad, type GamepadBinding } from "../../src/modules/input-map.ts";

type View = "overview" | "play" | "world" | "profiles" | "modules" | "composition" | "catalog" | "store" | "project" | "diagnostics" | "settings";
type ModuleFilter = "all" | "baseline" | "javascript" | "wasm" | "manifest-only";
type StoreEntry = { moduleId: string; version: string; runtime: string; packageTreeDigest: string; artifactDigest: string; files: string[] };
type StagedEntry = { name: string; valid: boolean; moduleId?: string; version?: string; runtime?: string; packageTreeDigest?: string; errors?: string[] };
type ProfileDraft = { profileId: string; name: string; description: string; modules: Array<{ moduleId: string; version: string }> };
type ProjectInfo = {
  profile: { profileId: string; name: string; description?: string; modules: Array<{ moduleId: string; version: string }> } | null;
  profilePath: string;
  lockPath: string | null;
  lockExists: boolean;
  lockPreview: unknown;
  lockError: string | null;
};
type SessionModule = { moduleId: string; version: string; runtime: string; byteLength: number; manifest: ModulePackage["manifest"] };

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("CMSP console root element #app was not found.");
let activeView: View = "overview";
let selectedProfileId = new URLSearchParams(location.search).get("profile") ?? "proof";
let activeComposition: CompositionResult | undefined;
let compositionNotes: string[] = [];
let busy = false;
let moduleSearch = "";
let moduleFilter: ModuleFilter = "all";
let apiStatus: { storeDirectory: string; storeExists: boolean; profileConfigured: boolean; lockConfigured: boolean; stagingConfigured: boolean } | undefined;
let storeEntries: StoreEntry[] = [];
let storeVerification: { checked: number; valid: number; errors: Array<{ moduleId: string; version: string; error: string }> } | undefined;
let stagedEntries: StagedEntry[] = [];
let projectInfo: ProjectInfo | undefined;
let profileDraft: ProfileDraft | undefined;
let projectResolution: { profileId: string; modules: Array<StoreEntry & { verified: boolean }> } | undefined;
let apiNotice = "";
let projectError = "";
let storeError = "";
let apiBusy = false;
let lanternSave: SaveDocument | undefined;
let saveOnDisk = false;
let lanternNote = "Launch a profile to seed the ledger.";
let lanternAudio = "No tone has been requested.";
let lanternPhase = "Not seeded";
let lanternCollected = 0;
let lanternTick = 0;
let statusDetail = "Tick 0";
let moveBusy = false;
let audioContext: AudioContext | undefined;
let playSource: "bundled" | "stored" = "bundled";
let storedSessionId: string | undefined;
let sessionBytes = 0;
let runtimeTitle = "Runtime";
let runtimeActions: Array<{ id: string; label: string }> = [];
let runtimeKeys: Record<string, string> = {};
let keyOverrides: Record<string, string> = {};
let captureKey = false;
let runtimeTerminal = false;
let runtimeFrame: Frame | undefined;
let runtimeAssets: Array<{ path: string; kind: string; label: string; text?: string }> = [];
let runtimeLines: string[] = [];
let clockMode: RuntimeClock = { mode: "manual" };
let clockTimer: number | undefined;
let storedTrust: "none" | "pending" | "authorized" = "none";
let releaseFailed = false;
let releaseFlight: Promise<void> | undefined;
let pendingModules: SessionModule[] | undefined;
let sessionResources: Array<{ moduleId: string; path: string }> = [];
let lastEntities: Array<{ id: string; x: number; y: number }> | undefined;
let world: SceneHistory = historyOf();
let sceneNote = "";
let sceneLoaded = false;
let launchScene: SceneDocument | undefined;
let mix: MixBus = emptyMix();
let clockLast = 0;
const sceneImages = new Map<string, CanvasImageSource>();
const SESSION_KEY = "cgp-session";
async function apiRequest<T extends { ok?: boolean; error?: string }>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    cache: "no-store",
    ...init,
    headers: { ...(init?.headers ?? {}), ...(init?.method === "POST" ? { "content-type": "application/json" } : {}) },
  });
  const body = await response.json() as T;
  if (!response.ok || body.ok === false) throw new Error(body.error ?? ("Console API returned " + response.status));
  return body;
}
async function refreshStoreData() {
  
    try {
      const [status, catalog, staging] = await Promise.all([
        apiRequest<NonNullable<typeof apiStatus> & { ok?: boolean }>("/api/status"),
        apiRequest<{ ok?: boolean; entries: StoreEntry[] }>("/api/store/catalog"),
        apiRequest<{ ok?: boolean; packages: StagedEntry[] }>("/api/store/staging"),
      ]);
      apiStatus = status;
      storeEntries = catalog.entries;
      stagedEntries = staging.packages;
      storeError = "";
    } catch (error2) {
      storeError = error2 instanceof Error ? error2.message : String(error2);
    }
    render();
  
}
async function refreshProjectData() {
  
    try {
      projectInfo = await apiRequest<ProjectInfo & { ok?: boolean }>("/api/project");
      profileDraft = draftFrom(projectInfo.profile);
      projectError = "";
    } catch (error2) {
      projectInfo = void 0;
      profileDraft = void 0;
      projectError = error2 instanceof Error ? error2.message : String(error2);
      if (!projectError.includes("not configured")) apiNotice = projectError;
    }
    render();
  
}
function draftFrom(profile: ProjectInfo["profile"]): ProfileDraft {
  if (!profile) return { profileId: "org.cgp.studio-project", name: "Studio Project", description: "Local studio project", modules: [] };
  return {
    profileId: profile.profileId,
    name: profile.name,
    description: profile.description ?? "",
    modules: profile.modules.map((item) => ({ moduleId: item.moduleId, version: item.version })),
  };
}
async function verifyStore() {
  
    apiBusy = true;
    apiNotice = "Verifying every catalog-referenced package object\u2026";
    render();
    try {
      storeVerification = await apiRequest<{ ok?: boolean; checked: number; valid: number; errors: Array<{ moduleId: string; version: string; error: string }> }>("/api/store/verify");
      apiNotice = storeVerification && storeVerification.errors.length ? "Store verification found " + storeVerification.errors.length + " invalid object(s)." : "All catalog-referenced package objects passed verification.";
    } catch (error2) {
      apiNotice = error2 instanceof Error ? error2.message : String(error2);
    }
    apiBusy = false;
    await refreshStoreData();
  
}
async function registerStaged(name: string): Promise<void> {
  
    apiBusy = true;
    apiNotice = "Registering " + name + "\u2026";
    render();
    try {
      const result = await apiRequest<{ ok?: boolean; idempotent?: boolean; entry: { moduleId: string; version: string } }>("/api/store/register", {
        method: "POST",
        body: JSON.stringify({ name })
      });
      apiNotice = (result.idempotent ? "Already registered: " : "Registered: ") + result.entry.moduleId + "@" + result.entry.version;
    } catch (error2) {
      apiNotice = error2 instanceof Error ? error2.message : String(error2);
    }
    apiBusy = false;
    await refreshStoreData();
  
}
async function lockAction(mode: "create" | "update"): Promise<void> {
  
    apiBusy = true;
    apiNotice = mode === "create" ? "Creating lockfile from verified store packages\u2026" : "Updating lockfile from verified store packages\u2026";
    render();
    try {
      const result = await apiRequest<{ ok?: boolean; profileId: string; moduleCount: number }>("/api/project/lock", {
        method: "POST",
        body: JSON.stringify({ mode })
      });
      apiNotice = (mode === "create" ? "Created" : "Updated") + " lockfile for " + result.profileId + " (" + result.moduleCount + " packages).";
      projectResolution = void 0;
    } catch (error2) {
      apiNotice = error2 instanceof Error ? error2.message : String(error2);
    }
    apiBusy = false;
    await refreshProjectData();
  
}
async function resolveLock() {
  
    apiBusy = true;
    apiNotice = "Verifying project pins against catalog records and stored bytes\u2026";
    render();
    try {
      const result = await apiRequest<{ ok?: boolean; profileId: string; modules: Array<StoreEntry & { verified: boolean }> }>("/api/project/resolve");
      projectResolution = result;
      apiNotice = "Project lock verified. " + result.modules.length + " packages resolved by exact identity.";
    } catch (error2) {
      projectResolution = void 0;
      apiNotice = error2 instanceof Error ? error2.message : String(error2);
    }
    apiBusy = false;
    render();
  
}
function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[c] ?? c);
}
function obj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}
function selectedProfile() {
  return PROFILES.find((item) => item.id === selectedProfileId) ?? PROFILES[0];
}
function catalogManifests(): ManifestLike[] {
  return CATALOG.map((entry) => {
    const row = manifest(entry);
    const raw = Array.isArray(row.provides) ? row.provides : [];
    const provides = raw.flatMap((item) => {
      const record = obj(item);
      return typeof record.capability === "string" && typeof record.version === "string"
        ? [{ capability: record.capability, version: record.version }]
        : [];
    });
    return { moduleId: moduleIdOf(entry.manifest), name: moduleName(entry), version: moduleVersion(entry), provides };
  });
}
let sceneProviderId = "";
type InstalledProvider = { profileId: string; moduleId: string; name: string; version: string; moduleVersion?: string; surface?: ModuleSurface };
let installedSceneProviders: InstalledProvider[] = [];
let storedPlatformIds: string[] = [];
let seedLaunchScene = false;
function sceneProviderOptions() {
  const bundled = providerChoices(PROFILES, catalogManifests(), "cgp.scene", "^1.0.0");
  const extra = installedSceneProviders.filter((item) => !bundled.some((choice) => choice.moduleId === item.moduleId && choice.moduleVersion === (item.moduleVersion ?? item.version)));
  return [
    ...bundled.map((item) => ({ ...item, version: item.moduleVersion })),
    ...extra.map((item) => ({ ...item, version: item.moduleVersion ?? item.version })),
  ];
}
function resolvedSceneProvider(): string {
  const options = sceneProviderOptions();
  if (sceneProviderId && options.some((item) => item.profileId === sceneProviderId)) return sceneProviderId;
  const locked = profileDraft?.modules ?? [];
  if (locked.length) {
    const matched = providerChoices(PROFILES, catalogManifests(), "cgp.scene", "^1.0.0", locked);
    return matched.length === 1 ? matched[0].profileId : "";
  }
  return options.length === 1 ? options[0].profileId : "";
}
function profileProvidesCapability(profileId: string, capability: string): boolean {
  return providerChoices(PROFILES.filter((item) => item.id === profileId), catalogManifests(), capability, "^1.0.0").length === 1;
}
function surfaceComponents(providerId: string) {
  const installed = installedSceneProviders.find((item) => item.profileId === providerId);
  if (installed?.surface?.capability === "cgp.scene") return installed.surface.components;
  const choice = sceneProviderOptions().find((item) => item.profileId === providerId);
  if (!choice) return [];
  const entry = CATALOG.find((item) => moduleIdOf(item.manifest) === choice.moduleId);
  const surface = entry?.surface;
  if (!surface || surface.capability !== "cgp.scene") return [];
  return surface.components;
}
function manifest(entry2: CatalogEntry): Record<string, unknown> {
  return obj(entry2.manifest);
}
function moduleName(entry2: CatalogEntry): string {
  return typeof manifest(entry2).name === "string" ? String(manifest(entry2).name) : moduleIdOf(entry2) || "Invalid manifest";
}
function moduleDescription(entry2: CatalogEntry): string {
  return typeof manifest(entry2).description === "string" ? String(manifest(entry2).description) : "No description supplied.";
}
function moduleVersion(entry2: CatalogEntry): string {
  return typeof manifest(entry2).version === "string" ? String(manifest(entry2).version) : "Unknown";
}
function runtimeOf(entry2: CatalogEntry): string {
  if (entry2.implementation?.wasm instanceof Uint8Array) return "WebAssembly";
  return entry2.implementation ? "JavaScript" : "Manifest only";
}
function statusOf(result: CompositionResult | undefined): string {
  if (!result) return busy ? "Preparing" : "Not loaded";
  if (result.quiesced) return "Shutdown";
  if (result.runtimeActive && result.ok) return "Active";
  if (result.runtimeActive) return "Partially active";
  return "Refused";
}
function statusClass(status: string): string {
  if (status === "Active") return "cgp-badge--success";
  if (status === "Refused") return "cgp-badge--error";
  if (status === "Partially active") return "cgp-badge--warning";
  return "cgp-badge--info";
}
function icon(name: string): string {
  return '<span class="icon icon--' + esc(name) + '" aria-hidden="true"></span>';
}
const NAV: Array<{ id: View; label: string; icon: string; section: "workspace" | "system" }> = [
  { id: "overview", label: "Overview", icon: "home", section: "workspace" },
  { id: "play", label: "Play", icon: "play", section: "workspace" },
  { id: "world", label: "World", icon: "composition", section: "workspace" },
  { id: "profiles", label: "Profiles", icon: "profiles", section: "workspace" },
  { id: "modules", label: "Modules", icon: "modules", section: "workspace" },
  { id: "composition", label: "Composition", icon: "composition", section: "workspace" },
  { id: "catalog", label: "Bundled", icon: "catalog", section: "workspace" },
  { id: "store", label: "Package Store", icon: "settings", section: "workspace" },
  { id: "project", label: "Project", icon: "profiles", section: "workspace" },
  { id: "diagnostics", label: "Diagnostics", icon: "diagnostics", section: "system" },
  { id: "settings", label: "Settings", icon: "settings", section: "system" }
];
const VIEW_COPY: Record<View, { eyebrow: string; title: string; description: string }> = {
  overview: { eyebrow: "Workspace", title: "Platform overview", description: "A live view of the bundled examples, composition state, and host diagnostics." },
  play: { eyebrow: "Workspace", title: "Runtime", description: "The studio calls runtime slots supplied by the composition. It does not select a game by module id." },
  world: { eyebrow: "Workspace", title: "World", description: "Edit a cgp.scene/1 document. Play uses the open project's locked modules when they provide cgp.scene. More than one provider must be chosen explicitly. The editor does not name a shipped game." },
  profiles: { eyebrow: "Workspace", title: "Composition profiles", description: "Choose an exact set of module versions. Profiles do not upgrade or select versions automatically." },
  modules: { eyebrow: "Workspace", title: "Module catalog", description: "Browse the module examples bundled with this CMSP checkout." },
  composition: { eyebrow: "Workspace", title: "Composition", description: "Resolve a profile through Foundations and inspect its modules, slots, dependencies, and runtime state." },
  catalog: { eyebrow: "Workspace", title: "Bundled catalog", description: "Inspect the example modules compiled into this console build." },
  store: { eyebrow: "Workspace", title: "Local package store", description: "Inspect registered immutable releases, verify stored bytes, and register validated staging snapshots." },
  project: { eyebrow: "Workspace", title: "Project and lockfile", description: "Pin exact releases for a project, generate a reproducible lockfile, and verify that every locked package still matches the local store." },
  diagnostics: { eyebrow: "System", title: "Diagnostics", description: "Review the latest composition report and the phase-by-phase host result." },
  settings: { eyebrow: "System", title: "Console settings", description: "Visual tokens and runtime boundaries for this local browser console." }
};
function shellCopy(): { eyebrow: string; title: string; description: string } {
  if (activeView !== "play") return VIEW_COPY[activeView];
  return {
    eyebrow: "Workspace",
    title: runtimeTitle,
    description: "Presentation, input, and status come from runtime slots. A module id is not a game switch.",
  };
}

function renderShell() {
  const copy = shellCopy();
  const nav = (section: "workspace" | "system") => NAV.filter((item) => item.section === section).map((item) => '<button class="nav-button" type="button" data-view="' + item.id + '" aria-current="' + (activeView === item.id ? "page" : "false") + '">' + icon(item.icon) + "<span>" + item.label + "</span></button>").join("");
  const state = statusOf(activeComposition);
  app!.innerHTML = '<header class="topbar"><a class="brand-lockup" href="/" aria-label="CMSP overview"><img src="/assets/brand/logo-lockup.svg" alt="CMSP \u2014 Composable Modularized Software Platform"></a><div class="topbar-right"><span class="environment-chip"><span class="environment-dot"></span>Local console</span><span class="version-chip">Foundations API 1.0.0</span></div></header><div class="workspace"><aside class="sidebar" aria-label="Main navigation"><div><p class="nav-section-label">Workspace</p><nav class="nav-list" aria-label="Workspace">' + nav("workspace") + '</nav></div><div><p class="nav-section-label">System</p><nav class="nav-list" aria-label="System">' + nav("system") + '</nav></div><div class="sidebar-foot"><strong>Composable Modularized Software Platform</strong>Modular \xB7 Deterministic \xB7 Extensible</div></aside><main class="main-content"><section class="page-heading"><div><p class="eyebrow">' + copy.eyebrow + "</p><h1>" + copy.title + '</h1><p class="page-subtitle">' + copy.description + '</p></div><div class="heading-actions"><span class="cgp-badge ' + statusClass(state) + '" id="runtime-state" data-state="' + state.toLowerCase().replace(/\s+/g, "-") + '">' + state + '</span><button class="cgp-button cgp-button--primary" type="button" data-action="compose" ' + (busy ? "disabled" : "") + ">" + (busy ? "Composing\u2026" : "Recompose") + '</button></div></section><section id="view-content" aria-live="polite">' + renderView() + '</section><footer class="footer-line"><span>CMSP \xB7 Local browser console</span><span>Modular \xB7 Deterministic \xB7 Extensible</span></footer></main></div>';
}
function renderOverview() {
  const result = activeComposition;
  const status = statusOf(result);
  const activeModules = result?.modules.filter((item) => item.status === "active").length ?? 0;
  const profile = selectedProfile();
  const flow = result?.order.map((id) => result.modules.find((item) => item.moduleId === id)).filter(Boolean) ?? [];
  let graph = flow.length ? "" : '<div class="empty-graph">No composition order is available. Select a profile and run composition.</div>';
  flow.forEach((item, index) => {
    if (!item) return;
    if (index > 0) graph += '<span class="flow-arrow" aria-hidden="true">\u2192</span>';
    graph += '<div class="flow-node"><span class="flow-node-title">' + esc(item.name) + '</span><span class="flow-node-id">' + esc(item.moduleId) + '</span><span class="flow-node-state">' + esc(item.status) + "</span></div>";
  });
  const phases = result?.phases.length ? result.phases.map((phase2) => '<div class="phase-row"><span class="phase-name">' + esc(phase2.phase) + '</span><span class="phase-detail" title="' + esc(phase2.detail) + '">' + esc(phase2.detail) + '</span><span class="phase-dot phase-dot--' + phase2.status + '" title="' + phase2.status + '" aria-label="' + phase2.status + '"></span></div>').join("") : '<div class="notice-empty">No composition phases recorded yet.</div>';
  const diagnostics = result?.diagnostics.length ? result.diagnostics.slice(0, 5).map((item) => '<article class="diagnostic-item"><strong>' + esc(item.code) + " \xB7 " + esc(item.severity) + "</strong><p>" + esc(item.message) + "</p></article>").join("") : '<div class="notice-empty">No diagnostics reported by the current composition.</div>';
  return '<div class="summary-grid"><article class="cgp-panel summary-card"><p class="summary-label">Bundled modules</p><strong class="summary-value">' + CATALOG.length + '</strong><p class="summary-detail">Entries in the source catalog</p></article><article class="cgp-panel summary-card"><p class="summary-label">Composition profiles</p><strong class="summary-value">' + PROFILES.length + '</strong><p class="summary-detail">Exact-version example selections</p></article><article class="cgp-panel summary-card"><p class="summary-label">Accepted modules</p><strong class="summary-value">' + activeModules + '</strong><p class="summary-detail">Admitted by the latest resolution \xB7 ' + esc(status) + '</p></article></div><div class="dashboard-grid"><article class="cgp-panel"><div class="panel-heading"><div><h2>Composition order</h2><p>Foundations\u2019 resolved module order</p></div><span class="cgp-badge ' + statusClass(status) + '">' + esc(status) + '</span></div><div class="panel-body"><div class="composition-flow">' + graph + '</div></div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Selected profile</h2><p>Exact module pins</p></div></div><div class="panel-body"><div class="detail-list"><div class="detail-row"><span class="detail-label">Profile</span><strong class="detail-value">' + esc(profile.profile.name) + '</strong></div><div class="detail-row"><span class="detail-label">Profile ID</span><strong class="detail-value">' + esc(profile.profile.profileId) + '</strong></div><div class="detail-row"><span class="detail-label">Selected modules</span><strong class="detail-value">' + profile.profile.modules.length + '</strong></div><div class="detail-row"><span class="detail-label">Resolved dependencies</span><strong class="detail-value">' + (result?.dependencies.length ?? "\u2014") + '</strong></div><div class="detail-row"><span class="detail-label">Owned slots</span><strong class="detail-value">' + (result?.slots.length ?? "\u2014") + '</strong></div></div><div style="margin-top:15px"><button class="cgp-button cgp-button--secondary" type="button" data-view="composition">Inspect composition</button></div></div></article></div><div class="lower-grid"><article class="cgp-panel"><div class="panel-heading"><div><h2>Runtime phases</h2><p>Latest Foundations lifecycle report</p></div></div><div class="panel-body"><div class="phase-list">' + phases + '</div></div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Diagnostics</h2><p>Latest composition messages</p></div><button class="cgp-button cgp-button--secondary" type="button" data-view="diagnostics">All details</button></div><div class="panel-body"><div class="diagnostic-stack">' + diagnostics + '</div></div></article></div><div class="status-banner">' + icon("warning") + "<div><strong>Execution boundary</strong><p>JavaScript examples run in-process as trusted code. WebAssembly guests use browser workers and the isolate policy. This console is a local development tool, not a security boundary for untrusted JavaScript.</p></div></div>";
}
function moduleMatches(entry2: CatalogEntry): boolean {
  const runtime = runtimeOf(entry2);
  const query = moduleSearch.trim().toLowerCase();
  const matchesQuery = !query || [moduleIdOf(entry2), moduleName(entry2), moduleDescription(entry2), entry2.group].join(" ").toLowerCase().includes(query);
  const matchesFilter = moduleFilter === "all" || moduleFilter === "baseline" && entry2.defaultOn || moduleFilter === "javascript" && runtime === "JavaScript" || moduleFilter === "wasm" && runtime === "WebAssembly" || moduleFilter === "manifest-only" && runtime === "Manifest only";
  return matchesQuery && matchesFilter;
}
function renderModuleCards() {
  const items = CATALOG.filter(moduleMatches);
  if (!items.length) return '<div class="notice-empty">No modules match this filter.</div>';
  return items.map((entry2) => '<article class="cgp-panel module-card"><div class="card-topline"><div class="card-identity"><span class="card-icon">' + icon("module") + '</span><div><h2 class="card-title">' + esc(moduleName(entry2)) + '</h2><p class="card-subtitle">' + esc(moduleIdOf(entry2)) + "</p></div></div>" + (entry2.defaultOn ? '<span class="cgp-badge cgp-badge--info">Baseline</span>' : "") + '</div><p class="card-description">' + esc(moduleDescription(entry2)) + '</p><div class="card-meta"><span class="meta-pill">' + esc(entry2.group) + '</span><span class="meta-pill">v' + esc(moduleVersion(entry2)) + '</span><span class="meta-pill">' + esc(runtimeOf(entry2)) + "</span></div></article>").join("");
}
function renderModules() {
  const counts = {
    all: CATALOG.length,
    baseline: CATALOG.filter((item) => item.defaultOn).length,
    javascript: CATALOG.filter((item) => runtimeOf(item) === "JavaScript").length,
    wasm: CATALOG.filter((item) => runtimeOf(item) === "WebAssembly").length,
    "manifest-only": CATALOG.filter((item) => runtimeOf(item) === "Manifest only").length
  };
  const filters: Array<{ id: ModuleFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "baseline", label: "Baseline" },
    { id: "javascript", label: "JavaScript" },
    { id: "wasm", label: "WebAssembly" },
    { id: "manifest-only", label: "Manifest only" }
  ];
  return '<div class="catalog-toolbar"><input class="cgp-control search-control" type="search" id="module-search" placeholder="Search module name, ID, or group\u2026" value="' + esc(moduleSearch) + '" aria-label="Search modules"><div class="filter-row" role="group" aria-label="Module filters">' + filters.map((item) => '<button class="filter-chip" type="button" data-filter="' + item.id + '" aria-pressed="' + (moduleFilter === item.id) + '">' + item.label + " <span>" + counts[item.id] + "</span></button>").join("") + '</div></div><div id="module-list" class="module-grid">' + renderModuleCards() + "</div>";
}
function renderProfiles() {
  return '<div class="profile-grid">' + PROFILES.map((item) => '<article class="cgp-panel profile-card"><div class="card-topline"><div class="card-identity"><span class="card-icon">' + icon("package") + '</span><div><h2 class="card-title">' + esc(item.profile.name) + '</h2><p class="card-subtitle">' + esc(item.profile.profileId) + "</p></div></div>" + (item.id === selectedProfileId ? '<span class="cgp-badge cgp-badge--success">Selected</span>' : "") + "</div><p>" + esc(item.profile.description ?? "A bundled exact-version composition example.") + '</p><div class="profile-card-footer"><span class="profile-card-count">' + item.profile.modules.length + ' exact module pins</span><button class="cgp-button cgp-button--secondary" type="button" data-action="open-profile" data-profile="' + esc(item.id) + '">Open profile</button></div></article>').join("") + "</div>";
}
function renderComposition() {
  const result = activeComposition;
  const profile = selectedProfile();
  const options = PROFILES.map((item) => '<option value="' + esc(item.id) + '" ' + (item.id === selectedProfileId ? "selected" : "") + ">" + esc(item.profile.name) + " \xB7 " + esc(item.id) + "</option>").join("");
  const modules = result?.modules.length ? result.modules.map((item) => '<tr><td><span class="table-primary">' + esc(item.name) + '</span><span class="table-secondary">' + esc(item.moduleId) + "</span></td><td>" + esc(item.version) + '</td><td><span class="cgp-badge ' + (item.status === "active" ? "cgp-badge--success" : "cgp-badge--error") + '">' + esc(item.status) + "</span></td><td>" + esc(item.license ?? "\u2014") + "</td></tr>").join("") : '<tr><td colspan="4">No resolved module records.</td></tr>';
  const slots = result?.slots.length ? result.slots.map((slot) => '<tr><td><span class="table-primary">' + esc(slot.slotId) + '</span><span class="table-secondary">Owner: ' + esc(slot.ownerId) + "</span></td><td>" + esc(slot.kind) + '</td><td><span class="cgp-badge ' + (slot.status === "ok" ? "cgp-badge--success" : "cgp-badge--warning") + '">' + esc(slot.status) + "</span></td><td>" + esc(slot.contributors.join(", ") || "\u2014") + "</td></tr>").join("") : '<tr><td colspan="4">No owned slots recorded.</td></tr>';
  const deps = result?.dependencies.length ? result.dependencies.map((item) => "<tr><td>" + esc(item.providerId) + "</td><td>" + esc(item.dependentId) + "</td><td>" + esc(item.kind) + "</td><td>" + esc(item.ref) + "</td></tr>").join("") : '<tr><td colspan="4">No dependency edges recorded for this composition.</td></tr>';
  const notes = compositionNotes.length ? '<div class="diagnostic-stack" style="margin-bottom:16px">' + compositionNotes.map((item) => '<article class="diagnostic-item"><p>' + esc(item) + "</p></article>").join("") + "</div>" : "";
  return '<div class="composition-toolbar"><label>Profile<select id="profile-select" class="cgp-control" data-control="profile">' + options + '</select></label><button class="cgp-button cgp-button--primary" type="button" data-action="compose" ' + (busy ? "disabled" : "") + ">" + (busy ? "Composing\u2026" : "Compose selected profile") + '</button><button class="cgp-button cgp-button--secondary" type="button" data-action="shutdown" ' + (!result?.runtimeActive || result.quiesced || busy ? "disabled" : "") + ">Shutdown composition</button></div>" + notes + '<div class="runtime-summary"><span class="cgp-badge ' + statusClass(statusOf(result)) + '">' + esc(statusOf(result)) + '</span><span class="cgp-badge cgp-badge--info">' + profile.profile.modules.length + ' profile pins</span><span class="runtime-fingerprint" title="' + esc(result?.fingerprint ?? "Not composed") + '">Fingerprint: ' + esc(result?.fingerprint ?? "Not composed") + '</span></div><article class="cgp-panel" style="margin-bottom:16px"><div class="panel-heading"><div><h2>Module resolution</h2><p>Module records returned by Foundations</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Module</th><th>Version</th><th>State</th><th>License</th></tr></thead><tbody>' + modules + '</tbody></table></div></article><article class="cgp-panel" style="margin-bottom:16px"><div class="panel-heading"><div><h2>Owned slots</h2><p>Contracts and actual contribution state</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Slot</th><th>Kind</th><th>State</th><th>Contributors</th></tr></thead><tbody>' + slots + '</tbody></table></div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Resolved dependency edges</h2><p>Provider-to-dependent relationships reported by Foundations</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Provider</th><th>Dependent</th><th>Kind</th><th>Reference</th></tr></thead><tbody>' + deps + "</tbody></table></div></article>";
}
function renderCatalog() {
  const groups = Array.from(new Set(CATALOG.map((item) => item.group)));
  return '<div class="summary-grid">' + groups.map((group) => '<article class="cgp-panel summary-card"><p class="summary-label">' + esc(group) + '</p><strong class="summary-value">' + CATALOG.filter((item) => item.group === group).length + '</strong><p class="summary-detail">Bundled catalog entries</p></article>').join("") + '</div><article class="cgp-panel"><div class="panel-heading"><div><h2>Bundled package inventory</h2><p>Source catalog entries, not local content-store records.</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Module</th><th>Group</th><th>Runtime input</th><th>Default proof</th></tr></thead><tbody>' + CATALOG.map((entry2) => '<tr><td><span class="table-primary">' + esc(moduleName(entry2)) + '</span><span class="table-secondary">' + esc(moduleIdOf(entry2)) + "</span></td><td>" + esc(entry2.group) + "</td><td>" + esc(runtimeOf(entry2)) + "</td><td>" + (entry2.defaultOn ? '<span class="cgp-badge cgp-badge--info">Baseline</span>' : "Optional") + "</td></tr>").join("") + "</tbody></table></div></article>";
}
function renderDiagnostics() {
  const result = activeComposition;
  const diagnostics = result?.diagnostics.length ? result.diagnostics.map((item) => '<article class="diagnostic-item"><strong>' + esc(item.severity.toUpperCase()) + " \xB7 " + esc(item.code) + " \xB7 " + esc(item.phase) + "</strong><p>" + esc(item.message) + "</p>" + (item.moduleId ? '<span class="table-secondary">Module: ' + esc(item.moduleId) + "</span>" : "") + "</article>").join("") : '<div class="notice-empty">No diagnostics have been reported for the latest composition.</div>';
  const phases = result?.phases.length ? result.phases.map((phase2) => '<div class="phase-row"><span class="phase-name">' + esc(phase2.phase) + '</span><span class="phase-detail" title="' + esc(phase2.detail) + '">' + esc(phase2.detail) + '</span><span class="phase-dot phase-dot--' + phase2.status + '" aria-label="' + phase2.status + '"></span></div>').join("") : '<div class="notice-empty">No phase report is available.</div>';
  return '<div class="dashboard-grid"><article class="cgp-panel"><div class="panel-heading"><div><h2>Diagnostics</h2><p>' + (result?.diagnostics.length ?? 0) + ' messages in the latest report</p></div></div><div class="panel-body"><div class="diagnostic-stack">' + diagnostics + '</div></div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Lifecycle phases</h2><p>Latest composition attempt</p></div></div><div class="panel-body"><div class="phase-list">' + phases + "</div></div></article></div>";
}
function renderSettings() {
  const tokens = [
    ["Background", "#0B1220"],
    ["Surface", "#111C2E"],
    ["Raised surface", "#17263D"],
    ["Border", "#2A405F"],
    ["Primary text", "#EDF5FF"],
    ["Muted text", "#A9BCD6"],
    ["CMSP blue", "#20B7F4"],
    ["CMSP cyan", "#55D9FF"],
    ["CMSP violet", "#8B72F5"],
    ["Success", "#2BC77A"],
    ["Warning", "#F2B84B"],
    ["Error", "#F16C75"]
  ];
  return '<article class="cgp-panel" style="margin-bottom:16px"><div class="panel-heading"><div><h2>CMSP color tokens</h2><p>Palette used by the logo, component stylesheet, and console.</p></div></div><div class="panel-body"><div class="token-grid">' + tokens.map((item) => '<div class="token-item"><span class="token-swatch" style="background:' + item[1] + '"></span><div><div class="token-name">' + item[0] + '</div><div class="token-value">' + item[1] + "</div></div></div>").join("") + '</div></div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Runtime boundaries</h2><p>What this console actually runs</p></div></div><div class="panel-body"><div class="detail-list"><div class="detail-row"><span class="detail-label">Host</span><strong class="detail-value">Foundations 1.0.0</strong></div><div class="detail-row"><span class="detail-label">JavaScript modules</span><strong class="detail-value">Trusted in-process</strong></div><div class="detail-row"><span class="detail-label">WebAssembly modules</span><strong class="detail-value">Browser Worker isolate</strong></div><div class="detail-row"><span class="detail-label">Console storage</span><strong class="detail-value">Profile, lockfile, and game save beside the profile</strong></div><div class="detail-row"><span class="detail-label">Package acquisition</span><strong class="detail-value">Register a staging directory into the local store</strong></div><div class="detail-row"><span class="detail-label">Stored JavaScript</span><strong class="detail-value">Verified module.mjs bytes in this page. Not a sandbox.</strong></div><div class="detail-row"><span class="detail-label">Node JavaScript on Windows and macOS</span><strong class="detail-value">Still refused before a lease. This page does not change that.</strong></div></div></div></article>';
}
function renderStore() {
  const entries = storeEntries.length ? storeEntries.map((entry2) => '<tr><td><span class="table-primary">' + esc(entry2.moduleId) + '</span><span class="table-secondary">' + esc(entry2.version) + "</span></td><td>" + esc(entry2.runtime) + '</td><td><span class="digest-text">' + esc(entry2.packageTreeDigest) + '</span><span class="table-secondary">Artifact ' + esc(entry2.artifactDigest) + "</span></td><td>" + entry2.files.length + "</td></tr>").join("") : '<tr><td colspan="4">No packages are registered in this local store yet.</td></tr>';
  const staging = stagedEntries.length ? stagedEntries.map((item) => '<article class="diagnostic-item staged-entry"><div><strong>' + esc(item.name) + "</strong>" + (item.valid ? "<p>" + esc(item.moduleId) + "@" + esc(item.version) + " \xB7 " + esc(item.runtime) + "</p>" : "<p>Invalid staging package \xB7 " + esc(item.errors?.join("; ") ?? "Validation failed") + "</p>") + "</div>" + (item.valid ? '<button class="cgp-button cgp-button--secondary" type="button" data-action="register-staged" data-name="' + esc(item.name) + '" ' + (apiBusy ? "disabled" : "") + ">Register</button>" : "") + "</article>").join("") : '<div class="notice-empty">No validated staging snapshots were found in the configured staging root.</div>';
  const verification = storeVerification ? '<span class="cgp-badge ' + (storeVerification.errors.length ? "cgp-badge--error" : "cgp-badge--success") + '">' + storeVerification.valid + " / " + storeVerification.checked + " verified</span>" : '<span class="cgp-badge cgp-badge--info">Not verified yet</span>';
  return '<div class="summary-grid"><article class="cgp-panel summary-card"><p class="summary-label">Registered releases</p><strong class="summary-value">' + storeEntries.length + '</strong><p class="summary-detail">Catalog entries; not a byte-integrity result</p></article><article class="cgp-panel summary-card"><p class="summary-label">Store verification</p><div class="summary-value summary-value--status">' + verification + '</div><p class="summary-detail">Full object verification is explicit</p></article><article class="cgp-panel summary-card"><p class="summary-label">Store location</p><strong class="summary-value summary-value--status">' + esc(apiStatus?.storeDirectory ?? "Unavailable") + '</strong><p class="summary-detail">' + (apiStatus?.storeExists ? "Directory present" : "Created when store API is used") + '</p></article></div><div class="heading-actions store-actions"><button class="cgp-button cgp-button--primary" type="button" data-action="verify-store" ' + (apiBusy ? "disabled" : "") + '>Verify all objects</button><button class="cgp-button cgp-button--secondary" type="button" data-action="refresh-store" ' + (apiBusy ? "disabled" : "") + ">Refresh store</button></div>" + (storeError ? '<div class="diagnostic-item api-notice">' + esc(storeError) + "</div>" : "") + (apiNotice ? '<div class="diagnostic-item api-notice">' + esc(apiNotice) + "</div>" : "") + '<article class="cgp-panel" style="margin-top:16px"><div class="panel-heading"><div><h2>Content-addressed releases</h2><p>Catalog metadata is shown separately from byte verification.</p></div><span class="cgp-badge cgp-badge--info">cgp.local-catalog/1</span></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Release</th><th>Runtime</th><th>Content identity</th><th>Files</th></tr></thead><tbody>' + entries + '</tbody></table></div></article><article class="cgp-panel" style="margin-top:16px"><div class="panel-heading"><div><h2>Staging snapshots</h2><p>Register a validated staged package into the local content store.</p></div></div>' + (apiStatus?.stagingConfigured ? '<div class="panel-body"><div class="diagnostic-stack">' + staging + "</div></div>" : '<div class="panel-body"><div class="notice-empty">No staging root configured. Restart with --staging &lt;staging-root&gt; to register packages from this screen.</div></div>') + "</article>";
}
function renderProject() {
  if (!projectInfo || !profileDraft) {
    return '<div class="cgp-panel"><div class="panel-heading"><div><h2>Project profile not connected</h2><p>Connect a profile file and lockfile path when starting the local console.</p></div></div><div class="panel-body"><p class="cgp-muted">' + esc(projectError || "No project profile configured.") + '</p><p class="table-secondary">Example: --profile examples/project.json --lock ./out/project.cgp.lock.json</p><button class="cgp-button cgp-button--secondary" type="button" data-action="refresh-project">Retry connection</button></div></div>';
  }
  const draft = profileDraft;
  const pins = draft.modules.length ? draft.modules.map((item) => '<div class="detail-row"><span class="detail-label">' + esc(item.moduleId) + '</span><strong class="detail-value">' + esc(item.version) + '</strong><button class="cgp-button cgp-button--secondary" type="button" data-action="remove-module" data-module="' + esc(item.moduleId) + '"' + (apiBusy ? " disabled" : "") + ">Remove</button></div>").join("") : '<p class="notice-empty">No modules pinned. Add installed packages below.</p>';
  const pinned = new Set(draft.modules.map((item) => item.moduleId + "@" + item.version));
  const available = storeEntries.length ? storeEntries.map((item) => {
    const key = item.moduleId + "@" + item.version;
    const added = pinned.has(key);
    return '<tr><td><span class="table-primary">' + esc(item.moduleId) + '</span><span class="table-secondary">' + esc(item.version) + "</span></td><td>" + esc(item.runtime) + "</td><td>" + (added ? '<span class="cgp-badge cgp-badge--success">Pinned</span>' : '<button class="cgp-button cgp-button--secondary" type="button" data-action="add-module" data-module="' + esc(item.moduleId) + '" data-version="' + esc(item.version) + '"' + (apiBusy ? " disabled" : "") + ">Add</button>") + "</td></tr>";
  }).join("") : '<tr><td colspan="3">No packages are registered. Register a staging directory from the Store view first.</td></tr>';
  const lockPreview = projectInfo.lockPreview && typeof projectInfo.lockPreview === "object" ? projectInfo.lockPreview as { modules?: unknown[] } : undefined;
  const resolved = projectResolution?.modules.length ? projectResolution.modules.map((item) => '<tr><td><span class="table-primary">' + esc(item.moduleId) + '</span><span class="table-secondary">' + esc(item.version) + "</span></td><td>" + esc(item.runtime) + '</td><td><span class="cgp-badge cgp-badge--success">Bytes verified</span></td><td><span class="digest-text">' + esc(item.packageTreeDigest) + '</span><span class="table-secondary">Artifact ' + esc(item.artifactDigest) + "</span></td></tr>").join("") : '<tr><td colspan="4">Lock has not been resolved in this session.</td></tr>';
  const lockState = projectInfo.lockError ? '<span class="cgp-badge cgp-badge--error">Unreadable lockfile</span>' : projectInfo.lockExists ? '<span class="cgp-badge cgp-badge--info">Lockfile present</span>' : '<span class="cgp-badge cgp-badge--warning">No lockfile yet</span>';
  const creating = projectInfo.profile === null;
  return '<div class="dashboard-grid"><article class="cgp-panel"><div class="panel-heading"><div><h2>' + esc(draft.name || "New project") + "</h2><p>" + esc(draft.profileId) + "</p></div>" + lockState + '</div><div class="panel-body"><div class="detail-list">' + (creating ? '<label class="search-control">Profile id<input id="profile-id" class="cgp-control" data-control="profile-id" value="' + esc(draft.profileId) + '"></label>' : "") + '<label class="search-control">Name<input id="profile-name" class="cgp-control" data-control="profile-name" value="' + esc(draft.name) + '"></label><label class="search-control">Description<input id="profile-description" class="cgp-control" data-control="profile-description" value="' + esc(draft.description) + '"></label><div class="detail-row"><span class="detail-label">Profile file</span><strong class="detail-value">' + esc(projectInfo.profilePath) + '</strong></div><div class="detail-row"><span class="detail-label">Lockfile</span><strong class="detail-value">' + esc(projectInfo.lockPath ?? "Not configured") + '</strong></div><div class="detail-row"><span class="detail-label">Pinned modules</span><strong class="detail-value">' + draft.modules.length + '</strong></div><div class="detail-row"><span class="detail-label">Lock entries</span><strong class="detail-value">' + (lockPreview?.modules?.length ?? "\u2014") + '</strong></div></div><div class="profile-pin-list">' + pins + '</div><div class="lantern-actions"><button class="cgp-button cgp-button--primary" type="button" data-action="save-profile"' + (apiBusy ? " disabled" : "") + '>Save profile</button><button class="cgp-button cgp-button--secondary" type="button" data-action="refresh-project"' + (apiBusy ? " disabled" : "") + '>Reload project</button><button class="cgp-button cgp-button--secondary" type="button" data-action="export-profile">Export profile</button><label class="cgp-button cgp-button--secondary">Import profile<input id="import-profile" data-control="import-profile" type="file" accept="application/json,.json" hidden></label></div></div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Lockfile actions</h2><p>Exact package identities, verified against stored bytes.</p></div></div><div class="panel-body lock-actions"><button class="cgp-button cgp-button--primary" type="button" data-action="' + (projectInfo.lockExists ? "update-lock" : "create-lock") + '" ' + (apiBusy ? "disabled" : "") + ">" + (projectInfo.lockExists ? "Update lockfile" : "Generate lockfile") + '</button><button class="cgp-button cgp-button--secondary" type="button" data-action="resolve-lock" ' + (!projectInfo.lockExists || apiBusy ? "disabled" : "") + '>Verify & resolve lock</button><button class="cgp-button cgp-button--primary" type="button" data-action="launch-stored"' + (apiBusy ? " disabled" : "") + ">Launch stored project</button>" + (projectInfo.lockError ? '<p class="api-error">' + esc(projectInfo.lockError) + "</p>" : "") + '<p class="table-secondary">Updating a lockfile replaces its recorded digests only after all exact releases are found and verified in the store.</p><p class="table-secondary">Launch copies verified package bytes into this page only after trusted-development authorization. That execution is in this page. It is not a sandbox. Node JavaScript activation stays refused on Windows and macOS before a lease.</p></div></article></div>' + (apiNotice ? '<div class="diagnostic-item api-notice">' + esc(apiNotice) + "</div>" : "") + '<article class="cgp-panel" style="margin-top:16px"><div class="panel-heading"><div><h2>Installed modules</h2><p>Add a registered package version to the profile. Saving does not lock it.</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Package</th><th>Runtime</th><th></th></tr></thead><tbody>' + available + '</tbody></table></div></article><article class="cgp-panel" style="margin-top:16px"><div class="panel-heading"><div><h2>Verified lock resolution</h2><p>' + (projectResolution ? esc(projectResolution.modules.length + " exact package(s) resolved") : "No verification result for this session") + '</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Package</th><th>Runtime</th><th>Integrity</th><th>Digests</th></tr></thead><tbody>' + resolved + "</tbody></table></div></article>";
}
function renderPlay() {
  const running = !!activeComposition?.runtimeActive && !activeComposition.quiesced && slotReady("runtime.act");
  const locked = busy || moveBusy || !running || runtimeTerminal || storedTrust === "pending";
  const canStop = stopAvailable({
    runtimeActive: !!activeComposition?.runtimeActive,
    quiesced: !!activeComposition?.quiesced,
    sessionHeld: !!storedSessionId,
  });
  const shellProfiles = new Set(providerChoices(PROFILES, catalogManifests(), "runtime.shell", "^1.0.0").map((item) => item.profileId));
  const options = PROFILES.filter((item) => shellProfiles.has(item.id)).map((item) => '<option value="' + esc(item.id) + '"' + (selectedProfileId === item.id ? " selected" : "") + ">" + esc(item.profile.name) + "</option>").join("");
  const modules = activeComposition?.order.length ? activeComposition.order.map((id) => "<li>" + esc(id) + "</li>").join("") : "<li>No composition is active.</li>";
  const diagnostics = [...compositionNotes, ...activeComposition?.diagnostics.map((item) => item.message) ?? []];
  const diagnosticText = diagnostics.length ? diagnostics.map((item) => '<div class="diagnostic-item">' + esc(item) + "</div>").join("") : '<div class="notice-empty">No composition diagnostics.</div>';
  const compass = ["north", "west", "south", "east"];
  const hasCompass = compass.every((id) => runtimeActions.some((action) => action.id === id));
  const button = (action: { id: string; label: string }) => '<button class="cgp-button cgp-button--secondary" type="button" data-action="runtime-act" data-act="' + esc(action.id) + '"' + (locked ? " disabled" : "") + ">" + esc(action.label) + "</button>";
  const pad = hasCompass ? '<div class="lantern-pad" role="group" aria-label="Move"><span></span>' + button(runtimeActions.find((item) => item.id === "north")!) + "<span></span>" + button(runtimeActions.find((item) => item.id === "west")!) + button(runtimeActions.find((item) => item.id === "south")!) + button(runtimeActions.find((item) => item.id === "east")!) + "</div>" : "";
  const extras = runtimeActions.filter((item) => !hasCompass || !compass.includes(item.id)).map(button).join("");
  const remap = runtimeActions.length ? '<label class="search-control">Remap action<select data-control="remap-action">' + runtimeActions.map((item) => '<option value="' + esc(item.id) + '">' + esc(item.label) + "</option>").join("") + '</select></label><button class="cgp-button cgp-button--secondary" type="button" data-action="capture-key"' + (locked ? " disabled" : "") + ">" + (captureKey ? "Press a key" : "Capture key") + "</button>" : "";
  const clockText = clockMode.mode === "manual" ? "Manual clock. The studio does not start a timer. Each action is one caller-driven step." : "Fixed clock at " + clockMode.hz + " Hz. Resume starts it. A stall pauses instead of dropping steps.";
  const clockButtons = clockMode.mode === "fixed" ? '<button class="cgp-button cgp-button--secondary" type="button" data-action="clock-resume"' + (locked ? " disabled" : "") + '>Resume</button><button class="cgp-button cgp-button--secondary" type="button" data-action="clock-pause">Pause</button><button class="cgp-button cgp-button--secondary" type="button" data-action="clock-step"' + (locked ? " disabled" : "") + ">Step</button>" : "";
  const gamepadButton = '<button class="cgp-button cgp-button--secondary" type="button" data-action="poll-gamepad"' + (locked ? " disabled" : "") + ">Poll gamepad</button>";
  const assets = runtimeAssets.length ? runtimeAssets.map((item) => {
    const listed = sessionResources.find((resource) => resource.path === item.path);
    const load = storedTrust === "authorized" && listed ? '<button class="cgp-button cgp-button--secondary" type="button" data-action="load-asset" data-module="' + esc(listed.moduleId) + '" data-path="' + esc(item.path) + '">Load</button>' : "";
    return "<li>" + esc(item.label) + " · " + esc(item.kind) + " · " + esc(item.path) + (item.text ? " · " + esc(item.text) : "") + " " + load + "</li>";
  }).join("") : "<li>No runtime assets.</li>";
  const lines = runtimeLines.length ? runtimeLines.map((line) => "<p>" + esc(line) + "</p>").join("") : "";
  const trust = storedTrust === "pending" ? '<div class="status-banner"><div><strong>Trusted development execution</strong><p id="trust-copy">This is not a sandbox. Stored JavaScript runs in this page only after you authorize it. Package bytes are not fetched before that.</p><button class="cgp-button cgp-button--primary" type="button" data-action="authorize-stored" data-session="' + esc(storedSessionId ?? "") + '"' + (busy ? " disabled" : "") + ">Authorize trusted development</button></div></div>" : "";
  return '<div class="lantern-layout"><div><canvas id="lantern-board" class="lantern-board" width="420" height="420" aria-label="Runtime frame"></canvas>' + pad + '<div class="lantern-actions">' + extras + '<button class="cgp-button cgp-button--secondary" type="button" data-action="lantern-save"' + (!running || busy || moveBusy ? " disabled" : "") + '>Save</button><button class="cgp-button cgp-button--secondary" type="button" data-action="lantern-restore"' + (!lanternSave || !running || busy || moveBusy ? " disabled" : "") + '>Restore</button><button class="cgp-button cgp-button--secondary" type="button" data-action="launch-lantern"' + (busy || moveBusy ? " disabled" : "") + '>Restart</button><button class="cgp-button cgp-button--secondary" type="button" data-action="shutdown"' + (!canStop ? " disabled" : "") + '>Stop</button></div></div><div class="lantern-readout">' + trust + '<article class="cgp-panel"><div class="panel-heading"><div><h2 id="lantern-phase">' + esc(lanternPhase) + '</h2><p id="lantern-tick">' + esc(lanternTickLabel()) + '</p></div></div><div class="panel-body"><label class="search-control">Bundled profile<select data-control="lantern-profile">' + options + '</select></label><div class="lantern-actions"><button class="cgp-button cgp-button--primary" type="button" data-action="launch-lantern"' + (busy || moveBusy ? " disabled" : "") + '>Launch</button></div>' + remap + '<p id="lantern-note">' + esc(lanternNote) + '</p><p id="lantern-audio">' + esc(lanternAudio) + '</p>' + lines + '<p class="table-secondary" id="play-source">' + (playSource === "stored" ? "Source: stored project" + (storedSessionId ? " · session " + esc(storedSessionId) + " · " + sessionBytes + " bytes" : "") + (storedTrust === "authorized" ? " · trusted development execution" : "") : "Source: bundled catalog") + (saveOnDisk ? " · save on disk" : "") + "</p></div></article><article class=\"cgp-panel\"><div class=\"panel-heading\"><div><h2>Simulation</h2><p id=\"runtime-clock\">" + esc(clockText) + '</p></div></div><div class="panel-body lantern-actions">' + clockButtons + gamepadButton + '</div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Assets</h2><p>Names from runtime.assets. Stored bytes load only after authorization.</p></div></div><div class="panel-body"><ul id="runtime-assets">' + assets + '</ul></div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Installed modules</h2><p>Exact modules in this composition</p></div></div><div class="panel-body"><ul>' + modules + '</ul></div></article><article class="cgp-panel"><div class="panel-heading"><div><h2>Diagnostics</h2><p>Host messages for the current composition</p></div></div><div class="panel-body">' + diagnosticText + "</div></article></div></div>";
}
function renderView() {
  switch (activeView) {
    case "overview":
      return renderOverview();
    case "play":
      return renderPlay();
    case "world":
      return renderWorld(world, sceneNote, sceneProviderOptions(), resolvedSceneProvider(), surfaceComponents(resolvedSceneProvider()));
    case "profiles":
      return renderProfiles();
    case "modules":
      return renderModules();
    case "composition":
      return renderComposition();
    case "catalog":
      return renderCatalog();
    case "store":
      return renderStore();
    case "project":
      return renderProject();
    case "diagnostics":
      return renderDiagnostics();
    case "settings":
      return renderSettings();
  }
}
function slotReady(id: string): boolean {
  const slot = activeComposition?.slots.find((item) => item.slotId === id);
  return !!slot && slot.status === "ok" && slot.contributors.length > 0;
}
function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
function lanternTickLabel(): string {
  return statusDetail;
}
function pauseClock(): void {
  if (clockTimer !== undefined) window.clearInterval(clockTimer);
  clockTimer = undefined;
}
function render() {
  renderShell();
  if (activeView === "play") {
    const canvas = app?.querySelector<HTMLCanvasElement>("#lantern-board");
    if (canvas) paintFrame(canvas, runtimeFrame, sceneImages);
  }
  if (activeView === "world") {
    const canvas = app?.querySelector<HTMLCanvasElement>("#scene-board");
    if (canvas) {
      const missing = paintFrame(canvas, scenePreview(world.current), sceneImages);
      const note = app?.querySelector("#scene-note");
      if (missing.length && note) note.textContent = "Missing image " + missing.join(", ") + ".";
    }
  }
}
async function loadDescriptors(): Promise<void> {
  if (!activeComposition) return;
  if (slotReady("runtime.bindings")) {
    const report = await callService(activeComposition, "runtime.bindings", {});
    const row = report.ok ? recordOf(report.output) : undefined;
    const actions = Array.isArray(row?.actions) ? row.actions : [];
    runtimeActions = actions.flatMap((item) => {
      const action = recordOf(item);
      if (!action || typeof action.id !== "string" || typeof action.label !== "string") return [];
      return [{ id: action.id, label: action.label }];
    });
    runtimeKeys = {};
    const keys = recordOf(row?.keys);
    if (keys) for (const [key, value] of Object.entries(keys)) if (typeof value === "string") runtimeKeys[key] = value;
  } else runtimeActions = [];
  if (slotReady("runtime.clock")) {
    const report = await callService(activeComposition, "runtime.clock", {});
    const row = report.ok ? recordOf(report.output) : undefined;
    clockMode = row?.mode === "fixed" && typeof row.hz === "number" ? { mode: "fixed", hz: row.hz } : { mode: "manual" };
  } else clockMode = { mode: "manual" };
  if (slotReady("runtime.assets")) {
    const report = await callService(activeComposition, "runtime.assets", {});
    const listed = report.ok ? recordOf(report.output)?.assets : undefined;
    runtimeAssets = Array.isArray(listed) ? listed.flatMap((item) => {
      const asset = recordOf(item);
      if (!asset || typeof asset.path !== "string" || typeof asset.kind !== "string" || typeof asset.label !== "string") return [];
      return [{ path: asset.path, kind: asset.kind, label: asset.label, ...(typeof asset.text === "string" ? { text: asset.text } : {}) }];
    }) : [];
  } else runtimeAssets = [];
  if (slotReady("runtime.panel")) {
    const report = await callService(activeComposition, "runtime.panel", {});
    const lines = report.ok ? recordOf(report.output)?.lines : undefined;
    runtimeLines = Array.isArray(lines) ? lines.filter((item): item is string => typeof item === "string") : [];
  } else runtimeLines = [];
}
async function refreshRuntime(): Promise<void> {
  if (!activeComposition?.runtimeActive || activeComposition.quiesced) {
    runtimeFrame = undefined;
    lastEntities = undefined;
    if (lanternPhase !== "Refused" && lanternPhase !== "Authorize" && lanternPhase !== "Opening") {
      lanternPhase = activeComposition ? "Stopped" : "Not seeded";
    }
    return;
  }
  if (slotReady("sim.read")) {
    const read = await readSimulation(activeComposition);
    if (!read.ok) {
      lanternNote = read.reason;
      lanternPhase = "Unread";
      lastEntities = undefined;
      return;
    }
    lanternTick = read.state.tick;
    lastEntities = read.state.entities.map((item) => ({ ...item }));
  }
  if (slotReady("runtime.status")) {
    const report = await callService(activeComposition, "runtime.status", { entities: lastEntities, tick: lanternTick });
    const row = report.ok ? recordOf(report.output) : undefined;
    if (row && typeof row.phase === "string" && typeof row.detail === "string") {
      lanternPhase = row.phase;
      statusDetail = row.detail;
      runtimeTerminal = row.terminal === true;
      if (typeof row.title === "string") runtimeTitle = row.title;
    } else lanternNote = report.ok ? "Runtime status was not text." : report.reason ?? "Runtime status failed.";
  }
  if (slotReady("runtime.frame")) {
    const report = await callService(activeComposition, "runtime.frame", { entities: lastEntities, tick: lanternTick });
    if (report.ok && !frameError(report.output)) runtimeFrame = report.output as Frame;
    else {
      runtimeFrame = undefined;
      lanternNote = report.ok ? frameError(report.output) ?? "Frame was refused." : report.reason ?? "Frame failed.";
    }
  }
}
function profileHasScene(): boolean {
  return profileProvidesCapability(selectedProfile().id, "cgp.scene");
}
async function failLaunch(reason: string): Promise<void> {
  let shutdown: "ok" | "throw" | "skipped" = "skipped";
  if (activeComposition?.runtimeActive && !activeComposition.quiesced) {
    try {
      await activeComposition.shutdown();
      shutdown = "ok";
    } catch (error) {
      shutdown = "throw";
      compositionNotes.push(error instanceof Error ? error.message : String(error));
    }
  }
  let release: "ok" | "throw" | "skipped" = "skipped";
  if (shutdown !== "throw" && storedSessionId) {
    const id = storedSessionId;
    await releaseStored();
    release = storedSessionId === id ? "throw" : "ok";
  }
  const hold = afterLaunchFailure(reason, shutdown, release);
  runtimeActions = [];
  runtimeFrame = undefined;
  runtimeTerminal = true;
  releaseFailed = hold.releaseFailed;
  lanternPhase = "Refused";
  runtimeTitle = hold.phase === "release-failed" ? "Release failed" : "Refused";
  lanternNote = hold.note;
}
async function bootRuntime(): Promise<void> {
  pauseClock();
  runtimeTerminal = false;
  lastEntities = undefined;
  runtimeFrame = undefined;
  if (!activeComposition?.runtimeActive) {
    lanternPhase = "Refused";
    lanternNote = activeComposition?.diagnostics.map((item) => item.message).join(" ") || "Composition refused.";
    runtimeTitle = "Refused";
    runtimeActions = [];
    if (storedSessionId) await failLaunch(lanternNote);
    return;
  }
  if (!slotReady("runtime.seed")) {
    lanternPhase = "Composed";
    lanternNote = "This composition has no runtime.";
    runtimeTitle = "Runtime";
    runtimeActions = [];
    return;
  }
  const seedInput = seedLaunchScene && launchScene
    ? { scene: launchScene }
    : profileHasScene() && launchScene
      ? { scene: launchScene }
      : {};
  const seeded = await callService(activeComposition, "runtime.seed", seedInput);
  if (!seeded.ok) {
    await failLaunch(seeded.reason ?? "Runtime seed failed.");
    return;
  }
  const entities = recordOf(seeded.output)?.entities;
  if (Array.isArray(entities)) {
    for (const entity of entities) {
      const row = recordOf(entity);
      if (!row || typeof row.id !== "string" || typeof row.x !== "number" || typeof row.y !== "number") {
        await failLaunch("Runtime seed returned an entity the ledger cannot store.");
        return;
      }
      const planted = await seedSimulation(activeComposition, { id: row.id, x: row.x, y: row.y });
      if (!planted.ok) {
        await failLaunch(planted.reason);
        return;
      }
    }
  }
  await loadDescriptors();
  lanternAudio = "No tone has been requested.";
  lanternNote = "Runtime seeded.";
  await refreshRuntime();
}
async function soundCue(cue: string | undefined): Promise<void> {
  if (!cue || !activeComposition) return;
  const slot = slotReady("runtime.tone") ? "runtime.tone" : slotReady("play.tone") ? "play.tone" : slotReady("present.tone") ? "present.tone" : undefined;
  if (!slot) {
    lanternAudio = "No tone module is connected.";
    return;
  }
  const report = await callService(activeComposition, slot, { cue });
  if (!report.ok) {
    lanternAudio = "No tone module is connected.";
    return;
  }
  const row = recordOf(report.output);
  const channel = row && typeof row.channel === "string" ? row.channel : "sfx";
  const sourceGain = row && typeof row.gain === "number" ? row.gain : row && Array.isArray(row.pcm) ? 0.2 : 0.04;
  const Context = window.AudioContext;
  const started = startVoice(mix, channel);
  if (!started.accepted) {
    lanternAudio = mix.channels[channel] ? "Voice cap reached on " + channel + "." : "Mixer has no " + channel + " channel.";
    return;
  }
  mix = started.bus;
  const heard = audibleGain(mix, channel, Math.min(1, Math.max(0, sourceGain)));
  const release = () => { mix = releaseVoice(mix, channel); };
  if (row && Array.isArray(row.pcm) && typeof row.sampleRate === "number") {
    const samples = row.pcm.filter((item): item is number => typeof item === "number" && Number.isFinite(item));
    lanternAudio = "buffer " + row.sampleRate + " Hz · gain " + heard;
    if (!Context || samples.length === 0 || heard === 0) { release(); return; }
    if (!audioContext) audioContext = new Context();
    if (audioContext.state === "suspended") await audioContext.resume();
    const buffer = audioContext.createBuffer(1, samples.length, row.sampleRate);
    buffer.getChannelData(0).set(Float32Array.from(samples));
    const source = audioContext.createBufferSource();
    const gain = audioContext.createGain();
    source.buffer = buffer;
    gain.gain.value = heard;
    source.connect(gain);
    gain.connect(audioContext.destination);
    source.onended = release;
    source.start();
    return;
  }
  if (!row || typeof row.hz !== "number" || typeof row.ms !== "number") {
    release();
    lanternAudio = "Tone module returned an unexpected value.";
    return;
  }
  lanternAudio = String(row.cue ?? cue) + " · " + row.hz + " Hz · " + row.ms + " ms · gain " + heard;
  if (!Context || heard === 0) { release(); return; }
  if (!audioContext) audioContext = new Context();
  if (audioContext.state === "suspended") await audioContext.resume();
  const oscillator = audioContext.createOscillator();
  const gain = audioContext.createGain();
  oscillator.type = "square";
  oscillator.frequency.value = row.hz;
  gain.gain.setValueAtTime(Math.max(heard, 0.0001), audioContext.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + row.ms / 1000);
  oscillator.connect(gain);
  gain.connect(audioContext.destination);
  oscillator.onended = release;
  oscillator.start();
  oscillator.stop(audioContext.currentTime + row.ms / 1000);
}
async function actRuntime(action: string): Promise<void> {
  if (!action || moveBusy || busy || !activeComposition?.runtimeActive || !slotReady("runtime.act") || runtimeTerminal) return;
  moveBusy = true;
  const before = lastEntities?.map((item) => ({ ...item }));
  render();
  try {
    const report = await callService(activeComposition, "runtime.act", { action, tick: lanternTick });
    if (!report.ok) lanternNote = report.reason ?? "Action failed.";
    else {
      const output = recordOf(report.output) ?? {};
      const sim = recordOf(output.sim);
      if (sim && typeof sim.tick === "number" && typeof sim.delta === "number" && Array.isArray(sim.inputs)) {
        const step = await advanceSimulation(activeComposition, {
          tick: sim.tick,
          delta: sim.delta,
          inputs: sim.inputs as Array<{ id: string; vx: number; vy: number }>,
        });
        if (!step.ok) lanternNote = step.reason;
        else {
          lanternNote = "Tick " + step.tick + " committed.";
          let cue: string | undefined;
          if (slotReady("runtime.observe")) {
            const observed = await callService(activeComposition, "runtime.observe", { before, after: step.entities, action });
            const heard = observed.ok ? recordOf(observed.output)?.cue : undefined;
            if (typeof heard === "string") cue = heard;
          }
          if (cue) await soundCue(cue);
        }
      } else {
        if (typeof output.note === "string") lanternNote = output.note;
        if (typeof output.cue === "string") await soundCue(output.cue);
      }
    }
    await refreshRuntime();
  } catch (error2) {
    lanternNote = error2 instanceof Error ? error2.message : String(error2);
  } finally {
    moveBusy = false;
    render();
  }
}
async function saveLantern() {
  if (!activeComposition?.runtimeActive || moveBusy) return;
  const saved = await captureSave(activeComposition);
  if (!saved.ok) lanternNote = saved.notices.map((item) => item.message).join(" ") || "Save was refused.";
  else {
    lanternSave = saved.document;
    try {
      await apiRequest("/api/project/game-save", { method: "POST", body: JSON.stringify({ document: saved.document }) });
      saveOnDisk = true;
      lanternNote = "Save written beside the project profile.";
    } catch (error2) {
      saveOnDisk = false;
      lanternNote = "Save is held in this page. Disk write failed: " + (error2 instanceof Error ? error2.message : String(error2));
    }
  }
  render();
}
async function restoreLantern() {
  if (!activeComposition?.runtimeActive || !lanternSave || moveBusy) return;
  const applied = await restoreSave(activeComposition, lanternSave);
  lanternNote = applied.ok ? "Restored " + applied.applied.length + " module slice(s)." : applied.notices.map((item) => item.message).join(" ") || "Restore was refused.";
  await refreshRuntime();
  render();
}
async function releaseStored(): Promise<void> {
  if (releaseFlight) return releaseFlight;
  const id = storedSessionId;
  if (!id) return;
  releaseFlight = (async () => {
    try {
      const result = await apiRequest<{ ok?: boolean; released?: boolean; state?: string }>("/api/project/session/release", {
        method: "POST",
        body: JSON.stringify({ sessionId: id }),
      });
      if (result.state === "absent" || result.released === true) {
        if (storedSessionId === id) {
          storedSessionId = undefined;
          storedTrust = "none";
          storedPlatformIds = [];
          seedLaunchScene = false;
          pendingModules = undefined;
          releaseFailed = false;
          try { sessionStorage.removeItem(SESSION_KEY); } catch { /* private mode */ }
        }
      }
    } catch (error2) {
      releaseFailed = true;
      compositionNotes.push(error2 instanceof Error ? error2.message : String(error2));
    } finally {
      releaseFlight = undefined;
    }
  })();
  return releaseFlight;
}
async function loadStoredPackages(sessionId: string, modules: SessionModule[]): Promise<ModulePackage[]> {
  const packages: ModulePackage[] = [];
  for (const item of modules) {
    const response = await fetch("/api/project/session/artifact?session=" + encodeURIComponent(sessionId) + "&module=" + encodeURIComponent(item.moduleId), { cache: "no-store" });
    if (!response.ok) {
      let message = "Artifact fetch failed.";
      try {
        const failure = await response.json() as { error?: string };
        if (failure.error) message = failure.error;
      } catch { /* body was not JSON */ }
      throw new Error(message);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== item.byteLength) throw new Error(item.moduleId + " byte length does not match the snapshot.");
    let implementation: ModulePackage["implementation"];
    if (item.runtime === "wasm-core") implementation = { wasm: bytes };
    else if (item.runtime === "javascript-esm") {
      const specifier = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
      try {
        const loaded = await import(specifier) as { implementation?: ModulePackage["implementation"] };
        if (!loaded.implementation) throw new Error(item.moduleId + " did not export implementation.");
        implementation = loaded.implementation;
      } finally {
        URL.revokeObjectURL(specifier);
      }
    } else throw new Error("Unsupported stored runtime " + item.runtime);
    packages.push({ manifest: item.manifest, implementation });
  }
  return packages;
}
async function finishStored(packages: ModulePackage[], started: number, totalBytes: number, byteLimit: number): Promise<void> {
  playSource = "stored";
  activeComposition = await compose(packages, {
    backend: browserBackend(),
    policy: CROSS_POLICY,
    profileName: projectInfo?.profile?.name ?? "Stored project",
  });
  compositionNotes.push("Stored snapshot " + totalBytes + " bytes of " + byteLimit + ". Compose " + (performance.now() - started).toFixed(1) + " ms.");
  if (!activeComposition.runtimeActive) compositionNotes.push(...activeComposition.diagnostics.map((item) => item.message));
  await bootRuntime();
}
function browserBackend() {
  return createCrossBackend(createBrowserWasmBackend({
    maxHookMs: 1000,
    maxMemoryBytes: 65536,
    maxBinaryBytes: 65536,
  }));
}
async function launchStored() {
  if (busy) return;
  busy = true;
  compositionNotes = [];
  activeView = "play";
  lanternPhase = "Opening";
  lanternNote = "Opening a stored session.";
  runtimeTitle = "Stored composition";
  render();
  try {
    if (releaseFailed) {
      lanternPhase = "Refused";
      lanternNote = "The previous release failed. Retry Stop before opening another session. The session id was kept.";
      return;
    }
    if (activeComposition?.runtimeActive && !activeComposition.quiesced) await activeComposition.shutdown();
    activeComposition = undefined;
    pauseClock();
    await releaseStored();
    if (releaseFailed) {
      lanternPhase = "Refused";
      lanternNote = "Release failed. The session id was kept. Retry Stop.";
      return;
    }
    const opened = await apiRequest<{ ok?: boolean; sessionId: string; totalBytes: number; byteLimit: number; modules: SessionModule[]; resources?: Array<{ moduleId: string; path: string }> }>(
      "/api/project/session",
      { method: "POST", body: JSON.stringify({}) },
    );
    storedSessionId = opened.sessionId;
    storedTrust = "pending";
    storedPlatformIds = [];
    seedLaunchScene = false;
    pendingModules = opened.modules;
    sessionResources = opened.resources ?? [];
    sessionBytes = opened.totalBytes;
    try { sessionStorage.setItem(SESSION_KEY, opened.sessionId); } catch { /* private mode */ }
    lanternPhase = "Authorize";
    lanternNote = "Trusted development execution. This is not a sandbox. Authorize before any stored module bytes are fetched or imported.";
  } catch (error2) {
    lanternPhase = "Refused";
    lanternNote = error2 instanceof Error ? error2.message : String(error2);
    compositionNotes.push(lanternNote);
    await releaseStored();
  } finally {
    busy = false;
    render();
  }
}
async function authorizeStored(): Promise<void> {
  if (busy || !storedSessionId || storedTrust !== "pending" || !pendingModules) return;
  busy = true;
  lanternPhase = "Opening";
  lanternNote = "Trusted development execution authorized. Loading stored bytes.";
  render();
  const started = performance.now();
  const total = sessionBytes;
  try {
    await apiRequest("/api/project/session/authorize", {
      method: "POST",
      body: JSON.stringify({ sessionId: storedSessionId, trust: "trusted-development" }),
    });
    storedTrust = "authorized";
    const loaded = await loadStoredPackages(storedSessionId, pendingModules);
    if (storedPlatformIds.length > 0) {
      throw new Error("This preview does not add a bundled runtime shell. Lock the shell package into the project.");
    }
    await finishStored(loaded, started, total, 32 * 1024 * 1024);
  } catch (error2) {
    lanternPhase = "Refused";
    lanternNote = error2 instanceof Error ? error2.message : String(error2);
    compositionNotes.push(lanternNote);
    await releaseStored();
  } finally {
    busy = false;
    render();
  }
}
async function loadListedAsset(moduleId: string, path: string): Promise<void> {
  if (!storedSessionId || storedTrust !== "authorized") {
    lanternNote = "Assets stay unread until trusted-development authorization.";
    render();
    return;
  }
  const response = await fetch("/api/project/session/resource?session=" + encodeURIComponent(storedSessionId) + "&module=" + encodeURIComponent(moduleId) + "&path=" + encodeURIComponent(path), { cache: "no-store" });
  if (!response.ok) {
    lanternNote = "Resource " + path + " was refused (" + response.status + ").";
    render();
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  lanternNote = path + " · " + bytes.byteLength + " bytes";
  render();
}
function draftFromInputs() {
  if (!profileDraft || !app) return profileDraft;
  const name = app.querySelector<HTMLInputElement>("#profile-name");
  const description = app.querySelector<HTMLInputElement>("#profile-description");
  const profileId = app.querySelector<HTMLInputElement>("#profile-id");
  profileDraft = {
    ...profileDraft,
    profileId: profileId?.value || profileDraft.profileId,
    name: name?.value ?? profileDraft.name,
    description: description?.value ?? profileDraft.description
  };
  return profileDraft;
}
async function saveProfile() {
  
    const draft = draftFromInputs();
    if (!draft) return;
    apiBusy = true;
    apiNotice = "Saving project profile\u2026";
    render();
    try {
      const profile: { profileId: string; name: string; description?: string; modules: ProfileDraft["modules"] } = { profileId: draft.profileId, name: draft.name, modules: draft.modules };
      if (draft.description.trim()) profile.description = draft.description.trim();
      await apiRequest("/api/project/profile", { method: "POST", body: JSON.stringify({ profile }) });
      apiNotice = "Saved profile " + draft.profileId + ".";
    } catch (error2) {
      apiNotice = error2 instanceof Error ? error2.message : String(error2);
    }
    apiBusy = false;
    await refreshProjectData();
  
}
function exportProfile() {
  const draft = draftFromInputs();
  if (!draft) return;
  const profile: { profileId: string; name: string; description?: string; modules: ProfileDraft["modules"] } = { profileId: draft.profileId, name: draft.name, modules: draft.modules };
  if (draft.description.trim()) profile.description = draft.description.trim();
  const url = URL.createObjectURL(new Blob([JSON.stringify(profile, null, 2) + "\n"], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "project.json";
  link.click();
  URL.revokeObjectURL(url);
}
async function importProfile(file: File): Promise<void> {
  
    apiBusy = true;
    apiNotice = "Importing project profile\u2026";
    render();
    try {
      const parsed = JSON.parse(await file.text());
      await apiRequest("/api/project/profile", { method: "POST", body: JSON.stringify({ profile: parsed }) });
      apiNotice = "Imported project profile.";
    } catch (error2) {
      apiNotice = error2 instanceof Error ? error2.message : String(error2);
    }
    apiBusy = false;
    await refreshProjectData();
  
}
async function refreshGameSave() {
  
    try {
      const result = await apiRequest<{ ok?: boolean; exists?: boolean; document?: SaveDocument }>("/api/project/game-save");
      if (result.exists && result.document) {
        lanternSave = result.document;
        saveOnDisk = true;
      }
    } catch {
    }
  
}
const SCENE_EDIT: Record<string, string> = {
  "scene-add": "add",
  "scene-duplicate": "duplicate",
  "scene-delete": "delete",
  "scene-undo": "undo",
  "scene-redo": "redo",
  "scene-grid": "grid",
  "scene-body": "body",
  "scene-unbody": "unbody",
  "scene-new": "new",
  "camera-left": "camera-left",
  "camera-right": "camera-right",
  "camera-up": "camera-up",
  "camera-down": "camera-down",
  "zoom-in": "zoom-in",
  "zoom-out": "zoom-out",
};
function sceneAction(action: string | undefined, id: string | undefined, component?: string): boolean {
  if (!action) return false;
  if (action === "scene-select") {
    world = editScene(world, "select", { id });
    sceneNote = world.current.name;
    render();
    return true;
  }
  if (action === "scene-use-asset") {
    try {
      world = editScene(world, "use-asset", { id });
      sceneNote = "Asset assigned.";
    } catch (error) {
      sceneNote = error instanceof Error ? error.message : String(error);
    }
    render();
    return true;
  }
  if (action === "scene-component" && component) {
    try {
      world = editScene(world, "component", { component });
      sceneNote = "Component added.";
    } catch (error) {
      sceneNote = error instanceof Error ? error.message : String(error);
    }
    render();
    return true;
  }
  const edit = SCENE_EDIT[action];
  if (edit) {
    try {
      world = editScene(world, edit);
      sceneNote = world.current.name;
    } catch (error) {
      sceneNote = error instanceof Error ? error.message : String(error);
    }
    render();
    return true;
  }
  if (action === "scene-save") { void saveScene(); return true; }
  if (action === "scene-lock") { void lockComposition(); return true; }
  if (action === "scene-export") { void exportScene(); return true; }
  if (action === "scene-play") { void playScene(); return true; }
  return false;
}
async function hydrateSceneImages(): Promise<void> {
  sceneImages.clear();
  for (const asset of world.current.assets) {
    if (asset.mime !== "image/png" && asset.mime !== "image/jpeg") continue;
    const image = new Image();
    image.src = "data:" + asset.mime + ";base64," + asset.data;
    try { await image.decode(); sceneImages.set(asset.id, image); } catch { /* paintFrame lists the missing id */ }
  }
}
async function ensureScene(): Promise<void> {
  if (sceneLoaded) return;
  sceneLoaded = true;
  try {
    const providers = await apiRequest<{ ok?: boolean; providers?: InstalledProvider[] }>("/api/providers");
    installedSceneProviders = providers.providers ?? [];
  } catch {
    installedSceneProviders = [];
  }
  try {
    const result = await apiRequest<{ ok?: boolean; error?: string; exists?: boolean; scene?: unknown }>("/api/project/scene");
    if (result.exists && result.scene) {
      const problem = sceneError(result.scene);
      if (problem) sceneNote = problem;
      else {
        world = historyOf(result.scene as SceneDocument);
        sceneNote = world.current.name;
      }
    }
  } catch (error) {
    sceneNote = error instanceof Error ? error.message : String(error);
  }
  await hydrateSceneImages();
  if (activeView === "world") render();
}
async function saveScene(): Promise<void> {
  try {
    await apiRequest("/api/project/scene", { method: "POST", body: JSON.stringify({ scene: world.current }) });
    sceneNote = "Scene saved beside the project profile.";
  } catch (error) {
    sceneNote = error instanceof Error ? error.message : String(error);
  }
  render();
}
async function exportScene(): Promise<void> {
  if (!profileDraft && !projectError) await refreshProjectData();
  const providerId = resolvedSceneProvider();
  const installed = installedSceneProviders.find((item) => item.profileId === providerId);
  const profile = PROFILES.find((item) => item.id === providerId);
  if (!profile && !installed) {
    sceneNote = "Choose a scene provider before exporting.";
    render();
    return;
  }
  try {
    const payload = installed
      ? { name: world.current.name, scene: world.current, fromLock: true }
      : { name: world.current.name, scene: world.current, modules: profile!.profile.modules };
    let result: { ok?: boolean; path?: string };
    try {
      result = await apiRequest<{ ok?: boolean; path?: string }>("/api/project/export", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("Confirm replacement")) throw error;
      const accepted = window.confirm("Replace the previous CMSP export in this folder? CMSP-owned files are replaced. Other files stay. If one of your files uses an export file name, the export stops.");
      if (!accepted) {
        sceneNote = "Export was not replaced.";
        render();
        return;
      }
      result = await apiRequest<{ ok?: boolean; path?: string }>("/api/project/export", {
        method: "POST",
        body: JSON.stringify({ ...payload, replaceOwned: true }),
      });
    }
    sceneNote = "Exported a standalone player at " + (result.path ?? "the project export folder") + ". CMSP-owned export files were written. Other files in that folder were left in place.";
  } catch (error) {
    sceneNote = error instanceof Error ? error.message : String(error);
  }
  render();
}
async function lockComposition(): Promise<void> {
  const providerId = resolvedSceneProvider();
  const installed = installedSceneProviders.find((item) => item.profileId === providerId);
  if (!installed) {
    sceneNote = "Choose an installed provider. A bundled profile is not written into the store lock.";
    render();
    return;
  }
  try {
    const result = await apiRequest<{ ok?: boolean; moduleCount: number; modules: Array<{ moduleId: string; version: string }> }>("/api/project/composition", {
      method: "POST",
      body: JSON.stringify({ moduleId: installed.moduleId, version: installed.moduleVersion ?? installed.version }),
    });
    sceneNote = "Locked " + result.moduleCount + " packages: " + result.modules.map((item) => item.moduleId + "@" + item.version).join(", ") + ".";
    await refreshProjectData();
  } catch (error) {
    sceneNote = error instanceof Error ? error.message : String(error);
  }
  render();
}
async function playInstalled(installed: InstalledProvider): Promise<void> {
  if (busy) return;
  if (!profileDraft && !projectError) await refreshProjectData();
  const version = installed.moduleVersion ?? installed.version;
  const pinned = projectInfo?.profile?.modules.some((item) => item.moduleId === installed.moduleId && item.version === version) === true;
  if (!projectInfo?.lockExists || !pinned) {
    sceneNote = "Lock composition before play. Preview runs the project lock and will not add a bundled runtime shell.";
    render();
    return;
  }
  busy = true;
  compositionNotes = [];
  activeView = "play";
  runtimeTitle = installed.name;
  lanternPhase = "Opening";
  lanternNote = "Opening the locked project. " + installed.moduleId + " is not loaded until you authorize it.";
  render();
  try {
    if (releaseFailed) {
      lanternPhase = "Refused";
      lanternNote = "The previous release failed. Retry Stop before opening another session. The session id was kept.";
      return;
    }
    if (activeComposition?.runtimeActive && !activeComposition.quiesced) await activeComposition.shutdown();
    activeComposition = undefined;
    pauseClock();
    await releaseStored();
    if (releaseFailed) {
      lanternPhase = "Refused";
      lanternNote = "Release failed. The session id was kept. Retry Stop.";
      return;
    }
    const opened = await apiRequest<{ ok?: boolean; sessionId: string; totalBytes: number; byteLimit: number; modules: SessionModule[]; resources?: Array<{ moduleId: string; path: string }> }>(
      "/api/project/session",
      { method: "POST", body: JSON.stringify({}) },
    );
    storedSessionId = opened.sessionId;
    storedTrust = "pending";
    storedPlatformIds = [];
    pendingModules = opened.modules;
    sessionResources = opened.resources ?? [];
    sessionBytes = opened.totalBytes;
    seedLaunchScene = true;
    launchScene = JSON.parse(JSON.stringify(world.current)) as SceneDocument;
    playSource = "stored";
    try { sessionStorage.setItem(SESSION_KEY, opened.sessionId); } catch { /* private mode */ }
    lanternPhase = "Authorize";
    lanternNote = "Trusted development execution. This is not a sandbox. Authorize before the locked packages are fetched or imported.";
  } catch (error2) {
    lanternPhase = "Refused";
    lanternNote = error2 instanceof Error ? error2.message : String(error2);
    compositionNotes.push(lanternNote);
    await releaseStored();
  } finally {
    busy = false;
    render();
  }
}
async function playScene(): Promise<void> {
  if (!profileDraft && !projectError) await refreshProjectData();
  const providerId = resolvedSceneProvider();
  const profile = PROFILES.find((item) => item.id === providerId);
  if (!profile) {
    const installed = installedSceneProviders.find((item) => item.profileId === providerId);
    if (installed) {
      await playInstalled(installed);
      return;
    }
    sceneNote = sceneProviderOptions().length
      ? "Choose a scene provider. The studio does not pick between packages that provide cgp.scene."
      : "No bundled profile provides cgp.scene.";
    render();
    return;
  }
  selectedProfileId = profile.id;
  seedLaunchScene = false;
  storedPlatformIds = [];
  launchScene = JSON.parse(JSON.stringify(world.current)) as SceneDocument;
  await hydrateSceneImages();
  activeView = "play";
  playSource = "bundled";
  await runComposition(true);
}
async function pollGamepad(): Promise<void> {
  const pads = typeof navigator.getGamepads === "function" ? navigator.getGamepads() : [];
  const pad = [...pads].find((item) => item && item.connected);
  if (!pad) {
    lanternNote = "No gamepad is connected in this browser. This button does not claim a physical controller was tested.";
    render();
    return;
  }
  const binding: GamepadBinding = {
    buttons: Object.fromEntries(runtimeActions.map((item, index) => [index, item.id])),
    axes: [
      { index: 0, negative: "west", positive: "east", deadzone: 0.5 },
      { index: 1, negative: "north", positive: "south", deadzone: 0.5 },
    ],
  };
  let action: string | undefined;
  try {
    action = actionFromGamepad({ buttons: pad.buttons.map((button) => button.pressed), axes: [...pad.axes] }, binding);
  } catch (error) {
    lanternNote = error instanceof Error ? error.message : String(error);
    render();
    return;
  }
  if (!action || !runtimeActions.some((item) => item.id === action)) {
    lanternNote = "Gamepad is connected. No mapped control is pressed.";
    render();
    return;
  }
  await actRuntime(action);
}
async function importSceneAsset(file: File): Promise<void> {
  const mime = file.type === "image/jpg" ? "image/jpeg" : file.type || (file.name.endsWith(".png") ? "image/png" : file.name.endsWith(".jpg") || file.name.endsWith(".jpeg") ? "image/jpeg" : file.name.endsWith(".wav") ? "audio/wav" : file.name.endsWith(".json") ? "application/json" : "");
  const allowed = new Set(["image/png", "image/jpeg", "audio/wav", "application/json"]);
  if (!allowed.has(mime)) {
    sceneNote = "Import accepts png, jpeg, wav, or json.";
    render();
    return;
  }
  if (file.size > 256 * 1024) {
    sceneNote = "Import is limited to 256 KiB.";
    render();
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  try {
    world = editScene(world, "asset", { value: file.name.replace(/[|]/g, "-") + "|" + mime + "|" + btoa(binary) });
    sceneNote = "Imported " + file.name + ".";
    await hydrateSceneImages();
  } catch (error) {
    sceneNote = error instanceof Error ? error.message : String(error);
  }
  render();
}
async function stopPlay() {
  pauseClock();
  if (activeComposition?.runtimeActive && !activeComposition.quiesced) await activeComposition.shutdown();
  await releaseStored();
  runtimeFrame = undefined;
  runtimeTerminal = true;
  lastEntities = undefined;
  lanternPhase = releaseFailed ? "Refused" : "Stopped";
  lanternNote = releaseFailed
    ? "Release failed. The session id was kept. Stop retries the same id."
    : "Composition stopped. A stored session lease is released with this stop.";
  render();
}
async function runComposition(stay = false) {
  if (busy) return;
  busy = true;
  compositionNotes = [];
  pauseClock();
  render();
  try {
    if (activeComposition?.runtimeActive && !activeComposition.quiesced) await activeComposition.shutdown();
    activeComposition = undefined;
    await releaseStored();
    playSource = "bundled";
    storedTrust = "none";
    const profile = selectedProfile();
    const checked = validateProfile(profile.profile);
    if (!checked.ok) {
      compositionNotes = checked.errors.map((item) => item.message);
      if (!stay) activeView = "composition";
      return;
    }
    const resolution = resolveProfile(profile.profile, CATALOG.map(toPackage));
    if (!resolution.ok) {
      compositionNotes = resolution.errors.map((item) => item.message);
      if (!stay) activeView = "composition";
      return;
    }
    activeComposition = await compose(resolution.packages, {
      backend: browserBackend(),
      policy: CROSS_POLICY,
      profileName: profile.profile.name,
    });
    if (!activeComposition.runtimeActive) compositionNotes = activeComposition.diagnostics.map((item) => item.message);
    await bootRuntime();
  } catch (error2) {
    compositionNotes = [error2 instanceof Error ? error2.message : String(error2)];
  } finally {
    busy = false;
    render();
  }
}
app.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target instanceof HTMLCanvasElement && target.id === "scene-board") {
    const rect = target.getBoundingClientRect();
    const x = (event.clientX - rect.left) * (target.width / rect.width);
    const y = (event.clientY - rect.top) * (target.height / rect.height);
    const id = entityAt(world.current, x, y);
    if (id) {
      world = editScene(world, "select", { id });
      sceneNote = world.current.name;
      render();
    }
    return;
  }
  const viewButton = target.closest<HTMLElement>("[data-view]");
  if (viewButton) {
    const view = viewButton.dataset.view as View | undefined;
    if (view && view in VIEW_COPY) {
      activeView = view;
      render();
      if (view === "store") void refreshStoreData();
      if (view === "project") void refreshProjectData();
      if (view === "world") void ensureScene();
    }
    return;
  }
  const filterButton = target.closest<HTMLElement>("[data-filter]");
  if (filterButton) {
    moduleFilter = filterButton.dataset.filter as ModuleFilter;
    render();
    return;
  }
  const profileButton = target.closest<HTMLElement>('[data-action="open-profile"]');
  if (profileButton?.dataset.profile) {
    selectedProfileId = profileButton.dataset.profile;
    activeView = "composition";
    render();
    return;
  }
  const actionButton = target.closest<HTMLElement>("[data-action]");
  if (!actionButton) return;
  if (actionButton.dataset.action === "compose") await runComposition(activeView === "play");
  if (actionButton.dataset.action === "launch-lantern") {
    activeView = "play";
    if (playSource === "stored") await launchStored();
    else await runComposition(true);
  }
  if (actionButton.dataset.action === "launch-stored") await launchStored();
  if (actionButton.dataset.action === "authorize-stored") await authorizeStored();
  if (actionButton.dataset.action === "runtime-act" && actionButton.dataset.act) await actRuntime(actionButton.dataset.act);
  if (actionButton.dataset.action === "capture-key") {
    captureKey = true;
    render();
  }
  if (actionButton.dataset.action === "clock-pause") {
    pauseClock();
    mix = setPaused(mix, true);
    if (audioContext && audioContext.state === "running") void audioContext.suspend();
    render();
  }
  if (actionButton.dataset.action === "clock-resume") {
    if (clockMode.mode === "fixed" && clockTimer === undefined) {
      mix = setPaused(mix, false);
      if (audioContext?.state === "suspended") void audioContext.resume();
      clockLast = performance.now();
      const hz = clockMode.hz;
      const ms = clockIntervalMs(clockMode) ?? 100;
      const pump = async () => {
        if (clockMode.mode !== "fixed" || moveBusy || clockTimer === undefined) return;
        const elapsed = performance.now() - clockLast;
        const taken = takeFixedSteps(elapsed, hz, 4);
        if (taken.stalled) {
          pauseClock();
          lanternNote = "Clock stalled after " + Math.round(elapsed) + " ms. Steps were not dropped. Resume continues from now.";
          render();
          return;
        }
        clockLast += taken.consumedMs;
        for (let step = 0; step < taken.steps; step += 1) await actRuntime("step");
      };
      clockTimer = window.setInterval(() => void pump(), ms);
    }
    render();
  }
  if (actionButton.dataset.action === "clock-step") await actRuntime("step");
  if (actionButton.dataset.action === "poll-gamepad") await pollGamepad();
  if (sceneAction(actionButton.dataset.action, actionButton.dataset.id, actionButton.dataset.type)) return;
  if (actionButton.dataset.action === "load-asset" && actionButton.dataset.module && actionButton.dataset.path) {
    await loadListedAsset(actionButton.dataset.module, actionButton.dataset.path);
  }
  if (actionButton.dataset.action === "lantern-save") await saveLantern();
  if (actionButton.dataset.action === "lantern-restore") await restoreLantern();
  if (actionButton.dataset.action === "refresh-store") await refreshStoreData();
  if (actionButton.dataset.action === "verify-store") await verifyStore();
  if (actionButton.dataset.action === "refresh-project") await refreshProjectData();
  if (actionButton.dataset.action === "create-lock") await lockAction("create");
  if (actionButton.dataset.action === "update-lock") await lockAction("update");
  if (actionButton.dataset.action === "resolve-lock") await resolveLock();
  if (actionButton.dataset.action === "register-staged" && actionButton.dataset.name) await registerStaged(actionButton.dataset.name);
  if (actionButton.dataset.action === "save-profile") await saveProfile();
  if (actionButton.dataset.action === "export-profile") exportProfile();
  if (actionButton.dataset.action === "add-module" && actionButton.dataset.module && actionButton.dataset.version && profileDraft) {
    draftFromInputs();
    if (profileDraft.modules.some((item) => item.moduleId === actionButton.dataset.module)) apiNotice = "That module is already pinned. Remove it before choosing another version.";
    else profileDraft.modules = [...profileDraft.modules, { moduleId: actionButton.dataset.module, version: actionButton.dataset.version }];
    render();
  }
  if (actionButton.dataset.action === "remove-module" && actionButton.dataset.module && profileDraft) {
    draftFromInputs();
    profileDraft.modules = profileDraft.modules.filter((item) => item.moduleId !== actionButton.dataset.module);
    render();
  }
  if (actionButton.dataset.action === "shutdown") await stopPlay();
});
app.addEventListener("keydown", (event) => {
  if (activeView !== "play") return;
  if (!captureKey && (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)) return;
  if (captureKey) {
    const selected = app?.querySelector<HTMLSelectElement>('[data-control="remap-action"]');
    const action = selected?.value;
    if (action) {
      keyOverrides[event.key] = action;
      lanternNote = event.key + " now runs " + action + ".";
    }
    captureKey = false;
    event.preventDefault();
    render();
    return;
  }
  const action = keyOverrides[event.key] ?? runtimeKeys[event.key];
  if (!action) return;
  event.preventDefault();
  void actRuntime(action);
});
app.addEventListener("change", (event) => {
  const target = event.target;
  if (target instanceof HTMLSelectElement && target.dataset.control === "profile") {
    selectedProfileId = target.value;
    compositionNotes = [];
    render();
  }
  if (target instanceof HTMLSelectElement && target.dataset.control === "lantern-profile") {
    selectedProfileId = target.value;
    playSource = "bundled";
    compositionNotes = [];
    lanternNote = "Bundled profile selected. Launch composes the catalog, not the stored project.";
    render();
  }
  if (target instanceof HTMLSelectElement && target.dataset.control === "scene-provider") {
    sceneProviderId = target.value;
    sceneNote = "Scene provider selected. Play uses that package. The open project file changes only when you save the project profile.";
    render();
  }
});
app.addEventListener("change", async (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.dataset.control === "import-profile" && target.files?.[0]) {
    await importProfile(target.files[0]);
    target.value = "";
  }
  if (target instanceof HTMLInputElement && target.dataset.control === "scene-import" && target.files?.[0]) {
    await importSceneAsset(target.files[0]);
    target.value = "";
  }
  if (target instanceof HTMLSelectElement && target.dataset.control === "scene-parent") {
    try {
      world = editScene(world, "parent", { value: target.value || null });
      sceneNote = "Parent updated.";
    } catch (error) {
      sceneNote = error instanceof Error ? error.message : String(error);
    }
    render();
  }
  if (target instanceof HTMLInputElement && target.dataset.control === "component-field" && target.dataset.component && target.dataset.key) {
    const value = target.type === "number" ? Number(target.value) : target.value;
    if (typeof value === "number" && !Number.isFinite(value)) sceneNote = "Component value is not a number.";
    else {
      try {
        world = editScene(world, "component-field", { component: target.dataset.component, field: target.dataset.key, value });
        sceneNote = "Component updated.";
      } catch (error) {
        sceneNote = error instanceof Error ? error.message : String(error);
      }
    }
    render();
  }
  const transformField: Record<string, string> = {
    "scene-x": "x",
    "scene-y": "y",
    "scene-rotation": "rotation",
    "scene-scale-x": "scaleX",
    "scene-scale-y": "scaleY",
  };
  if (target instanceof HTMLInputElement && target.dataset.control && transformField[target.dataset.control]) {
    const value = Number(target.value);
    if (!Number.isFinite(value)) sceneNote = "Transform value is not a number.";
    else {
      try {
        world = editScene(world, "transform", { field: transformField[target.dataset.control], value });
        sceneNote = "Transform updated.";
      } catch (error) {
        sceneNote = error instanceof Error ? error.message : String(error);
      }
    }
    render();
  }
});
app.addEventListener("input", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.id === "module-search") {
    moduleSearch = target.value;
    const list = app!.querySelector<HTMLElement>("#module-list");
    if (list) list.innerHTML = renderModuleCards();
  }
});
render();
type DesktopBridge = Window & {
  __cgpDesktopQuitting?: boolean;
  __cgpDesktopShutdownComposition?: () => Promise<{ active: boolean }>;
  __cgpDesktopReleaseSession?: () => Promise<{ held: boolean }>;
};
const desktopBridge = window as DesktopBridge;
desktopBridge.__cgpDesktopShutdownComposition = async () => {
  pauseClock();
  if (activeComposition?.runtimeActive && !activeComposition.quiesced) await activeComposition.shutdown();
  return { active: !!(activeComposition?.runtimeActive && !activeComposition.quiesced) };
};
desktopBridge.__cgpDesktopReleaseSession = async () => {
  await releaseStored();
  return { held: !!storedSessionId };
};
window.addEventListener("pagehide", () => {
  if (desktopBridge.__cgpDesktopQuitting) return;
  if (!storedSessionId) return;
  const body = JSON.stringify({ sessionId: storedSessionId });
  navigator.sendBeacon("/api/project/session/release", new Blob([body], { type: "application/json" }));
});
try {
  const resumed = sessionStorage.getItem(SESSION_KEY);
  if (resumed) {
    storedSessionId = resumed;
    void releaseStored();
  }
} catch { /* session storage is unavailable */ }
void runComposition();
void refreshStoreData();
void refreshProjectData();
void refreshGameSave();