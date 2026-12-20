# Rúbrica de Juez Técnico: Auditoría de Sistemas de Recuperación y Grafos en CPU

> **Ámbito de Aplicación:** Se aplica al motor RAG, búsquedas vectoriales, índices FTS y grafos de conocimiento.

---

## Regla #1 — Saturación Asintótica de Frecuencia de Término en Búsqueda Léxica

**Exención:** Las búsquedas nativas sobre motores SQL empotrados como SQLite FTS5 (`bm25(fts_notes, ...)`) están **aprobadas por defecto** y exentas de este rechazo. Esta regla aplica si se construye un motor de puntuación léxica propio desde cero.

**Rechazar si:** La función de puntuación léxica custom calcula la relevancia con una relación estrictamente lineal o no acotada respecto a la frecuencia de término ($tf$), como en implementaciones de $tf \cdot idf$ o funciones $\log(1 + tf)$ sin límite asintótico superior.

**Exigir en su lugar:** Implementar la función de saturación asintótica del modelo 2-Poisson de BM25, donde el aporte de cada término converge a su cota superior $w_i^{BIM}$ mediante la transformación $\frac{tf}{k_1 + tf} w_i^{RSJ}$ (con $1.2 \le k_1 \le 2.0$).

**Por qué (1 línea):** Las repeticiones artificiales o densidades altas de una misma palabra clave distorsionan el orden de relevancia al ignorar los rendimientos decrecientes.

---

## Regla #2 — Optimización de Listas Invertidas Mediante Eliminación de Ceros

**Rechazar si:** El algoritmo custom de búsqueda léxica itera sobre la totalidad de los documentos del corpus o acumula pesos para términos ausentes ($tf_i = 0$).

**Exigir en su lugar:** Factorizar la función de puntuación restando el componente global $U_i(0)$ para definir pesos $W_i(tf) = U_i(tf) - U_i(0)$, garantizando que los términos ausentes tengan peso nulo ($W_i(0) = 0$) y evaluando únicamente la unión de listas invertidas con $tf_i > 0$.

**Por qué (1 línea):** Degrada la latencia en CPU a órdenes de complejidad lineal innecesarios al procesar matrices dispersas sin aprovechar el índice invertido.

---

## Regla #3 — Normalización Suave de Longitud de Documento

**Rechazar si:** La función de recuperación léxica anula la normalización por longitud ($b = 0$), penaliza de forma puramente lineal dividiendo directamente entre la longitud ($b = 1$), o asume longitudes fijas de notas.

**Exigir en su lugar:** Aplicar el factor de normalización suave $B = (1 - b) + b \frac{dl}{avdl}$ en el denominador de BM25, utilizando un parámetro calibrado $b \in [0.5, 0.8]$.

**Por qué (1 línea):** Un valor extremo de $b = 0$ sobrerrepresenta notas extensas por mera probabilidad de aparición, mientras que $b = 1$ castiga injustamente documentos exhaustivos que tratan múltiples conceptos legítimos.

---

## Regla #4 — Fusión de Campos Estructurados Previa a la Saturación (BM25F)

**Exención:** Válido emplear SQLite FTS5 nativo. Aplica solo si se diseña un motor léxico multicampo customizado.

**Rechazar si:** En documentos con múltiples flujos de texto (título, cuerpo, etiquetas), el sistema calcula puntuaciones BM25 independientes por cada campo y suma los puntajes finales resultantes ($\text{Score} = \sum_s \text{BM25}_s$).

**Exigir en su lugar:** Acumular la evidencia de todos los campos en una frecuencia de término ponderada y normalizada por campo ($\tilde{tf}_i = \sum_s v_s \frac{tf_{si}}{B_s}$) y aplicar la función de saturación no lineal una sola vez a nivel de término-documento ($\frac{\tilde{tf}_i}{k_1 + \tilde{tf}_i} w_i^{RSJ}$).

**Por qué (1 línea):** Asumir eliteness independiente por campo satura de forma aislada las apariciones de un mismo término, subestimando la acumulación global de evidencia.

