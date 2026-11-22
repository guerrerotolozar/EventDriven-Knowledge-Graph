# Arquitectura de Seguridad — EventDriven-Knowledge-Graph (`Z:\Cerebro`)

## 1. Visión General del Sistema
`EventDriven-Knowledge-Graph` (`Z:\Cerebro`) constituye el motor de memoria episódica determinista, grafo de conocimiento Obsidian/Dataview y reconciliador de infraestructura de Arturo. Se ejecuta como servicio HTTP Express en el puerto `3100` (contenedor Linux `Arturo-Cerebro`), acompañado por clientes locales puros (MCP Stdio y Hooks de ciclo de vida de Antigravity) y pipelines CLI offline de remodelación cognitiva (`scripts/remodel/`).

### Componentes Principales
* **Servidor HTTP Express (`src/index.js`, puerto `3100`):** Expone `GET /health` y 12 rutas bajo `/api/v1/memory/*` protegidas por `authGuard`. Inicia el backfill inicial SQLite FTS5, el observador de infraestructura y un bucle de sincronización incremental de Bóveda cada 45 segundos.
* **Núcleo de Configuración y Almacenamiento (`src/core/`):**
  - `env.js`: Resolución multiplataforma Windows/Linux de raíces (`ROOTS`: `@cerebro`, `@api`, `@servidor`, `@bot`, `@whisper`, `@webapps`, `@uni`) y umbrales RAG/Ollama.
  - `vaultFs.js`: Bootstrap de estructura (`NUCLEO`, `OPERACIONES`, `VIDA`, `Media`), lecturas recursivas y locks en memoria (`withFileLock`).
  - `vectorStore.js`: Cliente embebido `@lancedb/lancedb` para tablas `arturo_episodic` y `arturo_vault`, embeddings vía Ollama (`/api/embed`) y compactación periódica.
* **Micro-Monolito de Memoria (`src/modules/memory/`):**
  - `memoryController.js` & `memoryService.js`: Gestión determinista de `COMMIT`/`UNDO` por `step_id`, recuperación híbrida (Vectorial + SQLite FTS5 + 1-hop Hebbiano + LinTS Bandit) y cruce con `Media/`.
  - `cognitiveStore.js` & `linTS.js`: Base SQLite WAL (`cognitive.db`) con consultas preparadas para `access_log`, `hebbian_edges`, `injection_ledger`, `prospective_items` y `fts_notes`.
* **Motores Autónomos (`src/modules/reconciler/` & `src/modules/infra/`):**
  - `infraWatcherService.js`: Stream de eventos Docker vía `docker-proxy:2375`, watchers inotify/FS y receptor `POST /api/v1/memory/infra-event`.
  - `reconcilerService.js` & `toolLifecycleService.js`: Reconciliación de anclas YAML en notas, catálogo de modelos Ollama y reconstrucción de fichas de herramientas del host.
  - `projectLifecycleService.js`: Evaluación de vitalidad Noisy-OR de proyectos y resolución humana (`keep_alive`, `extract_concepts_only`, `approve_purge`).
* **Clientes Externos y Remodelación (`src/mcp/server.js`, `src/hooks/agyLifecycleHook.js`, `scripts/remodel/`):** Clientes HTTP puros hacia `CEREBRO_API_URL` con `x-arturo-key`, y pipeline offline hacia `GeminiBrowser` con sanitización en memoria (`sanitizer.js`).

---

## 2. Diagrama de Superficies y Fronteras de Confianza

```
[ Clientes Agente / Hooks / Host Feeder ]
   ├── Antigravity Hooks (src/hooks/agyLifecycleHook.js)  ──HTTP/x-arturo-key──┐
   ├── Servidor MCP Stdio (src/mcp/server.js)              ──HTTP/x-arturo-key──┤
   └── Host Feeder / Scripts externos                      ──HTTP POST──────────┤
                                                                                ▼
══════════════════════════ FRONTERA 1: API HTTP (:3100) ═══════════════════════════
   [ Express (src/index.js) ]
     ├── GET /health (Sin authGuard -> filtra VAULT_PATH)
     └── /api/v1/memory/* ──► authGuard (FAIL-OPEN si !API_KEY)
                                    │
          ┌─────────────────────────┼─────────────────────────┐
          ▼                         ▼                         ▼
[ Memory & RAG ]          [ Infra & Tool Lifecycle ]  [ Project Lifecycle ]
 • vectorStore.js          • infraWatcherService.js    • projectLifecycleService.js
   (LanceDB string interp)   (hostBins sin allowlist)    (approve_purge -> rename/unlink)
 • preInvocationController • toolLifecycleService.js   • reconcilerService.js
   (ephemeralMessage sin     (execSync + traversal       (anclas -> execSync git -C)
    escape hacia el Agente)   en categoria_sugerida)
          │                         │                         │
          ▼                         ▼                         ▼
══════════════════════════ FRONTERA 2: AI / CONTENEDOR / HOST ════════════════════
 • Ollama (:11434) — Embeddings + Inferencia de fichas de herramientas
 • Docker Container (Dockerfile sin USER 1000 -> UID 0 + git safe.directory '*')
 • Sistema de archivos Host / Bóveda Markdown (VAULT_PATH) + SQLite (cognitive.db)
```

---

## 3. Activos Críticos y Controles Existentes
* **Bóveda Markdown (`VAULT_PATH`):** Contiene conocimiento troncal (`NUCLEO/`, `OPERACIONES/Conceptos/`, `OPERACIONES/Herramientas/`), notas personales (`VIDA/`), transcripciones multimedia (`Media/`) y bitácoras de proyectos.
* **Bases de Datos:** `cognitive.db` (SQLite con consultas parametrizadas y FTS5 sanitizado en `cognitiveStore.js`) y `lancedb_data/` (LanceDB embebido).
* **Controles Positivos Verificados:**
  - `scripts/remodel/lib/sanitizer.js`: Excluye `VIDA/`, `_Reportes/` y notas con `private: true`/`sensitive: true`, y redacta en memoria llaves PEM, tokens (`sk-`, `ghp_`, `AIza`, `Bearer`), IPs privadas y credenciales antes de enviar contexto a GeminiBrowser.
  - `src/modules/memory/cognitiveStore.js`: Todas las sentencias SQLite utilizan `db.prepare(...)` con placeholders `?` y `sanitizeFtsQuery` neutraliza la sintaxis MATCH de FTS5.
