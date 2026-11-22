# Informe de Auditoría de Seguridad — EventDriven-Knowledge-Graph (`Z:\Cerebro`)

## 1. Configuración y Alcance de la Auditoría
* **Perfil:** `standard` (Full Audit Mode)
* **Objetivo:** `Z:\Cerebro` (`event-driven-knowledge-graph` v1.1.0)
* **Referencia de Código:** `82cc1c60d2076ade130fedbd8c9cf1dcf0ef4586` (worktree con refactorización modular activa en `src/core/`, `src/modules/`, `scripts/remodel/`)
* **Alcance Revisado:** API HTTP (`src/index.js`), núcleo (`src/core/`), memoria episódica y RAG (`src/modules/memory/`), reconciliación e infraestructura (`src/modules/reconciler/`, `src/modules/infra/`), clientes MCP/Hooks (`src/mcp/`, `src/hooks/`), pipeline de remodelación (`scripts/remodel/`) y contenedorización (`Dockerfile`).
* **Política de Ejecución:** `sandboxed-source-and-local-only` (inspección estática profunda en solo lectura; sin ejecución de exploits contra despliegues vivos).
* **Verificación Independiente:** Todos los candidatos y controles fueron verificados de forma independiente por el subagente `verifier-indep` (`3403dd26-cec2-4ea2-9fc0-3bfdccb7413b`).

---

## 2. Resumen Ejecutivo de Postura de Seguridad

`EventDriven-Knowledge-Graph` presenta una arquitectura modular clara y destaca por controles sólidos en dos piezas sensibles: consultas SQLite parametrizadas (`cognitiveStore.js`) y redacción de secretos/notas privadas (`scripts/remodel/lib/sanitizer.js`). Sin embargo, la auditoría reveló **7 vulnerabilidades confirmadas** (**2 de severidad Alta**, **4 de severidad Media** y **1 de severidad Baja**) en fronteras de autenticación, ejecución de procesos, aislamiento de rutas del sistema de archivos, contexto devuelto a agentes IA y empaquetado Docker:

1. **Ejecución Arbitraria de Binarios y Escape de Bóveda en Ciclo de Herramientas (`HIGH`):** `POST /api/v1/memory/infra-event` acepta entradas `hostBins` sin restringir directorios confiables y `toolLifecycleService.js` invoca `execSync(\`${execBinPath} --help...\`)` en `/bin/sh`, permitiendo ejecución arbitraria de binarios/comandos. Adicionalmente, la categoría devuelta por Ollama (`categoria_sugerida`) no valida traversal (`../`), permitiendo escribir archivos `.md` arbitrarios fuera de `OPERACIONES/Herramientas`.
2. **Fallo Abierto (*Fail-Open*) de Autenticación y Fuga de Ruta en `/health` (`HIGH`):** `authGuard` deja pasar todas las peticiones sin credenciales cuando `API_KEY` está vacía (`if (!API_KEY) return next()`), usa comparación no constant-time (`===`) y expone `VAULT_PATH` públicamente en `GET /health`.
3. **Ejecución de Contenedor como `root` y Git Wildcard (`MEDIUM`):** El `Dockerfile` omite `USER 1000` antes de `CMD`, corriendo por defecto como `root`, y configura `git config --system --add safe.directory '*'` desactivando globalmente la protección de propiedad de repositorios Git.
4. **Inyección de Prompt Indirecta hacia `ephemeralMessage` y Umbral Multimedia Reducido (`MEDIUM`):** `preInvocationController` inyecta fragmentos de Bóveda y notas de `Media/` en el contexto del agente sin neutralizar etiquetas de control (`<SYSTEM_MESSAGE>`, `<USER_REQUEST>`), y el umbral mínimo efectivo en código para `Media/` es `0.58` en lugar de `0.78` documentado.
5. **Evasión de Inmunidad y Path Traversal en Purga de Proyectos (`MEDIUM`):** En `resolveProjectDecision` (`approve_purge`), `isImmuneNotePath` evalúa prefijos sin canonicalizar `..` ni comprobar contención con `path.resolve` antes de mover o eliminar archivos del sistema.
6. **Sondeo de Rutas Arbitrarias e Inyección Shell en Anclas YAML (`MEDIUM`):** `resolveAliasPath` permite rutas absolutas o escapes con `..`, y `reconcilerService.js` interpola el destino en `execSync(\`git -C "${target}" ...\`)` mediante shell `/bin/sh` en lugar de `execFileSync`.
7. **Interpolación SQL en Predicados LanceDB (`LOW`):** `vectorStore.js` construye filtros `.delete(...)` y `.where(...)` interpolando `chat_uuid`, `categoryFilter`, `files_touched` y `step_id` únicamente con escape de comillas simples, sin allowlists de formato ni enteros seguros centralizados.

