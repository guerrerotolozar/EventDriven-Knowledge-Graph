# Rúbrica de Juez Técnico: Evaluaciones, Calibración y Métricas de Clasificación

> **Ámbito de Aplicación:** Se aplica a modelos de clasificación, algoritmos de detección de relevancia, evaluadores automáticos y funciones de recompensa/interrupción.

---

## Regla #1 — Asignación de Etiquetas Negativas a Señales Implícitas

**Rechazar si:** El código mapea la falta de interacción (ignorar una alerta o no abrir una notificación, `action is None` o $r = 0$) como una etiqueta negativa simétrica de desinterés o penalización fija (`label = 0`, `target = -1`).

**Exigir en su lugar:** Desacoplar la preferencia binaria ($p_{ui} \in \{0, 1\}$) del nivel de confianza ($c_{ui}$), asignando preferencia $p_{ui} = 0$ con una confianza mínima basal fija ($c_{ui} = 1$) para eventos sin acción, reservando valores de confianza crecientes ($c_{ui} = 1 + \alpha r_{ui}$ o escala logarítmica) únicamente para interacciones positivas confirmadas.

**Por qué (1 línea):** La falta de acción no implica rechazo explícito (el usuario pudo estar ausente u ocupado), por lo que forzar una etiqueta negativa destruye el perfil de interés real.

---

## Regla #2 — Omisión del Espacio de No-Interacción en el Entrenamiento

**Rechazar si:** El pipeline de datos descarta o filtra las filas y eventos donde el usuario no realizó ninguna acción ($r_{ui} = 0$), entrenando el clasificador o filtro únicamente con los casos donde sí hubo interacción positiva.

**Exigir en su lugar:** Incluir todas las combinaciones de eventos observados y no observados en la función de costo, ponderando las ausencias de interacción mediante el término de confianza basal ($c_{ui} = 1$) dentro de una formulación que escale eficientemente sobre el conjunto completo.

**Por qué (1 línea):** Al entrenar exclusivamente sobre interacciones positivas se elimina la única fuente de información sobre eventos no deseados, induciendo un clasificador patológicamente propenso a sobreinterrumpir.

---

## Regla #3 — Umbralizado sobre Probabilidades Crudas No Calibradas

**Exención:** Esta regla solo aplica a modelos estadísticos o neuronales que emiten probabilidades continuas o *logits*. No aplica a heurísticas booleanas deterministas.

**Rechazar si:** La lógica de decisión toma directamente el valor escalar de salida de una función sigmoide o softmax como probabilidad real de utilidad para cortar umbrales de interrupción (p. ej. `if model.predict_proba() > 0.9: interrupt()`).

**Exigir en su lugar:** Aplicar un escalado de temperatura (*Temperature Scaling*) como capa de post-procesamiento sobre los *logits* ($z / T$ con $T > 0$ optimizado minimizando Negative Log Likelihood sobre un conjunto de validación retenido) y auditar la calibración con el Expected Calibration Error (ECE) y diagramas de confiabilidad.

**Por qué (1 línea):** Las redes neuronales sobreajustan la pérdida NLL y son sistemáticamente sobreconfiadas, haciendo que un 0.9 nominal represente una probabilidad real de acierto drásticamente inferior.

---

## Regla #4 — Calibradores Sobreparametrizados en Validación Acotada

**Rechazar si:** La arquitectura implementa calibradores multivariados complejos (como Matrix Scaling), binning bayesiano de alta resolución o regresión isotónica no monótona para calibrar probabilidades con volúmenes limitados de datos de validación.

**Exigir en su lugar:** Utilizar un único parámetro escalar ($T > 0$) mediante Temperature Scaling, el cual preserva las predicciones de clase y el ordenamiento relativo (*ranking*) sin riesgo de sobreajuste probabilístico.

**Por qué (1 línea):** Los calibradores de alta capacidad sobreajustan de inmediato en conjuntos de validación pequeños, incrementando el error de calibración en lugar de corregirlo.

---

## Regla #5 — Exactitud Global (Accuracy) en Decisión Desbalanceada

**Rechazar si:** El pipeline de evaluación o los tests de regresión reportan la exactitud global (`accuracy_score`) como indicador de desempeño para aprobar el clasificador de interrupciones o relevancia.

**Exigir en su lugar:** Evaluar por separado Recall (True Positive Rate) y Precision (o True Negative Rate), auditando el área bajo la curva Precision-Recall (PR-AUC) y seleccionando el umbral operativo según el costo relativo de interrumpir erróneamente versus perder un evento crítico.

**Por qué (1 línea):** En problemas donde los eventos críticos son una minoría, un modelo trivial que nunca interrumpa alcanza una exactitud engañosamente alta siendo totalmente inservible.

---

## Regla #6 — Aceptación de Modelos sin Separación de Distribuciones

**Rechazar si:** La validación del clasificador se aprueba basándose únicamente en métricas agregadas escalares (como ROC-AUC o PR-AUC) sin examinar la distribución de probabilidades predichas de las clases positiva y negativa.

**Exigir en su lugar:** Graficar o inspeccionar los histogramas de probabilidad predicha para eventos útiles e irrelevantes, verificando una clara separación bimodal en los extremos ($0.0$ y $1.0$) y la ausencia de concentraciones densas en el intervalo de incertidumbre $[0.4, 0.6]$.

**Por qué (1 línea):** Un modelo con métricas de área bajo la curva elevadas puede concentrar su masa de densidad entre $0.4$ y $0.6$, imposibilitando seleccionar un umbral de producción estable y seguro.

---

## Regla #7 — Escalas Ordinales (Likert 1–5) en Rúbricas Evaluadoras

