import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { GitOpsApiError } from '../api/client.js';
import { ResolveError } from '../resolve.js';

/** Drops `null` and `undefined` recursively (arrays keep their length; null items are removed). */
export function compact(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((v) => v != null).map(compact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v != null)
        .map(([k, v]) => [k, compact(v)]),
    );
  }
  return value;
}

/** Short summary first, then compact JSON without nulls. `data` also goes in `structuredContent`. */
export function toolResult(summary: string, data: object): CallToolResult {
  return {
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(compact(data))}` }],
    structuredContent: data as Record<string, unknown>,
  };
}

/**
 * A failure whose message is already written for the agent (e.g. translated API validation
 * errors). `api` keeps the original API error so `runTool` can still log its status and code.
 */
export class ToolMessageError extends Error {
  constructor(
    message: string,
    readonly api?: GitOpsApiError,
  ) {
    super(message);
    this.name = 'ToolMessageError';
  }
}

function describe(err: GitOpsApiError): string {
  switch (err.status) {
    case 401:
      return 'Token inválido o revocado. Revisa la clave MCP en GitOps (/profile → "Para MCP / agentes IA").';
    case 403:
      return `Sin permiso: ${err.message}`;
    case 404:
      return `No encontrado o sin acceso: ${err.message}`;
    case 429:
      return err.retryAfter !== undefined
        ? `Límite de peticiones alcanzado, reintenta en ${err.retryAfter} s.`
        : 'Límite de peticiones alcanzado, reintenta más tarde.';
    case 400:
    case 422: {
      const fields = Object.entries(err.fieldErrors ?? {});
      const detail = fields.length
        ? ` Campos a corregir: ${fields.map(([field, code]) => `${field} → ${code}`).join('; ')}.`
        : '';
      return `Petición inválida (${err.code}): ${err.message}.${detail}`;
    }
    case 409:
      return `Conflicto (${err.code}): ${err.message}`;
    case 504:
    case 502:
    case 503:
      return `La API de GitOps no está disponible ahora (${err.code}). Reintenta en unos segundos.`;
    default:
      return `Error de la API de GitOps (${err.status} ${err.code}): ${err.message}`;
  }
}

/** Readable tool error for the agent. Never a stack trace. */
export function toolError(err: unknown): CallToolResult {
  let text: string;
  if (err instanceof GitOpsApiError) text = describe(err);
  else if (err instanceof ResolveError || err instanceof ToolMessageError) text = err.message;
  else text = 'Error interno del servidor MCP.';
  return { isError: true, content: [{ type: 'text', text }] };
}
