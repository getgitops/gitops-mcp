# gitops-mcp

Servidor MCP stateless de GitOps (ADR 0005 en el repo `gitops`). Es un cliente de la API pública: no accede a GitDB. Código e identificadores en inglés, README en español. Ramas y PR sobre `development`, nunca `main` (main = producción).

## Comandos

`bun install`, `bun run lint`, `bun run typecheck`, `bun run test`, `bun run build`, `bun run format`. Ejecuta lint, typecheck y test antes de cada commit.

## Estructura

- `src/config.ts`: variables de entorno. `src/log.ts`: logs JSON con campos cerrados (`LogFields`).
- `src/http.ts`: servidor HTTP (`/mcp`, `/healthz`, metadata OAuth, un server+transport por petición). `src/auth.ts`: `TokenValidator` (valida contra `/api/whoami` con caché), `WWW-Authenticate`, metadata RFC 9728 y CORS. `src/server.ts`: crea el `McpServer`.
- `src/api/client.ts`: `GitOpsApiClient` (`get`, `post`, `fetchAll`), `GitOpsApiError`. `src/api/types.ts`: tipos de las respuestas de la API.
- `src/resolve.ts`: `resolveProject`, `resolveService`, `resolveOrganization` (slug o id, caché por petición).
- `src/tools/{code-report,cves,monitoring}.ts`: un `registerXTools(server, ctx)` por área. `src/tools/context.ts`: `ToolContext` y `runTool`. `src/tools/result.ts`: `toolResult`, `toolError`.
- `test/fake-api.ts`: API falsa en memoria (datos semilla, rutas, `failNext`, `route`).

## Añadir una tool

1. Regístrala en el `registerXTools` de su área con `server.registerTool(name, { title, description, inputSchema, outputSchema, annotations }, handler)` (zod). `readOnlyHint: true` en las de lectura, `false` en las de escritura.
2. Envuelve el cuerpo en `runTool(ctx, name, async () => ...)`: mide, loguea y convierte errores en `toolError`.
3. Resuelve referencias con `resolve*` (acepta slug o id), llama a la API con `ctx.client`, y responde con `toolResult(resumen, datos)`: resumen corto en español y `structuredContent` con la misma forma que `outputSchema`.
4. Tipos de la API en `src/api/types.ts`. Listas con `limit` y `cursor`, devuelve `nextCursor`.
5. Añade datos/rutas al fake (`test/fake-api.ts`) y tests e2e con el cliente MCP del SDK.

## Reglas de seguridad

- Nada de vault, ni tool genérica "llama a cualquier endpoint". Todo pasa por la API pública.
- El token (`Authorization`) se reenvía tal cual y nunca se guarda ni se loguea. No loguees cabeceras, argumentos de tools ni cuerpos de respuesta (hay un test que lo comprueba).
- Ningún secreto, token ni valor de cabecera de monitor en respuestas de tools. Respuestas pequeñas (recorta textos largos).
- `post` siempre envía `Content-Type: application/json` y body JSON: el guard CSRF de GitOps rechaza lo contrario. Los GET se reintentan; los POST nunca.
- Errores al agente: mensajes legibles, nunca stack traces.
