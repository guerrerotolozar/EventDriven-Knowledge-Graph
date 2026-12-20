# Rúbrica de Juez Técnico: Bandits Contextuales y Toma de Decisiones

> **Ámbito de Aplicación:** Esta rúbrica se aplica **únicamente** cuando el código implementa aprendizaje por refuerzo o selección contextual de acciones (LinUCB, LinTS, Q-learning). No aplica a reglas deterministas o políticas fijas de enrutamiento.

---

### Regla #1 — Selección de Paradigma (Bandit Contextual vs. MDP)

**Rechazar si:** Se diseña una arquitectura basada en un MDP completo (estimación de matrices de transición $P(s' \mid s, a)$, ecuaciones de Bellman o algoritmos como Q-learning) cuando la interacción actual no modifica la distribución de contextos o estados futuros del usuario.

**Exigir en su lugar:** Modelar el problema estrictamente como un Bandit Contextual (asociativo), donde cada decisión se toma optimizando la recompensa inmediata condicionada al contexto observable $\mathbf{x}_t$, sin acoplar transiciones de estado temporal demoradas.

**Por qué (1 línea):** Modelar transiciones de estado en decisiones desacopladas añade sobrecarga computacional innecesaria e imposibilita la convergencia en un escenario local de pocos datos.

---

### Regla #2 — Prevención del Estancamiento Codicioso (Greedy Trap)

**Rechazar si:** El algoritmo de selección de acciones utiliza una política puramente codiciosa ($\arg\max_a \mathbf{x}_{t,a}^\top \hat{\boldsymbol{\theta}}_a$ o clasificadores supervisados deterministas sin exploración) o una exploración no guiada ($\varepsilon$-greedy con $\varepsilon$ constante o uniforme).

**Exigir en su lugar:** Implementar mecanismos de exploración guiados por la incertidumbre del modelo, ya sea mediante cotas superiores de confianza (LinUCB con término exploratorio $\alpha \sqrt{\mathbf{x}^\top \mathbf{A}^{-1} \mathbf{x}}$) o muestreo posterior bayesiano (LinTS).

**Por qué (1 línea):** La explotación codiciosa pura sin exploración activa provoca convergencia prematura a alternativas subóptimas debido a errores de estimación iniciales que el sistema jamás intentará corregir.

---

### Regla #3 — Muestreo de Parámetros vs. Muestreo de Observaciones en LinTS

**Rechazar si:** El código de Thompson Sampling genera variabilidad añadiendo ruido observacional escalar a la predicción de recompensa de cada brazo ($\hat{r}_{t,a} \sim \mathcal{N}(\mathbf{x}_{t,a}^\top \hat{\boldsymbol{\theta}}, \sigma_w^2)$) o muestreando realizaciones binarias de salida.

**Exigir en su lugar:** Muestrear un vector de parámetros coherente desde la distribución a posteriori sobre los coeficientes latentes $\tilde{\boldsymbol{\theta}} \sim \mathcal{N}(\hat{\boldsymbol{\theta}}, v^2 \mathbf{A}^{-1})$ y seleccionar determinísticamente la acción óptima bajo dicho parámetro muestreado: $a_t = \arg\max_a \mathbf{x}_{t,a}^\top \tilde{\boldsymbol{\theta}}$.

**Por qué (1 línea):** Muestrear ruido observacional en la salida ignora la geometría de covarianza de las características y destruye las garantías teóricas de reducción de arrepentimiento.

---

### Regla #4 — Regularización Ridge e Inicialización en Cold Start

**Rechazar si:** Las matrices de diseño o de precisión $\mathbf{A}_a$ se inicializan como matrices de ceros ($\mathbf{0}_{d \times d}$) o sin término de regularización positiva.

**Exigir en su lugar:** Inicializar $\mathbf{A}_a = \mathbf{I}_d$ (matriz identidad de dimensión $d \times d$, o $\lambda \mathbf{I}_d$ con $\lambda > 0$) y los vectores acumuladores de respuesta $\mathbf{b}_a = \mathbf{0}_{d \times 1}$, garantizando la correspondencia con un prior Gaussiano $\mathcal{N}(\mathbf{0}, \mathbf{I})$.

**Por qué (1 línea):** Inicializar en ceros genera matrices singulares no invertibles durante los primeros pasos antes de observar $d$ contextos linealmente independientes.

---

### Regla #5 — Estabilidad Numérica en el Muestreo Posterior de LinTS

**Rechazar si:** La implementación invierte explícitamente $\mathbf{A}$ para calcular $\mathbf{\Sigma} = \mathbf{A}^{-1}$ y luego aplica la descomposición de Cholesky sobre $\mathbf{\Sigma}$ para generar muestras multivariadas.

**Exigir en su lugar:** Factorizar directamente la matriz de precisión mediante Cholesky $\mathbf{A} = \mathbf{L} \mathbf{L}^\top$ y obtener el vector de perturbación resolviendo el sistema triangular $\mathbf{L}^\top \mathbf{u} = \mathbf{z}$, donde $\mathbf{z} \sim \mathcal{N}(\mathbf{0}, \mathbf{I})$, computando la muestra como $\tilde{\boldsymbol{\theta}} = \hat{\boldsymbol{\theta}} + v \mathbf{u}$.

**Por qué (1 línea):** Invertir matrices empíricas induce errores de redondeo de coma flotante que rompen la simetría y la condición de semidefinida positiva, causando fallos de ejecución en Cholesky.

---

### Regla #6 — Factor de Inflación de Varianza en LinTS ($v$)

**Rechazar si:** Se fija la varianza del muestreo posterior de LinTS con un parámetro unitario arbitrario $v = 1$ independiente de la dimensión $d$, el horizonte temporal $T$ o las propiedades del ruido.

**Exigir en su lugar:** Parametrizar la escala de dispersión con $v = R \sqrt{c d \ln(T/\delta)}$ (o calibrar empíricamente el factor $v$ como hiperparámetro de exploración), donde $R$ acota el ruido subgaussiano.

**Por qué (1 línea):** Omitir la escala adecuada de dispersión provoca una contracción prematura de la covarianza a posteriori, anulando la exploración antes de aprender los brazos óptimos.

---

### Regla #7 — Transferencia de Conocimiento Mediante Modelos Híbridos

**Exención:** Esta regla solo aplica cuando coexisten múltiples brazos heterogéneos que comparten un espacio de características de usuario global en alto volumen de interacción.

**Rechazar si:** Se implementan modelos estrictamente disjuntos (*disjoint*) para cada brazo cuando el espacio de decisión comparte atributos globales comunes entre el usuario y las opciones.

**Exigir en su lugar:** Estructurar la función de recompensa esperada mediante un modelo híbrido $\mathbf{E}[r_{t,a} \mid \mathbf{x}_{t,a}, \mathbf{z}_{t,a}] = \mathbf{z}_{t,a}^\top \boldsymbol{\beta}^* + \mathbf{x}_{t,a}^\top \boldsymbol{\theta}_a^*$, manteniendo acumuladores globales ($\mathbf{A}_0, \mathbf{b}_0$) y locales ($\mathbf{A}_a, \mathbf{B}_a, \mathbf{b}_a$) actualizados por bloques.

**Por qué (1 línea):** Los modelos disjuntos impiden la transferencia de aprendizaje entre opciones, prolongando drásticamente el período de arranque en frío.

---

### Regla #8 — Evaluación Offline Insesgada de Políticas (Policy Evaluator)

**Rechazar si:** La evaluación offline de la política candidata $\pi$ se realiza construyendo un simulador sintético predictivo de recompensas o calculando métricas sobre registros históricos obtenidos por una política arbitraria sin filtrar discrepancias de acción.

**Exigir en su lugar:** Aplicar el algoritmo de evaluación offline por rechazo insesgado (Li et al.), procesando un flujo de eventos recolectados bajo una política de registro uniformemente aleatoria y reteniendo únicamente los eventos donde $\pi(h_{t-1}, \mathbf{x}_t) = a_{\text{log}}$.

**Por qué (1 línea):** Los evaluadores basados en simuladores o logs no filtrados introducen sesgo de modelado incontrolable que invalida cualquier garantía estadística de desempeño.

---

### Regla #9 — Aislamiento de Sesgos de Exposición y Posición

**Rechazar si:** Las señales de recompensa por interacción se registran directamente desde posiciones visuales dispares en la interfaz sin normalizar ni controlar la probabilidad de visibilidad del elemento.

**Exigir en su lugar:** Recolectar feedback exclusivamente en posiciones con probabilidad de atención visual uniforme o adoptar un modelo en cascada (*cascading bandit*) donde solo se actualicen las estadísticas de los elementos efectivamente examinados por el usuario.

**Por qué (1 línea):** El sesgo de posición confunde la prominencia visual con la preferencia intrínseca del usuario, corrompiendo la estimación de los coeficientes de preferencia.

---

### Regla #10 — Reducción de Varianza Mediante Líneas de Base en Recompensas

**Rechazar si:** Se actualizan algoritmos basados en gradiente o funciones de preferencia utilizando recompensas continuas con media arbitraria sin restar un término de referencia o línea de base.

**Exigir en su lugar:** Restar el promedio histórico acumulado de las recompensas observadas $\bar{R}_t$ en la señal de actualización de preferencias: $H_{t+1}(a) = H_t(a) + \alpha (R_t - \bar{R}_t)(\mathbf{1}_{a = A_t} - \pi_t(a))$.

**Por qué (1 línea):** Omitir la línea de base infla severamente la varianza del estimador del gradiente estocástico y ralentiza drásticamente la velocidad de convergencia.

---

### Regla #11 — Robustez en Aproximaciones Posteriores para Recompensas Binarias

**Rechazar si:** Se utiliza la aproximación de Laplace asumiendo normalidad posterior perfecta cuando los datos son escasos (decenas de eventos) y las recompensas son binarias.

**Exigir en su lugar:** Validar o sustituir la aproximación cuadrática por métodos de muestreo como Langevin Monte Carlo o Bootstrap con prior aleatorizado, o emplear priors conjugados Beta-Bernoulli cuando las acciones no requieran compartir características lineales.

**Por qué (1 línea):** La aproximación de Laplace subestima la masa de probabilidad en las colas de la distribución con muestras pequeñas, provocando sub-exploración en brazos prometedores.

---

### Regla #12 — Manejo de No Estacionariedad en Preferencias de Usuario

**Rechazar si:** Los acumuladores de suficientes estadísticas ($\mathbf{A}_a, \mathbf{b}_a$) suman observaciones indefinidamente sin ningún factor de atenuación u olvido en un sistema continuo con interacción humana real.

**Exigir en su lugar:** Implementar un mecanismo de descuento exponencial $\gamma \in (0, 1)$ en la actualización de creencias o una ventana deslizante $\tau$, inyectando incertidumbre residual periódica en la matriz de covarianza.

**Por qué (1 línea):** Sin reinyección de incertidumbre, la matriz de covarianza colapsa asintóticamente a cero, volviendo al sistema incapaz de detectar cambios en las preferencias del usuario.

---

### Regla #13 — Actualización Recursiva Incremental vs. Reprocesamiento Histórico

**Rechazar si:** El algoritmo recalcula los estimadores $\hat{\boldsymbol{\theta}}_a$ o el posterior en cada paso temporal iterando sobre todo el conjunto histórico de observaciones almacenadas.

**Exigir en su lugar:** Mantener estadísticas suficientes de dimensión fija ($d \times d$ y $d \times 1$) y aplicar actualizaciones recursivas de rango uno ($\mathbf{A} \leftarrow \mathbf{A} + \mathbf{x}\mathbf{x}^\top$, $\mathbf{b} \leftarrow \mathbf{b} + r\mathbf{x}$) o actualizaciones de la inversa mediante Sherman-Morrison.

**Por qué (1 línea):** Recorrer el historial histórico genera una complejidad temporal y espacial creciente por paso que degrada la latencia y vuelve inviable la ejecución local en tiempo real.

---

### Regla #14 — Integridad de Actualización en Acciones No Ejecutadas

**Rechazar si:** El sistema aplica actualizaciones de recompensa directa o penalizaciones arbitrarias a la matriz $\mathbf{A}_a$ o vector $\mathbf{b}_a$ de un brazo o acción que **no fue seleccionada ni ejecutada** en ese turno (actualización contrafactual no observada), sin emplear un estimador formal de Propensity Score (IPS/DR).

**Exigir en su lugar:** Actualizar estrictamente las estadísticas suficientes ($\mathbf{A}_{a_t}, \mathbf{b}_{a_t}$) únicamente para la acción $a_t$ efectivamente ejecutada y observada en el entorno.

**Por qué (1 línea):** Inyectar recompensas asumidas sobre acciones suprimidas contamina el espacio de covarianza bayesiano con datos ficticios, destruyendo la validez de los estimadores LinTS/LinUCB.