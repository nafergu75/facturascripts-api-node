# Dependencias y avisos de npm audit (CFG-15)

Estado a 22-12-2026, rama `fix/bloque6-cierre`. Revisado con `npm audit` (sin `--force`) en el backend y en `web/` del frontend.

## Decisión

- **zod está en la 4** (`^4.6.7`, resuelve 4.6.7; como mínimo 4.6.6, que corrige GHSA-mrhx-c7xc-m3w5) y **@vercel/blob en la 3** (`^3.0.1`, resuelve 3.0.1). Se subieron con la PR de Dependabot (zod 3 → 4 y @vercel/blob 2 → 3) y la batería completa, sin `npm audit fix --force`.
- Cambios de código que pidió zod 4: `invalid_type_error`/`required_error` y `errorMap` pasan a `error` (con los mismos mensajes en castellano: si falta el campo, el de «falta»; si el tipo es otro, el de «tipo»), `z.record` lleva el esquema de la clave y en los avisos `too_big` el tipo está en `issue.origin`. @vercel/blob 3 no pidió cambios (`put`, `get` con `access: 'private'` y `useCache`, `del` y `list` siguen igual; pide Node 22 o superior y el proyecto usa Node 24).
- `src/tests/cfg15-dependencias-mayores.test.ts` falla si `package.json` o el lock pasan a otra versión mayor, o si zod baja de la 4.6.6. Quien cambie la versión mayor actualiza a la vez ese test y este documento.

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

### Backend

Con zod 4.6.7 y @vercel/blob 3.0.1 desaparecen los cuatro avisos altos de zod (el de zod < 4.6.6, GHSA-mrhx-c7xc-m3w5, y los de @vercel/cli-config, @vercel/oidc y @vercel/blob 2, que arrastraban una copia propia de zod 4.1.11). Ya no queda ninguna copia de zod anterior a la 4.6.6 en el lock.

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
