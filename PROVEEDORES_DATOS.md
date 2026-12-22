# Proveedores que reciben datos

Servicios externos a los que el backend envía datos de las empresas usuarias o
de sus terceros (clientes, proveedores, trabajadores). Sirve como base del
registro de actividades de tratamiento y de la lista de encargados (art. 28 y
30 RGPD). Aquí no hay secretos: solo el nombre de la variable que activa cada
servicio.

Revisado el 22-12-2026 contra el código (SDKs de `package.json` y URLs
externas de `src/`).

| Proveedor | Variable que lo activa | Qué datos recibe | Para qué |
|---|---|---|---|
| Vercel (hosting) | despliegue en Vercel | Todas las peticiones a la API: cuerpos, cabeceras, IP de origen y los registros (logs) de la función | Ejecutar el backend como función serverless |
| Vercel Blob | `BLOB_READ_WRITE_TOKEN` | Ficheros que guarda la app: documentos subidos, libros oficiales, cuentas anuales, ficheros de cierre (blobs privados) | Almacenamiento de ficheros; sin la variable se usa el disco local (`storage/`) |
| TiDB Cloud (MySQL) | `DATABASE_URL` | Toda la base de datos: empresas, usuarios, asientos, facturas, terceros con NIF y dirección, nóminas, certificados y claves cifrados | Base de datos de producción |
| Anthropic (Claude) | `ANTHROPIC_API_KEY` | Lectores de facturas: el PDF o la imagen completos de la factura (en base64) en los extractores `/extraer-ia` (gastos) y `/extract` (ventas), que no pasan por Azure, y en el lector de ingresos (`/api/income-reader`), que siempre los manda a Claude. En el flujo `/lecturas`, también el PDF o la imagen completos cuando no hay Azure, cuando Azure falla o cuando pasan 45 s sin respuesta. Solo el complemento de `/lecturas` (cuando Azure sí ha leído la factura y faltan datos) recibe únicamente el texto leído, con IBAN, correos y teléfonos tapados. Carmen (asistente): la pregunta depurada (sin NIF, IBAN, correos, teléfonos ni nombres), fichas FAQ y el prompt fijo | Leer facturas y responder dudas en Carmen |
| Microsoft Azure AI Document Intelligence | `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT` y `AZURE_DOCUMENT_INTELLIGENCE_KEY` | El fichero de la factura (PDF o imagen) en base64; el resultado se borra tras leerlo (si no, Azure lo borra a las 24 h) | Primer lector de facturas (prebuilt-invoice) |
| AEAT (Agencia Tributaria) | certificado de la empresa; envío real solo con `VERIFACTU_PRODUCCION=si` en producción | Registros VERI\*FACTU: NIF del emisor y del destinatario, número, fecha, importes, cuotas y huella, enviados por TLS con el certificado de la empresa | Remisión obligatoria de registros de facturación (VERI\*FACTU) |
| Banco Central Europeo (data-api.ecb.europa.eu) | siempre (al pedir un tipo de cambio) | Solo el código de moneda y la fecha; ningún dato de empresa | Tipos de cambio de referencia |
| Frankfurter (api.frankfurter.dev) | respaldo si falla el BCE | Solo el código de moneda y la fecha; ningún dato de empresa | Mismo tipo de cambio del BCE, como respaldo |

## Notas

- El QR que se imprime en las facturas apunta a la sede de la AEAT
  (`www2.agenciatributaria.gob.es/.../ValidarQR`). Lo abre quien recibe la
  factura desde su móvil; el backend no hace esa llamada.
- `FS_API_URL` y `FS_API_KEY` (FacturaScripts) siguen declaradas en
  `src/config/env.ts`. El backend en ejecución no las usa: ningún servicio
  envía datos a FacturaScripts. Solo las leen los scripts manuales de
  migración y comprobación (`scripts/migrate-fs-to-prisma.ts`,
  `scripts/check-fs-duplicates.ts` y `scripts/smoke-test.sh`), que llaman a
  la API de FacturaScripts indicada en `FS_API_URL` (por defecto, localhost)
  cuando alguien los lanza a mano.
- La bandeja OCR de iLovePDF se retiró (SOB-04): ya no se envía nada a iLovePDF.
- `xlsx` se descarga de `cdn.sheetjs.com` al instalar dependencias; no recibe
  datos en ejecución.
- El frontend (Next.js) se despliega también en Vercel y llama solo a este
  backend.

## Pendiente del propietario

- Firmar o aceptar el contrato de encargado de tratamiento (DPA) de cada
  proveedor y comprobar la región de los datos (TiDB Cloud, Vercel, Anthropic,
  Azure) y las transferencias fuera del EEE.
- Decidir la visibilidad de los repositorios (hoy públicos) y la licencia del
  producto (`LICENSE` y `package.json` dicen MIT) antes de la entrega.
