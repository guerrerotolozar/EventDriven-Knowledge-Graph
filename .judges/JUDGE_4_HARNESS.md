# Rúbrica de Juez Técnico: Orquestación de Agentes, ACI y Arneses de Ejecución

> **Ámbito de Aplicación:** Se aplica al diseño del motor de agentes, hooks de ciclo de vida, MCP y herramientas del sistema de archivos.

---

## Regla #1 — Orquestación de Flujo: Delegación Innecesaria de Rutas Fijas al LLM

**Rechazar si:** Se utiliza un prompt abierto del LLM para determinar transiciones de control en secuencias con subpasos conocidos, dependencias deterministas o bifurcaciones categóricas predecibles.

**Exigir en su lugar:** Orquestar el flujo mediante código determinista, encadenamiento de prompts (*prompt chaining*) con compuertas programáticas (*gates*), enrutadores clasificatorios (*routing*) o un grafo de estados con aristas fijas.

**Por qué (1 línea):** Introduce latencia innecesaria, costes computacionales elevados y fallos de bifurcación estocástica en tareas estructuradas.

---

## Regla #2 — Abstracción de Framework: Envoltorios Complejos sobre Llamadas Directas

**Rechazar si:** El sistema depende de frameworks de agentes con capas de abstracción opacas que ocultan la construcción del prompt crudo, la serialización de mensajes o la gestión de llamadas a la API sin justificación de escala.

**Exigir en su lugar:** Implementar patrones básicos componibles invocando directamente la API del LLM en código nativo, manteniendo visibilidad total de las entradas y respuestas.

**Por qué (1 línea):** Las suposiciones incorrectas sobre el código oculto y la opacidad del contexto dificultan la depuración y aumentan la fragilidad del sistema.

---

## Regla #3 — Guardrails y Validación: Fusión de Moderación y Generación en una Única Llamada

**Rechazar si:** Una misma llamada al LLM es instruida simultáneamente para generar la respuesta de la tarea y evaluar sus propias restricciones de seguridad o guardrails.

**Exigir en su lugar:** Separar las responsabilidades mediante paralelización por secciones (*sectioning*), evaluando las restricciones de seguridad en una llamada aislada y paralela al procesamiento principal.

**Por qué (1 línea):** Sobrecarga la atención contextual del modelo, degradando tanto la calidad de la respuesta como la efectividad de la detección de infracciones.

---

## Regla #4 — Memoria de Trabajo: Persistencia Dependiente del Contexto Conversacional

**Rechazar si:** El estado activo del agente, sus objetivos pendientes y sus variables intermedias residen exclusivamente como texto plano acumulado en la ventana de contexto conversacional del LLM.

**Exigir en su lugar:** Estructurar la memoria de trabajo como un conjunto explícito de variables simbólicas en el software del agente, desde donde se sintetizan los prompts y hacia donde se parsean las salidas tras cada llamada.

**Por qué (1 línea):** Diluye la información crítica en contextos largos, genera pérdidas de objetivos activos y vuelve al agente incapaz de mantener consistencia simbólica entre ciclos.

---

## Regla #5 — Memoria Procedimental: Modificación Autónoma de Código sin Verificación

**Rechazar si:** El agente reescribe dinámicamente sus propias funciones operativas, herramientas o procedimientos de toma de decisiones en tiempo de ejecución sin aislamiento estricto ni pruebas automatizadas.

**Exigir en su lugar:** Mantener la memoria procedimental explícita (código base del agente y definiciones de herramientas) en archivos inmutables o limitar el aprendizaje procedural a bibliotecas de habilidades aisladas y testeadas antes de su registro.

**Por qué (1 línea):** La inyección de código autorreflexivo defectuoso corrompe la funcionalidad del agente y subvierte las restricciones operativas impuestas por el diseñador.

---

## Regla #6 — Segregación de Memoria: Mezcla Indiferenciada de Episodios y Conocimiento Factual

**Rechazar si:** Las trayectorias históricas de interacción y los hechos consolidados del dominio se almacenan juntos en una única base de datos vectorial sin distinción funcional de memoria.

**Exigir en su lugar:** Segregar la memoria episódica (secuencias de experiencias pasadas y flujos de eventos) de la memoria semántica (hechos y modelos del mundo), implementando mecanismos específicos de lectura y reflexión para cada una.

**Por qué (1 línea):** Provoca interferencia y degradación en la recuperación, confundiendo eventos contingentes pasados con verdades operativas del entorno.

---

## Regla #7 — Interfaz Agente-Computadora (ACI): Delimitación de Rutas de Archivos

**Exención:** Los identificadores de notas dentro de la bóveda (`note_id` o rutas relativas al directorio raíz de la bóveda) están **aprobados y recomendados** siempre que el backend aplique sanitización estricta (`vaultFs.js` / `resolveAliasPath`) para prevenir escapes mediante *path traversal* (`../`).

**Rechazar si:** Las definiciones de herramientas que interactúan directamente con el sistema de archivos del sistema operativo aceptan rutas relativas no ancladas y no verificadas.

