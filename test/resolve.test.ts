import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ResolveError,
  resolveOrganization,
  resolveProject,
  resolveService,
} from '../src/resolve.js';
import { IDS, startFakeApi, type FakeApi } from './fake-api.js';
import { makeClient } from './helpers.js';

let api: FakeApi;
beforeAll(async () => (api = await startFakeApi()));
afterAll(() => api.close());

describe('resolveProject', () => {
  it('resolves org/project', async () => {
    expect((await resolveProject(makeClient(api), 'globex/billing')).id).toBe(IDS.globexBilling);
  });
  it('resolves by id', async () => {
    expect((await resolveProject(makeClient(api), IDS.acmeWeb)).slug).toBe('web');
  });
  it('resolves a unique bare slug', async () => {
    expect((await resolveProject(makeClient(api), 'web')).id).toBe(IDS.acmeWeb);
  });
  it('lists candidates when the slug is ambiguous', async () => {
    const err = await resolveProject(makeClient(api), 'billing').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResolveError);
    expect((err as Error).message).toContain('acme/billing');
    expect((err as Error).message).toContain('globex/billing');
  });
  it('fails with visible projects when not found', async () => {
    await expect(resolveProject(makeClient(api), 'acme/nope')).rejects.toThrow(/acme\/web/);
  });
  it('fetches the project list once per client (per-request cache)', async () => {
    api.requests.length = 0;
    const client = makeClient(api);
    await resolveProject(client, 'acme/web');
    await resolveProject(client, 'acme/billing');
    await resolveOrganization(client, 'acme');
    expect(api.requests.filter((r) => r.path.startsWith('/api/projects'))).toHaveLength(1);
  });
  it('follows pagination to the end', async () => {
    const many = await startFakeApi();
    for (let i = 0; i < 120; i++) {
      many.db.projects.push({
        ...many.db.projects[0]!,
        id: `dddddddd-0000-4000-8000-${String(i).padStart(12, '0')}`,
        slug: `p${i}`,
      });
    }
    expect((await resolveProject(makeClient(many), 'acme/p119')).slug).toBe('p119');
    await many.close();
  });
});

describe('resolveOrganization', () => {
  it('by slug and by id', async () => {
    expect((await resolveOrganization(makeClient(api), 'acme')).id).toBe(IDS.orgAcme);
    expect((await resolveOrganization(makeClient(api), IDS.orgGlobex)).slug).toBe('globex');
  });
  it('unknown', async () => {
    await expect(resolveOrganization(makeClient(api), 'zzz')).rejects.toThrow(/acme, globex/);
  });
});

describe('resolveService', () => {
  it('by org/project/service', async () => {
    const s = await resolveService(makeClient(api), 'acme/billing/billing-api');
    expect(s.id).toBe(IDS.svcBillingApi);
    expect(s.project?.id).toBe(IDS.acmeBilling);
  });
  it('by uuid, without lookups', async () => {
    api.requests.length = 0;
    expect((await resolveService(makeClient(api), IDS.svcWebFront)).id).toBe(IDS.svcWebFront);
    expect(api.requests).toHaveLength(0);
  });
  it('unknown service lists the existing ones', async () => {
    await expect(resolveService(makeClient(api), 'acme/billing/x')).rejects.toThrow(
      /billing-worker/,
    );
  });
  it('rejects malformed refs', async () => {
    await expect(resolveService(makeClient(api), 'acme/billing')).rejects.toThrow(ResolveError);
  });
});
