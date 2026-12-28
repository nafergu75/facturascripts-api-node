/**
 * SEG-07: esquemas de entrada de las rutas de escritura que pasaban req.body
 * tal cual al servicio: proveedores (y su ficha), clientes, productos y
 * familias, archivo, cobros y pagos, asientos manuales y datos de la empresa.
 *
 * Son estrictos (un campo que no esta en la lista da 400) y ponen un tope a
 * cada texto. Donde el servicio no mira la longitud (o la cortaba sin avisar),
 * el tope es el de la columna (VARCHAR(191) por defecto en MySQL) o el corte
 * que ya hacia. Donde el servicio ya comprueba la longitud con su mensaje
 * (email, web, nombre y direccion del proveedor, conceptos del asiento...), el
 * tope queda por encima, para no tapar ese mensaje: solo frena el abuso.
 * Los tipos son permisivos a proposito (un importe puede llegar como numero o
 * como texto "1.210,50"; un si o no, como texto): el servicio sigue siendo
 * quien normaliza y da el mensaje de cada regla de negocio.
 *
 * Los alias que aceptan los servicios de terceros (nombre, razonsocial,
 * cifnif, nif, telefono1) se mantienen por compatibilidad.
 */
import { z } from 'zod';

/** Texto opcional, vaciable (null) y con tope. */
const texto = (max: number) => z.string().max(max).nullable().optional();
/** Importe o cantidad: numero acotado o texto corto ("1.210,50"); null o vacio lo borra. */
const numero = z.union([z.number().finite().min(-1e12).max(1e12), z.string().max(30), z.null()]).optional();
/**
 * Valor suelto (si o no, numero, texto corto o null) que el servicio comprueba
 * con su mensaje: aqui solo se impide un objeto, una lista o un texto enorme.
 */
const suelto = z.union([z.boolean(), z.number(), z.string().max(30), z.null()]).optional();
const siNo = suelto;
/** Id de otra fila (cuid de ~25 caracteres). */
const id = texto(64);

/** Columna VARCHAR por defecto de Prisma en MySQL. */
const VARCHAR = 191;
/** Tope de un texto que el servicio ya mide con su propio mensaje (solo frena el abuso). */
const HOLGURA = 400;

// ---------------------------------------------------------------------------
// Terceros
// ---------------------------------------------------------------------------

/** Comunes: el NIF, el pais, el email y la web los comprueba el servicio de los dos (normalizarEmail, normalizarWeb). */
const datosTercero = {
  nifCif: texto(50),
  cifnif: texto(50),
  nif: texto(50),
  pais: texto(60),
  email: texto(HOLGURA),
  web: texto(HOLGURA),
  activo: siNo,
};

/** POST, PUT y PATCH /proveedores: nombre, direccion y telefono ya los mide datosProveedor. */
export const proveedorSchema = z
  .object({
    ...datosTercero,
    nombreFiscal: texto(HOLGURA),
    nombre: texto(HOLGURA),
    razonsocial: texto(HOLGURA),
    direccion: texto(HOLGURA),
    provincia: texto(HOLGURA),
    municipio: texto(HOLGURA),
    cp: texto(HOLGURA),
    telefono: texto(HOLGURA),
    telefono1: texto(HOLGURA),
  })
  .strict();

/** POST y PUT /clientes (SEG-07 (3)): el servicio no medía nombre, direccion ni telefono. */
export const clienteSchema = z
  .object({
    ...datosTercero,
    nombreFiscal: texto(VARCHAR),
    nombre: texto(VARCHAR),
    razonsocial: texto(VARCHAR),
    direccion: texto(VARCHAR),
    provincia: texto(VARCHAR),
    municipio: texto(VARCHAR),
    cp: texto(20),
    telefono: texto(50),
    telefono1: texto(50),
    monedaPreferida: texto(3),
  })
  .strict();

