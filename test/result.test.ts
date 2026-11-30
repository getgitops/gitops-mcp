import { describe, expect, it } from 'vitest';
import { GitOpsApiError } from '../src/api/client.js';
import { toolError, toolResult } from '../src/tools/result.js';

const text = (r: { content: { type: string; text?: string }[] }) => r.content[0]!.text!;

describe('toolResult', () => {
  it('summary + compact JSON without nulls, structuredContent intact', () => {
    const data = { a: 1, b: null, c: { d: null, e: 'x' }, f: [1, null] };
    const r = toolResult('Resumen', data);
    expect(text(r as never)).toBe('Resumen\n\n{"a":1,"c":{"e":"x"},"f":[1]}');
    expect(r.structuredContent).toBe(data);
  });
});

describe('toolError', () => {
  const err = (
    status: number,
    extra: Partial<ConstructorParameters<typeof GitOpsApiError>[0]> = {},
  ) => toolError(new GitOpsApiError({ status, code: 'c', message: 'msg', ...extra }));
  it.each([
    [401, /token inválido o revocado/i],
    [403, /sin permiso: msg/i],
    [404, /no encontrado o sin acceso/i],
  ])('%i', (status, re) => {
    const r = err(status);
    expect(r.isError).toBe(true);
    expect(text(r as never)).toMatch(re);
  });
  it('429 with retry', () =>
    expect(text(err(429, { retryAfter: 12 }) as never)).toMatch(/reintenta en 12 s/));
  it('400 lists field errors', () => {
    const t = text(err(400, { fieldErrors: { url: 'invalid_url', name: 'required' } }) as never);
    expect(t).toContain('url → invalid_url');
    expect(t).toContain('name → required');
  });
  it('unknown errors never leak details', () => {
    const t = text(toolError(new Error('secret stack at /app/x.js')) as never);
    expect(t).not.toContain('secret');
  });
});