---

## Regla #5 — Fusión Híbrida Mediante Rangos Recíprocos (RRF) sin Calibración de Puntuación

**Rechazar si:** La combinación de resultados entre motores de búsqueda léxicos (BM25/FTS5) y vectoriales densos se implementa mediante suma ponderada directa de puntuaciones crudas ($S = \alpha S_{\text{BM25}} + \beta S_{\text{vector}}$), multiplicaciones arbitrarias de escalas o normalización lineal min-max.

**Exigir en su lugar:** Integrar las clasificaciones mediante Reciprocal Rank Fusion (RRF), calculando $\text{RRFscore}(d \in D) = \sum_{r \in R} \frac{1}{k + r(d)}$ exclusivamente a partir de las posiciones de ordenamiento generadas por cada recuperador independiente.

**Por qué (1 línea):** Las escalas de puntuación de modelos probabilísticos abiertos y similitudes coseno son incomparables, haciendo que los valores extremos de un solo sistema dominen erróneamente la lista combinada.

---

## Regla #6 — Preservación de la Constante de Suavizado en RRF

**Rechazar si:** En la implementación de RRF se elimina la constante de suavizado del denominador ($k = 0$), se sustituye por funciones de decaimiento exponencial ($e^{-r(d)}$) o se varía arbitrariamente $k$ a valores como 10 o 20 sin fundamentación.

**Exigir en su lugar:** Fijar la constante en el estándar empírico $k = 60$ dentro de la suma armónica $\frac{1}{k + r(d)}$, garantizando una curva de decaimiento que amortigüe la influencia desproporcionada de documentos atípicos.

**Por qué (1 línea):** Eliminar o reducir drásticamente la constante $k$ hace que una coincidencia aislada en el puesto 1 de un solo recuperador anule el consenso de documentos sólidamente clasificados en puestos cercanos por múltiples sistemas.

---

## Regla #7 — Despliegue en Dos Etapas y Acotamiento para Cross-Encoders en CPU

**Exención:** Aplica exclusivamente si la arquitectura especifica un módulo de reordenamiento neuronal (*Cross-Encoder*). No exige incluir un Cross-Encoder si la búsqueda híbrida RRF satisface la latencia.

**Rechazar si:** Un modelo de reordenamiento neuronal basado en atención cruzada procesa ventanas superiores a 50 candidatos por consulta en CPU.

**Exigir en su lugar:** Una arquitectura estricta de dos etapas: utilizar recuperadores de primera etapa (BM25 + búsqueda vectorial fusionados con RRF) para podar el espacio y restringir la inferencia del Cross-Encoder a una ventana reducida de entre 10 y 20 candidatos.

**Por qué (1 línea):** La complejidad computacional cuadrática de la atención bidireccional satura la CPU y genera latencias de respuesta inaceptables.

---

## Regla #8 — Formato de Entrada en Modelos de Reordenamiento

**Exención:** Aplica únicamente si el módulo incluye reordenamiento por Cross-Encoder.

**Rechazar si:** La secuencia de entrada del Cross-Encoder concatena la consulta y el pasaje sin delimitadores estándar, o no extrae la puntuación de relevancia desde el vector $[CLS]$.

**Exigir en su lugar:** Estructurar la entrada con el esquema $[CLS] \circ \text{query} \circ [SEP] \circ \text{passage} \circ [SEP]$, limitando la consulta a un máximo de 64 tokens.

**Por qué (1 línea):** Omitir la separación explícita o permitir que pasajes extensos consuman la ventana trunca la necesidad informativa del usuario.

---

## Regla #9 — Modelado Bi-temporal en Grafos de Memoria

**Exención:** Las Reglas #9 a #13 aplican **únicamente** cuando se diseñan o construyen explícitamente grafos de conocimiento o memoria relacional.

**Rechazar si:** Las entidades o relaciones del grafo de conocimiento registran una única marca de tiempo unidimensional (`created_at`).

