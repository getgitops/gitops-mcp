# gitops-mcp

Servidor [MCP](https://modelcontextprotocol.io) de [GitOps](https://github.com/getgitops/gitops) para agentes IA (Claude Code en terminal o VS Code). Permite preguntar "¿está este servicio sano y seguro?" sin salir de la conversación: Code Report, monitorización y CVEs.

Diseño completo: ADR 0005 (`docs/adr/0005-mcp-server.md` en el repo `gitops`).

## Arquitectura

```
Claude Code ──MCP (HTTP + Bearer gvs_…)──▶ gitops-mcp ──REST + mismo Bearer──▶ GitOps API ──▶ GitDB
Claude.ai   ──MCP (HTTP + Bearer OAuth)──▶  (sin estado)                       (permisos, auditoría,
     │                                                                          vault bloqueado,
     └──── OAuth 2.1 (login + consentimiento) ──────────────────────────────▶   Authorization Server)
```

- **OAuth (Claude.ai):** gitops-mcp es solo el _Resource Server_. GitOps es el _Authorization Server_ y emite como access token una clave `gvs_…` normal (audience mcp, caduca en 1 h, con refresh). gitops-mcp publica la metadata de recurso protegido (RFC 9728) para que el cliente descubra dónde autenticarse.

- **Sin acceso a GitDB, sin credenciales propias, sin estado.** Cada tool son una o varias llamadas REST a `/api/...` reenviando la cabecera `Authorization` del usuario tal cual. Permisos, auditoría y rate limit viven en la API: el MCP no puede hacer nada que el usuario no pueda hacer en la UI.
- **Transporte:** Streamable HTTP en modo stateless (un server + transport nuevo por petición, sin `Mcp-Session-Id`). Cualquier réplica atiende cualquier petición.
- **Sin vault:** no hay ninguna tool de secretos ni una tool genérica "llama a cualquier endpoint".
- No se guarda ni se loguea el token, las cabeceras, los argumentos ni los cuerpos de respuesta.

## Variables de entorno

| Variable                 | Por defecto      | Descripción                                                                                                                                   |
| ------------------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITOPS_API_URL`         | (obligatoria)    | URL base de la API de GitOps                                                                                                                  |
| `PORT`                   | `3000`           | Puerto HTTP                                                                                                                                   |
| `GITOPS_API_TIMEOUT_MS`  | `10000`          | Timeout de cada petición a la API                                                                                                             |
| `LOG_LEVEL`              | `info`           | `debug`, `info`, `warn`, `error` o `silent`                                                                                                   |
| `MCP_PUBLIC_URL`         | (vacía)          | URL pública del endpoint MCP, p. ej. `https://mcp.cloud.getgitops.com/mcp`, sin barra final. Activa la discovery OAuth; sin ella, desactivada |
| `GITOPS_AUTH_SERVER_URL` | `GITOPS_API_URL` | Issuer OAuth de GitOps (Authorization Server) que se anuncia en la metadata                                                                   |

Ver `.env.example`.

## Endpoints

- `POST /mcp`: protocolo MCP. Requiere `Authorization: Bearer gvs_…` (clave MCP manual o access token OAuth). Antes de atender la petición se valida el token con `GET /api/whoami` de GitOps (caché en memoria de 60 s, solo aciertos, clave = sha256 de la cabecera). Si falta o no es válido: HTTP 401 con `WWW-Authenticate: Bearer realm="gitops-mcp", resource_metadata="<origen>/.well-known/oauth-protected-resource/mcp"` (sin `MCP_PUBLIC_URL`, solo `Bearer realm="gitops-mcp"`). Si GitOps limita (429) se devuelve 429 con `Retry-After`; si no responde (red/5xx), 503 sin invalidar el token del cliente.
- `OPTIONS /mcp`: preflight CORS (204). `/mcp` responde con `Access-Control-Allow-Origin: *` y expone `WWW-Authenticate` (clientes de navegador como MCP Inspector).
- `GET /.well-known/oauth-protected-resource` y `/.well-known/oauth-protected-resource/mcp`: metadata RFC 9728 (`resource`, `authorization_servers`, `bearer_methods_supported`, `scopes_supported`, `resource_name`) con CORS. Solo con `MCP_PUBLIC_URL`; si no, 404.
- `GET /mcp` y `DELETE /mcp`: 405 (modo stateless).
- `GET /healthz`: `200 {"ok":true}`.

## Desarrollo local

Requiere Node 22+ y [bun](https://bun.sh).

```bash
bun install
cp .env.example .env            # y ajusta GITOPS_API_URL
GITOPS_API_URL=http://localhost:5173 bun run dev
```

Scripts: `dev`, `build` (tsc → `dist/`), `start`, `test` (vitest), `lint`, `typecheck`, `format`.

Los tests no necesitan la API real: `test/fake-api.ts` levanta una API falsa en memoria (2 organizaciones, 3 proyectos, servicios, vulnerabilidades, monitores y CVEs) y los tests e2e usan el cliente MCP del SDK contra el servidor real.

Docker:

```bash
docker build -t gitops-mcp .
docker run --rm -p 3000:3000 -e GITOPS_API_URL=https://cloud.getgitops.com gitops-mcp
```

## Uso desde Claude Code

1. En GitOps, ve a **/profile → "Para MCP / agentes IA"** y crea una clave MCP. Empieza por `gvs_…` y se muestra una sola vez. La clave actúa con los permisos de tu usuario (sin vault).
2. Añade el servidor:

   ```bash
   claude mcp add --transport http gitops https://mcp.cloud.getgitops.com/mcp \
     --header "Authorization: Bearer gvs_…"
   ```

   Para desarrollo, el servidor es `mcp.cloud.dev.getgitops.com`; en local, `http://localhost:3000/mcp`.

3. En VS Code o para compartirlo en un proyecto, usa un `.mcp.json` en la raíz (no subas el token; usa una variable de entorno):

   ```json
   {
     "mcpServers": {
       "gitops": {
         "type": "http",
         "url": "https://mcp.cloud.getgitops.com/mcp",
         "headers": { "Authorization": "Bearer ${GITOPS_MCP_TOKEN}" }
       }
     }
   }
   ```

4. Pregunta, por ejemplo: "¿qué proyectos tengo en GitOps?".

## Uso desde Claude.ai (conector OAuth)

Claude.ai exige OAuth 2.1 para los conectores personalizados (el servidor debe tener `MCP_PUBLIC_URL` configurada):

1. **Ajustes → Conectores → Añadir conector personalizado**.
2. URL: `https://mcp.cloud.getgitops.com/mcp`.
3. Inicia sesión en GitOps y acepta el consentimiento.

La conexión aparece en **/profile** como clave MCP "OAuth" y se revoca desde allí. El access token caduca en 1 h y Claude.ai lo refresca solo.

Claude Code sigue pudiendo usar la clave manual con cabecera `Authorization: Bearer gvs_…` (ver arriba): OAuth se añade, no sustituye.

Las tools aceptan referencias legibles: `org/proyecto`, `proyecto` (si es único) o `org/proyecto/servicio`, además de ids.

## Tools

Todas devuelven primero un resumen corto y después JSON compacto (sin nulls). Los errores de la API se devuelven como errores de tool legibles (`isError`), nunca como stack traces.

| Tool            | API                 | Descripción                                                           |
| --------------- | ------------------- | --------------------------------------------------------------------- |
| `list_projects` | `GET /api/projects` | Proyectos visibles (`organization?` por slug/id, `limit?`, `cursor?`) |

### Code Report y CVEs (solo lectura)

| Tool                   | API                                                  | Descripción                                                                                                 |
| ---------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `list_services`        | `GET /api/code-report/services`                      | Servicios de un proyecto (`project`) con riesgo, severidades y política (`limit?`, `cursor?`)               |
| `get_code_report`      | `GET /api/code-report/services/[id]`                 | Último análisis de un servicio (`service`): riesgo, severidades, política y reglas incumplidas, monitores   |
| `list_service_cves`    | `GET /api/code-report/services/[id]/vulnerabilities` | CVEs de un servicio (`service`, `severity?[]`, `fixable?`, `limit?`, `cursor?`)                             |
| `list_technology_cves` | `GET /api/cves/feed`                                 | Feed de CVEs por tecnología (`organization`, `technology?`, `severity?` mínima, `kev?`, `affects_me?`, ...) |
| `get_cve`              | `GET /api/cves/[cve]`                                | Detalle de un CVE (`id`, `organization`) y servicios afectados                                              |
| `get_cve_watchlist`    | `GET /api/cves/watchlist`                            | Tecnologías vigiladas por la organización (`organization`)                                                  |

`score` es un **riesgo** (más alto = peor). Los servicios se identifican como `org/proyecto/servicio` o por id. Con el feed de CVEs desactivado, las tools de CVEs lo indican sin error. Ejemplos: "¿cómo está el code report de acme/billing/api?", "¿qué CVEs críticos afectan a acme/billing?", "¿qué CVEs de la lista KEV me afectan en acme?".

### Monitoring

| Tool                    | API                                                          | Descripción                                                                                                        |
| ----------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `get_monitoring_status` | `GET /api/monitoring/status`, `GET /api/monitoring/monitors` | "¿Está todo bien?": `project` **o** `service` (exactamente uno)                                                    |
| `list_monitors`         | `GET /api/monitoring/monitors`                               | `project`, `service?`, `limit?`, `cursor?`                                                                         |
| `get_monitor`           | `GET /api/monitoring/monitors/[id]`                          | Uptime 24h/7d/30d, incidente abierto y últimos incidentes                                                          |
| `create_monitor`        | `POST /api/monitoring/monitors`                              | `project`, `url`, `name?`, `method?`, `interval?` (30-3600 s), `timeout?` (1-30 s), `expected_status?`, `service?` |
| `test_monitor`          | `POST /api/monitoring/monitors/[id]/test`                    | Un chequeo inmediato; no se guarda en el historial                                                                 |

Ejemplos:

- "¿Está todo bien en acme/billing?" → `acme/billing: 5 up, 1 down (api-health desde hace 12 min: timeout) · 0 degradados`
- "Crea un monitor para https://api.acme.com/health en el proyecto acme/billing" → `Monitor creado: api.acme.com/health (GET https://api.acme.com/health cada 60 s) en acme/billing. Empezará a chequearse en breve.`

Notas:

- `create_monitor` **no admite cabeceras ni body** en v1 (el schema no los acepta y la API los rechaza para claves MCP). Las respuestas solo incluyen nombres de cabeceras y si hay body, nunca sus valores.
- Los errores de validación de la API se traducen al nombre de cada input (`intervalSeconds` → `interval`, `timeoutMs` → `timeout`…) con una explicación para que el agente pueda corregirlo. Si Monitoring no está activado en el proyecto, el error lo indica.
- `create_monitor` y `test_monitor` no son de solo lectura: el cliente suele pedir confirmación.

## Licencia

Ver `license.md`.
