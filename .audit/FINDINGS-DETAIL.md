# Detalle Técnico de Hallazgos — `Z:\Cerebro`

---

### 1. [HIGH] `cerebro-tool-lifecycle-arbitrary-binary-exec-and-category-path-traversal`
* **Ubicación:** `src/modules/infra/infraWatcherService.js` (Líneas 562–582, 1104–1121, 1190–1250) y `src/modules/reconciler/toolLifecycleService.js` (Líneas 176–190, 490–555).
* **Causa Raíz:** `procesarEventoHostFeeder` acepta objetos `hostBins` arbitrarios desde `POST /api/v1/memory/infra-event` sin restringir `item.ruta` a directorios binarios confiables, los guarda en `host_infra_cache.json` y dispara `ejecutarAuditoriaHerramientasInterna`, donde se ejecuta `execSync(\`${execBinPath} --help 2>&1 | head -n 35\`)` vía `/bin/sh`. Adicionalmente, `parsed.categoria_sugerida` (de Ollama) no se valida ni sanea antes de pasar a `path.join(TOOLS_ROOT, categoriaFinal)` y `fs.writeFileSync`.
* **Solución Mínima Efectiva:**
  1. Validar `item.ruta` en `procesarEventoHostFeeder` y `descubrirBinariosHost` contra una lista blanca estricta de prefijos binarios (`/usr/local/bin/`, `/usr/bin/`, `/bin/`, `/home/ronald/.local/bin/`, `/home/ronald/.cargo/bin/`, `/home/ronald/go/bin/`) sin `..` ni metacaracteres, aplicar `ignorados` sobre el basename de la ruta y usar `execFileSync(execBinPath, ['--help'], { ... })`.
  2. Validar `categoriaFinal` contra `^[a-zA-Z0-9 áéíóúÁÉÍÓÚñÑ_-]+$` y verificar contención estricta de `targetDir` y `targetFile` dentro de `path.resolve(TOOLS_ROOT)`.

---

### 2. [HIGH] `cerebro-authguard-fail-open-and-health-disclosure`
* **Ubicación:** `src/index.js` (Líneas 31–55) y `src/core/env.js` (Línea 87).
* **Causa Raíz:** `authGuard` ejecuta `if (!API_KEY) return next();` fallando abierto si la variable de entorno `API_KEY` está vacía o no configurada. La comparación de tokens usa `===` (susceptible a timing side-channel) y `GET /health` sin autenticación expone `VAULT_PATH`.
* **Solución Mínima Efectiva:**
  1. Fallar cerrado (`503 Service Unavailable`) en `authGuard` cuando `!API_KEY` (salvo habilitación explícita de modo test aislado) y validar credenciales mediante `crypto.timingSafeEqual` sobre hashes SHA-256 de longitud fija.
  2. Retirar `vault: VAULT_PATH` de la respuesta de `GET /health`.

---

### 3. [MEDIUM] `cerebro-dockerfile-missing-user-root-execution-and-safe-directory-wildcard`
* **Ubicación:** `Dockerfile` (Líneas 24–45).
* **Causa Raíz:** Tras `RUN chown -R 1000:1000 /app` (línea 38), el `Dockerfile` no declara `USER 1000:1000` (o `USER node`), por lo que cualquier contenedor lanzado desde la imagen sin override externo corre Node.js como UID 0 (`root`). Asimismo, `git config --system --add safe.directory '*'` desactiva globalmente la verificación de propiedad de repositorios Git.
* **Solución Mínima Efectiva:** Añadir `USER 1000:1000` después de `chown` en el `Dockerfile` y sustituir `safe.directory '*'` por rutas declaradas o flags acotados en runtime.

---

