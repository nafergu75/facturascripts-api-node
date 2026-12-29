# Seguridad y secretos

Guía de gestión de credenciales de este backend. Léela antes de tocar variables
de entorno o de hacer un despliegue.

---

## Incidente del 01-08-2026

Un `git add .` ejecutado desde la raíz arrastró 1.271 ficheros al repositorio
**público**, incluidos proyectos ajenos y tres credenciales. El historial se
reescribió el mismo día (commit raíz único, `6595f20`).

### Qué se expuso

| Credencial | Estado | Acción |
|---|---|---|
| `FS_API_KEY` (token real de FacturaScripts) | Expuesta en repo público | **Rotar — obligatorio** |
| `ENCRYPTION_KEY` de desarrollo | Expuesta | Rotar si se usó fuera de local |
| `JWT_SECRET` de desarrollo (placeholder) | Expuesta | Sin riesgo si nunca salió de local |
| `ANTHROPIC_API_KEY` | **No expuesta** — el `.gitignore` protegió el `.env` | Ninguna |

### Por qué hay que rotar igualmente

Reescribir el historial **no borra los commits de GitHub**. El commit antiguo
(`8f75a3f`) quedó huérfano pero sigue sirviéndose por URL directa, y GitHub lo
mantiene indefinidamente salvo que se pida su purga a soporte. Verificado tras
el force-push: la página del commit seguía cargando con los 1.271 ficheros.

Para purgarlo de verdad hay dos vías, y conviene hacer ambas:

1. **Rotar la clave.** Es lo único que anula el valor de la credencial filtrada.
   Es la acción prioritaria; todo lo demás es secundario.