**Exigir en su lugar:** Implementar una arquitectura bi-temporal que gestione de forma desacoplada la línea cronológica real $T$ ($t_{\text{valid}}$ e $t_{\text{invalid}}$) y la línea transaccional del sistema $T'$ ($t'_{\text{created}}$ e $t'_{\text{expired}}$).

**Por qué (1 línea):** Incapacita al agente para discernir hechos históricos pasados mencionados en notas recientes, confundiendo el instante de escritura con la vigencia real de la afirmación.

---

## Regla #10 — Invalidación Semántica de Aristas sin Pérdida Histórica

**Exención:** Aplica a arquitecturas de grafos de conocimiento.

**Rechazar si:** Al detectar información contradictoria en una nueva nota, el sistema ejecuta operaciones destructivas de eliminación (`DELETE` / `UPDATE`) en el grafo.

**Exigir en su lugar:** Un protocolo no destructivo de invalidación de aristas: comparar semánticamente la nueva afirmación contra las aristas existentes y asignar a la arista previa $t_{\text{invalid}} = t_{\text{valid}}^{\text{nuevo}}$ según la precedencia $T'$, preservando el registro histórico.

**Por qué (1 línea):** Borrar hechos destruye la capacidad de auditoría temporal del agente.

---

## Regla #11 — Resolución Léxica y Semántica en Ingestión de Grafos

**Exención:** Aplica a arquitecturas de grafos de conocimiento.

**Rechazar si:** Las entidades extraídas se insertan directamente en el grafo sin un paso previo de deduplicación y resolución respecto a los nodos ya existentes.

**Exigir en su lugar:** Un flujo de resolución de identidades que combine búsqueda de candidatos (similitud coseno + búsqueda léxica sobre nombres), unificación contextual y ejecuciones parametrizadas.

**Por qué (1 línea):** Genera hiper-fragmentación del grafo en entidades sinónimas desconectadas, anulando los recorridos multiruta.

---

## Regla #12 — Particionado Comunitario y Map-Reduce para Consultas Globales

**Exención:** Aplica a arquitecturas de grafos de conocimiento enfocadas en síntesis global (*Sensemaking*).

**Rechazar si:** Se intenta resolver preguntas de síntesis global de todo el corpus (*query-focused summarization*) mediante búsqueda vectorial local estándar (kNN sobre fragmentos crudos).

**Exigir en su lugar:** Estructurar la base de conocimiento en comunidades jerárquicas mediante algoritmos de detección modular (como Leiden), generar resúmenes comunitarios precalculados y sintetizar la respuesta global mediante un flujo map-reduce.

**Por qué (1 línea):** La búsqueda vectorial plana solo recupera fragmentos con afinidad local, omitiendo la visión panorámica del corpus.

---

## Regla #13 — Control de Granularidad de Fragmentos y Rondas de Extracción

**Exención:** Aplica a pipelines de construcción de grafos.

**Rechazar si:** La etapa de ingestión para construcción de grafos utiliza fragmentos masivos (>2000 tokens) procesados en una sola pasada de inferencia.

**Exigir en su lugar:** Emplear fragmentos de texto calibrados (~600 tokens) o implementar rondas múltiples de extracción residual (*gleanings*).

**Por qué (1 línea):** Las ventanas de texto excesivas en extracciones de una sola pasada provocan una degradación drástica del recuerdo (*recall*).

---

## Regla #14 — Enrutamiento Especializado y Rechazo de Grafos para Consultas Fácticas Directas

**Rechazar si:** El sistema enruta consultas de búsqueda de datos puntuales o hechos específicos directos hacia resúmenes comunitarios de grafos o traversals complejos en lugar de emplear el motor de recuperación puntual.

**Exigir en su lugar:** Enrutar consultas directas hacia el pipeline híbrido ligero (SQL/FTS5 + vectores densos con RRF), reservando los grafos comunitarios y temporales exclusivamente para preguntas multiruta o síntesis transversal.

**Por qué (1 línea):** Los resúmenes comunitarios de grafos degradan la especificidad y concisión en la respuesta fáctica directa, multiplicando el coste computacional y la latencia en CPU sin beneficio.