### 4. [MEDIUM] `cerebro-indirect-prompt-injection-ephemeral-rag-and-media`
* **Ubicación:** `src/modules/memory/memoryController.js` (Líneas 73–104), `src/modules/memory/memoryService.js` (Líneas 54, 458–487, 678), `src/modules/reconciler/projectLifecycleService.js` (Líneas 755–764), `src/core/env.js` (Línea 86) y `.env.example` (Línea 30).
* **Causa Raíz:** Los fragmentos recuperados de la Bóveda y `Media/` (y avisos `lifecycleNotice`) se interpolan en `injectSteps[].ephemeralMessage` sin neutralizar etiquetas estructurales del harness (`<SYSTEM_MESSAGE>`, `<USER_REQUEST>`) ni delimitar los bloques como datos no confiables. En paralelo, el umbral mínimo de similitud de `Media/` en código es `0.58` (y `0.38` en `.env.example`) frente al `0.78` documentado.
* **Solución Mínima Efectiva:** Sanitizar etiquetas XML/de control y saltos de línea en `formatearBloqueContexto` y `consumeEphemeralLifecycleNotice`, encerrando el contenido recuperado como datos pasivos, y alinear el umbral por defecto `MEDIA_SIMILARITY_THRESHOLD` / `MIN_MEDIA_SIMILARITY` a `0.78`.

---

### 5. [MEDIUM] `cerebro-project-purge-path-traversal-and-immunity-bypass`
* **Ubicación:** `src/modules/reconciler/projectLifecycleService.js` (Líneas 53–55, 129–140, 581, 675–695) y `src/modules/memory/memoryController.js` (Líneas 269–291).
* **Causa Raíz:** `normalizePath` no colapsa segmentos `..`, permitiendo que rutas como `OPERACIONES/Proyectos/../../NUCLEO/nota.md` o `../../package.json` pasen `isImmuneNotePath(noteId)` y entren a `path.join(vaultPath, ...noteId.split('/'))` seguido de `fs.renameSync` / `fs.unlinkSync` en `approve_purge`.
* **Solución Mínima Efectiva:** Normalizar con `path.posix.normalize`, rechazar cualquier ruta con segmentos `..` o no perteneciente a `OPERACIONES/Proyectos/` (o fuera de `path.resolve(vaultPath)`), y validar contención con `path.resolve` + `fs.realpathSync` antes de mover o borrar archivos.

---

### 6. [MEDIUM] `cerebro-reconciler-anchor-arbitrary-path-probing-and-git-shell-injection`
* **Ubicación:** `src/core/env.js` (Líneas 44–53) y `src/modules/reconciler/reconcilerService.js` (Líneas 12, 314–356).
* **Causa Raíz:** `resolveAliasPath` acepta cualquier ruta absoluta o escape `..` fuera de `ROOTS`, y `verificarAnclasNota` pasa `target` entre comillas dobles a `execSync(\`git -C "${target}" log ...\`)` vía `/bin/sh`, permitiendo sustitución de comandos si una ruta en disco contiene `$(...)`/backticks y exponiendo sondeo de existencia de rutas arbitrarias del host (`fs.existsSync`).
* **Solución Mínima Efectiva:** Reemplazar `execSync` por `execFileSync('git', ['-C', target, 'log', '-n', '1', '--date=short', '--format=%h (%ad): %s'], ...)` tras confirmar `isDirectory()`, y validar en `resolveSafeAnchorPath` que toda ruta resuelta quede estrictamente dentro de las raíces permitidas en `ROOTS`.

---

### 7. [LOW] `cerebro-vectorstore-lancedb-filter-string-interpolation`
* **Ubicación:** `src/core/vectorStore.js` (Líneas 212–213, 231–234, 253–259, 300–302, 319–320, 365, 370, 405).
* **Causa Raíz:** Las cláusulas `.where(...)` y `.delete(...)` de LanceDB interpolan `chat_uuid`, `categoryFilter`, `files_touched` y `step_id` mediante plantillas de texto con `.replace(/'/g, "''")`, sin validar formato de identificadores ni `Number.isSafeInteger` dentro de `vectorStore.js`.
* **Solución Mínima Efectiva:** Centralizar un helper `quoteSqlLiteral` que rechace bytes de control/nulos, validar `Number.isSafeInteger` para índices de paso, restringir categorías a una lista blanca enum y validar el formato estricto de `chat_uuid` (`^[a-zA-Z0-9._:-]{1,128}$`).
