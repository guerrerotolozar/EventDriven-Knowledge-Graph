---
name: cerebro-preflight
description: >-
  Razonamiento técnico pre-modificación ("pre-flight") exclusivo para Antigravity en @cerebro (Z:\Cerebro).
  Úsala SIEMPRE antes de diseñar o modificar lógica de memoria, RAG/FTS5/embeddings/grafos,
  LinTS/bandits/rewards, evaluaciones/métricas, ciclo de vida de proyectos/herramientas,
  hooks, MCP o seguridad en Arturo-Cerebro. NO la actives en cambios cosméticos, copy/logs o CRUD trivial.
---

# Cerebro Pre-Flight (Descubrimiento Progresivo sobre `Z:\Cerebro\.judges\`)

Copia global sincronizada con `Z:\Cerebro\.agents\skills\cerebro-preflight\SKILL.md` para que Antigravity la descubra automáticamente tanto desde `c:\Servidor\Arturo` como desde `Z:\Cerebro`.

## Cuándo SÍ y cuándo NO usarla

- **SÍ activar:** cambios o diseños que toquen `linTS.js`, `cognitiveStore.js`, `memoryService.js`, `vectorStore.js`, `toolLifecycleService.js`, `projectLifecycleService.js`, `reconcilerService.js`, `agyLifecycleHook.js`, `memoryController.js`, `src/mcp/`, `vaultFs.js`, `index.js` (auth/seguridad) o `scripts/remodel/` en `Z:\Cerebro`.
- **NO activar:** cambios cosméticos, formateo, textos/README, comentarios, logs informativos o CRUD trivial sin impacto en memoria, IR, bandits, evals o seguridad.

## Procedimiento obligatorio (Descubrimiento Progresivo)

**Regla de higiene de contexto:** Nunca leas los 4 archivos `.judges/JUDGE_*.md` completos con `read_file`. Usa siempre `Z:/Cerebro/scripts/judgesTool.js` (`check-scope` → `search` → `describe`) para traer solo las reglas exactas que aplican.

### Paso 1 — Verificar alcance (`check-scope`)
```bash
node Z:/Cerebro/scripts/judgesTool.js check-scope --files "<ruta1,ruta2>" --topic "<resumen corto>"
```
- Si devuelve `Pre-flight requerido: NO`, detén esta skill y continúa normalmente.

### Paso 2 — Descubrir jueces y números de regla (`search`)
```bash
node Z:/Cerebro/scripts/judgesTool.js search --files "<ruta1,ruta2>" --topic "<palabras clave técnicas>"
```
- Si el catálogo crece con nuevos jueces o ADRs en `.judges/`, consulta `node Z:/Cerebro/scripts/judgesTool.js list`.

### Paso 3 — Cargar solo las reglas aplicables (`describe`)
```bash
node Z:/Cerebro/scripts/judgesTool.js describe --judge <judge_id> --rules <lista_o_rangos> --compact
```
- Respeta siempre las **Exenciones** locales documentadas (`JUDGE_3 #1/#4` FTS5 nativo, `JUDGE_4 #7` `note_id` relativos sanitizados, `JUDGE_1 #3` modelos no neuronales).

## Veredicto Pre-Flight (antes de tocar `src/`)

Entrega una tabla binaria concisa (**sin escalas 1–5**, `JUDGE_1 #7`):

| Archivo / Hallazgo | Regla Aplicable | Estado (`Pass` / `Fail` / `Exento`) | Causa raíz o cambio exigido |
| :--- | :--- | :--- | :--- |

- Si existe algún **`Fail`**, el diseño debe resolverlo explícitamente e incluir una **verificación de estado final en código** (`JUDGE_1 #13`, tests deterministas con `node --test`).