**Rechazar si:** Las funciones de evaluación o instrucciones de jueceo solicitan calificar la pertinencia, calidad o utilidad de una decisión mediante escalas del 1 al 5 o puntajes enteros continuos.

**Exigir en su lugar:** Definir evaluaciones estrictamente binarias (Pass/Fail, Aprobar/Rechazar) para cada modo de falla específico, o descomponer la calidad en listas de verificación con comprobaciones booleanas unitarias.

**Por qué (1 línea):** Las escalas ordinales introducen ruido subjetivo, sesgo hacia valores medios y requieren muestras excesivamente grandes para alcanzar significancia estadística detectable.

---

## Regla #8 — Dependencia de Métricas Prefabricadas (Off-The-Shelf)

**Rechazar si:** La arquitectura evalúa la calidad de razonamiento o adecuación de decisiones empleando librerías genéricas con puntajes abstractos de "helpfulness", ROUGE, BLEU o similitud coseno de *embeddings* no calibrados.

**Exigir en su lugar:** Construir aserciones deterministas basadas en código para reglas objetivas y clasificadores específicos de producto diseñados a partir de los modos de fallo reales observados en el sistema local.

**Por qué (1 línea):** Las métricas prefabricadas carecen de resolución discriminativa para el dominio particular, no reflejan los fallos que impactan al usuario y generan una falsa sensación de fiabilidad.

---

## Regla #9 — Evaluación Multilocalizada en Cadenas en Cascada

**Rechazar si:** Durante la auditoría de trazas multi-paso o cadenas de agentes, el sistema evaluador califica o penaliza todos los pasos fallidos consecutivos a lo largo de la traza.

**Exigir en su lugar:** Identificar, registrar y evaluar únicamente el primer fallo aguas arriba (*first upstream failure*) cronológico en la ejecución antes de analizar los pasos subsiguientes.

**Por qué (1 línea):** En flujos secuenciales los errores iniciales se propagan en cascada, por lo que auditar fallos derivados diluye el análisis y oculta la verdadera causa raíz.

---

## Regla #10 — Rúbricas Rígidas Previas a la Anotación de Trazas

**Rechazar si:** Se congela una rúbrica definitiva o se implementa un evaluador automático sin que un evaluador humano de dominio haya inspeccionado manualmente trazas reales del sistema.

**Exigir en su lugar:** Ejecutar una fase inicial de anotación abierta manual (*open coding*) sobre un mínimo de 30 trazas reales en formato de notas libres, agrupando los hallazgos en una taxonomía axial antes de codificar la rúbrica.

**Por qué (1 línea):** Redactar criterios a priori sufre de deriva de criterios y ciega al sistema frente a comportamientos erróneos inesperados propios del contexto del usuario.

---

## Regla #11 — LLM-as-a-Judge sin Validación de TPR y TNR

**Rechazar si:** Se integra un modelo de lenguaje como juez automatizado en el pipeline de evaluación sin contar con un conjunto de prueba retenido anotado por humanos donde se verifique su alineación empírica.

**Exigir en su lugar:** Validar el juez LLM midiendo formalmente su tasa de verdaderos positivos (TPR / Recall) y tasa de verdaderos negativos (TNR / Especificidad) sobre un conjunto de test independiente.

**Por qué (1 línea):** Un juez automático no contrastado puede exhibir sobreajuste o tasas inaceptables de falsas alarmas que invalidan por completo el ciclo de retroalimentación.

---

## Regla #12 — Evaluación Monotrial en Flujos de Agente Estocásticos

**Rechazar si:** La suite de pruebas ejecuta cada escenario o tarea una única vez ($k=1$) y considera dicho resultado aislado como prueba de corrección o regresión del agente.

**Exigir en su lugar:** Ejecutar múltiples ensayos (*trials*) por tarea y reportar métricas probabilísticas agregadas como $\text{pass}@k$ (probabilidad de lograr al menos un éxito en $k$ intentos) o $\text{pass}^k$ (probabilidad de que todos los $k$ intentos sean exitosos).

**Por qué (1 línea):** La naturaleza no determinista de los modelos provoca que una sola corrida oculte comportamientos intermitentes y produzca falsos positivos o falsos negativos en el banco de pruebas.

---

## Regla #13 — Validación Basada Exclusivamente en Transcripciones de Texto

**Rechazar si:** El calificador del agente juzga el éxito de una tarea únicamente analizando el texto generado en la respuesta conversacional (p. ej. "el agente afirma haber silenciado las notificaciones").

**Exigir en su lugar:** Implementar verificadores de estado final (*outcome verification*) basados en código que inspeccionen deterministamente las mutaciones del entorno local (registros en base de datos, banderas del sistema operativo o llamadas a herramientas con parámetros validados).

**Por qué (1 línea):** Los modelos lingüísticos alucinan frecuentemente la culminación exitosa de acciones externas que jamás se ejecutaron o que fallaron a nivel de infraestructura.

---

## Regla #14 — Evaluadores LLM Monolíticos Multicriterio

**Rechazar si:** Un único prompt de LLM evaluador intenta calificar simultáneamente múltiples dimensiones dispares en una sola pasada (p. ej. verificar formato de salida, pertinencia temporal, tono de la alerta y justificación de la interrupción).

**Exigir en su lugar:** Descomponer la evaluación en jueces binarios especializados e independientes para cada modo de falla crítico, delegando las dimensiones sintácticas u operativas a aserciones de código deterministas.

**Por qué (1 línea):** Los evaluadores con sobrecarga de criterios sufren de distracción contextual, menor alineación con juicios humanos y diagnósticos imprecisos que impiden la optimización dirigida.