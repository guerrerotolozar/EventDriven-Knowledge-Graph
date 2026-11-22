/**
 * tests/infraEventWatcher.test.js
 *
 * Pruebas unitarias deterministas (sin tocar la Bóveda real ni Ollama):
 * - Separación de identidades:
 *     1) Mapa_Directorios_y_Espacio_Servidor.md -> Disco /, Árbol y Pesos reales (sin inventario de binarios)
 *     2) Hardware y Servidores.md -> Hardware físico, servicios y Topología Docker Viva (sin pesos volátiles de disco)
 * - Auto-reparación de Secciones 1, 2 y 3 si se perdieron + rechazo de pesos inválidos (ej. [[Wikilinks]])
 * - Escritura atómica anti-trashing (ignora cambios que solo varían timestamp)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    formatHumanBytes,
    formatDockerPorts,
    resolveComposeEcosystem,
    renderMapaDirectorios,
    renderHardwareServidores,
    atomicWriteIfMeaningfulChange
} = require('../src/modules/infra/infraWatcherService');

const FIXTURE_MAPA_ANTIGUO = `---
id: sistema.mapa_directorios_y_espacio_servidor
tipo: sistema
vectorizar: false
resumen: "Mapa determinista"
estado: produccion
actualizado: 2026-11-06
---

# Mapa de Directorios y Espacio del Servidor (Desde \`/\`)

> [!NOTE]
> **Nota de Infraestructura en Texto Plano (\`vectorizar: false\`):** Viejo texto.

---

## 1. Estado Global del Almacenamiento (\`/\`)

| Punto de Montaje | Capacidad Total | Espacio Usado | Espacio Libre | Uso (%) | Auditoría Interactiva |
|---|---|---|---|---|---|
| \`/\` (SSD Principal Torre) | **233G** | **155G** | **67G** | **70%** | Auditable con [[ncdu]] (\`sudo ncdu -x /\`) |

---

## 2. Árbol Estructural de Directorios Útiles (Desde Raíz \`/\`)

\`\`\`text
/ (Raíz del Servidor Ubuntu — 232.64 GB Total | 77.29 GB Libres)
├── /etc/wolf/
\`\`\`

---

## 3. Mapa de Directorios Clave y Vínculos en la Bóveda

| Ruta Absoluta en la Torre | Nodo en Bóveda (\`[[Wikilink]]\`) | Rol en la Infraestructura |
|---|---|---|
| \`/home/ronald/ARTURO/API\` | [[Arturo]] | Viejo |

---

## 4. Herramientas CLI y Utilidades del Servidor Documentadas

### Binarios CLI Útiles Detectados en el Servidor
| Binario | Ruta en Host | Nota Documentada | Comando Rápido |
|---|---|---|---|
| \`bash\` | \`/usr/bin/bash\` | [[bash]] | \`bash --help\` |

<!-- auto:begin -->
actualizado_por_evento: 2026-11-10 06:56:27
<!-- auto:end -->
`;

const FIXTURE_HW_ANTIGUO = `---
id: sistema.hardware_y_servidores
tipo: sistema
---

# Hardware y Servidores

### 2.1. Referencias Cruzadas de Infraestructura
- **Almacenamiento \`/\`:** [[Mapa_Directorios_y_Espacio_Servidor]]

### 3. Topologia Docker Viva (Inspeccionada de los \`docker-compose.yml\` del servidor)
| Ecosistema | Contenedor | Imagen / Build | Puertos Expuestos |
|---|---|---|---|
| Arturo Core | \`Arturo-Api\` | \`arturo_api\` | \`127.0.0.1:3000:3000\` |

### 4. Dispositivos Clientes e IoT
- X

## Decisiones y restricciones
- **Nivel 1.5 (Actual):** corriendo \`gemma4:12b-it-qat\`, \`bonsai-2:9b\` y \`qwen3-embedding:8b\`.

<!-- auto:begin -->
## Estado verificado
verificado: 2026-11-15 | anclas_resueltas: 4/4 | embedding_activo: qwen3-embedding:8b (4096d)
<!-- auto:end -->
`;

test('1. Helpers de formato de bytes, puertos Docker y ecosistema Compose', () => {
    assert.equal(formatHumanBytes(0), '0B');
    assert.equal(formatHumanBytes(14 * 1024 ** 3), '14G');
    assert.equal(formatHumanBytes(672 * 1024 ** 2), '672M');

    const ports = formatDockerPorts([
        { IP: '127.0.0.1', PublicPort: 3100, PrivatePort: 3100, Type: 'tcp' },
        { IP: '::', PublicPort: 3100, PrivatePort: 3100, Type: 'tcp' }
    ]);
    assert.equal(ports, '`127.0.0.1:3100->3100/tcp`');
    assert.equal(formatDockerPorts([]), '`interno`');

    assert.equal(resolveComposeEcosystem({ Labels: { 'com.docker.compose.project': 'arturo' } }), 'Arturo Core');
    assert.equal(resolveComposeEcosystem({ Labels: { 'com.docker.compose.project': 'mi_nuevo_stack' } }), 'mi_nuevo_stack');
});

test('2. renderMapaDirectorios actualiza disco, árbol y pesos IN-PLACE sin inventario duplicado de binarios', () => {
    const state = {
        disk: {
            totalHuman: '233G',
            usedHuman: '160G',
            freeHuman: '73G',
            pct: '69%',
            totalGbExact: '232.64 GB',
            freeGbExact: '73.10 GB'
        },
        activeBuckets: [
            '/etc/wolf',
            '/var/lib/docker',
            '/home/ronald/ARTURO',
            '/home/ronald/ARTURO/API',
            '/home/ronald/ARTURO/BotTrading',
            '/home/ronald/ARTURO/NuevoServicio'
        ],
        buckets: {
            '/etc/wolf': '14.5G',
            '/var/lib/docker': '12G',
            '/home/ronald/ARTURO': '13.5G',
            '/home/ronald/ARTURO/API': '680M',
            '/home/ronald/ARTURO/BotTrading': '[[Corrupto]]', // Valor corrupto debe caer a N/A
            '/home/ronald/ARTURO/NuevoServicio': '240M',
            '/home/ronald/ARTURO/HermesAgent': '5G' // Borrado -> no está en activeBuckets, NO debe aparecer
        },
        lastTrigger: 'fs:arturo_api'
    };

    const rendered = renderMapaDirectorios(FIXTURE_MAPA_ANTIGUO, state, null, null, new Date('2026-11-15T13:00:00Z'));

    assert.doesNotMatch(rendered, /Binarios CLI Útiles Detectados/);
    assert.doesNotMatch(rendered, /## 4\. Herramientas CLI/);
    assert.doesNotMatch(rendered, /\*\*67G\*\*/);
    assert.doesNotMatch(rendered, /\| `\[\[Corrupto\]\]` \|/);
    assert.doesNotMatch(rendered, /HermesAgent/);

    assert.match(rendered, /\|\s*`\/`\s*\(SSD Principal Torre\)\s*\|\s*\*\*233G\*\*\s*\|\s*\*\*160G\*\*\s*\|\s*\*\*73G\*\*\s*\|\s*\*\*69%\*\*/);
    assert.match(rendered, /232\.64 GB Total \| 73\.10 GB Libres/);
    assert.match(rendered, /\|\s*`\/etc\/wolf`\s*\|\s*`14\.5G`\s*\|/);
    assert.match(rendered, /\|\s*`\/var\/lib\/docker`\s*\|\s*`12G`\s*\|/);
    assert.match(rendered, /\|\s*`\/home\/ronald\/ARTURO\/BotTrading`\s*\|\s*`N\/A`\s*\|\s*\[\[Bot_Trading\]\]/);
    assert.match(rendered, /\|\s*`\/home\/ronald\/ARTURO\/NuevoServicio`\s*\|\s*`240M`\s*\|/);
    assert.match(rendered, /NuevoServicio\//);
});