/** POST y PUT /proveedores/:supplierId/contacts. */
export const contactoProveedorSchema = z
  .object({
    nombre: texto(VARCHAR),
    apellido: texto(VARCHAR),
    email: texto(VARCHAR),
    telefono: texto(50),
    rol: texto(50),
    esPrincipal: siNo,
    observaciones: texto(2000),
  })
  .strict();

/** POST y PUT /proveedores/:supplierId/bank-accounts. */
export const cuentaProveedorSchema = z
  .object({
    iban: texto(50),
    bic: texto(20),
    banco: texto(VARCHAR),
    alias: texto(VARCHAR),
    formaPagoPorDefecto: texto(50),
    esPrincipal: siNo,
    observaciones: texto(2000),
  })
  .strict();

// ---------------------------------------------------------------------------
// Productos
// ---------------------------------------------------------------------------

/** POST y PUT /productos (los topes de texto, los que ya cortaba el servicio). */
export const productoSchema = z
  .object({
    referencia: texto(50),
    descripcion: texto(500),
    precio: numero,
    precioCompra: numero,
    ivaPorcentaje: numero,
    stock: numero,
    stockfis: numero,
    bloqueado: siNo,
    tipo: texto(20),
    unidad: texto(15),
    cuentaVentas: texto(15),
    notas: texto(2000),
    familiaId: id,
    // Plantilla A (envases)
    unidadesPorPack: numero,
    kgPlasticoUnidad: numero,
    llevaIeepnr: siNo,
    // El texto y el formato los mide el servicio con su mensaje (500 y 40).
    textoFactura: texto(HOLGURA * 3),
    // Plantilla B (ceramica)
    formato: texto(HOLGURA),
    metros2PorCaja: numero,
    piezasPorCaja: numero,
    unidadPrecio: texto(30),
    pesoKgPorUnidad: numero,
  })
  .strict();

/** POST y PATCH /productos/familias. */
export const familiaProductoSchema = z
  .object({
    codigo: texto(20),
    nombre: texto(100),
    ivaPorcentaje: numero,
    cuentaVentas: texto(15),
    activa: siNo,
    parentId: id,
  })
  .strict();

// ---------------------------------------------------------------------------
// Archivo documental
// ---------------------------------------------------------------------------

/** Importe de un formulario multipart (texto) o JSON (numero). */
const importeFormulario = z.union([z.string().max(30), z.number().finite()]).optional();

/** POST /archivo (multipart: los campos llegan como texto). */
export const documentoArchivoSchema = z
  .object({
    tipo: texto(10),
    numeroFactura: texto(100),
    emisor: texto(VARCHAR),
    receptor: texto(VARCHAR),
    nifCif: texto(50),
    fecha: texto(10),
    base: importeFormulario,
    iva: importeFormulario,
    retencion: importeFormulario,
    total: importeFormulario,
    archivoNombre: texto(255),
    archivoTipo: texto(100),
    origen: texto(20),
    confianza: importeFormulario,
    observaciones: texto(2000),
    facturaId: id,
  })
  .strict();

/** PATCH /archivo/:id/estado. */
export const estadoDocumentoSchema = z.object({ estado: texto(20), observaciones: texto(2000) }).strict();

/** POST /archivo/regenerar. */
export const regenerarArchivoSchema = z.object({ anio: z.union([z.number().int().min(1900).max(2200), z.string().max(10)]).optional() }).strict();

// ---------------------------------------------------------------------------
// Cobros y pagos de facturas
// ---------------------------------------------------------------------------

/**
 * D18: clave de idempotencia de un cobro o pago. La genera la pantalla, una por cada
 * apertura del dialogo: de 8 a 64 letras minusculas, cifras, guion o guion bajo (un UUID cabe).
 * Solo minusculas: la columna compara sin distinguirlas en MariaDB (colacion _ci) y en otra base
 * puede no ser asi; «ABCDEFGH» y «abcdefgh» serian la misma clave segun donde se guarden.
 */