---

## 3. Matriz de Hallazgos Confirmados

| Severidad | Fingerprint | Título | Superficie / Límite |
|---|---|---|---|
| **HIGH** | `cerebro-tool-lifecycle-arbitrary-binary-exec-and-category-path-traversal` | Ejecución vía `hostBins` en `execSync` y Path Traversal en `categoria_sugerida` | `POST /infra-event` → Shell / Sistema de Archivos |
| **HIGH** | `cerebro-authguard-fail-open-and-health-disclosure` | Autenticación Fail-Open (`!API_KEY`), Comparación `===` y Fuga en `/health` | Frontera HTTP `:3100` |
| **MEDIUM** | `cerebro-dockerfile-missing-user-root-execution-and-safe-directory-wildcard` | Contenedor sin `USER 1000` (UID 0) y `git safe.directory '*'` | Aislamiento Contenedor / Host |
| **MEDIUM** | `cerebro-indirect-prompt-injection-ephemeral-rag-and-media` | Prompt Injection Indirecto en `ephemeralMessage` y Umbral Media `0.58` | Frontera de Datos → Contexto LLM |
| **MEDIUM** | `cerebro-project-purge-path-traversal-and-immunity-bypass` | Path Traversal y Evasión de Inmunidad en `approve_purge` | Control de Purga / Sistema de Archivos |
| **MEDIUM** | `cerebro-reconciler-anchor-arbitrary-path-probing-and-git-shell-injection` | Sondeo de Rutas y `execSync` Git con Interpolación en Anclas YAML | Frontmatter Vault → Host OS / Git |
| **LOW** | `cerebro-vectorstore-lancedb-filter-string-interpolation` | Interpolación Manual de Filtros SQL en LanceDB sin Validación de Formato | API / Controlador → LanceDB |

---

## 4. Declaración de Cobertura y Controles Verificados
No existía una auditoría previa en `Z:\Cerebro\.audit\`. Se evaluaron **9 unidades de cobertura** en el libro mayor [`coverage-ledger.json`](file:///Z:/Cerebro/.audit/coverage-ledger.json):
* **7 unidades** con hallazgos confirmados (`status: "candidate"`, vinculadas 1:1 a los fingerprints validados en [`findings.json`](file:///Z:/Cerebro/.audit/findings.json)).
* **2 unidades cubiertas sin hallazgos** (`status: "covered"`):
  - `scripts/remodel/lib/sanitizer.js`: Exclusión efectiva de `VIDA/`, `_Reportes/`, `private`/`sensitive` y redacción en memoria de credenciales/IPs.
  - `src/modules/memory/cognitiveStore.js`: Consultas SQLite parametrizadas (`?`) y sanitización de consultas FTS5 (`sanitizeFtsQuery`).
* **Fuera de verificación en vivo:** Pruebas de comportamiento dinámico contra el parser DataFusion de `@lancedb/lancedb` y configuración externa de `docker-compose.yml` en producción (documentado en [`NEEDS-VALIDATION.md`](file:///Z:/Cerebro/.audit/NEEDS-VALIDATION.md)).