test('3. renderHardwareServidores actualiza Docker vivo y modelo vision sin duplicar pesos de disco', () => {
    const state = {
        dockerContainers: [
            {
                ecosystem: 'Arturo Core',
                name: 'Arturo-Cerebro',
                image: 'arturo_cerebro',
                state: 'running',
                status: 'Up 2 minutes (healthy)',
                ports: '`0.0.0.0:3100->3100/tcp`'
            }
        ],
        visionModel: 'bonsai-2:9b'
    };

    const rendered = renderHardwareServidores(FIXTURE_HW_ANTIGUO, state, new Date('2026-11-15T13:00:00Z'));

    assert.match(rendered, /\|\s*Arturo Core\s*\|\s*`Arturo-Cerebro`\s*\|\s*`arturo_cerebro`\s*\|\s*Up 2 minutes \(healthy\)\s*\|\s*`0\.0\.0\.0:3100->3100\/tcp`\s*\|/);
    assert.doesNotMatch(rendered, /robit\/ornith-vision:9b/);
    assert.match(rendered, /`bonsai-2:9b`/);
    assert.match(rendered, /anclas_resueltas: 4\/4.*docker_activos: 1/);
});

test('4. atomicWriteIfMeaningfulChange evita escrituras redundantes y limpia .tmp', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arturo-infra-test-'));
    const mdFile = path.join(tmpDir, 'Mapa.md');
    fs.writeFileSync(mdFile, FIXTURE_MAPA_ANTIGUO, 'utf8');

    try {
        const rendered1 = renderMapaDirectorios(
            FIXTURE_MAPA_ANTIGUO,
            { disk: { totalHuman: '233G', usedHuman: '160G', freeHuman: '73G', pct: '69%' }, activeBuckets: ['/etc/wolf'], buckets: { '/etc/wolf': '14G' }, lastTrigger: 'a' },
            null,
            null,
            new Date('2026-11-15T13:00:00Z')
        );
        const wrote1 = atomicWriteIfMeaningfulChange(mdFile, rendered1);
        assert.equal(wrote1, true, 'Primer cambio estructural debe escribir');
        assert.equal(fs.existsSync(path.join(tmpDir, '.Mapa.md.tmp')), false, 'No debe quedar archivo .tmp');

        const rendered2 = renderMapaDirectorios(
            rendered1,
            { disk: { totalHuman: '233G', usedHuman: '160G', freeHuman: '73G', pct: '69%' }, activeBuckets: ['/etc/wolf'], buckets: { '/etc/wolf': '14G' }, lastTrigger: 'b' },
            null,
            null,
            new Date('2026-11-15T13:05:30Z')
        );
        const wrote2 = atomicWriteIfMeaningfulChange(mdFile, rendered2);
        assert.equal(wrote2, false, 'Si no cambiaron métricas de disco o pesos, no debe tocar el disco');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('5. Compatibilidad en memoria con las notas reales separadas de la Bóveda', () => {
    const mapaRealPath = path.join(__dirname, '..', 'Boveda', 'OPERACIONES', 'Infraestructura', 'Mapa_Directorios_y_Espacio_Servidor.md');
    const hwRealPath = path.join(__dirname, '..', 'Boveda', 'OPERACIONES', 'Infraestructura', 'Hardware y Servidores.md');
    if (!fs.existsSync(mapaRealPath) || !fs.existsSync(hwRealPath)) return;

    const mapaRaw = fs.readFileSync(mapaRealPath, 'utf8');
    const hwRaw = fs.readFileSync(hwRealPath, 'utf8');

    const renderedMapa = renderMapaDirectorios(
        mapaRaw,
        {
            disk: { totalHuman: '233G', usedHuman: '151G', freeHuman: '70G', pct: '68%', totalGbExact: '232.64 GB', freeGbExact: '69.74 GB' },
            activeBuckets: ['/etc/wolf', '/var/lib/docker', '/home/ronald/ARTURO'],
            buckets: { '/etc/wolf': '14G', '/var/lib/docker': '11G', '/home/ronald/ARTURO': '13G' },
            lastTrigger: 'host:boot'
        }
    );

    assert.match(renderedMapa, /## 1\. Estado Global del Almacenamiento/);
    assert.match(renderedMapa, /## 2\. Árbol Estructural de Directorios Útiles/);
    assert.match(renderedMapa, /## 3\. Mapa de Directorios Clave, Pesos Reales/);
    assert.doesNotMatch(renderedMapa, /Binarios CLI Útiles Detectados/);

    const renderedHw = renderHardwareServidores(hwRaw, {
        dockerContainers: [
            { ecosystem: 'Arturo Core', name: 'Arturo-Api', image: 'arturo_api', state: 'running', status: 'Up 1h (healthy)', ports: '`127.0.0.1:3000->3000/tcp`' }
        ],
        visionModel: 'bonsai-2:9b'
    });
    assert.match(renderedHw, /### 2\.1\. Referencias Cruzadas de Infraestructura/);
    assert.match(renderedHw, /### 3\. Topologia Docker Viva/);
    assert.match(renderedHw, /### 4\. Dispositivos Clientes e IoT/);
    assert.doesNotMatch(renderedHw, /robit\/ornith-vision:9b/);
});

test('6. Auto-reparación de Mapa_Directorios si faltaban Secciones 1, 2 y 3', () => {
    const truncado = `---
id: sistema.mapa_directorios_y_espacio_servidor
actualizado: 2026-11-15
---

# Mapa de Directorios y Espacio del Servidor (Desde \`/\`)

> [!NOTE]
> **Nota:** Viejo

---
`;

    const repaired = renderMapaDirectorios(
        truncado,
        {
            disk: { totalHuman: '233G', usedHuman: '157G', freeHuman: '64G', pct: '71%', totalGbExact: '232.64 GB', freeGbExact: '63.68 GB' },
            activeBuckets: ['/etc/wolf', '/home/ronald/ARTURO'],
            buckets: { '/etc/wolf': '14G', '/home/ronald/ARTURO': '13G' },
            lastTrigger: 'self-heal'
        }
    );

    assert.match(repaired, /## 1\. Estado Global del Almacenamiento/);
    assert.match(repaired, /## 2\. Árbol Estructural de Directorios Útiles/);
    assert.match(repaired, /## 3\. Mapa de Directorios Clave, Pesos Reales/);
    assert.doesNotMatch(repaired, /Binarios CLI Útiles Detectados/);
    assert.doesNotMatch(repaired, /HermesAgent/);
});

test('7. Purga inmediata de carpetas borradas e inclusión de nuevas usando estado del host-feeder', () => {
    const { collectDynamicBucketsFromState } = require('../src/modules/infra/infraWatcherService');

    const localMock = {
        arturoExists: true,
        webappsExists: true,
        arturoDirs: ['API', 'BotTrading', 'Cerebro', 'MiNuevoMicroservicio', 'scripts', 'WhisperService'],
        arturoFiles: [],
        apiSubdirs: ['database', 'lancedb_data'],
        cerebroSubdirs: ['Boveda', 'lancedb_data'],
        webappDirs: ['FloresByDolly', 'OasisStore'],
        hasMedia: true
    };

    const stateConHost = {
        disk: { totalHuman: '233G', usedHuman: '150G', freeHuman: '83G', pct: '64%', totalGbExact: '232.64 GB', freeGbExact: '83.00 GB' },
        activeHostBuckets: ['/etc/wolf', '/etc/wolf/profile-data/user/WolfSteam', '/var/lib/docker', '/home/ronald/ARTURO/HermesAgent'],
        buckets: {
            '/etc/wolf': '14G',
            '/etc/wolf/profile-data/user/WolfSteam': '5.2G',
            '/var/lib/docker': '11G',
            '/home/ronald/ARTURO': '13G',
            '/home/ronald/ARTURO/API': '676M',
            '/home/ronald/ARTURO/MiNuevoMicroservicio': '120M',
            '/home/ronald/ARTURO/HermesAgent': '5G'
        },
        hostTree: {
            hasAptHook: true,
            wolfCfg: true,
            wolfProfiles: ['WolfSteam'],
            hasDockerRoot: true,
            ollamaDirs: ['/usr/share/ollama'],
            hasUniversidad: false
        },
        lastTrigger: 'host:fs'
    };

    const active = collectDynamicBucketsFromState(stateConHost, localMock);
    assert.equal(active.includes('/home/ronald/ARTURO/HermesAgent'), false, 'HermesAgent no está en disco local -> purgado');
    assert.equal(active.includes('/home/ronald/ARTURO/MiNuevoMicroservicio'), true, 'Carpeta nueva debe incluirse automáticamente');
    assert.equal(active.includes('/etc/wolf/profile-data/user/WolfSteam'), true, 'Ruta host-only debe conservarse');

    const rendered = renderMapaDirectorios(FIXTURE_MAPA_ANTIGUO, { ...stateConHost, activeBuckets: active, localTree: localMock });
    assert.doesNotMatch(rendered, /HermesAgent/);
    assert.doesNotMatch(rendered, /backtest/);
    assert.doesNotMatch(rendered, /Universidad/);
    assert.match(rendered, /MiNuevoMicroservicio\//);
    assert.match(rendered, /\|\s*`\/home\/ronald\/ARTURO\/MiNuevoMicroservicio`\s*\|\s*`120M`/);
});

test('8. Catálogo de Modelos Locales se sincroniza dinámicamente con .env y /api/tags sin modelos fantasma', () => {
    const { discoverConfiguredRoles, renderCatalogoModelosMarkdown } = require('../src/modules/reconciler/reconcilerService');

    const fixtureCatalogo = `---
id: sistema.catalogo_de_modelos_locales
tipo: sistema
anclas:
  - servicio: "ollama:11434"
---

# Catalogo de Modelos Locales

## Componentes

### 1. Roles Activos en Produccion (verificados en \`.env\` y codigo)
| Rol | Variable | Modelo Activo | Peso / Spec | Archivos donde se ejecuta |
|---|---|---|---|---|
| Visión | \`OLLAMA_MODEL_VISION\` | \`bonsai-2:9b\` | 3.18 GB | viejo.js |

### 2. Inventario Completo Instalado en Ollama (\`/api/tags\`)
| Modelo en Ollama | Tamano en Disco | Parametros | Cuantizacion | Estado y Rol Detectado |
|---|---|---|---|---|
| \`bonsai-2:9b\` | 3.18 GB | 9.0B | Q2_0 | Viejo modelo eliminado |

## Operacion y Especialidades
- **Vision (\`bonsai-2:9b\`):** Viejo texto hardcodeado.

## Decisiones y restricciones
- Conservar decisiones del autor.

<!-- auto:begin -->
## Estado verificado
verificado: 2026-11-15 | anclas_resueltas: 1/1 | embedding_activo: qwen3-embedding:8b (4096d)
<!-- auto:end -->
`;

    const envs = {
        '@api': {
            OLLAMA_MODEL: 'gemma4:12b-it-qat',
            CONCEPT_REFACTOR_MODEL: 'gemma4:12b-it-qat',
            OLLAMA_MODEL_VISION: 'gemma4:12b-it-qat',
            OLLAMA_MODEL_EMBED: 'qwen3-embedding:8b',
            WHISPER_MODEL: '/home/ronald/whisper.cpp/models/ggml-small.bin'
        },
        '@cerebro': {
            OLLAMA_MODEL_EMBED: 'qwen3-embedding:8b',
            OLLAMA_DOC_MODEL: 'gemma4:12b-it-qat'
        },
        '@bot': {
            OLLAMA_MODEL: 'gemma4:12b-it-qat'
        }
    };

    const configuredRoles = discoverConfiguredRoles(envs, {
        OLLAMA_MODEL: ['@api/src/modules/agent/agentService.js'],
        CONCEPT_REFACTOR_MODEL: ['@api/src/modules/cerebro/cerebroService.js'],
        OLLAMA_MODEL_VISION: ['@api/src/modules/media/mediaService.js'],
        OLLAMA_MODEL_EMBED: ['@cerebro/src/core/vectorStore.js'],
        OLLAMA_DOC_MODEL: ['@cerebro/src/modules/reconciler/toolLifecycleService.js']
    });

    const truth = {
        timestamp: '2026-11-16',
        ollamaOnline: true,
        configuredRoles,
        rolesActivos: {
            llmPrincipal: 'gemma4:12b-it-qat',
            vision: 'gemma4:12b-it-qat',
            embedding: 'qwen3-embedding:8b',
            embeddingDim: 4096
        },
        ollamaModels: [
            { name: 'gemma4:12b-it-qat', size: 7150000000, details: { parameter_size: '11.9B', quantization_level: 'Q4_0', family: 'gemma' } },
            { name: 'qwen3-embedding:8b', size: 4680000000, details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M', family: 'qwen3' } },
            { name: 'deepseek-r1:14b', size: 8990000000, details: { parameter_size: '14.8B', quantization_level: 'Q4_K_M', family: 'qwen2' } },
            { name: 'qwen2.5-coder:14b', size: 8990000000, details: { parameter_size: '14.8B', quantization_level: 'Q4_K_M', family: 'qwen2' } },
            { name: 'ornith-1.5:9b', size: 6550000000, details: { parameter_size: '9.0B', quantization_level: 'Q4_K_M', family: 'qwen2' } },
            { name: 'qwen3.5:9b-q8_0', size: 10450000000, details: { parameter_size: '9.0B', quantization_level: 'Q8_0', family: 'qwen3' } }
        ]
    };

    const updated = renderCatalogoModelosMarkdown(fixtureCatalogo, truth);
    assert.doesNotMatch(updated, /bonsai-2:9b/, 'Modelo eliminado no debe quedar en ninguna sección');
    assert.doesNotMatch(updated, /SEMANTIC_BRIDGE_GENERATE_MODEL/, 'Variable ausente en .env no debe inventarse');
    assert.match(updated, /\|\s*Visión Multimodal Bajo Demanda\s*\|\s*`OLLAMA_MODEL_VISION`\s*\|\s*`gemma4:12b-it-qat`/);
    assert.match(updated, /\|\s*`deepseek-r1:14b`\s*\|.*Standby en Ollama/);
    assert.match(updated, /modelos_instalados: 6/);
    assert.match(updated, /Conservar decisiones del autor/);
});

test('9. Hardware y Servidores.md actualiza Nivel 1.5 dinámicamente según modelos activos en .env', () => {
    const { buildActiveModelsSummaryText } = require('../src/modules/infra/infraWatcherService');
    const summary = buildActiveModelsSummaryText({
        configuredRoles: [
            { envKey: 'OLLAMA_MODEL', modelo: 'gemma4:12b-it-qat', isOllamaModel: true },
            { envKey: 'OLLAMA_MODEL_VISION', modelo: 'gemma4:12b-it-qat', isOllamaModel: true },
            { envKey: 'OLLAMA_MODEL_EMBED', modelo: 'qwen3-embedding:8b', isOllamaModel: true }
        ],
        rolesActivos: { embedding: 'qwen3-embedding:8b', embeddingDim: 4096 }
    });
    assert.equal(summary, '`gemma4:12b-it-qat` y `qwen3-embedding:8b` (4096d)');

    const rendered = renderHardwareServidores(FIXTURE_HW_ANTIGUO, {
        dockerContainers: [],
        activeModelsDesc: summary
    });
    assert.doesNotMatch(rendered, /bonsai-2:9b/);
    assert.match(rendered, /corriendo `gemma4:12b-it-qat` y `qwen3-embedding:8b` \(4096d\)\./);
});