export const CLAVE_IDEMPOTENCIA = /^[a-z0-9_-]{8,64}$/;
/** El 400 de una clave que no cumple el formato (los servicios; la ruta de cobros da el suyo). */
export const CLAVE_IDEMPOTENCIA_NO_VALIDA =
  'La clave de la petición no es válida: de 8 a 64 letras minúsculas, cifras, guion o guion bajo (sin mayúsculas). Recarga la página y vuelve a intentarlo.';

/** POST /income-invoices/:id/cobros y /expense-invoices/:id/pagos. */
export const cobroPagoSchema = z
  .object({
    fecha: texto(10),
    importe: numero,
    importeDoc: numero,
    importeRecibido: numero,
    tipoCambio: numero,
    comisionBancaria: numero,
    cuentaBancariaId: id,
    caja: siNo,
    nota: texto(1000),
    claveIdempotencia: z.string().regex(CLAVE_IDEMPOTENCIA).optional(),
  })
  .strict();

/** POST .../cobros/:cobroId/anular y .../pagos/:cobroId/anular. */
export const anularCobroPagoSchema = z.object({ fecha: texto(10) }).strict();

// ---------------------------------------------------------------------------
// Asientos manuales (MC-01)
// ---------------------------------------------------------------------------

/** Debe o Haber: el servicio exige numero con dos decimales y da su mensaje. */
const importeLinea = suelto;

/** Concepto del asiento y de la linea: el servicio los mide (190) con su mensaje y su campo. */
const TEXTO_ASIENTO = HOLGURA;
/** Lineas por asiento: el servicio admite 200 y lo dice con su mensaje; esto solo frena el abuso. */
const LINEAS_ASIENTO = 1000;

/** POST y PUT /accounting/journal-entries. */
export const asientoManualSchema = z
  .object({
    fecha: texto(10),
    descripcion: texto(TEXTO_ASIENTO),
    lineas: z
      .array(
        z
          .object({
            cuenta: texto(50),
            debe: importeLinea,
            haber: importeLinea,
            concepto: texto(TEXTO_ASIENTO),
          })
          .strict(),
      )
      .max(LINEAS_ASIENTO)
      .optional(),
  })
  .strict();

/** POST /accounting/journal-entries/:id/anular (el motivo, 500 como el servicio). */
/** MC-07: el motivo de la anulacion es obligatorio (no vacio, hasta 500 caracteres). */
export const anularAsientoManualSchema = z.object({ fecha: texto(10), motivo: z.string().trim().min(1, 'Indica el motivo de la anulación.').max(500) }).strict();

// ---------------------------------------------------------------------------
// Datos de la empresa (legal-config)
// ---------------------------------------------------------------------------

const textoLegal = texto(VARCHAR);
const marca = suelto;

/** PUT /legal-config: los textos, 191 (actividad 2.000 y persona de contacto 80, como el servicio). */
export const legalConfigSchema = z
  .object({
    registroMercantilProvincia: textoLegal,
    denominacion: textoLegal,
    nif: textoLegal,
    domicilioSocial: textoLegal,
    codigoPostal: textoLegal,
    municipio: textoLegal,
    provincia: textoLegal,
    actividad: texto(2000),
    cnae: textoLegal,
    datosRegistrales: textoLegal,
    fechaConstitucion: textoLegal,
    registroTomo: textoLegal,
    registroFolio: textoLegal,
    registroHoja: textoLegal,
    registroInscripcion: textoLegal,
    telefono: textoLegal,
    email: textoLegal,
    web: textoLegal,
    personaContacto: texto(80),
    claveActividad: textoLegal,
    epigrafeIae: textoLegal,
    tipoSociedad: texto(30),
    ejercicioInicio: texto(10),
    ejercicioFin: texto(10),
    obligaLibroSocios: marca,
    obligaLibroContratos: marca,
    difiereIvaImportacion: marca,
    pais: texto(10),
    monedaCuenta: texto(10),
    confirmarCambioNif: siNo,
  })
  .strict();