**Exigir en su lugar:** Aplicar diseño *Poka-Yoke* exigiendo rutas absolutas verificadas para operaciones del OS, o IDs de nota sanitizados dentro de la bóveda.

**Por qué (1 línea):** Evita ejecuciones en directorios imprevistos cuando el agente altera su directorio de trabajo durante operaciones multifase.

---

## Regla #8 — ACI: Sobrecarga Sintáctica y Recuentos de Formato en Argumentos

**Rechazar si:** Una herramienta exige que el LLM calcule metadatos frágiles (como número exacto de líneas modificadas en encabezados de *diffs*) o incruste bloques de código dentro de cadenas JSON con escape masivo de caracteres.

**Exigir en su lugar:** Diseñar contratos donde el código se envíe en formatos limpios (como markdown sin escape) o realizar reescrituras/ediciones completas basadas en bloques semánticos sin contabilidad de líneas.

**Por qué (1 línea):** Induce errores sintácticos de parseo y fallos en cascada derivados de la incapacidad del modelo para calcular recuentos aritméticos precisos antes de escribir el bloque.

---

## Regla #9 — Margen de Razonamiento: Invocación Directa de Herramientas sin Deliberación

**Rechazar si:** El agente está forzado a emitir llamadas a herramientas de forma inmediata sin tokens asignados para razonar o justificar la selección antes de estructurar el payload.

**Exigir en su lugar:** Configurar el ciclo de ejecución para habilitar un espacio de tokens de pensamiento previo (*thinking tokens* o traza *Thought*) antes del bloque de invocación de la herramienta.

**Por qué (1 línea):** El modelo colapsa prematuramente en llamadas erróneas o parámetros defectuosos al no poder simular mentalmente las consecuencias de la acción.

---

## Regla #10 — Estandarización de Protocolo: Interfaces de Integración Propietarias

**Rechazar si:** La aplicación implementa llamadas ad-hoc de herramientas incrustadas directamente en la lógica del motor sin desacoplamiento de interfaces o formatos estándar.

**Exigir en su lugar:** Adoptar el estándar Model Context Protocol (MCP) separando Host, Cliente y Servidor mediante mensajes JSON-RPC 2.0 y contratos formales para herramientas, recursos y prompts.

**Por qué (1 línea):** Aumenta la deuda técnica, bloquea la reutilización de componentes y complica el aislamiento de fallos entre la aplicación y los servicios externos.

---

## Regla #11 — Consentimiento y Control: Acciones de Impacto sin Compuerta Humana

**Rechazar si:** El agente ejecuta de manera autónoma herramientas con efectos secundarios destructivos, mutación irrecuperable de archivos del sistema o transacciones externas sin requerir confirmación explícita.

**Exigir en su lugar:** Implementar mecanismos de pausa e interrupción (*interrupts* / compuertas *human-in-the-loop*) donde la ejecución se congele hasta recibir la autorización del usuario antes de invocar la acción.

**Por qué (1 línea):** Provoca pérdida irreversible de datos o acciones indeseadas en el entorno local ante alucinaciones o derivaciones erróneas del modelo.

---

## Regla #12 — Delimitación de Acceso: Herramientas de Sistema de Archivos sin Fronteras

**Rechazar si:** Las capacidades del sistema de archivos operan con permisos arbitrarios sobre el sistema operativo sin delimitación de directorios autorizados.

**Exigir en su lugar:** Restringir las consultas y operaciones del cliente MCP a directorios raíz autorizados mediante la primitiva de límites (*Roots*), rechazando cualquier acceso fuera de dicho perimeter.

**Por qué (1 línea):** Expone archivos críticos del sistema operativo local ante errores de navegación o comandos maliciosos generados por el agente.

---

## Regla #13 — Trazabilidad Causal: Ejecución en Bucle Ciego

**Rechazar si:** La arquitectura ejecuta secuencias continuas de llamadas a herramientas sin registrar ni condicionar el siguiente paso en la retroalimentación del entorno, o usa razonamiento puro sin interactuar con observaciones reales.

**Exigir en su lugar:** Implementar el ciclo ReAct alternando de manera estricta trazas de razonamiento (*Thought*), llamadas a herramientas (*Action*) y captura de retroalimentación del entorno (*Observation*).

**Por qué (1 línea):** Produce propagación acumulada de errores e induce alucinaciones graves al desconectar el razonamiento del estado real del sistema.

---

## Regla #14 — Persistencia de Estado: Capturas Duraderas de Puntos de Control (Checkpointers)

**Exención:** Aplica a motores de ejecución de agentes secuenciales o multiruta complejos. No aplica a endpoints REST síncronos simples y sin estado.

**Rechazar si:** El grafo de ejecución del agente procesa pasos sucesivos únicamente en memoria volátil de proceso sin persistir instantáneas de estado tras cada nodo.

**Exigir en su lugar:** Configurar un punto de control (*checkpointer*) que serialice y persista el estado compartido tras cada transición, habilitando recuperación ante fallos e inspección histórica (*time travel*).

**Por qué (1 línea):** Impide la reanudación ante fallos no controlados y anula la capacidad de depurar retrospectivamente estados erróneos paso a paso.