# 🧠 EventDriven-Knowledge-Graph

> **Deterministic Episodic Memory & Event-Driven Knowledge Graph for Autonomous AI Coding Agents.**  
> Powered by **LanceDB** (Embedded Vector Store), **Obsidian/Markdown** (Dataview Knowledge Graph) & **Native Antigravity MCP + Lifecycle Hooks**.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-green.svg)](https://nodejs.org/)
[![LanceDB](https://img.shields.io/badge/LanceDB-Rust%20Engine-orange.svg)](https://lancedb.github.io/lancedb/)
[![Antigravity Ready](https://img.shields.io/badge/Antigravity-MCP%20%2B%20Hooks-purple.svg)]()

---

## 🎯 Why Traditional RAG Fails Coding Agents

When autonomous AI agents (Antigravity, Claude Code, Cursor) work on multi-turn engineering sessions:
1. **The LLM State Bottleneck:** Asking a local LLM to summarize and structure database records on every turn causes GPU queuing, slow round-trips, and broken JSON schemas.
2. **The "No-Undo" Poisoning:** Traditional RAG is append-only. When a developer rewinds a chat turn or reverts code, stale hallucinations remain trapped in the vector store.
3. **Temporal Blindness:** Standard vector search ranks solely by cosine similarity, treating an obsolete note from 6 months ago with the same weight as an edit made 2 minutes ago.

---

## ⚡ The Solution: Micro-Monolith Architecture + Mathematical Time-Decay

* **Modular Micro-Monoliths (`src/core/` + `src/modules/`):**
  * `src/core/`: Single-source configuration (`env.js`), thread-safe vault & Markdown locking (`vaultFs.js`), and unified Linux LanceDB storage with compaction (`vectorStore.js`).
  * `src/modules/memory/`: Episodic commit/rollback engine, hybrid Time-Decay RAG + `Media/` cross-pollination, incremental Vault indexer, and HTTP controllers (`memoryService.js`, `memoryController.js`).
  * `src/modules/reconciler/`: Living truth reconciliation (`reconcilerService.js`) and tool lifecycle auditing with structural quality & Ollama documentation (`toolLifecycleService.js`).
  * `src/modules/infra/`: Event-driven Docker, host-feeder, and directory watcher (`infraWatcherService.js`, zero LLMs / zero VRAM).
* **100% Deterministic Extraction:** Consumes turn metadata (`chat_uuid`, `step_id`, `files_touched`, `user_prompt`, `assistant_summary`) directly in Node.js without an intermediate LLM.
* **Vector Algebra + Rust Storage:** Uses `qwen3-embedding:8b` over a single authoritative LanceDB store on La Torre (Linux NVMe), eliminating Windows/Linux split-brain.
* **Automatic Undo via `step_id`:** Rewinding a session triggers a deterministic rollback in both LanceDB (`DELETE WHERE chat_uuid = X AND step_id > rollback_step`) and the corresponding Markdown project log.
* **Hybrid Time-Decay Ranking:**
  $$\text{Score} = (0.55 \cdot \text{CosineSimilarity}) + \left(0.30 \cdot e^{-0.02 \cdot \Delta t_{\text{hours}}}\right) + (0.15 \cdot \text{Importance})$$
* **Media Cross-Pollination (`Media/`):** Runs a parallel vector query against transcribed video/reel notes and injects inspiration when $\text{CosineSimilarity} \ge 0.78$.
* **Zero-Config Vault Bootstrap:** Automatically ensures a clean, Dataview-ready Markdown vault (`NUCLEO/`, `OPERACIONES/`, `VIDA/`, `Media/`, and `000 - Índice Maestro.md`) on startup.

---

## 🔌 Native Antigravity Integration (Pure HTTP Clients)

Both the MCP server and the lifecycle hooks act as **100% pure HTTP clients** against `Arturo-Cerebro` (`CEREBRO_API_URL`, authenticated via `x-arturo-key`), with no local LanceDB fallbacks on client workstations.

### 1. MCP Server (`src/mcp/server.js`)
Exposes 5 tools directly to Antigravity, Claude Code, or Cursor over `stdio`:
* `memory_retrieve_context`: Hybrid Time-Decay search + `Media/` inspiration cross-pollination.
* `memory_sync_turn`: Deterministic `COMMIT` or `UNDO` by `step_id`.
* `memory_sync_vault`: Incremental Markdown vault indexer.
* `memory_status`: Live vector store metrics.
* `memory_run_brain_cycle`: On-demand Brain reconciliation cycle (Vault index, model catalog, and tool lifecycle audit).

```json
{
  "mcpServers": {
    "arturo-knowledge-graph": {
      "command": "node",
      "args": ["/path/to/EventDriven-Knowledge-Graph/src/mcp/server.js"]
    }
  }
}
```

### 2. Zero-Click Lifecycle Hooks (`src/hooks/agyLifecycleHook.js`)
* **`PreInvocation` (`agyLifecycleHook.js pre`):** Automatically detects if you rewound/undid a message in the Antigravity UI by comparing `transcript.jsonl`'s max `step_index` against LanceDB, rolls back stale steps, and injects relevant Time-Decay memories as an `ephemeralMessage`.
* **`Stop` (`agyLifecycleHook.js stop`):** Extracts modified files and turn summaries from `transcript.jsonl` when a turn completes and commits them to LanceDB + Obsidian Dataview logs via HTTP.

---

## 🚀 Quickstart

```bash
git clone https://github.com/guerrerotolozar/EventDriven-Knowledge-Graph.git
cd EventDriven-Knowledge-Graph
npm install
cp .env.example .env
```

Run the test suite, start the MCP bridge, or launch the HTTP server:
```bash
npm test
npm start
npm run dev
npm run mcp
```

---

## 🛡️ Auditoría de Seguridad Independiente (Full Audit Mode)

Este repositorio cuenta con un registro base de auditoría de seguridad profunda ejecutada mediante la skill `security-audit` (`standard` profile) con verificación de doble ciego por subagente verificador independiente (`verifier-indep`).

* **Artefactos y Trazabilidad Validada:** [`.audit/`](.audit/) (`findings.json`, `coverage-ledger.json`, `REPORT.md`, `FINDINGS-DETAIL.md`, `architecture.md`, `NEEDS-VALIDATION.md`).
* **Postura Inicial Auditada (7 Hallazgos Confirmados: 2 High, 4 Medium, 1 Low):**
  * **High:** Ejecución arbitraria de binarios en `toolLifecycleService.js` (`hostBins` → `execSync`) / Path Traversal en `categoria_sugerida`, y fallo abierto (*fail-open*) de `authGuard` (`!API_KEY`) con fuga de `VAULT_PATH` en `/health`.
  * **Medium:** Contenedor sin `USER 1000:1000` y `git safe.directory '*'` en `Dockerfile`; prompt injection indirecto hacia `ephemeralMessage` con umbral `Media/` en `0.58`; evasión de inmunidad en `approve_purge` (`projectLifecycleService.js`); sondeo/inyección `execSync` en anclas de `reconcilerService.js`.
  * **Low:** Interpolación SQL manual en predicados LanceDB dentro de `vectorStore.js`.
* **Controles Defensivos Verificados Sin Hallazgos (`covered`):** Redacción de secretos y exclusión de `VIDA/` en `scripts/remodel/lib/sanitizer.js`, y consultas SQLite parametrizadas + `sanitizeFtsQuery` en `src/modules/memory/cognitiveStore.js`.