2. **Pedir la purga a GitHub Support** (<https://support.github.com/>),
   indicando repo y SHA del commit huérfano. Sin esto, el commit sigue accesible.

Considerar también poner el repositorio en privado mientras se resuelve.

---

## Variables de entorno

El backend valida su configuración al arrancar (`src/config/env.ts`). Si falta
una variable obligatoria, el proceso **muere en el arranque** — en Vercel eso se
manifiesta como `500 FUNCTION_INVOCATION_FAILED` en todas las rutas, incluida
`/health`.

### Obligatorias

| Variable | Descripción |
|---|---|
| `DATABASE_URL` | Cadena de conexión. En producción debe apuntar a una BD accesible desde internet — un `127.0.0.1` local no vale en serverless. Lleva `sslaccept=strict`; sin él, en producción la API no arranca. |
| `JWT_SECRET` | Firma de tokens JWT. 32 bytes en hex. |
| `ENCRYPTION_KEY` | Cifrado AES-256-GCM. Exactamente 32 bytes en hex (64 caracteres). |

### Opcionales

| Variable | Descripción |
|---|---|
| `FS_API_URL` / `FS_API_KEY` | Conexión a la API de FacturaScripts. |
| `ANTHROPIC_API_KEY` | Asistente Carmen y lectura OCR de facturas. |
| `CORS_ORIGIN` | Orígenes permitidos, separados por comas. |

### Generar valores seguros

```bash
openssl rand -hex 32
```

Genera uno **distinto** para `JWT_SECRET` y para `ENCRYPTION_KEY`. Nunca
reutilices los valores de desarrollo en producción.

### Configurarlas en Vercel

Dashboard → proyecto → Settings → Environment Variables. Márcalas **solo** para
*Production*. Una vista previa lleva valores propios, nunca los de producción
(ver «Vista previa del backend» en `README-DEPLOY.md`).

Vercel **no aplica variables nuevas a despliegues ya construidos**: después de
añadirlas hay que hacer un redeploy para que surtan efecto.

---

## Rotar ENCRYPTION_KEY

`ENCRYPTION_KEY` cifra en la base las claves de FacturaScripts
(`Company.fsApiKeyEnc`, formato v0), el certificado de VERI*FACTU con su
contraseña (`VerifactuCertificado.pfxEnc` y `passEnc`, formato v1 ligado a la
empresa) y el NAF y la discapacidad de los trabajadores (`Empleado.nafEnc` y
`discapacidadEnc`, v1, SEG-06). Si se cambia la variable sin más, todo eso deja de abrirse. El script
`scripts/rotar-encryption-key.ts` lo vuelve a cifrar con la clave nueva (SEG-11).

Qué hace el script:

- Lee la clave vieja de `ENCRYPTION_KEY_ANTERIOR` y la nueva de `ENCRYPTION_KEY`
  (64 caracteres hex cada una; si son iguales, no hace nada).
- Salta los valores vacíos o nulos (empresas sin FacturaScripts).
- Es idempotente: lo que ya se abre con la clave nueva lo deja como está. Se
  puede repetir sin miedo si se corta a medias.
- Cada registro va en su propia transacción y solo se escribe si el valor no ha
  cambiado mientras tanto. El certificado se descifra fuera de la transacción.
- Si un campo no se abre con ninguna de las dos claves, ese registro entero se
  queda como está y sale como `ERROR` con su id (código de salida 1).
- Nunca imprime valores, ni cifrados ni en claro: solo recuentos e ids.

Procedimiento:

1. Genera la clave nueva (`openssl rand -hex 32`) y guárdala donde guardes los
   secretos. No la pegues en tickets, chats ni commits.
2. Haz una copia de la base (al menos de `Company`, `VerifactuCertificado` y
   `Empleado`: son las tres tablas que el script vuelve a cifrar).
3. Simula. No escribe nada y dice cuántos registros cambiaría:

   ```bash
   DATABASE_URL=... ENCRYPTION_KEY_ANTERIOR=<vieja> ENCRYPTION_KEY=<nueva> \
     npx ts-node scripts/rotar-encryption-key.ts --simular
   ```

   Si sale «ningún valor se descifra con estas claves», la clave vieja no es la
   buena: para aquí.
4. Ejecuta sin `--simular`. Desde aquí la API desplegada (que sigue con la
   clave vieja) no podrá abrir lo ya rotado hasta el paso 5: hazlo en un
   momento sin uso o con la API parada, y sin subir certificados entre medias.
5. Cambia `ENCRYPTION_KEY` en Vercel por la nueva y vuelve a desplegar (Vercel
   no aplica variables nuevas a despliegues ya construidos).
6. Repite el paso 3: debe decir 0 que cambiaría y 0 errores. Si alguien guardó
   algo con la clave vieja entre los pasos 4 y 5, el script lo recoge ahora.
7. Comprueba una empresa con FacturaScripts y la prueba de conexión de
   VERI*FACTU. Después borra la clave vieja de todas partes.

Si se añade otro campo cifrado (`*Enc`) al esquema, hay que sumarlo al script
(`src/services/rotacionClave.service.ts`).

---

## Cifrado de datos personales en reposo

Qué se cifra a nivel de campo (AES-256-GCM con `ENCRYPTION_KEY`):

| Dato | Columna | Formato y contexto | Por qué |
|---|---|---|---|
| Clave de FacturaScripts | `Company.fsApiKeyEnc` | v0 | Secreto de acceso a otro sistema. |
| Certificado VERI*FACTU y su contraseña | `VerifactuCertificado.pfxEnc`, `passEnc` | v1, `verifactu:<companyId>:pfx` / `:pass` | Firma en nombre de la empresa. |
| NAF del trabajador | `Empleado.nafEnc` | v1, `empleado:<companyId>:naf` | Identificador de Seguridad Social; la app solo lo muestra en la ficha. |
| Discapacidad del trabajador (grado 0-3 del 190) | `Empleado.discapacidadEnc` | v1, `empleado:<companyId>:discapacidad` | Dato de salud (art. 9 RGPD): categoría especial. |

El contexto va como datos asociados: un valor copiado a otra empresa o a otro
campo no se descifra.

NAF y discapacidad (SEG-06, 21-12-2026):

- Las altas, las ediciones y la importación de nóminas escriben solo en
  `nafEnc` / `discapacidadEnc` y dejan `naf` / `discapacidad` a NULL. Cualquier
  edición de un trabajador cifra también lo que tuviera en claro.
- La lectura usa la columna cifrada y, si está vacía, la antigua en claro: los
  datos anteriores siguen funcionando sin migrar (ficha, listado, modelo 190).
- `scripts/migrar-cifrado-empleados.ts` cifra lo que queda en claro y pone el
  claro a NULL. Es idempotente, tiene `--simular` y no imprime valores. **Lo
  aplica Ignacio**, en este orden: (1) esquema
  (`scripts/aplicar-esquema-prod.sh`; SQL en
  `prisma/arreglos/2026-12-21-SEG-06.sql`), (2) desplegar el código que lee
  las columnas nuevas, (3) copia de la tabla `Empleado`, (4)
  `DATABASE_URL=... ENCRYPTION_KEY=<la de la app> npx ts-node scripts/migrar-cifrado-empleados.ts --simular --base=<nombre de la base>`,
  (5) lo mismo sin `--simular`, (6) otra vez con `--simular`: debe decir 0.
  La `ENCRYPTION_KEY` tiene que ser la misma que usa la app. Lo primero que
  escribe el script es el nombre y el host de la base: compruébalo en el paso
  (4). Si la base no es local, en los pasos (4) a (6) hay que escribir su
  nombre en `--base=<nombre>`: sin él, o si no coincide, el script sale con 2
  sin abrir la base. Si ya hay datos cifrados de trabajadores y la clave no
  abre ninguno, se niega a empezar (salida 2) sin tocar nada; si todavía no
  hay ninguno, prueba la clave contra la clave de FacturaScripts de la empresa
  y el certificado. Si en la base no hay ningún dato cifrado, la pasada real
  se niega (no hay con qué comprobar la clave) y `--simular` lo avisa: en ese
  caso guarda antes algo cifrado desde la aplicación (por ejemplo, da de alta
  un trabajador con su número de afiliación). La pasada real deja una línea
  en la auditoría por cada empresa con fichas cambiadas, solo con recuentos
  (acción `MIGRAR_CIFRADO_EMPLEADOS`), y cambia la fecha de última
  modificación de esas fichas. Y si una fila tiene el dato en claro y además un cifrado
  que no se puede leer, la deja como está y la saca como `ERROR` (salida 1).
- Las columnas en claro no se borran (cambios de esquema solo aditivos). Cuando
  la migración diga 0 en producción se podrá decidir quitarlas.

Qué queda en claro y por qué:

- **NIF / NIE** (trabajadores, clientes, proveedores, cónyuge del 190): se
  buscan y se filtran por él (índice único `companyId + nif`, búsqueda del
  listado, cruce de la importación de nóminas por NIF, modelos 111/190/347/349,
  VERI*FACTU). Cifrado con IV aleatorio no se podría buscar ni indexar; haría
  falta un hash ciego aparte. Es además un dato que figura en todas las
  facturas que la empresa emite y recibe.
- **IBAN** (cuentas de la empresa y de cobro): sale impreso en las facturas y
  en los ficheros bancarios; no es categoría especial.
- El resto de datos de la ficha (nombre, fechas, provincia, año de
  nacimiento, situación familiar) tampoco son categoría especial.

Lo que no cubre este cifrado: la base de datos entera y sus copias. El cifrado
en reposo del disco de TiDB Cloud y de sus copias lo da el proveedor; hay que
confirmarlo en su panel y anotarlo aquí (pendiente).

---

## Reglas para no repetirlo

**Nunca `git add .` en este repositorio.** Su raíz comparte carpeta en disco con
una veintena de proyectos sin relación. Añade ficheros por ruta explícita, o
revisa `git status` antes de confirmar. El arreglo de fondo — mover el backend a
su propia carpeta — sigue pendiente.

**Los secretos van solo en `.env`**, nunca en código, documentación ni tests. El
fallback de `src/tests/jest.setup.ts` usa un valor de relleno evidente
(`deadbeef…`) precisamente para que nadie lo confunda con una clave real.

**Revisa qué cubre `.gitignore` antes de fiarte.** El patrón `.env` no cubría
`.env.local.bak`, y por eso una copia de seguridad se coló en el commit. Ahora
el patrón es `.env*` con excepción de `.env.example`.

**Antes de un push grande, escanea:**

```bash
git diff --cached --name-only | xargs grep -lIE "sk-ant-|AKIA|BEGIN.*PRIVATE"
```

---

## Si vuelve a filtrarse una credencial

1. Rota la credencial. Primero esto, antes que tocar git.
2. Reescribe el historial (`git filter-repo`, o un commit raíz nuevo si el
   historial es corto) y haz force-push.
3. Pide la purga de los commits huérfanos a GitHub Support.
4. Revisa los logs de acceso del servicio afectado por si hubo uso indebido.
