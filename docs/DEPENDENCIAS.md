# Dependencias y avisos de npm audit (CFG-15)

Estado a 22-12-2026, rama `fix/bloque6-cierre`. Revisado con `npm audit` (sin `--force`) en el backend y en `web/` del frontend.

## Decisión

- **zod se queda en la 3** (`^3.23.8`, resuelve 3.25.x) y **@vercel/blob en la 2** (`^2.4.1`, resuelve 2.9.0). Las dos subidas (zod 4, @vercel/blob 3) son de versión mayor y cambian la API.
- La subida se hará **con Dependabot después del bloque 6**: cuando abra la PR de la versión mayor, se revisa con la batería completa antes de fusionar. No se usa `npm audit fix --force`.
- `src/tests/cfg15-dependencias-mayores.test.ts` falla si `package.json` o el lock pasan a otra versión mayor. Quien haga la subida actualiza a la vez ese test y este documento.

## Arreglos aplicados ahora (`npm audit fix`, sin `--force`)

Solo cambian versiones de parche o menores dentro de los rangos ya declarados; ningún `package.json` cambia.

| Repo | Paquete | Antes | Después | Dónde se usa |
|---|---|---|---|---|
| backend | handlebars | 4.7.9 | 4.7.10 | desarrollo (ts-jest) |
| backend | semver | 7.8.4 / 6.3.1 | 7.8.6 / 6.3.2 | desarrollo (Jest, ts-jest) |
| web | browserslist | 4.28.6 | 4.30.0 | compilación |
| web | baseline-browser-mapping | 2.10.43 | 2.11.46 | compilación |
| web | postcss-selector-parser | 6.1.4 | 6.1.6 | compilación (Tailwind) |

Además se actualizan sus dependencias de datos (caniuse-lite, electron-to-chromium, node-releases, update-browserslist-db) y sale `cssesc`, que ya no hace falta.

## Avisos que quedan

### Backend (`npm audit --omit=dev`: 4 altas, todas de la misma raíz)

| Aviso | Por qué queda | ¿Alcanzable? |
|---|---|---|
| zod < 4.6.6 ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)): consumo de memoria al validar colecciones enormes con límites | El arreglo es zod 4 (mayor) | Poco. El cuerpo de las peticiones está limitado antes de llegar a zod: 1 MB en general (SEG-07), 16 KB en Carmen, 4,5 MB en subidas e importaciones y 20 MB solo en el lector de facturas (`src/app.ts`). Con esos topes no se puede mandar una colección del tamaño que hace falta para agotar la memoria de la función. |
| @vercel/cli-config ≤ 0.3.5, @vercel/oidc 3.6.0 - 4.0.5, @vercel/blob 2.x | Arrastran una copia propia de zod 4.1.11 (`node_modules/@vercel/cli-config/node_modules/zod`). El arreglo es @vercel/blob 3 (mayor) | No. Esa copia de zod solo valida el fichero de configuración local de la CLI de Vercel, que @vercel/oidc lee para buscar un token cuando no hay variables de entorno. No recibe datos de los usuarios. En producción el token llega por `BLOB_READ_WRITE_TOKEN`. |

En desarrollo no queda nada más tras el arreglo.

### Frontend `web/` (`npm audit --omit=dev`: 1 crítica y 1 alta)

| Aviso | Por qué queda | ¿Alcanzable? |
|---|---|---|
| next ≤ 16.3.0-preview.10 (crítica, varios avisos) | Arreglo = Next 16 (mayor). Es el hallazgo CFG-08, que se trata aparte | Parcial. Muchos avisos son de servidores autoalojados, del optimizador de imágenes o de Server Actions; la app se sirve en Vercel. Ver CFG-08. |
| postcss ≤ 8.5.22 (dentro de next) | Va con Next 16 | No en ejecución: solo se usa al compilar el CSS propio. |
| glob, minimatch, @next/eslint-plugin-next, eslint-config-next (solo desarrollo) | Arreglo = eslint-config-next 16 (mayor), atado a Next 16 | No: solo los usa `next lint` en local y en CI, con ficheros del repo. |

## Cómo repetir la revisión

```
npm audit --omit=dev       # lo que llega a producción
npm audit                  # todo, desarrollo incluido
npm audit fix              # nunca con --force; revisar el diff del package-lock.json
```

Si `npm audit` no tiene red, se anota y se repite cuando la haya.
