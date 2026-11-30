import { fetchAll, type GitOpsApiClient } from './api/client.js';
import type { ApiOrganizationRef, ApiProject, ApiServiceSummary } from './api/types.js';

/** A reference the agent gave that cannot be resolved; the message is safe to show to the agent. */
export class ResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResolveError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

/** `org/project` label of a project (falls back to the id when it has no slug). */
export const projectLabel = (p: ApiProject) => `${p.organization.slug}/${p.slug ?? p.id}`;

// Per-request cache: one client lives for exactly one MCP request, so this never outlives it.
const projectCache = new WeakMap<GitOpsApiClient, Promise<ApiProject[]>>();

/** Every project visible to the caller (follows pagination to the end). */
export function listAllProjects(client: GitOpsApiClient): Promise<ApiProject[]> {
  let cached = projectCache.get(client);
  if (!cached) {
    cached = fetchAll<ApiProject>(client, '/api/projects');
    projectCache.set(client, cached);
    cached.catch(() => projectCache.delete(client));
  }
  return cached;
}

const candidates = (projects: ApiProject[]) =>
  projects.slice(0, 10).map(projectLabel).join(', ') + (projects.length > 10 ? ', …' : '');

/** `ref`: project uuid, `org/project` or `project` (when unique among the visible ones). */
export async function resolveProject(client: GitOpsApiClient, ref: string): Promise<ApiProject> {
  const value = ref.trim();
  if (!value) throw new ResolveError('Project reference is empty. Use org/project or an id.');
  const projects = await listAllProjects(client);

  if (isUuid(value)) {
    const found = projects.find((p) => p.id.toLowerCase() === value.toLowerCase());
    if (found) return found;
    throw new ResolveError(`Project not found or no access: ${value}`);
  }

  const parts = value.split('/');
  if (parts.length > 2) {
    throw new ResolveError(`Invalid project reference "${value}". Use org/project or an id.`);
  }
  const [orgSlug, projectSlug] = parts.length === 2 ? [parts[0], parts[1]] : [undefined, parts[0]];
  const matches = projects.filter(
    (p) =>
      (p.slug ?? '').toLowerCase() === projectSlug!.toLowerCase() &&
      (orgSlug === undefined || p.organization.slug.toLowerCase() === orgSlug.toLowerCase()),
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new ResolveError(
      `Project "${value}" is ambiguous. Use one of: ${candidates(matches)} (or its id).`,
    );
  }
  const hint = projects.length
    ? ` Visible projects: ${candidates(projects)}.`
    : ' You have no visible projects.';
  throw new ResolveError(`Project not found or no access: ${value}.${hint}`);
}

/** `ref`: organization id or slug (slugs come from the visible projects). */
export async function resolveOrganization(
  client: GitOpsApiClient,
  ref: string,
): Promise<ApiOrganizationRef> {
  const value = ref.trim();
  if (!value) throw new ResolveError('Organization reference is empty. Use a slug or an id.');
  const projects = await listAllProjects(client);
  const orgs = new Map<string, ApiOrganizationRef>();
  for (const p of projects) orgs.set(p.organization.id, p.organization);

  const lower = value.toLowerCase();
  const byId = orgs.get(value) ?? [...orgs.values()].find((o) => o.id.toLowerCase() === lower);
  if (byId) return byId;
  const bySlug = [...orgs.values()].find((o) => o.slug.toLowerCase() === lower);
  if (bySlug) return bySlug;
  const known = [...orgs.values()].map((o) => o.slug).join(', ');
  throw new ResolveError(
    `Organization not found or no access: ${value}.` +
      (known ? ` Known organizations: ${known}.` : ''),
  );
}

export interface ResolvedService {
  id: string;
  name: string;
  slug: string | null;
  /** Unknown when the service was given by uuid (no lookup is done). */
  project: ApiProject | null;
}

/** `ref`: service uuid (used as is) or `org/project/service` (slug or name). */
export async function resolveService(
  client: GitOpsApiClient,
  ref: string,
): Promise<ResolvedService> {
  const value = ref.trim();
  if (!value)
    throw new ResolveError('Service reference is empty. Use org/project/service or an id.');
  if (isUuid(value)) return { id: value, name: value, slug: null, project: null };

  const parts = value.split('/');
  if (parts.length !== 3) {
    throw new ResolveError(
      `Invalid service reference "${value}". Use org/project/service or an id.`,
    );
  }
  const project = await resolveProject(client, `${parts[0]}/${parts[1]}`);
  const wanted = parts[2]!.toLowerCase();
  const services = await fetchAll<ApiServiceSummary>(client, '/api/code-report/services', {
    projectId: project.id,
  });
  const matches = services.filter(
    (s) => (s.slug ?? '').toLowerCase() === wanted || s.name.toLowerCase() === wanted,
  );
  if (matches.length === 1) {
    const s = matches[0]!;
    return { id: s.id, name: s.name, slug: s.slug, project };
  }
  const names = services.map((s) => s.slug ?? s.name).join(', ');
  if (matches.length > 1) {
    throw new ResolveError(
      `Service "${value}" is ambiguous in ${projectLabel(project)}. Use its id.`,
    );
  }
  throw new ResolveError(
    `Service not found in ${projectLabel(project)}: ${parts[2]}.` +
      (names ? ` Services: ${names}.` : ' The project has no services.'),
  );
}
