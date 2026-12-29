# Despliegue y operación

Guía para desplegar, configurar, revertir y mantener la API (este repositorio)
y el frontend (repositorio `frontend-aeat`, aplicación Next en `web/`).

- **Backend**: Express + Prisma en Vercel (preset `express` de `vercel.json`:
  `buildCommand` `npm run build`, salida `dist`, región `fra1`). Vercel toma
  `dist/app.js`, el `src/app.ts` compilado. `api/index.ts` **no** es el punto
  de entrada (ver su cabecera). En local: `npm run dev` (`src/index.ts`).
- **Base de datos**: TiDB Cloud (compatible con MySQL), base `conta`. Sin
  `prisma migrate`: el esquema se aplica con `scripts/aplicar-esquema-prod.sh`.
- **Ficheros**: Vercel Blob (`src/utils/storage.ts`). Sin token, disco local,
  que en Vercel no se conserva. Producción guarda en la raíz del almacén; una vista
  previa, bajo `preview/` (ver [Vista previa del backend](#vista-previa-del-backend)).
- **Despliegues**: los dos `vercel.json` solo despliegan la rama `main`, y
  `main` está protegida en los dos repositorios (todo entra por PR).

Ningún valor real va en este documento, en el código ni en los tests. Las
URL, claves y contraseñas se escriben solo en el panel de Vercel, en el panel
del proveedor y en el `.env` local, que no se sube.

---

## Orden de despliegue

Siempre en este orden: **SQL en TiDB → backend → frontend**. El SQL es solo
aditivo (columnas que admiten NULL o con DEFAULT, tablas e índices nuevos), así
que el código anterior sigue funcionando con el esquema nuevo. Al revés no: el
código nuevo falla si la base no tiene sus columnas.

1. **Antes de nada**
   - CI en verde en la PR del backend (`.github/workflows/tests.yml`) y en la del frontend.
   - Copia de seguridad en TiDB Cloud (ver [Restauración de copias](#restauración-de-copias)).
   - Lee la cabecera de cada `.sql` pendiente de `prisma/arreglos/`: riesgo,
     consultas previas de solo lectura y cómo revertirlo. La tabla de
     `prisma/arreglos/README.md` dice cuáles están ya aplicados.
2. **SQL en TiDB**, desde una copia del backend con el código que se va a
   fusionar (Git Bash, carpeta del backend):
   ```bash
   bash scripts/aplicar-esquema-prod.sh     # comprueba las MARCAS, enseña el SQL, pide «sí» y lo aplica
   bash scripts/aplicar-arreglos-datos.sh   # ejecuta todos los prisma/arreglos/*.sql (son repetibles)
   ```
   `aplicar-esquema-prod.sh` se para si el cambio trae DROP, MODIFY, CHANGE o
   RENAME y, al terminar, comprueba que la base coincide con el esquema. Los dos
   leen `DATABASE_URL` de `.env.vercel-prod.local` (o del fichero que indique
   `ENV_PROD=<ruta>`) y no la muestran. Después, anota en la cabecera de cada
   `.sql` que está aplicado y la fecha.
3. **Backend**: fusionar la PR en `main`. Vercel despliega `main` solo.
   Comprobar:
   ```bash
   curl https://<backend>/health          # { "ok": true }
   curl https://<backend>/health/bd       # la base responde
   curl -H "Authorization: Bearer $CRON_SECRET" https://<backend>/health/detalle
   ```
   `/health/detalle` dice qué variables **existen** (nunca su valor), si la IA de
   Carmen está encendida, qué lector OCR se usa y si el candado de VERI*FACTU
   está abierto. Revisa también el log de arranque en Vercel: los avisos de
   falta de `CORS_ORIGIN` o de `BLOB_READ_WRITE_TOKEN` salen ahí. Con
   `DATABASE_URL` sin `sslaccept=strict` la API no arranca: todas las rutas dan
   500 y el motivo sale en ese log.
4. **Scripts de datos de un solo uso**, si la versión los trae (por ejemplo
   `scripts/migrar-cifrado-empleados.ts`, SEG-06): solo después de que el
   backend nuevo esté en producción, y siempre primero con `--simular`.
5. **Frontend**: fusionar su PR en `main` (proyecto de Vercel con raíz `web`).
   Entrar en la app, abrir una empresa y comprobar una pantalla que use lo nuevo.

Vercel **no aplica variables nuevas a despliegues ya construidos**: después de
cambiar una variable hay que volver a desplegar.

## Cómo revertir

- **Frontend o backend con fallos**: en el panel de Vercel, *Deployments*, el
  despliegue de producción anterior → promoverlo o *Instant Rollback* (los
  nombres exactos, en el panel). Es inmediato y no toca la base. Ojo: tras
  promover a mano un despliegue, Vercel puede dejar el dominio fijado a ese
  despliegue y no pasar a producción los siguientes de `main` (pasó el
  22-12-2026). Después de revertir, comprueba en *Deployments* cuál sirve el
  dominio y vuelve a promover cuando esté arreglado.
- **El código**: `git revert` del commit en una rama, PR y fusión en `main`.
  Nunca push forzado.
- **El SQL de esquema**: normalmente **no** se revierte. Es aditivo y el código
  anterior lo ignora. Si hubiera que hacerlo, la reversión está comentada en la
  cabecera de cada `.sql`. Se aplica a mano, con copia previa, y conlleva
  perder lo que se haya guardado en esas columnas.
- **Arreglos de datos y scripts de migración**: se deshacen restaurando la
  copia. Si ya se ejecutó un script que mueve datos (por ejemplo
  `migrar-cifrado-empleados.ts`, que deja a NULL las columnas en claro), **no**
  vuelvas a un backend anterior a ese cambio: no sabría leer los datos movidos.
- **Orden al revertir**: frontend → backend → (solo si hace falta) base, el
  inverso al del despliegue.
- **Contraseñas (AUT-10), dos fases**. La versión anterior al bloque 6 solo
  entiende hashes `sal:hash`; un hash `scrypt$...` le parece una contraseña
  mala. Por eso:
  1. **Fase 1** (bloque 6, sin `PASSWORD_HASH_FORMATO`): lee los dos formatos,
     escribe `sal:hash` y no rehace nada al entrar. Desde aquí se puede volver a
     la versión anterior sin dejar a nadie fuera.
  2. **Fase 2**, en un despliegue posterior y solo con la fase 1 ya en
     producción: `PASSWORD_HASH_FORMATO=scrypt` en Vercel (Production) y
     redesplegar. Escribe `scrypt$16384$8$5$...` y rehace los antiguos al entrar.
     Si hay que revertir, se vuelve **a la fase 1, nunca a una versión anterior
     a ella**: la fase 1 entiende los dos formatos. Al rehacer el hash cambia la
     huella de la contraseña, así que el primer inicio de sesión de cada usuario
     tras la fase 2 cierra sus otras sesiones abiertas (una sola vez): avísalo.
  El script de rescate y el seed escriben siempre `sal:hash`, sea cual sea la
  variable en tu terminal: los entiende cualquier versión.
  Antes de cualquiera de las dos: dos administradores globales activos y el
  script de rescate de la misma versión que esté en producción.

---

## Vista previa del backend

Una vista previa es un despliegue del backend en Vercel que no es producción,
para probar una rama antes de fusionarla. **Hoy no hay vistas previas automáticas**:
los dos `vercel.json` solo despliegan la rama `main`, y esta sección no crea nada en
Vercel ni en TiDB. Si alguien hizo alguna a mano, se ve en la lista de
despliegues del panel; desde el repositorio no se puede saber. Describe qué haría falta el día que se decida, y qué
comprobar para que una vista previa no toque nunca producción.

### Qué es y qué no existe todavía

- No hay vistas previas automáticas (`git.deploymentEnabled` de `vercel.json`
  solo admite `main`). Solo saldría una con un despliegue manual desde la
  terminal (`vercel deploy` sin `--prod`), que además sube **la carpeta tal
  como está**, con los cambios sin confirmar, no un commit.
- En Vercel una vista previa corre con `VERCEL_ENV=preview` y en modo
  estricto, como producción: sin Swagger y sin `dev-login`. Compruébalo en el
  panel: desde el repositorio no se puede verificar lo que hace Vercel.
- Que se sepa, no hay base de datos de vista previa, ni almacén de ficheros
  aparte, ni secretos propios (compruébalo en los paneles de Vercel y TiDB).
  Hay que crearlos antes (abajo).

### Regla de oro: nada de producción

Una vista previa no comparte con producción **ni la base, ni el almacén de
ficheros, ni los secretos, ni copias de datos reales, ni certificados**. El
código no lo impide por sí solo (salvo el candado de VERI*FACTU), así que
depende de cómo estén puestas las variables:

| Si la vista previa tuviera… | Pasaría esto |
|---|---|
| la `DATABASE_URL` de producción | Escribiría en la contabilidad real. Si además tuviera la `ENCRYPTION_KEY` de producción y alguien emitiera, reintentara o llamara al cron de envío desde ella, procesaría la cola de VERI*FACTU de producción: los registros en entorno de pruebas de empresas reales saldrían hacia el entorno de pruebas de la AEAT con el certificado real y cambiarían de estado en la base de producción. |
| el `BLOB_READ_WRITE_TOKEN` de producción | Compartiría el almacén. Desde el bloque 7 sus ficheros nuevos van bajo `preview/` y no puede borrar los de fuera de esa carpeta, pero sigue pudiendo **leer** todos. |
| el `JWT_SECRET` de producción | Una sesión abierta en la vista previa valdría en producción. |
| la `ENCRYPTION_KEY` de producción | Podría descifrar certificados, NAF y claves guardadas, si además viera la base. |

La base de vista previa es siempre **otra**: nunca la de producción ni una
copia suya con datos reales.

### Antes de nada: qué hay hoy en Preview

Las variables de Vercel se marcan por entorno (*Production*, *Preview*,
*Development*). Las que se añadieron a mano en el panel, y el almacén de
ficheros al conectarlo, pueden estar marcadas también para *Preview*.

1. Mira los nombres y sus entornos, nunca los valores: `vercel env ls` o el
   panel (*Settings → Environment Variables*).
2. Si alguna variable de producción figura en *Preview*, quítala de *Preview*
   antes de cualquier despliegue de prueba. Es una acción del propietario.
3. Si las tres obligatorias no están en *Preview*, un despliegue de prueba
   falla al arrancar (`500 FUNCTION_INVOCATION_FAILED`). Es el fallo seguro:
   peor sería que arrancara contra producción.

### Variables por entorno

| Variable | Production | Preview | Local |
|---|---|---|---|
| `DATABASE_URL` | Base `conta` de TiDB. | Otra base u otro clúster, vacío. Nunca la de producción. | MySQL o MariaDB local. |
| `JWT_SECRET` | El suyo. | Uno nuevo, distinto. | Cualquiera de desarrollo. |
| `ENCRYPTION_KEY` | La suya. | Una nueva, distinta. | Cualquiera de desarrollo. |
| `CRON_SECRET` | El suyo. | Uno nuevo (hace falta para `/health/detalle`). | Sin poner. |
| `BLOB_READ_WRITE_TOKEN` | El del almacén de producción. | El de un almacén aparte, o sin poner. | Sin poner (disco). |
| `CORS_ORIGIN` | Dominio del frontend. | URL del frontend de prueba. | Por defecto. |
| `VERIFACTU_PRODUCCION` | Solo cuando se decida. | **Nunca.** | **Nunca.** |
| `CARMEN_LLM_ACTIVO`, `ANTHROPIC_API_KEY`, `AZURE_*` | Según se use. | Sin poner. | Opcional. |
| `ALLOW_INSECURE_DEV_AUTH`, `REQUEST_LOG`, `PORT` | Nunca. | Nunca. | Solo aquí. |
| `PASSWORD_HASH_FORMATO` | Según la fase. | La misma fase. | Libre. |

`NODE_ENV` no hace falta ponerla. En el frontend, la vista previa necesita
`API_PROXY_TARGET` con la URL del backend de vista previa: si apunta al de
producción, la «prueba» es contra datos reales.

### Base de datos de vista previa

- Un clúster **aparte** en TiDB Cloud, vacío (mejor que otra base en el
  mismo clúster: con el mismo servidor, los scripts no te dejan distinguirlas).
  Compruébalo en su panel: el host tiene que ser distinto del de producción.
- La URL lleva `sslaccept=strict` y `connection_limit=1`. Se valida con
  `scripts/validar-database-url.sh` (por stdin, sin escribirla en ningún
  fichero del repositorio), que **no** comprueba `connection_limit`: eso se
  mira a mano.
- El esquema se aplica con `ENV_PROD=<fichero de vista previa> bash scripts/aplicar-esquema-prod.sh`.
  Ojo: el script escribe «producción» en sus mensajes aunque el fichero sea el
  de vista previa, y no enseña el host. Antes de decir «sí», comprueba a qué
  servidor apunta esa URL: `scripts/rescatar-admin.ts` con un correo y sin
  `--confirmar` enseña el servidor (no el nombre de la base) y no cambia
  nada; hay que pasarle la `DATABASE_URL` de vista previa en el entorno,
  porque no lee ese fichero. Si es el mismo servidor que producción, para.
- El primer usuario lo crea `prisma/seed.ts`, que fuera de una base local
  exige `SEED_DEMO_PASSWORD` (12 caracteres o más, una contraseña nueva solo
  para la vista previa); después, `scripts/hacer-admin-global.sh` si hace
  falta (le pone una contraseña provisional nueva, que enseña una sola vez, y
  le cierra las sesiones), y la empresa de prueba se da de alta desde la app. Los datos de
  ejemplo (`scripts/seed-demo-data.ts`, `seed-test-data.ts`) se niegan fuera
  de una base local.

### Almacén de ficheros

`src/utils/storage.ts` elige dónde guarda según el entorno (`selectorAlmacen`):

| Entorno | Dónde |
|---|---|
| Sin `BLOB_READ_WRITE_TOKEN` | Disco local (`storage/`). En Vercel no se conserva. |
| `VERCEL_ENV=production` | Vercel Blob, en la raíz del almacén. Nada cambia respecto a antes. |
| `VERCEL_ENV=preview` | Vercel Blob, bajo `preview/`. |
| `VERCEL_ENV=development` | Vercel Blob, bajo `development/`. |
| Token sin `VERCEL_ENV` (un equipo con el token) | Raíz, como antes. No pongas el token de producción en un equipo. |

- La carpeta se aplica al guardar, leer, listar y borrar por clave. Lo que se
  lee por la referencia (URL) guardada en la base sigue leyéndose igual, esté
  donde esté.
- Lo que se guarda por clave (ficheros de una carga de arranque en borrador,
  trozos de una subida a medias) y se subió desde una vista previa o desde
  desarrollo **antes** de este cambio quedó en la raíz y ya no se encuentra:
  se vuelve a subir, y los restos de la raíz se limpian a mano. En producción
  no cambia nada.
- Con carpeta de entorno, el borrado por referencia no toca ficheros de fuera
  de esa carpeta.
- Los nombres `preview/` y `development/` no se cambian una vez usados: las
  referencias quedan guardadas en la base.
- El vaciado de producción (`docs/vaciar-produccion.md`) no toca esas
  carpetas: las cuenta como ficheros que no son de la app. Limpiarlas es una
  tarea manual.
- Lo más seguro sigue siendo un almacén aparte para la vista previa, o
  ninguno. La carpeta es una segunda barrera, no la primera.

### Secretos distintos por entorno

Cada entorno tiene los suyos, generados aparte (`openssl rand -hex 32`). Los
de producción no se copian a *Preview* ni a un equipo. Las variables marcadas
como sensibles no se pueden leer después en el panel: ante la duda de si una
de *Preview* es copia de la de producción, se genera otra.

### Qué no funciona o cambia

- El cron de Vercel no llama a `/cron/carmen-purga` en una vista previa
  (compruébalo en el panel).
- VERI*FACTU: el candado está cerrado. Aun así, no se cargan certificados
  reales en una vista previa.
- Si la protección de despliegues de Vercel está activa en *Preview*, `curl`
  y el frontend reciben un 401 o una redirección antes de llegar a la API.
- La URL de una vista previa cambia en cada despliegue; `CORS_ORIGIN` compara
  el origen exacto.

### Checklist antes de desplegar una vista previa

1. `vercel env ls`: ninguna variable de producción aparece en *Preview*.
2. `DATABASE_URL` de *Preview* validada, con host o base distintos de los de
   producción.
3. Base vacía, esquema aplicado y usuario de prueba creado.
4. Almacén de *Preview* distinto, o sin token.
5. `VERIFACTU_PRODUCCION` no está en *Preview*; `CARMEN_LLM_ACTIVO` no está o
   es `false`.
6. CI en verde en la rama y la carpeta de trabajo sin cambios sin confirmar.

### Checklist después

1. `/health` y `/health/bd` responden 200.
2. `/health/detalle` con el `CRON_SECRET` de *Preview*: `vercelEnv` es
   `preview`, VERI*FACTU en producción es `false` y Carmen con IA es `false`.
3. El `CRON_SECRET` de *Preview* es otro que el de producción: se generó
   aparte y en `vercel env ls` figura solo en *Preview*. No se prueba enviando
   el de producción a la vista previa.
4. La base es otra: entra con el usuario de prueba (que solo existe allí) y
   crea una empresa de prueba; no debe aparecer en producción. No se prueba
   con una cuenta real.
5. Si hay almacén: sube un fichero de prueba y compruébalo en el almacén de
   *Preview* o bajo `preview/`, no en la raíz del de producción.

### Reversión y limpieza de una vista previa

1. Una vista previa no toca el dominio de producción: se borra el despliegue
   en el panel.
2. Si llegó a apuntar a producción: borra el despliegue, rota `JWT_SECRET` y
   `CRON_SECRET` ([Rotación de secretos](#rotación-de-secretos)), revisa la
   auditoría, la bitácora de VERI*FACTU y los ficheros desde la hora del
   despliegue, y restaura una copia si hubo escrituras
   ([Restauración de copias](#restauración-de-copias)).
3. Al terminar: vacía o borra la base y el almacén de vista previa.

---

## Variables de entorno

Fuentes: `src/config/env.ts` (validación al arrancar), `src/config/azure.ts`,
`.env.example` y, en el frontend, `.env.example`. En Vercel: proyecto →
*Settings → Environment Variables*. Las de producción, solo en *Production*:
para *Preview*, valores propios (ver [Vista previa del backend](#vista-previa-del-backend)). Nunca se pegan en tickets, chats ni commits.

Si falta una obligatoria o no cumple, la API **no arranca**. En Vercel se ve
como `500 FUNCTION_INVOCATION_FAILED` en todas las rutas, `/health` incluida.
El error cita el nombre de la variable, nunca el valor.

### Backend: obligatorias en producción

| Variable | Para qué | Reglas |
|---|---|---|
| `NODE_ENV` | Modo de la API. | `production`. Si falta, la API toma `production` (modo estricto). |
| `DATABASE_URL` | Conexión a TiDB. | Empieza por `mysql://` y va **una sola vez** (el 22-12-2026 estaba pegada cuatro veces y perdía el TLS). Lleva `sslaccept=strict`: Prisma ignora `ssl=` y `sslmode=`. **Sin él, en producción la API no arranca** (D49). En serverless, `connection_limit=1` (el CI prueba igual). Sin espacios ni saltos de línea. Compruébala antes de pegarla en Vercel con `scripts/validar-database-url.sh` (la URL entra por stdin y no se muestra). |
| `JWT_SECRET` | Firma los tokens de sesión (HS256). | Mínimo **32 caracteres**, de azar (`openssl rand -hex 32`). No puede ser el de ejemplo ni uno publicado: con un secreto corto o de ejemplo la API no arranca en ningún entorno (AUT-12). Distinto de `ENCRYPTION_KEY`. |
| `ENCRYPTION_KEY` | Cifrado AES-256-GCM en la base: claves de FacturaScripts, certificado de VERI*FACTU y su contraseña, NAF y discapacidad de los trabajadores. | Exactamente 64 caracteres hexadecimales (32 bytes, `openssl rand -hex 32`). **No se cambia a mano**: ver [Rotación de secretos](#rotación-de-secretos). |
| `CORS_ORIGIN` | Orígenes que admite la API. | Dominios del frontend, separados por comas, con `https://`. Sin ella solo admite `localhost` y lo avisa en el log. |
| `BLOB_READ_WRITE_TOKEN` | Ficheros (facturas subidas, PDF, libros, cuentas anuales). | Lo pone Vercel al conectar el *Blob store* al proyecto (*Storage*). No se copia a mano. Sin él, los ficheros se pierden y la API lo avisa al arrancar. |
| `CRON_SECRET` | Protege `/health/detalle` y las tareas `/cron/...` (`Authorization: Bearer <CRON_SECRET>`, comparado en tiempo constante). | 16 caracteres como mínimo; mejor `openssl rand -hex 32`. Si es más corto se ignora: las tareas y `/health/detalle` responden 503. Vercel Cron solo lo envía a `/cron/carmen-purga`. |

### Backend: opcionales

| Variable | Para qué | Notas |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude: lector de facturas y, si se enciende, la IA de Carmen. | Sin ella el lector con Claude no funciona y Carmen responde sin IA. Una clave que no tiene la forma de una real se trata como ausente. |
| `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT`, `AZURE_DOCUMENT_INTELLIGENCE_KEY` | Lector de facturas con Azure (Claude completa lo fiscal). | Las dos o ninguna. El endpoint tiene que ser `https://<recurso>.cognitiveservices.azure.com`. |
| `OCR_LECTOR` | `auto` (por defecto) o `claude` (siempre Claude, sin Azure). | |
| `CARMEN_LLM_ACTIVO` | Interruptor general de la IA de Carmen. | Solo `true` la enciende. Además, cada empresa la activa en sus ajustes. |
| `CARMEN_MODELO` | Modelo de la IA de Carmen. | Solo `claude-haiku-4-5-20251001` o `claude-haiku-4-5`; otro valor la apaga. |
| `CARMEN_TOPE_MENSUAL_EUR`, `CARMEN_TOPE_EMPRESA_DIA`, `CARMEN_TOPE_USUARIO_DIA`, `CARMEN_MENSAJES_USUARIO_DIA`, `CARMEN_MAX_TOKENS_SALIDA` | Topes de gasto y de uso de Carmen. | Por defecto 5 €, 100, 15, 300 y 500. Un valor no válido no tumba la API: apaga la IA y lo avisa en el log. |
| `VERIFACTU_PRODUCCION` | Abre el envío a la AEAT **de verdad**. | Solo admite `si`, y solo vale con `NODE_ENV=production` **y** `VERCEL_ENV=production`, así que las vistas previas nunca envían a la AEAT real. No la pongas hasta que el propietario decida activar VERI*FACTU en real. |
| `AEAT_NIF_EMPRESA_DESARROLLO` | NIF del desarrollador en la cabecera `<AUX>` de los ficheros de la AEAT. | No es secreto. Sin ella va el NIF por defecto del código. |
| `REQUEST_LOG` | `1` registra cada petición (con usuario y empresa). | No en producción. |
| `FS_API_URL`, `FS_API_KEY` | FacturaScripts por defecto. | Solo los usa el seed de la empresa demo. No en producción. |
| `PORT` | Puerto en local (3000). | No se pone en Vercel. |
| `ALLOW_INSECURE_DEV_AUTH` | `1` abre `POST /auth/dev-login` en local. | Solo con `NODE_ENV=development` y fuera de Vercel. Nunca en producción. |
| `VERCEL`, `VERCEL_ENV` | Las pone Vercel. | No se tocan. `VERCEL_ENV` es la tercera llave del candado de VERI*FACTU y decide la carpeta del almacén de ficheros (`preview/`, `development/` o la raíz en producción). |

### Solo en la terminal o en los tests (nunca en Vercel)

| Variable | Para qué |
|---|---|
| `ENCRYPTION_KEY_ANTERIOR` | Clave vieja al rotar `ENCRYPTION_KEY` con `scripts/rotar-encryption-key.ts`. |
| `VERIFACTU_RED_RELOJ_PRUEBAS` | Reloj fijo de la red de seguridad de VERI*FACTU en los tests. Fuera de los tests no se lee. |
| `PERMITIR_BD_REMOTA_EN_TESTS` | Deja a los tests usar una base no local. No la uses: los tests borran datos. |
| `BD_GUARDA_TRANSACCION` | `aviso` relaja en los tests la guarda de transacciones. |
| `VACIADO_EMAIL`, `VACIADO_CLAVE`, `VACIADO_SALIDAS`, `VACIADO_ALMACEN_DISCO`, `VACIADO_COMMIT` | Script de vaciado de producción (`docs/vaciar-produccion.md`). |

### Frontend (`web/`, su propio proyecto de Vercel)

| Variable | Para qué |
|---|---|
| `API_PROXY_TARGET` | URL del backend. El proxy de Next reenvía `/api/conta/*` a esa URL. Obligatoria. |
| `NEXT_PUBLIC_DEMO_MODE` | `true` solo para demos sin backend. En producción, `false` o sin definir. |

El frontend no guarda secretos: `JWT_SECRET`, `DATABASE_URL`, `ENCRYPTION_KEY`
y las demás claves son del backend.

### GitHub

- Variable de repositorio `URL_BACKEND` (no secreta): la usa
  `.github/workflows/vigilancia.yml` para llamar a `/health/bd`, que es pública.

---

## Rotación de secretos

Regla general: genera el valor nuevo (`openssl rand -hex 32`), guárdalo en tu
gestor de secretos, cámbialo en Vercel (*Production*), **vuelve a desplegar**
y comprueba `/health`, `/health/bd` y `/health/detalle`. Después borra el valor
viejo de todas partes. Si un secreto se ha filtrado, se rota **antes** de tocar
git (procedimiento en `docs/SEGURIDAD_Y_SECRETOS.md`).

Si hay que rotar varios a la vez, este orden molesta menos:
contraseña de TiDB → `ENCRYPTION_KEY` → `JWT_SECRET` → `CRON_SECRET`.

### `JWT_SECRET`

1. Genera uno nuevo de 32 caracteres o más que no sea de ejemplo (si no
   cumple, la API no arranca).
2. Cámbialo en Vercel y vuelve a desplegar.
3. **Efecto**: se cierran **todas** las sesiones. Los tokens de acceso y de
   refresco firmados con el secreto viejo dejan de valer y todo el mundo tiene
   que volver a entrar. Hazlo fuera del horario de uso y avisa antes.

### `ENCRYPTION_KEY`

No se cambia sin más: lo ya cifrado dejaría de abrirse (claves de
FacturaScripts, certificados de VERI*FACTU, NAF y discapacidad). Se usa
`scripts/rotar-encryption-key.ts`. Procedimiento completo en
`docs/SEGURIDAD_Y_SECRETOS.md`, «Rotar ENCRYPTION_KEY». Resumen:

1. Copia de la base.
2. **Simulación**, que no escribe y dice cuántos registros cambiaría:
   ```bash
   DATABASE_URL=... ENCRYPTION_KEY_ANTERIOR=<vieja> ENCRYPTION_KEY=<nueva> \
     npx ts-node scripts/rotar-encryption-key.ts --simular
   ```
   Si dice que ningún valor se descifra con esas claves, la vieja no es la buena: para.
3. La misma orden sin `--simular`, con la app sin uso. Desde aquí la API
   desplegada, que aún tiene la clave vieja, no abre lo ya rotado.
4. Cambia `ENCRYPTION_KEY` en Vercel y vuelve a desplegar.
5. Repite la simulación: tiene que dar 0 que cambiaría y 0 errores. Comprueba
   la prueba de conexión de VERI*FACTU de una empresa.
6. **Guarda la clave vieja mientras existan copias de la base hechas con ella**:
   para leer los datos cifrados de una copia restaurada hace falta la clave con
   la que se cifraron.

No la rotes mientras se ejecuta `scripts/migrar-cifrado-empleados.ts`: ese
script cifra con la `ENCRYPTION_KEY` que se le pasa, que tiene que ser la misma
que usa la app.

### Contraseña de TiDB

1. Cámbiala en el panel de TiDB Cloud.
2. Prepara la `DATABASE_URL` nueva y compruébala con
   `scripts/validar-database-url.sh` (por stdin).
3. Cámbiala en Vercel y vuelve a desplegar. **Efecto**: entre el cambio de
   contraseña y el despliegue nuevo, la API no llega a la base (`/health/bd`
   da 503). Hazlo en un momento sin uso y con todo preparado.
4. Actualiza también el `.env.vercel-prod.local` local, del que leen
   `aplicar-esquema-prod.sh`, `aplicar-arreglos-datos.sh` y
   `hacer-admin-global.sh`.
5. Comprueba `/health/bd`. Si todas las rutas dan 500, mira el log: sin
   `sslaccept=strict` la API no arranca.

### `CRON_SECRET`

1. Cámbialo en Vercel y vuelve a desplegar. Vercel Cron (`/cron/carmen-purga`)
   lo toma solo.
2. **Efecto**: el planificador externo que llama a `/cron/verifactu-envio` y a
   `/cron/verifactu-verificacion` (no están en `vercel.json`) y quien consulte
   `/health/detalle` reciben 401 hasta que se les pone el nuevo. Actualízalos
   enseguida. No afecta a las sesiones de los usuarios ni a la vigilancia
   (`/health/bd` es pública).

### Otras claves

`ANTHROPIC_API_KEY`, `AZURE_DOCUMENT_INTELLIGENCE_KEY` y
`BLOB_READ_WRITE_TOKEN`: se genera la nueva en el panel del proveedor (la de
Blob, en el *Blob store* de Vercel), se cambia en Vercel, se vuelve a desplegar
y se revoca la vieja. No cierran sesiones. Mientras tanto, el lector OCR o la
subida de ficheros pueden fallar.

---

## Restauración de copias

- **Base de datos (TiDB Cloud)**: la copia y la restauración se hacen desde el
  panel de TiDB Cloud (sección de copias de seguridad del clúster). Antes de
  necesitarlo, **comprueba en el panel** qué ofrece el plan contratado: copias
  automáticas y su retención, copias manuales, restauración a un momento dado
  (*point-in-time*) y si la restauración crea un clúster nuevo o sobrescribe el
  actual. Este documento no lo da por hecho: depende del plan y del proveedor.
- **Cómo restaurar sin perder más**: restaura en un clúster o base **nuevo**,
  comprueba los datos (empresas, últimas facturas, asientos) y solo entonces
  apunta `DATABASE_URL` en Vercel a la base restaurada y vuelve a desplegar.
  Lo grabado después de la copia se pierde: anótalo antes.
- **Clave de cifrado**: los datos cifrados de la copia solo se abren con la
  `ENCRYPTION_KEY` que estaba en uso cuando se hizo. Si se rotó después, hay que
  pasar de la vieja a la actual con `scripts/rotar-encryption-key.ts` sobre la
  base restaurada.
- **Ficheros**: las copias de TiDB **no** incluyen los ficheros de Vercel Blob.
  Comprueba en el panel de Vercel qué conserva el *Blob store*. El script de
  vaciado (`docs/vaciar-produccion.md`) hace además una copia local de los
  datos y los ficheros.
- Practica una restauración en un clúster de prueba antes de necesitarla.

---

## Qué presenta la app y qué solo genera

- **Modelos de la AEAT** (303, 111, 115, 202, 390, 200, 347, 349, 180 y 190):
  la app **calcula y genera** el borrador y el fichero con el diseño de
  registro de la AEAT. **No los presenta**: el código no se conecta con la sede
  para ningún modelo. La presentación la hace el usuario o su asesoría en la
  Sede electrónica, con su certificado. Después se marca en la app como
  presentado, con el justificante PDF opcional («presentado fuera de la app»).
  Revisa cada borrador antes de presentarlo.
- **Libros, cuentas anuales y documentos para el Registro Mercantil**: se
  generan para descargarlos. La app no los deposita ni los legaliza.
- **VERI*FACTU**: es lo único que la app **envía de verdad** a la AEAT. Manda
  los registros de facturación al servicio web de la AEAT con el certificado
  de la empresa (`src/services/verifactu/`). El envío arranca en segundo plano
  tras emitir y lo repite `/cron/verifactu-envio`, que necesita un planificador
  externo porque no está en `vercel.json`. La tarea diaria `/cron/carmen-purga`
  envía también lo pendiente, como red de seguridad.
  - Por defecto envía al **entorno de pruebas** de la AEAT.
  - Al entorno real, solo con el triple candado: `VERIFACTU_PRODUCCION=si`,
    `NODE_ENV=production` y `VERCEL_ENV=production`. `/health/detalle` dice si
    está abierto.
- **Lector de facturas**: manda los documentos a Anthropic (Claude) y, si está
  configurado, a Azure Document Intelligence para leerlos. No presenta nada.

## Limitaciones conocidas

Fiscales (detalle en la auditoría y en `docs/`):

- **Sin prorrata** del IVA: el ajuste se rechaza. Con ventas exentas sin
  derecho a deducción que bajan la prorrata del 100 %, el 303 y el 390 no dan
  fichero. Tampoco hay criterio de caja.
- **Sin recargo de equivalencia** (`docs/RECARGO_EQUIVALENCIA_LIMITACION.md`).
- **Sin la casilla [77]** (diferimiento del IVA de importación). Si la empresa
  lo tiene marcado, el DUA se rechaza con un aviso. Hay que implementarla antes
  de usar la app con una empresa que difiera el IVA.
- **Sin regularización de bienes de inversión.**
- **Sin aranceles ni suplidos del transitario** en las importaciones: solo la
  cuota del IVA del DUA.
- Modelo 200: ver `docs/MODELO_200_LIMITACIONES.md`.

VERI*FACTU, según el código de esta rama:

- La anulación de facturas no está expuesta en la app y la subsanación solo
  cubre la descripción de la operación.
- `/cron/verifactu-envio` y `/cron/verifactu-verificacion` no están en
  `vercel.json`: hay que programarlos en un planificador externo con
  `CRON_SECRET`. La verificación responde 500 cuando encuentra problemas
  (`conProblemas` > 0), para que el planificador avise: el detalle queda en la
  bitácora de VERI\*FACTU de cada empresa y en los logs de Vercel. El envío responde 503 si no ha podido
  leer la base: cron-job.org avisa cuando falla varias veces seguidas.
- Las fechas de obligación están solo en `src/services/verifactu/plazos.ts`,
  con la norma y el día en que se comprobaron. Dependen de normativa que puede
  cambiar (el propio fichero dice qué pasaría si no se convalida el real
  decreto-ley). Compruébalas en el BOE y en la AEAT antes de cada entrega y
  actualiza ese fichero si cambian.

Técnicas:

- **Sin cookie httpOnly**: el token de sesión se guarda en el `localStorage`
  del navegador. Un script inyectado podría llevarse la sesión.
- Sin recuperación de contraseña por correo (ver [Rescate de administrador](#rescate-de-administrador)).
- En Vercel el estado en memoria no se conserva entre invocaciones, hay
  arranques en frío y cada función tiene un tiempo máximo. El OCR y el envío a
  la AEAT pueden acercarse a ese límite.

---

## Tests

### Backend

Necesita una MySQL 8 o MariaDB **local**. Los tests se niegan a usar una base
que no sea `localhost` o `127.0.0.1`, porque borran datos. Usa una base vacía
solo para pruebas:

```bash
export DATABASE_URL="mysql://root@127.0.0.1:3306/conta_test"
export NODE_ENV=test
npx prisma db push --skip-generate      # crea las tablas en la base de pruebas
node scripts/comprobar-sql-esquema.js   # SQL de esquema versionado y MARCAS
npx tsc --noEmit -p .                   # tipos
npx jest --runInBand                    # toda la batería (larga)
npx jest src/tests/readme-deploy.test.ts   # un fichero suelto
```

`src/tests/jest.setup.ts` pone valores sintéticos en `JWT_SECRET`,
`ENCRYPTION_KEY` y las demás variables: no hace falta ningún secreto real. El
CI (`.github/workflows/tests.yml`) hace lo mismo con MySQL 8, también con
`connection_limit=1`.

### Frontend

```bash
cd web
npm ci
npm run typecheck
npm test            # node --test tests/**/*.test.mjs
npx next lint
npm run build
```

Las pruebas de navegador (Playwright) van en el CI: `npm run ci:test`.

---

## Scripts de operación

Todos se lanzan desde Git Bash en la carpeta del backend. Ninguno imprime la
URL de la base ni los secretos. Los que tocan producción enseñan antes qué van
a hacer y piden confirmación (o tienen `--simular`).

| Script | Qué hace |
|---|---|
| `scripts/aplicar-esquema-prod.sh` | Aplica a TiDB el esquema de `prisma/schema.prisma`: comprueba las `MARCAS`, enseña el SQL, pide «sí», solo añade y lo verifica al final. |
| `scripts/aplicar-arreglos-datos.sh` | Ejecuta todos los `prisma/arreglos/*.sql` (repetibles). |
| `scripts/configurar-vercel-prod.sh` | **Solo para la primera instalación, y solo el propietario.** No pide confirmación: sube a *Production* las variables obligatorias (con `--force`), aplica el esquema con `prisma db push`, ejecuta `prisma/seed.ts` y redespliega producción. Si no encuentra su fichero local de claves, **genera `JWT_SECRET` y `ENCRYPTION_KEY` nuevas**: con producción ya en marcha eso cierra todas las sesiones y deja sin poder descifrar lo guardado. No sirve para una vista previa. |
| `scripts/validar-database-url.sh` | Comprueba una `DATABASE_URL` recibida por stdin: `mysql://`, una sola vez, sin espacios, con `sslaccept=strict`. |
| `scripts/hacer-admin-global.sh <correo> [--quitar]` | Da o quita el modo administrador global. Antes de preguntar enseña el nombre y el host de la base. Al darlo a quien no lo era, en una sola transacción: lo marca, le pone una **contraseña provisional nueva** (se enseña una sola vez; vale 7 días y hay que cambiarla al entrar), **cierra todas sus sesiones** y lo anota en la auditoría (`UPDATE_USUARIO`, autor `script:hacer-admin-global`). Si ya lo era no toca nada. `--quitar` no cambia la contraseña, queda en la auditoría y se niega con el único administrador global activo. |
| `scripts/rescatar-admin.ts` | Contraseña provisional para un administrador que ha perdido la suya (abajo). |
| `scripts/rotar-encryption-key.ts [--simular]` | Vuelve a cifrar con la `ENCRYPTION_KEY` nueva (arriba). |
| `scripts/migrar-cifrado-empleados.ts [--simular]` | Cifra el NAF y la discapacidad que quedan en claro (SEG-06), después de desplegar el código que los lee. |
| `scripts/vaciar-produccion.sh` | Deja producción a cero para entregar (`docs/vaciar-produccion.md`). Solo cuando lo decida el propietario. |

---

## Rescate de administrador

La app no tiene recuperación de contraseña por correo: la de un usuario solo la
restablece un administrador global desde **Administración**. Si quien la pierde
es el único administrador global, se usa `scripts/rescatar-admin.ts` (AUT-15).

**Antes de entregar: deja al menos DOS administradores globales activos** (con
`scripts/hacer-admin-global.sh`). Así uno siempre puede restablecer la del otro
desde el panel y este script queda solo para la emergencia.

Ojo al nombrar: `hacer-admin-global.sh` **cambia la contraseña** de quien
nombra (la que tenía deja de valer) y le cierra las sesiones. La provisional
sale una sola vez por la consola: apúntala antes de cerrarla. Si te nombras a
ti mismo y la pierdes, o pasan los 7 días sin entrar, la salida es
`scripts/rescatar-admin.ts`. A quien ya era administrador global no le cambia
nada.

Qué hace, para el correo que le pases:

1. Genera una contraseña provisional fuerte (16 caracteres, la misma función que el panel).
2. Guarda solo su hash, con el formato de la fase vigente de AUT-10 (`sal:hash` en la fase 1; `scrypt$` con los parámetros en el hash en la fase 2).
3. La marca como provisional: vale 7 días y, al entrar, la app obliga a poner una propia.
4. Cierra **todas** sus sesiones: los tokens de acceso y de refresco llevan la
   huella del hash de la contraseña y el servidor la compara en cada petición,
   así que ninguno de los emitidos antes vuelve a valer.
5. Lo anota en la auditoría (`AuditLog`, acción `RESCATE_CONTRASENA`, autor
   `script:rescatar-admin`, con el usuario y el equipo del sistema que lo lanza).
   Nunca la contraseña.
6. Enseña la contraseña **una sola vez** por la consola. No queda guardada en ningún sitio.

No cambia nada más: ni el modo administrador, ni las empresas, ni si está
activo (si está desactivado lo avisa; otro administrador tendrá que reactivarlo).

Salvaguardas:

- `DATABASE_URL` se pasa **de forma explícita** en la orden; si falta, no hace nada.
- Siempre enseña a qué **servidor** de base apunta (solo el host, nunca usuario
  ni contraseña) y si es local o no.
- Sin `--confirmar` solo mira: dice si el usuario existe y no cambia nada.
- Si el correo no tiene usuario, se niega (código de salida 1).

Uso (Git Bash, desde la carpeta del backend; primero sin `--confirmar` para ver
servidor y usuario). La URL se toma del fichero local de producción, así no
aparece en la pantalla ni en el historial de la terminal:

```bash
DATABASE_URL="$(grep -m1 '^DATABASE_URL=' .env.vercel-prod.local | cut -d= -f2-)" \
  npx ts-node scripts/rescatar-admin.ts admin@tuempresa.es
# Si el servidor y el usuario son los que esperas:
DATABASE_URL="$(grep -m1 '^DATABASE_URL=' .env.vercel-prod.local | cut -d= -f2-)" \
  npx ts-node scripts/rescatar-admin.ts admin@tuempresa.es --confirmar
```

Códigos de salida: `0` hecho · `1` no hay usuario o error · `2` uso (faltan
argumentos, falta `DATABASE_URL` o falta `--confirmar`).

Después: entrega la contraseña al administrador por un canal seguro (en persona
o por teléfono, no por correo). Si tenía la cuenta bloqueada por demasiados
intentos fallidos, el bloqueo se levanta solo a los 15 minutos.

---

## Criterios de permisos y decisiones aplazadas

Lo que sigue es **decisión del propietario**, tomada el **28-12-2026**. No
cambia cómo funciona la app: deja por escrito lo que ya hace, para que nadie lo
tome por un descuido, y lo que se ha decidido no hacer por ahora. Si algún día
se cambia de criterio, se cambia el código y después este apartado.

### Quién puede qué

- **D32. El administrador global puede todo.** En cualquier empresa puede hacer lo mismo que el administrador de esa empresa. También marcar como listas las cuentas anuales de cualquier empresa, cerrar el ejercicio y deshacer el cierre. Cada cosa queda anotada en la auditoría con su usuario. Una excepción, ya decidida antes (D31): una empresa desactivada es de solo lectura también para él.
- **D35. Tesorería.** Quien lleva tesorería (permiso de modificar tesorería) puede crear asientos al conciliar un movimiento del banco, aunque no tenga permiso de contabilidad.
- **D35. Archivo.** Quien consulta contabilidad (permiso de ver contabilidad) puede abrir el archivo de documentos, salvo los PDF de nóminas, que solo se ven con permiso de nóminas.
- **D35. Datos de la empresa.** Cualquier usuario de la empresa ve sus datos legales y su logo. Cambiar los datos legales pide ser administrador de la empresa; el logo lo puede cambiar quien tenga permiso de modificar contabilidad o ventas.

Es cómodo para una empresa pequeña, donde una persona hace varias tareas. A
cambio, más gente toca los libros y ve documentos que con un reparto más
estricto: conviene tenerlo presente al dar perfiles.

### Perfil de solo lectura

- **D47.** El perfil de solo lectura ve el estado de «Puesta en marcha», porque basta el permiso de ver contabilidad. No puede subir, confirmar, borrar ni cambiar nada: eso pide permiso de modificar contabilidad o ser administrador de la empresa.

### No se hace ahora

- **D7. Se deja el lector antiguo de gastos.** Ninguna pantalla lo usa ya, pero sigue en el servidor. Motivo: no se sabe si algo externo (una integración, un correo) lo llama todavía; eso solo se ve en los registros de producción. Avisa de las facturas repetidas igual que el lector nuevo.
- **D29. Sigue la contraseña provisional; no hay invitación por correo.** Al crear un usuario, o al dar una empresa a una cuenta que ya existía y cuya contraseña pudo conocer otra persona, la app genera una contraseña provisional, se la enseña una sola vez a quien hace el cambio y este se la pasa al usuario. Caduca a los 7 días y hay que cambiarla al entrar. Motivo: la invitación por correo exige contratar y configurar un servicio de correo saliente, además de una tabla y una pantalla nuevas. Mientras tanto, quien da el alta conoce la provisional durante un rato, y hay que avisar a los usuarios de que un administrador puede ponerles una nueva.
- **D42. No se anotan los intentos rechazados** por falta de permiso de cerrar el ejercicio, deshacer el cierre o marcar las cuentas como listas. Motivo: el intento no cambia nada, la pantalla ya esconde esos botones a quien no es administrador y se evitan filas de más en la auditoría. Sí se anotan los cierres que no se hacen por una regla contable.
- **D44. El rastro de plataforma no se consulta desde la app.** Son las anotaciones sin empresa: entradas, altas de usuario sin empresa y cambios de usuario hechos desde Administración. Tampoco se ve desde la app el detalle de cada anotación. Motivo: el detalle puede llevar datos personales y haría falta decidir qué se enseña de cada tipo de acción. Mientras tanto, alguien técnico lo consulta en la base (tabla `AuditLog`).
- **D50. Sin candado de NIF único de empresa en la base.** La app comprueba el NIF al crear una empresa o al cambiarlo, dentro de la misma transacción. Queda un riesgo: dos altas con el mismo NIF en el mismo instante podrían entrar las dos. Motivo: el candado pide cambiar el esquema y revisar antes si en producción hay NIF repetidos, y la empresa de pruebas de VERI\*FACTU comparte NIF con la real a propósito. Las altas las hace el administrador global, de una en una, así que el caso es poco probable.

---

## Seguridad y conformidad

La app **no es «100 % segura ni conforme»**, y este documento no lo certifica.
Las auditorías y las correcciones reducen el riesgo, no lo eliminan. Antes de
operar con datos reales de clientes:

- Encarga un **pentest externo** (prueba de intrusión) del backend y del frontend.
- Pide a la **asesoría fiscal** que valide los modelos, los libros de IVA y
  VERI*FACTU con casos reales de la empresa, en especial lo que figura en
  [Limitaciones conocidas](#limitaciones-conocidas).
- Revisa `docs/SEGURIDAD_Y_SECRETOS.md` y los pendientes del propietario que
  recoge la auditoría.
