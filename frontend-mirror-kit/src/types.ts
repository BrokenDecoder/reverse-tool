export type SourceTier =
  | 'exact source'
  | 'compiled module'
  | 'prompt only'
  | 'facts only'
  | 'unavailable';

export type RightsMode = 'owner' | 'licensed' | 'study';

export type AssetStatus =
  | 'ok'
  | 'spa-fallback'
  | 'corrupt'
  | 'empty'
  | 'truncated'
  | 'locked'
  | 'missing'
  | 'error';

export type ResourceKind =
  | 'document'
  | 'script'
  | 'stylesheet'
  | 'image'
  | 'font'
  | 'media'
  | 'fetch'
  | 'xhr'
  | 'wasm'
  | 'manifest'
  | 'sourcemap'
  | 'other';

export interface ViewportSpec {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly isMobile?: boolean;
  readonly hasTouch?: boolean;
  readonly colorScheme?: 'dark' | 'light' | 'no-preference';
  readonly reducedMotion?: 'reduce' | 'no-preference';
  readonly locale?: string;
}

export interface RightsPolicy {
  readonly mode: RightsMode;
  readonly ownerTokenVerified: boolean;
  readonly robotsTxtChecked: boolean;
  readonly notes: string;
}

export interface CaptureEngineInfo {
  readonly primary: 'playwright-chromium' | 'obscura';
  readonly primaryVersion: string;
  readonly sidecar: 'obscura' | null;
  readonly fallbackReasons: readonly string[];
}

export interface AssetRecord {
  readonly documentEncoding?: string;
  readonly id: string;
  readonly url: string;
  readonly finalUrl: string;
  readonly redirectChain: readonly string[];
  readonly method: string;
  readonly status: number;
  readonly contentType: string;
  readonly resourceType: ResourceKind;
  readonly discoverySource: string;
  readonly observedIn?: readonly string[];
  readonly varyBy?: Readonly<Record<string, string>>;
  readonly sourceTier: SourceTier;
  readonly sha256: string;
  readonly hashVerified: boolean;
  readonly decodedBytes: number;
  readonly blobPath: string;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly sourceMapAssetId: string | null;
  readonly isRsc?: boolean;
}

export interface ApiMatchKey {
  readonly pathname: string;
  readonly sortedQuery: string;
  readonly isRsc: boolean;
  readonly graphqlOperation?: string;
  readonly variablesSha256?: string;
}

export interface ApiMockRecord {
  readonly observedIn?: readonly string[];
  readonly varyBy?: Readonly<Record<string, string>>;
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly matchKey: ApiMatchKey;
  readonly status: number;
  readonly contentType: string;
  readonly blobPath: string;
  readonly sha256: string;
  readonly fixturePath: string;
}

export interface AxNodeRecord {
  readonly role: string;
  readonly name: string;
  readonly states: readonly string[];
  readonly depth: number;
}

export interface LayoutBoxRecord {
  readonly selector: string;
  readonly tag: string;
  readonly role: string;
  readonly textPreview: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly display: string;
  readonly position: string;
  readonly gridTemplateColumns: string;
  readonly gap: string;
  readonly zIndex: string;
}

export interface ComputedStyleSample {
  readonly tag: string;
  readonly role: string;
  readonly color: string;
  readonly backgroundColor: string;
  readonly borderColor: string;
  readonly fontFamily: string;
  readonly fontSize: string;
  readonly fontWeight: string;
  readonly lineHeight: string;
  readonly letterSpacing: string;
  readonly borderRadius: string;
  readonly boxShadow: string;
  readonly padding: string;
  readonly maxWidth: string;
}

export interface InteractionStateSnapshot {
  readonly url: string;
  readonly title: string;
  readonly expandedCount: number;
  readonly selectedCount: number;
  readonly openDialogCount: number;
  readonly visibleTextLines: readonly string[];
}

export interface InteractionDomDiff {
  readonly urlChanged: boolean;
  readonly titleChanged: boolean;
  readonly expandedDelta: number;
  readonly selectedDelta: number;
  readonly openDialogDelta: number;
  readonly addedText: readonly string[];
  readonly removedText: readonly string[];
}

export interface InteractionRecord {
  readonly beforeScreenshot?: string;
  readonly semantics?: string;
  readonly screenshot?: string;
  readonly viewport?: string;
  readonly action: string;
  readonly selector: string;
  readonly label: string;
  readonly beforeUrl: string;
  readonly afterUrl: string;
  readonly triggeredUrls: readonly string[];
  readonly stateDiff?: InteractionDomDiff;
}

export interface RouteCaptureArtifacts {
  readonly slug: string;
  readonly url: string;
  readonly documentAssetId: string | null;
  readonly hydrationKind: string;
  readonly screenshots: Readonly<Record<string, string>>;
  readonly rawHtmlPath: string;
  readonly postJsDomPath: string;
  readonly rebuildPack: {
    readonly semanticDom: string;
    readonly a11yTree: string;
    readonly layoutBoxes: string;
    readonly interactions: string;
    readonly interactionsByViewport?: Readonly<Record<string, string>>;
    readonly scrollByViewport?: Readonly<Record<string, readonly ScrollSample[]>>;
    readonly panelsByViewport?: Readonly<Record<string, string>>;
    readonly embeddedByViewport?: Readonly<Record<string, string>>;
    readonly motionByViewport?: Readonly<Record<string, string>>;
    readonly presentationByViewport?: Readonly<Record<string, string>>;
    readonly staticByViewport?: Readonly<Record<string, { path: string; warnings: string[] }>>;
    readonly semanticsByViewport?: Readonly<Record<string, string>>;
    readonly postJsDomByViewport?: Readonly<Record<string, string>>;
  };
}

