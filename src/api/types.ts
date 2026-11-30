/**
 * Response shapes of the GitOps public API (ADR 0005). Copied from the handlers in the gitops repo
 * (`src/lib/server/{code-report,monitoring,cve-feed}/api.ts`). JSON `null` values are typed as
 * `| null`. Keep these in sync with the API; the MCP never adds fields of its own.
 */

// ---- Conventions -------------------------------------------------------------------------

export type ApiErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'invalid_request'
  | 'invalid_cursor'
  | 'validation_failed'
  | 'mcp_monitor_secrets_not_allowed'
  | 'module_disabled'
  | 'rate_limited';

/** Error body: `{ error, code, errors? }` (`errors` is field -> code, validation failures only). */
export interface ApiErrorBody {
  error: string;
  code: ApiErrorCode;
  errors?: Record<string, string>;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Query accepted by every paginated endpoint (`limit` default 25, max 100). */
export interface PageQuery {
  limit?: number;
  cursor?: string;
}

// ---- Projects: GET /api/projects ----------------------------------------------------------

export interface ApiOrganizationRef {
  id: string;
  slug: string;
  name: string;
}

export interface ApiProject {
  id: string;
  slug: string | null;
  name: string;
  organization: ApiOrganizationRef;
  /** Names of the enabled modules, sorted (e.g. `codereport`, `monitoring`). */
  modules: string[];
}

// ---- Code Report: /api/code-report/services... ---------------------------------------------

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

export type SeverityCounts = Record<Severity, number>;

/** GET /api/code-report/services?projectId= (items). Analysis fields are null without a scan. */
export interface ApiServiceSummary {
  id: string;
  name: string;
  slug: string | null;
  lastAnalysisAt: string | null;
  score: number | null;
  severityCounts: SeverityCounts | null;
  policyCompliant: boolean | null;
}

export interface ApiFailedRule {
  policy: string;
  enforcement: string;
  rule: string;
  actual: unknown;
  limit: unknown;
  message: string;
}

export interface ApiSecurityPolicy {
  status: string | null;
  compliant: boolean | null;
  failedRules: ApiFailedRule[];
}

export interface ApiLinkedMonitor {
  id: string;
  name: string;
  status: MonitorStatus;
}

/** GET /api/code-report/services/[id]. `monitors` only when monitoring is on and readable. */
export interface ApiServiceReport extends ApiServiceSummary {
  projectId: string;
  commit: string | null;
  branch: string | null;
  securityPolicy: ApiSecurityPolicy | null;
  monitors?: ApiLinkedMonitor[];
}

/** GET /api/code-report/services/[id]/vulnerabilities?severity=&fixable= (items). */
export interface ApiVulnerability {
  id: string;
  package: string;
  installedVersion: string;
  fixedVersion: string | null;
  severity: Severity;
  kev: boolean;
  title: string;
}

// ---- Monitoring: /api/monitoring/... ---------------------------------------------------------

export type MonitorStatus = 'up' | 'degraded' | 'down' | 'paused' | 'pending';

/** GET /api/monitoring/monitors?projectId=&serviceId= (items). */
export interface ApiMonitorSummary {
  id: string;
  name: string;
  method: string;
  url: string;
  serviceId: string | null;
  enabled: boolean;
  status: MonitorStatus;
  uptime24h: number | null;
  hasHeaders: boolean;
  hasBody: boolean;
}

export interface ApiIncident {
  id: string;
  status: string;
  cause: string | null;
  httpStatus: number | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
  failedChecks: number;
}

/** GET /api/monitoring/monitors/[id] and the 201 of POST /api/monitoring/monitors. */
export interface ApiMonitorDetail extends ApiMonitorSummary {
  /** Names only; header values are never returned. */
  headerNames: string[];
  intervalSeconds: number;
  timeoutMs: number;
  expectedStatus: unknown;
  uptime: { h24: number | null; d7: number | null; d30: number | null };
  openIncident: ApiIncident | null;
  incidents: ApiIncident[];
}

export interface ApiOpenIncident {
  monitorId: string;
  name: string;
  status: string;
  since: string;
  cause: string | null;
}

/** GET /api/monitoring/status?projectId= */
export interface ApiMonitoringStatus {
  up: number;
  degraded: number;
  down: number;
  paused: number;
  pending: number;
  total: number;
  openIncidents: ApiOpenIncident[];
}

/** Body of POST /api/monitoring/monitors. MCP keys cannot send `headers` or `body`. */
export interface CreateMonitorBody {
  projectId: string;
  name: string;
  url: string;
  method?: string;
  serviceId?: string;
  intervalSeconds?: number;
  timeoutMs?: number;
  expectedStatus?: number | string;
  degradedThresholdMs?: number;
  confirmations?: number;
  followRedirects?: boolean;
  enabled?: boolean;
  headers?: { name: string; value: string }[];
  body?: string | null;
}

/** POST /api/monitoring/monitors/[id]/test */
export interface ApiMonitorTestResult {
  status: string;
  httpStatus: number | null;
  latencyMs: number | null;
  error: string | null;
}

// ---- CVE feed: /api/cves/... -----------------------------------------------------------------

export type CveSeverity = 'low' | 'medium' | 'high' | 'critical';

export type ApiWatchedTechnology =
  | {
      id: string;
      name: string;
      minSeverity?: CveSeverity;
      kind: 'osv';
      ecosystem: string;
      package: string;
    }
  | { id: string; name: string; minSeverity?: CveSeverity; kind: 'cpe'; cpe: string }
  | {
      id: string;
      name: string;
      minSeverity?: CveSeverity;
      kind: 'catalog';
      packages?: unknown[];
      cpes?: unknown[];
    };

/** GET /api/cves/watchlist?organizationId= */
export interface ApiCveWatchlist {
  feedEnabled: boolean;
  technologies: ApiWatchedTechnology[];
  minSeverity: CveSeverity | null;
  includeKev: boolean;
}

/** GET /api/cves/feed (items). `affectsMe` only when the caller has `organization:projects:read`. */
export interface ApiCveItem {
  id: string;
  aliases: string[];
  severity: CveSeverity | string;
  cvss: number | null;
  epss: number | null;
  kev: boolean;
  technologies: string[];
  summary: string;
  publishedAt: string | null;
  modifiedAt: string | null;
  affectsMe?: boolean;
}

/** GET /api/cves/feed. With `CVE_FEED_ENABLED=false`: `feedEnabled: false`, empty items. */
export interface ApiCveFeed {
  feedEnabled: boolean;
  items: ApiCveItem[];
  nextCursor: string | null;
  total: number;
}

export interface ApiCveAffected {
  technology: string | null;
  ecosystem: string | null;
  package: string | null;
  cpe: string | null;
  ranges: unknown;
  fixedVersions: string[];
}

export interface ApiAffectedService {
  projectId: string;
  projectSlug: string;
  projectName: string;
  serviceId: string;
  serviceSlug: string;
  serviceName: string;
}

/** GET /api/cves/[cve]?organizationId=. With the feed off: `{ feedEnabled: false, cve: null }`. */
export type ApiCveDetail =
  | { feedEnabled: false; cve: null }
  | (ApiCveItem & {
      feedEnabled: true;
      title: string;
      cvssVector: string | null;
      epssPercentile: number | null;
      kevAddedAt: string | null;
      cwe: string[];
      fixedVersions: string[];
      affected: ApiCveAffected[];
      references: unknown[];
      details: string;
      affectedServices?: ApiAffectedService[];
    });
