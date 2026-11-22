# Elementos Pendientes de Validación Runtime — `Z:\Cerebro`

La verificación estática del código fuente confirmó los 7 hallazgos incluidos en [`findings.json`](file:///Z:/Cerebro/.audit/findings.json). Los siguientes aspectos operacionales quedan registrados para verificación en el entorno vivo del contenedor si se requiere validación dinámica posterior:

1. **Despliegue real (`docker-compose.yml` en `Z:\` vs `Dockerfile`):**
   - El `Dockerfile` de `Z:\Cerebro` omite `USER 1000:1000` (hallazgo confirmado a nivel de imagen). Conviene verificar con `docker inspect Arturo-Cerebro --format '{{.Config.User}}'` si la definición externa de `docker-compose.yml` sobrescribe actualmente el usuario o si el contenedor corre efectivamente como `root`.
2. **Parser DataFusion de `@lancedb/lancedb` (`^0.27.2`):**
   - La auditoría documentó todas las interpolaciones SQL en `src/core/vectorStore.js` bajo política de solo lectura (`sandboxed-source-and-local-only`). No se ejecutó fuzzing dinámico contra escapes de barra invertida (`\`) o caracteres Unicode especiales en el motor nativo Rust/DataFusion de LanceDB; al aplicar la remediación de allowlist estricta en `vectorStore.js`, el riesgo queda neutralizado con independencia del comportamiento del parser.
3. **Reglas `chmod`/`umask` y propiedad de `Z:\Cerebro\.env` en el host Linux:**
   - La presencia de `.env` y `cognitive.db` en la raíz compartida por SMB requiere confirmar en el host Ubuntu que `API_KEY` está configurada con entropía alta en producción y que los permisos del archivo `.env` son `600`.