export interface IntegritySummary {
  readonly totalAssets: number;
  readonly hashChecked: number;
  readonly hashMatched: number;
  readonly failedAssetIds?: readonly string[];
  readonly runtimeFailures?: readonly { url: string; reason: string; viewport: string }[];
  readonly recoveredImageRequests?: readonly { url: string; reason: string; viewport: string; assetId: string }[];
  readonly independentChecks?: { checked: number; matched: number; mismatchedUrls: readonly string[] };
  readonly rejectedSpaFallbacks: number;
  readonly lockedSkipped: number;
  readonly errors: number;
}

export interface AccessBlock {
  readonly routeSlug: string;
  readonly viewport: string;
  readonly reason: 'login-required' | 'login-redirect' | 'HTTP 401' | 'HTTP 403';
}

export interface Manifest {
  readonly schemaVersion: '1.0.0';
  readonly capturedAt: string;
  readonly targetOrigin: string;
  readonly rights: RightsPolicy;
  readonly captureEngine: CaptureEngineInfo;
  readonly viewports: readonly ViewportSpec[];
  readonly maxScrollSteps?: number;
  readonly coverage?: {
    readonly accessBlocks?: readonly AccessBlock[];
    readonly routeLimitReached: boolean;
    readonly incompleteScrolls: readonly { routeSlug: string; viewport: string; steps: number; timedOut?: boolean }[];
    readonly incompletePanels?: readonly { routeSlug: string; viewport: string; count: number }[];
    readonly incompleteEmbedded?: readonly { routeSlug: string; viewport: string; inaccessibleFrames: number; omittedRoots: number; truncated: number }[];
  };
  readonly routes: readonly RouteCaptureArtifacts[];
  readonly assets: readonly AssetRecord[];
  readonly apiMocks: readonly ApiMockRecord[];
  readonly integritySummary: IntegritySummary;
}

export interface CrawlEntryState {
  readonly record?: AssetRecord;
  readonly url: string;
  readonly status: AssetStatus;
  readonly sha256?: string;
  readonly httpStatus?: number;
  readonly attempts: number;
  readonly reason?: string;
  readonly updatedAt: string;
}

export interface CrawlState {
  readonly version: 1;
  readonly entries: Readonly<Record<string, CrawlEntryState>>;
}

export interface SecretFinding {
  readonly rule: string;
  readonly source: string;
  readonly redactedPreview: string;
}

export interface TrialLogEntry {
  readonly ts: string;
  readonly gate: 'T0' | 'T1' | 'T2' | 'T3' | 'T4';
  readonly guess: string;
  readonly test: string;
  readonly expected: string;
  readonly result: string;
  readonly next: string;
}

export interface ImageMetrics {
  readonly maxPatchMismatch?: number;
  readonly mismatchRatio: number;
  readonly ssimScore: number;
  readonly dimensionsMatch: boolean;
  readonly baselineSize: string;
  readonly candidateSize: string;
}

export interface ScrollSample {
  readonly top: number;
  readonly screenshot: string;
}

export interface ReloadResult {
  readonly scrollImages?: readonly { label: string; baseline: string; metrics: ImageMetrics; diffPath?: string }[];
  readonly panelImages?: readonly { label: string; baseline: string; metrics: ImageMetrics; diffPath?: string }[];
  readonly interactionImages?: readonly { label: string; baseline: string; metrics: ImageMetrics; diffPath?: string }[];
  readonly load: number;
  readonly interactionsChecked: number;
  readonly images: Partial<Record<'above' | 'full', ImageMetrics>>;
  readonly failures: readonly string[];
}

export interface VerificationViewportResult {
  readonly viewport: string;
  readonly reloadsPassed: number;
  readonly reloadsTotal: number;
  readonly consoleErrors: readonly string[];
  readonly externalRequestsBlocked: readonly string[];
  readonly horizontalOverflow: boolean;
  /** Both metrics are null if no image comparison completed on any attempt. */
  readonly pixelMismatchRatio: number | null;
  readonly ssim: number | null;
  readonly maxBoxShiftPx: number;
  readonly shiftedBoxes: readonly string[];
  readonly diffImagePath: string | null;
  readonly diffPaths: Partial<Record<'above' | 'full', string>>;
  readonly attempts: readonly ReloadResult[];
  readonly status: 'passed' | 'flaky' | 'failed';
}

export interface VerificationReport {
  readonly diagnostics?: {
    readonly access?: { readonly eligible: number; readonly total: number };
    readonly profilesChecked: number;
    readonly profilesBlocked: number;
    readonly captureFailures: readonly FailureGroup[];
    readonly replayFailures: readonly FailureGroup[];
  };
  readonly coverage?: Manifest['coverage'];
  readonly checkedAt: string;
  readonly candidateOrigin: string;
  readonly failedAssetIds: readonly string[];
  readonly captureIssues: readonly string[];
  readonly results: readonly VerificationViewportResult[];
  readonly topWorstDiffs: readonly {
    readonly routeSlug: string;
    readonly viewport: string;
    readonly pixelMismatchRatio: number;
    readonly ssim: number;
    readonly diffImagePath: string | null;
  }[];
  readonly overallStatus: 'passed' | 'flaky' | 'failed';
}

export interface FailureGroup {
  readonly reason: string;
  readonly count: number;
  readonly examples: readonly string[];
}
