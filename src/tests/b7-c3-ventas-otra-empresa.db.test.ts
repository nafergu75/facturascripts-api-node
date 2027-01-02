/**
 * Bloque 7, tanda C3 (ventas): «cada empresa tiene sus clientes y articulos, no se
 * pueden mezclar ni en contabilidad ni en facturacion».
 *
 * Dos empresas sembradas, A y B, y un administrador de A que NO entra en B. Por la
 * app REAL (token, sesion, companyScope y authorize), una fila por relacion: desde
 * A se manda el id de algo de B (en el cuerpo, en la ruta o en la query) y se mira
 *   1) el estado que da el codigo (400, 403 o 404; nunca 2xx),
 *   2) que no se ha creado ni cambiado NADA en A ni en B (foto de todas las tablas
 *      con companyId y de sus hijas, antes y despues), y
 *   3) que la respuesta no trae ni un dato de B (nombres, NIF, IBAN, numeros).
 * Las filas con `control` repiten la misma peticion con el id PROPIO y esperan 2xx:
 * asi el rechazo solo puede venir de la comprobacion de la empresa.
 *
 * Necesita MySQL (solo la base local desechable).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { Prisma, PrismaClient } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { incomeInvoicesService, type CrearFacturaIngresoDTO } from '../services/income-invoices.service';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
import { listarSeries } from '../services/series.service';
import { exigirPlanAnteriorAntesDeAlta } from '../services/terceros/planAnteriorAlta';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

// La app real, con el limite de peticiones por minuto subido: aqui van mas de 300 seguidas.
const app = createApp({ limiteIp: 100_000, limiteUsuario: 100_000 });

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const A = `b7c3v-a-${SUFIJO}`;
const B = `b7c3v-b-${SUFIJO}`;
const EMAIL = `b7c3v-${SUFIJO}@test.local`;
const CONTRASENA = randomBytes(18).toString('base64url');
/** Marca que llevan todos los nombres de B: si sale en una respuesta, hay fuga. */
const MARCA_B = `ZZAJENA${SUFIJO}`;

let n = 0;
/** CIF valido y distinto en cada llamada. */
function cif(): string {
  const siete = String(1000000 + ((Date.now() + n++ * 7919) % 8999999)).slice(0, 7);
  return `B${siete}${controlCif(siete).cifra}`;
}

// ---------------------------------------------------------------------------
// Foto de las dos empresas
// ---------------------------------------------------------------------------

type Delegado = { findMany: (a: unknown) => Promise<unknown[]>; deleteMany: (a: unknown) => Promise<unknown> };
const delegado = (modelo: string) => (prisma as unknown as Record<string, Delegado>)[modelo[0].toLowerCase() + modelo.slice(1)];
/** Todas las tablas que llevan companyId. */
const CON_EMPRESA = Prisma.dmmf.datamodel.models.filter((m) => m.fields.some((f) => f.name === 'companyId')).map((m) => m.name);
/** Fuera de la foto: el rastro de auditoria (un intento rechazado puede quedar anotado, y esta bien). */
const SIN_FOTO = ['AuditLog'];
/** Hijas sin companyId: se llega por su madre. */
const HIJAS: Array<[string, Record<string, unknown>]> = [
  ['IncomeInvoiceLine', { invoice: { companyId: { in: [A, B] } } }],
  ['ExpenseInvoiceLine', { invoice: { companyId: { in: [A, B] } } }],
  ['SupplierContact', { supplier: { companyId: { in: [A, B] } } }],
  ['SupplierBankAccount', { supplier: { companyId: { in: [A, B] } } }],
  ['BankMovementSplit', { movimiento: { companyId: { in: [A, B] } } }],
];

/** Todas las filas de A y de B, tabla a tabla (texto ordenado: sirve para comparar antes y despues). */
async function foto(): Promise<Record<string, string[]>> {
  const f: Record<string, string[]> = {};
  for (const m of CON_EMPRESA.filter((x) => !SIN_FOTO.includes(x))) {
    f[m] = (await delegado(m).findMany({ where: { companyId: { in: [A, B] } } })).map((x) => JSON.stringify(x)).sort();
  }
  for (const [m, where] of HIJAS) f[m] = (await delegado(m).findMany({ where })).map((x) => JSON.stringify(x)).sort();
  return f;
}

/** Datos de B que no pueden salir en ninguna respuesta a A. */
const secretosDeB: string[] = [MARCA_B];

// ---------------------------------------------------------------------------
// Datos
// ---------------------------------------------------------------------------

let token = '';
const ids = {
  // De A (propios)
  clienteA: '',
  productoA: '',
  familiaA: '',
  cuentaA: '',
  facturaA: '', // emitida, pendiente de cobro
  facturaA2: '', // emitida, pendiente de cobro (PATCH status)
  facturaACobrada: '', // emitida con un cobro propio
  cobroA: '',
  borradorA: '',
  borradorRectA: '', // borrador de rectificativa de una factura propia
  partidaA: '',
  serieA: '',
  docLectorA: '',
  borradorViejoA: '', // borrador con una linea que YA lleva un producto de B (dato antiguo)
  facturaViejaA: '', // emitida con una linea que YA lleva un producto de B (dato antiguo)
  proformaViejaA: '', // proforma con una linea que YA lleva un producto de B (dato antiguo)
  proformaViejaA2: '', // otra igual (una proforma solo se pasa a factura una vez)
  // De B (ajenos)
  clienteB: '',
  productoB: '',
  productoB2: '',
  familiaB: '',
  cuentaB: '',
  facturaB: '',
  facturaBCobrada: '',
  cobroB: '',
  borradorB: '',
  proformaB: '',
  partidaB: '',
  serieB: '',
  docLectorB: '',
  docExtractorB: '',
  lecturaVentaB: '',
  archivoB: '',
};

const linea = (precio: number, extra: Record<string, unknown> = {}) => ({ descripcion: 'Servicio', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...extra });
const crear = (companyId: string, customerId: string, extra: Record<string, unknown> = {}) =>
  incomeInvoicesService.crearIngreso({ companyId, customer: { id: customerId }, fechaEmision: '2026-09-01', fechaVencimiento: '2099-12-31', lineas: [linea(100)], ...extra } as CrearFacturaIngresoDTO);

type Verbo = 'get' | 'post' | 'put' | 'patch' | 'delete';
/** Peticion a la empresa A con el token de su administrador. */
/** POST /archivo (multipart) desde A, con un PDF minimo y la factura que se indique. */
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >>\nfactura');
const subeAlArchivo = (tipo: 'ingreso' | 'gasto', facturaId: string) =>
  request(app).post(`/companies/${A}/archivo`).set('Authorization', `Bearer ${token}`).field('tipo', tipo).field('fecha', '2026-09-01').field('facturaId', facturaId).attach('archivo', PDF, 'factura.pdf');

function pide(verbo: Verbo, ruta: string, cuerpo?: unknown, empresa = A) {
  const r = request(app)[verbo](`/companies/${empresa}${ruta}`).set('Authorization', `Bearer ${token}`);
  return cuerpo === undefined ? r : r.send(cuerpo as object);
}

async function sembrarEmpresa(id: string, nombre: string, nif: string) {
  await prisma.company.create({ data: { id, name: nombre, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: nombre, nif } });
  await prisma.ajustesFiscales.create({ data: { companyId: id, inicioEnApp: '2026-01-01' } });
  await exigirPlanAnteriorAntesDeAlta(id, true, 'test');
  await listarSeries(id);
}

async function sembrar() {
  const nifB = cif();
  secretosDeB.push(nifB);
  await sembrarEmpresa(A, `Empresa propia ${SUFIJO}`, cif());
  await sembrarEmpresa(B, `${MARCA_B} Empresa SL`, nifB);

  const u = await prisma.user.create({ data: { email: EMAIL, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: A, role: 'admin' } } } });
  expect(u.id).toBeTruthy();
  token = (await authService.login({ email: EMAIL, password: CONTRASENA })).token;

  for (const [E, sufijo] of [
    [A, 'A'],
    [B, 'B'],
  ] as const) {
    const deB = E === B;
    const nombre = (t: string) => (deB ? `${MARCA_B} ${t}` : `Propio ${t}`);
    const nifCliente = cif();
    const iban = deB ? 'ES7921000813610123456789' : 'ES9121000418450200051332';
    if (deB) secretosDeB.push(nifCliente, iban);
    const cliente = (await prisma.customer.create({ data: { companyId: E, nombreFiscal: nombre('Cliente SL'), nifCif: nifCliente, email: deB ? `${MARCA_B}@ajena.test`.toLowerCase() : null } })).id;
    const familia = (await prisma.productFamily.create({ data: { companyId: E, codigo: `F${sufijo}`, nombre: nombre('Familia') } })).id;
    const producto = (
      await prisma.product.create({ data: { companyId: E, referencia: deB ? `${MARCA_B}-REF` : 'REF-PROPIA', descripcion: nombre('Producto'), precio: 77.77, precioCompra: 33.33, familiaId: familia } })
    ).id;
    const cuenta = (await prisma.bankAccount.create({ data: { companyId: E, iban, bancoNombre: nombre('Banco'), subcuentaCodigo: '5720001' } })).id;
    const factura = await crear(E, cliente, { lineas: [linea(100, { descripcion: nombre('Linea') })] });
    const factura2 = await crear(E, cliente);
    const cobrada = await crear(E, cliente);
    const { cobro } = await registrarCobroFactura(E, 'INGRESO', cobrada.id, { fecha: '2026-09-10', importe: 50, cuentaBancariaId: cuenta });
    const borrador = await crear(E, cliente, { borrador: true, lineas: [linea(100, { descripcion: nombre('Borrador') })] });
    const proforma = await crear(E, cliente, { proforma: true });
    const partida = (
      await prisma.partidaPendiente.create({
        data: { companyId: E, cargaId: `carga-${sufijo}-${SUFIJO}`, tipo: 'COBRO', subcuenta: '43000001', customerId: cliente, numeroDocumento: deB ? `${MARCA_B}-25` : 'F25-9', fechaDocumento: '2025-11-20', importeOriginal: 500, importePendiente: 500 },
      })
    ).id;
    const serie = (await prisma.invoiceSeries.findFirstOrThrow({ where: { companyId: E, tipoDocumento: 'FACTURA' } })).id;
    const doc = (datos: Record<string, unknown>) =>
      prisma.incomeReaderDocument.create({
        data: { companyId: E, sourceType: 'WEB_UPLOAD', originalFileName: deB ? `${MARCA_B}.pdf` : 'propia.pdf', mimeType: 'application/pdf', fileSize: 10, storagePath: `mem://${E}/x.pdf`, status: 'READY_FOR_VERIFICATION', parsedData: { cliente: nombre('Leido') }, ...datos },
      });
    const docLector = (await doc({})).id;
    // Un registro de VERI*FACTU rechazado en cada factura: el de B lleva la marca en el texto de la AEAT.
    await prisma.verifactuRegistro.create({
      data: {
        companyId: E,
        entorno: 'PRUEBAS',
        incomeInvoiceId: factura.id,
        numeroEnCadena: 9001,
        tipo: 'ALTA',
        idEmisor: 'B00000000',
        numSerie: factura.numeroCompleto!,
        fechaExpedicion: '01-09-2026',
        fechaHoraHuso: '2026-09-01T10:00:00+02:00',
        huella: 'f'.repeat(64),
        contenido: {},
        estadoEnvio: 'RECHAZADO',
        codigoError: '1100',
        descripcionError: nombre('Rechazo de la AEAT'),
      },
    });
    if (deB) {
      secretosDeB.push(factura.numeroCompleto!, proforma.numeroCompleto!);
      Object.assign(ids, { clienteB: cliente, productoB: producto, familiaB: familia, cuentaB: cuenta, facturaB: factura.id, facturaBCobrada: cobrada.id, cobroB: cobro.id, borradorB: borrador.id, proformaB: proforma.id, partidaB: partida, serieB: serie, docLectorB: docLector });
      ids.docExtractorB = (await doc({ sourceType: 'EXTRACTOR_IA' })).id;
      ids.archivoB = (
        await prisma.documentoArchivo.create({
          data: { companyId: B, tipo: 'ingreso', numeroFactura: factura.numeroCompleto, receptor: nombre('Cliente SL'), nifCif: nifCliente, fecha: '2026-09-01', mes: 9, trimestre: 3, anio: 2026, archivoNombre: `${MARCA_B}.pdf`, archivoTipo: 'application/pdf', archivoTamanio: 10, archivoPath: `mem://${B}/archivo.pdf`, archivoHash: 'b'.repeat(64), incomeInvoiceId: factura.id },
        })
      ).id;
      ids.lecturaVentaB = (
        await prisma.lecturaDocumento.create({ data: { companyId: B, lector: 'VENTA', estado: 'LISTA', archivoNombre: `${MARCA_B}.pdf`, archivoTipo: 'application/pdf', archivoTamanio: 10, archivoHash: 'a'.repeat(64) } })
      ).id;
    } else {
      Object.assign(ids, { clienteA: cliente, productoA: producto, familiaA: familia, cuentaA: cuenta, facturaA: factura.id, facturaA2: factura2.id, facturaACobrada: cobrada.id, cobroA: cobro.id, borradorA: borrador.id, partidaA: partida, serieA: serie });
      // Un documento del lector de A listo para confirmar: con el se manda el cliente de B.
      ids.docLectorA = (await doc({ sourceType: 'EXTRACTOR_IA' })).id;
    }
  }
  // Datos antiguos: tres documentos de A cuya linea ya lleva guardado un producto de B (hoy la app no
  // deja meterlo; se escribe en la base, como quedaria una linea anterior a la comprobacion).
  ids.productoB2 = (await prisma.product.create({ data: { companyId: B, referencia: `${MARCA_B}-REF2`, descripcion: `${MARCA_B} Producto dos`, precio: 55.55, cuentaVentas: '70500099' } })).id;
  await prisma.product.update({ where: { id: ids.productoB }, data: { cuentaVentas: '70500099', tipo: 'SERVICIO' } });
  const viejo = async (extra: Record<string, unknown>) => {
    const f = await crear(A, ids.clienteA, { lineas: [linea(100, { descripcion: 'Linea antigua' })], ...extra });
    await prisma.incomeInvoiceLine.updateMany({ where: { invoiceId: f.id }, data: { productoServicioId: ids.productoB } });
    return f.id;
  };
  ids.borradorRectA = (
    await incomeInvoicesService.crearIngreso(rectificativa([{ id: ids.facturaA2 }], { companyId: A }) as unknown as CrearFacturaIngresoDTO)
  ).id;
  ids.borradorViejoA = await viejo({ borrador: true });
  ids.facturaViejaA = await viejo({});
  ids.proformaViejaA = await viejo({ proforma: true });
  ids.proformaViejaA2 = await viejo({ proforma: true });
}

async function limpiar() {
  // Cliente sin las extensiones de la app: la de VERI*FACTU no deja borrar sus registros.
  const bruto = new PrismaClient();
  const tabla = (modelo: string) => (bruto as unknown as Record<string, Delegado & { count: (a: unknown) => Promise<number> }>)[modelo[0].toLowerCase() + modelo.slice(1)];
  const empresas = { in: [A, B] };
  try {
    const usuarios = (await bruto.user.findMany({ where: { email: EMAIL }, select: { id: true } })).map((u) => u.id);
    await bruto.auditLog.deleteMany({ where: { OR: [{ companyId: empresas }, { userId: { in: usuarios } }] } });
    // Varias pasadas: el orden entre tablas lo deciden sus claves ajenas.
    for (let pasada = 0; pasada < 6; pasada++) {
      let fallos = 0;
      for (const [m, where] of HIJAS) await tabla(m).deleteMany({ where }).catch(() => fallos++);
      for (const m of CON_EMPRESA) await tabla(m).deleteMany({ where: { companyId: empresas } }).catch(() => fallos++);
      if (!fallos) break;
    }
    await bruto.user.deleteMany({ where: { id: { in: usuarios } } });
    await bruto.company.deleteMany({ where: { id: empresas } });
    const restos: string[] = [];
    for (const m of CON_EMPRESA) if (await tabla(m).count({ where: { companyId: empresas } })) restos.push(m);
    if (restos.length) throw new Error(`Quedan filas de las empresas de prueba en: ${restos.join(', ')}`);
  } finally {
    await bruto.$disconnect();
  }
}

// ---------------------------------------------------------------------------
// Filas
// ---------------------------------------------------------------------------

interface Fila {
  nombre: string;
  /** La peticion con el id de B. */
  ajena: () => request.Test;
  /** Estado que da el codigo. */
  estado: number;
  /** Texto del error (para que el rechazo sea el de la empresa y no otro). */
  mensaje?: string | RegExp;
  /** La misma peticion con el id propio: tiene que entrar (2xx). */
  control?: () => request.Test;
}

const rectificativa = (originales: unknown[], extra: Record<string, unknown> = {}) => ({
  customer: {},
  borrador: true,
  lineas: [linea(-10)],
  rectificativa: { ticket: false, forma: 'I', motivo: 'DEVOLUCION', explicacion: 'Devuelve parte del pedido', originales },
  ...extra,
});
const producto = (extra: Record<string, unknown>) => ({ referencia: `N-${randomBytes(3).toString('hex')}`, descripcion: 'Producto nuevo', precio: 10, ...extra });

const NO_ENCONTRADA = 'Factura no encontrada.';

/** Ids de B en el CUERPO o en la QUERY de una peticion a la empresa A. */
const EN_EL_CUERPO: Fila[] = [
  {
    nombre: 'POST /income-invoices · customer.id',
    ajena: () => pide('post', '/income-invoices', { customer: { id: ids.clienteB }, borrador: true, lineas: [linea(100)] }),
    estado: 400,
    mensaje: 'Cliente no encontrado.',
    control: () => pide('post', '/income-invoices', { customer: { id: ids.clienteA }, borrador: true, lineas: [linea(100)] }),
  },
  {
    nombre: 'POST /income-invoices (proforma) · customer.id',
    ajena: () => pide('post', '/income-invoices', { customer: { id: ids.clienteB }, proforma: true, lineas: [linea(100)] }),
    estado: 400,
    mensaje: 'Cliente no encontrado.',
    control: () => pide('post', '/income-invoices', { customer: { id: ids.clienteA }, proforma: true, lineas: [linea(100)] }),
  },
  {
    nombre: 'PUT /income-invoices/:id · customer.id',
    ajena: () => pide('put', `/income-invoices/${ids.borradorA}`, { customer: { id: ids.clienteB } }),
    estado: 400,
    mensaje: 'Cliente no encontrado.',
    control: () => pide('put', `/income-invoices/${ids.borradorA}`, { customer: { id: ids.clienteA } }),
  },
  {
    nombre: 'POST /income-invoices · lineas[].productoServicioId',
    ajena: () => pide('post', '/income-invoices', { customer: { id: ids.clienteA }, borrador: true, lineas: [linea(100, { productoServicioId: ids.productoB })] }),
    estado: 400,
    mensaje: 'Línea 1: el producto no está en el catálogo de la empresa.',
    control: () => pide('post', '/income-invoices', { customer: { id: ids.clienteA }, borrador: true, lineas: [linea(100, { productoServicioId: ids.productoA })] }),
  },
  {
    nombre: 'PUT /income-invoices/:id · lineas[].productoServicioId',
    ajena: () => pide('put', `/income-invoices/${ids.borradorA}`, { lineas: [linea(100, { productoServicioId: ids.productoB })] }),
    estado: 400,
    mensaje: 'Línea 1: el producto no está en el catálogo de la empresa.',
    control: () => pide('put', `/income-invoices/${ids.borradorA}`, { lineas: [linea(100, { productoServicioId: ids.productoA })] }),
  },
  {
    nombre: 'POST /income-invoices · rectificativa.originales[].id',
    ajena: () => pide('post', '/income-invoices', rectificativa([{ id: ids.facturaB }])),
    estado: 404,
    mensaje: 'La factura que rectificas no existe.',
    control: () => pide('post', '/income-invoices', rectificativa([{ id: ids.facturaA }])),
  },
  {
    nombre: 'PUT /income-invoices/:id (borrador de rectificativa) · rectificativa.originales[].id',
    ajena: () => pide('put', `/income-invoices/${ids.borradorRectA}`, { lineas: [linea(-10)], rectificativa: rectificativa([{ id: ids.facturaB }]).rectificativa }),
    estado: 404,
    mensaje: 'La factura que rectificas no existe.',
    control: () => pide('put', `/income-invoices/${ids.borradorRectA}`, { lineas: [linea(-10)], rectificativa: rectificativa([{ id: ids.facturaA2 }]).rectificativa }),
  },
  {
    nombre: 'POST /income-invoices · rectificativa.originales[].partidaId',
    ajena: () => pide('post', '/income-invoices', rectificativa([{ partidaId: ids.partidaB }], { customer: { id: ids.clienteA } })),
    estado: 400,
    mensaje: /^Esa factura pendiente de 2026 no existe o ya no está pendiente/,
    control: () => pide('post', '/income-invoices', rectificativa([{ partidaId: ids.partidaA }], { customer: { id: ids.clienteA } })),
  },
  {
    nombre: 'POST /income-invoices · facturaOriginalId (campo antiguo)',
    ajena: () => pide('post', '/income-invoices', { customer: { id: ids.clienteA }, borrador: true, tipoFactura: 'R1', facturaOriginalId: ids.facturaB, motivoRectificacion: 'Devolución', lineas: [linea(-10)] }),
    estado: 400,
    mensaje: 'La factura que se rectifica no existe.',
    control: () => pide('post', '/income-invoices', { customer: { id: ids.clienteA }, borrador: true, tipoFactura: 'R1', facturaOriginalId: ids.facturaA, motivoRectificacion: 'Devolución', lineas: [linea(-10)] }),
  },
  {
    nombre: 'GET /income-invoices/tipos-operacion?customerId=',
    ajena: () => pide('get', `/income-invoices/tipos-operacion?customerId=${ids.clienteB}`),
    estado: 400,
    mensaje: 'Cliente no encontrado.',
    control: () => pide('get', `/income-invoices/tipos-operacion?customerId=${ids.clienteA}`),
  },
  {
    nombre: 'POST /income-invoices/sugerir-operacion · customerId',
    ajena: () => pide('post', '/income-invoices/sugerir-operacion', { customerId: ids.clienteB, lineas: [linea(100)] }),
    estado: 400,
    mensaje: 'Cliente no encontrado.',
    control: () => pide('post', '/income-invoices/sugerir-operacion', { customerId: ids.clienteA, lineas: [linea(100)] }),
  },
  {
    nombre: 'POST /income-invoices/:id/cobros · cuentaBancariaId',
    ajena: () => pide('post', `/income-invoices/${ids.facturaA}/cobros`, { fecha: '2026-09-12', importe: 10, cuentaBancariaId: ids.cuentaB }),
    estado: 400,
    mensaje: /no existe en esta empresa/,
    control: () => pide('post', `/income-invoices/${ids.facturaA}/cobros`, { fecha: '2026-09-12', importe: 10, cuentaBancariaId: ids.cuentaA }),
  },
  {
    nombre: 'PATCH /income-invoices/:id/status · cuentaBancariaId',
    ajena: () => pide('patch', `/income-invoices/${ids.facturaA2}/status`, { estado: 'PAID', fecha: '2026-09-12', cuentaBancariaId: ids.cuentaB }),
    estado: 400,
    mensaje: /no existe en esta empresa/,
    control: () => pide('patch', `/income-invoices/${ids.facturaA2}/status`, { estado: 'PAID', fecha: '2026-09-12', cuentaBancariaId: ids.cuentaA }),
  },
  {
    nombre: 'POST /income-invoices/:id/cobros/:cobroId/anular · cobroId (con una factura propia)',
    ajena: () => pide('post', `/income-invoices/${ids.facturaACobrada}/cobros/${ids.cobroB}/anular`, {}),
    estado: 404,
    mensaje: 'Cobro no encontrado.',
    control: () => pide('post', `/income-invoices/${ids.facturaACobrada}/cobros/${ids.cobroA}/anular`, {}),
  },
  {
    nombre: 'POST /productos · familiaId',
    ajena: () => pide('post', '/productos', producto({ familiaId: ids.familiaB })),
    estado: 400,
    mensaje: 'La familia no existe.',
    control: () => pide('post', '/productos', producto({ familiaId: ids.familiaA })),
  },
  {
    nombre: 'PUT /productos/:id · familiaId',
    ajena: () => pide('put', `/productos/${ids.productoA}`, { referencia: 'REF-PROPIA', descripcion: 'Propio Producto', precio: 77.77, familiaId: ids.familiaB }),
    estado: 400,
    mensaje: 'La familia no existe.',
    control: () => pide('put', `/productos/${ids.productoA}`, { referencia: 'REF-PROPIA', descripcion: 'Propio Producto', precio: 77.77, familiaId: ids.familiaA }),
  },
  {
    nombre: 'POST /productos/familias · parentId',
    ajena: () => pide('post', '/productos/familias', { codigo: 'HIJA1', nombre: 'Subfamilia', parentId: ids.familiaB }),
    estado: 400,
    control: () => pide('post', '/productos/familias', { codigo: 'HIJA1', nombre: 'Subfamilia', parentId: ids.familiaA }),
  },
  {
    // Sin control: con la factura propia el fichero se guardaria en el almacenamiento de verdad.
    nombre: 'POST /archivo (ingreso) · facturaId',
    ajena: () => subeAlArchivo('ingreso', ids.facturaB),
    estado: 404,
    mensaje: 'La factura de venta indicada no existe.',
  },
  {
    nombre: 'POST /ingresos-extractor/confirmar · clienteId',
    ajena: () => pide('post', '/ingresos-extractor/confirmar', { documentId: ids.docLectorA, clienteId: ids.clienteB }),
    estado: 404,
    mensaje: 'Cliente no encontrado.',
  },
  {
    nombre: 'POST /ingresos-extractor/confirmar · documentId',
    ajena: () => pide('post', '/ingresos-extractor/confirmar', { documentId: ids.docExtractorB, clienteId: ids.clienteA }),
    estado: 404,
    mensaje: 'Documento no encontrado.',
  },
];

/** Ids de B en la RUTA de una peticion a la empresa A. */
const EN_LA_RUTA: Fila[] = [
  // Facturas, borradores y proformas
  { nombre: 'GET /income-invoices/:id', ajena: () => pide('get', `/income-invoices/${ids.facturaB}`), estado: 404, mensaje: NO_ENCONTRADA, control: () => pide('get', `/income-invoices/${ids.facturaA}`) },
  { nombre: 'PUT /income-invoices/:id (borrador)', ajena: () => pide('put', `/income-invoices/${ids.borradorB}`, { observaciones: 'Cambiado desde A' }), estado: 404, mensaje: NO_ENCONTRADA, control: () => pide('put', `/income-invoices/${ids.borradorA}`, { observaciones: 'Cambiado' }) },
  { nombre: 'PUT /income-invoices/:id (proforma)', ajena: () => pide('put', `/income-invoices/${ids.proformaB}`, { observaciones: 'Cambiado desde A' }), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'DELETE /income-invoices/:id (borrador)', ajena: () => pide('delete', `/income-invoices/${ids.borradorB}`), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'DELETE /income-invoices/:id (proforma)', ajena: () => pide('delete', `/income-invoices/${ids.proformaB}`), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'POST /income-invoices/:id/finalizar', ajena: () => pide('post', `/income-invoices/${ids.borradorB}/finalizar`, {}), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'POST /income-invoices/:id/duplicar', ajena: () => pide('post', `/income-invoices/${ids.facturaB}/duplicar`, {}), estado: 404, mensaje: NO_ENCONTRADA, control: () => pide('post', `/income-invoices/${ids.facturaA}/duplicar`, {}) },
  { nombre: 'POST /income-invoices/:id/pasar-a-factura (proforma)', ajena: () => pide('post', `/income-invoices/${ids.proformaB}/pasar-a-factura`, {}), estado: 404, mensaje: 'Proforma no encontrada.' },
  { nombre: 'POST /income-invoices/:id/rechazar (proforma)', ajena: () => pide('post', `/income-invoices/${ids.proformaB}/rechazar`, {}), estado: 404, mensaje: 'Proforma no encontrada.' },
  { nombre: 'GET /income-invoices/:id/pdf', ajena: () => pide('get', `/income-invoices/${ids.facturaB}/pdf`), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'GET /income-invoices/:id/avisos', ajena: () => pide('get', `/income-invoices/${ids.facturaB}/avisos`), estado: 404, mensaje: NO_ENCONTRADA, control: () => pide('get', `/income-invoices/${ids.facturaA}/avisos`) },
  { nombre: 'GET /income-invoices/:id/rectificar', ajena: () => pide('get', `/income-invoices/${ids.facturaB}/rectificar`), estado: 404, mensaje: 'Factura no encontrada.', control: () => pide('get', `/income-invoices/${ids.facturaA}/rectificar`) },
  { nombre: 'PATCH /income-invoices/:id/status', ajena: () => pide('patch', `/income-invoices/${ids.facturaB}/status`, { estado: 'PAID', caja: true }), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'POST /income-invoices/:id/credit-note', ajena: () => pide('post', `/income-invoices/${ids.facturaB}/credit-note`, { motivo: 'Devolución', borrador: true }), estado: 404, mensaje: NO_ENCONTRADA },
  // Cobros
  { nombre: 'GET /income-invoices/:id/cobros', ajena: () => pide('get', `/income-invoices/${ids.facturaBCobrada}/cobros`), estado: 404, mensaje: 'Factura no encontrada.', control: () => pide('get', `/income-invoices/${ids.facturaACobrada}/cobros`) },
  { nombre: 'POST /income-invoices/:id/cobros (factura de B, cuenta propia)', ajena: () => pide('post', `/income-invoices/${ids.facturaB}/cobros`, { fecha: '2026-09-12', importe: 10, cuentaBancariaId: ids.cuentaA }), estado: 404, mensaje: 'Factura no encontrada.' },
  { nombre: 'POST /income-invoices/:id/cobros (factura y cuenta de B)', ajena: () => pide('post', `/income-invoices/${ids.facturaB}/cobros`, { fecha: '2026-09-12', importe: 10, cuentaBancariaId: ids.cuentaB }), estado: 404, mensaje: 'Factura no encontrada.' },
  { nombre: 'POST /income-invoices/:id/cobros/:cobroId/anular (factura y cobro de B)', ajena: () => pide('post', `/income-invoices/${ids.facturaBCobrada}/cobros/${ids.cobroB}/anular`, {}), estado: 404, mensaje: 'Cobro no encontrado.' },
  // Series
  { nombre: 'PUT /series/:id', ajena: () => pide('put', `/series/${ids.serieB}`, { descripcion: 'Cambiada desde A' }), estado: 404, mensaje: 'Serie no encontrada.', control: () => pide('put', `/series/${ids.serieA}`, { descripcion: 'Cambiada' }) },
  // VERI*FACTU
  { nombre: 'POST /verifactu/facturas/:facturaId/subsanar', ajena: () => pide('post', `/verifactu/facturas/${ids.facturaB}/subsanar`, { descripcionOperacion: 'Desde A' }), estado: 404, mensaje: 'Factura no encontrada.' },
  // Archivo
  { nombre: 'GET /archivo/ventas/:facturaId/pdf', ajena: () => pide('get', `/archivo/ventas/${ids.facturaB}/pdf`), estado: 404, mensaje: 'Factura de venta no encontrada.' },
  { nombre: 'GET /archivo/:id', ajena: () => pide('get', `/archivo/${ids.archivoB}`), estado: 404, mensaje: 'Documento no encontrado' },
  { nombre: 'GET /archivo/:id/descargar', ajena: () => pide('get', `/archivo/${ids.archivoB}/descargar`), estado: 404, mensaje: 'Documento no encontrado' },
  { nombre: 'PATCH /archivo/:id/estado', ajena: () => pide('patch', `/archivo/${ids.archivoB}/estado`, { estado: 'anulado', observaciones: 'Desde A' }), estado: 404, mensaje: 'Documento no encontrado' },
  { nombre: 'DELETE /archivo/:id', ajena: () => pide('delete', `/archivo/${ids.archivoB}`), estado: 404, mensaje: 'Documento no encontrado' },
  // Clientes
  { nombre: 'GET /clientes/:id', ajena: () => pide('get', `/clientes/${ids.clienteB}`), estado: 404, mensaje: 'Cliente no encontrado.', control: () => pide('get', `/clientes/${ids.clienteA}`) },
  { nombre: 'GET /clientes/:id/cobros', ajena: () => pide('get', `/clientes/${ids.clienteB}/cobros`), estado: 404, mensaje: 'Cliente no encontrado.', control: () => pide('get', `/clientes/${ids.clienteA}/cobros`) },
  { nombre: 'PUT /clientes/:id', ajena: () => pide('put', `/clientes/${ids.clienteB}`, { nombreFiscal: 'Cambiado desde A' }), estado: 404, mensaje: 'Cliente no encontrado.', control: () => pide('put', `/clientes/${ids.clienteA}`, { nombreFiscal: 'Propio Cliente SL' }) },
  { nombre: 'DELETE /clientes/:id', ajena: () => pide('delete', `/clientes/${ids.clienteB}`), estado: 404, mensaje: 'Cliente no encontrado.' },
  // Productos y familias
  { nombre: 'GET /productos/:id', ajena: () => pide('get', `/productos/${ids.productoB}`), estado: 404, mensaje: 'Producto no encontrado.', control: () => pide('get', `/productos/${ids.productoA}`) },
  { nombre: 'PUT /productos/:id', ajena: () => pide('put', `/productos/${ids.productoB}`, { descripcion: 'Cambiado desde A', precio: 1 }), estado: 404, mensaje: 'Producto no encontrado.', control: () => pide('put', `/productos/${ids.productoA}`, { descripcion: 'Propio Producto', precio: 77.77 }) },
  { nombre: 'DELETE /productos/:id', ajena: () => pide('delete', `/productos/${ids.productoB}`), estado: 404, mensaje: 'Producto no encontrado.' },
  { nombre: 'PATCH /productos/familias/:familiaId', ajena: () => pide('patch', `/productos/familias/${ids.familiaB}`, { nombre: 'Cambiada desde A' }), estado: 404, mensaje: 'Familia no encontrada.', control: () => pide('patch', `/productos/familias/${ids.familiaA}`, { nombre: 'Propio Familia' }) },
  { nombre: 'DELETE /productos/familias/:familiaId', ajena: () => pide('delete', `/productos/familias/${ids.familiaB}`), estado: 404, mensaje: 'Familia no encontrada.' },
  // Lector de facturas de venta
  { nombre: 'GET /income-reader/:id', ajena: () => pide('get', `/income-reader/${ids.docLectorB}`), estado: 404, mensaje: 'Documento no encontrado.' },
  { nombre: 'PUT /income-reader/:id', ajena: () => pide('put', `/income-reader/${ids.docLectorB}`, { parsedData: { cliente: 'Cambiado desde A' } }), estado: 404, mensaje: 'Documento no encontrado.' },
  { nombre: 'POST /income-reader/:id/verify', ajena: () => pide('post', `/income-reader/${ids.docLectorB}/verify`, { customer: { id: ids.clienteA }, lineas: [linea(100)] }), estado: 404, mensaje: 'Documento no encontrado.' },
  { nombre: 'POST /income-reader/:id/reject', ajena: () => pide('post', `/income-reader/${ids.docLectorB}/reject`, { reason: 'Desde A' }), estado: 404, mensaje: 'Documento no encontrado.' },
  { nombre: 'GET /invoice-extractor/:id', ajena: () => pide('get', `/invoice-extractor/${ids.docExtractorB}`), estado: 404, mensaje: 'Documento del extractor no encontrado.' },
  { nombre: 'PUT /invoice-extractor/:id', ajena: () => pide('put', `/invoice-extractor/${ids.docExtractorB}`, { numero: 'Desde A' }), estado: 404, mensaje: 'Documento del extractor no encontrado.' },
  { nombre: 'POST /invoice-extractor/:id/confirm', ajena: () => pide('post', `/invoice-extractor/${ids.docExtractorB}/confirm`, {}), estado: 404, mensaje: 'Documento del extractor no encontrado.' },
  { nombre: 'GET /ingresos-extractor/lecturas/:id', ajena: () => pide('get', `/ingresos-extractor/lecturas/${ids.lecturaVentaB}`), estado: 404, mensaje: 'No se encuentra esa lectura.' },
  { nombre: 'POST /ingresos-extractor/lecturas/:id/descartar', ajena: () => pide('post', `/ingresos-extractor/lecturas/${ids.lecturaVentaB}/descartar`, {}), estado: 404, mensaje: 'No se encuentra esa lectura.' },
  { nombre: 'POST /ingresos-extractor/lecturas/:id/origen-tercero', ajena: () => pide('post', `/ingresos-extractor/lecturas/${ids.lecturaVentaB}/origen-tercero`, { origen: 'ES' }), estado: 404, mensaje: 'No se encuentra esa lectura.' },
  { nombre: 'POST /ingresos-extractor/lecturas/:id/manual', ajena: () => pide('post', `/ingresos-extractor/lecturas/${ids.lecturaVentaB}/manual`, {}), estado: 404, mensaje: 'No se encuentra esa lectura.' },
];

/** Consultas que filtran por la empresa: el codigo no da error, da la lista de A filtrada (vacia). */
const FILTROS: Array<{ nombre: string; ajena: () => request.Test; propia: () => request.Test; filas: (cuerpo: { data: Record<string, unknown> }) => unknown[] }> = [
  {
    nombre: 'GET /income-invoices?customerId=',
    ajena: () => pide('get', `/income-invoices?customerId=${ids.clienteB}`),
    propia: () => pide('get', `/income-invoices?customerId=${ids.clienteA}`),
    filas: (c) => (c.data.invoices ?? c.data.items ?? c.data.facturas) as unknown[],
  },
  {
    nombre: 'GET /income-invoices/originales?customerId=',
    ajena: () => pide('get', `/income-invoices/originales?customerId=${ids.clienteB}`),
    propia: () => pide('get', `/income-invoices/originales?customerId=${ids.clienteA}`),
    filas: (c) => [...(c.data.candidatas as unknown[]), ...(c.data.partidasFuera as unknown[])],
  },
  {
    // La ruta lleva la factura de B: el codigo no da 404, da sus registros filtrados por la empresa (ninguno).
    nombre: 'GET /verifactu/facturas/:facturaId/registros',
    ajena: () => pide('get', `/verifactu/facturas/${ids.facturaB}/registros`),
    propia: () => pide('get', `/verifactu/facturas/${ids.facturaA}/registros`),
    filas: (c) => c.data.registros as unknown[],
  },
];

function sinDatosDeB(r: request.Response) {
  const texto = `${r.text ?? ''} ${JSON.stringify(r.body ?? {})} ${JSON.stringify(r.headers)}`;
  for (const secreto of secretosDeB) expect(texto).not.toContain(secreto);
}

describeBd('ventas: ids de otra empresa (bloque 7, C3)', () => {
  beforeAll(async () => {
    await sembrar();
  }, 120_000);

  afterAll(async () => {
    await limpiar();
  }, 120_000);

  it('el administrador de A no entra en B (403) y B tiene lo sembrado', async () => {
    for (const ruta of ['/clientes', '/productos', '/income-invoices', `/income-invoices/${ids.facturaB}`, `/clientes/${ids.clienteB}`]) {
      const r = await pide('get', ruta, undefined, B);
      expect([ruta, r.status]).toEqual([ruta, 403]);
      sinDatosDeB(r);
    }
    expect(await prisma.customer.count({ where: { companyId: B } })).toBe(1);
    expect(await prisma.incomeInvoice.count({ where: { companyId: B } })).toBe(5);
    expect(Object.entries(ids).filter(([, v]) => !v)).toEqual([]);
  });

  describe.each([
    ['en el cuerpo o en la query', EN_EL_CUERPO],
    ['en la ruta', EN_LA_RUTA],
  ])('id de B %s', (_donde, filas) => {
    it.each(filas.map((f) => [f.nombre, f] as const))('%s', async (_nombre, f) => {
      const antes = await foto();
      const r = await f.ajena();
      // 1) El estado del codigo, nunca 2xx.
      expect({ estado: r.status, mensaje: r.body?.message }).toMatchObject({ estado: f.estado });
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
      if (f.mensaje instanceof RegExp) expect(r.body.message).toMatch(f.mensaje);
      else if (f.mensaje) expect(r.body.message).toBe(f.mensaje);
      // 2) Sin datos de B en la respuesta.
      sinDatosDeB(r);
      // 3) Nada creado ni cambiado en A ni en B.
      expect(await foto()).toEqual(antes);
      // 4) Con el id propio, la misma peticion entra.
      if (f.control) {
        const c = await f.control();
        expect([c.status, c.body?.message]).toEqual([c.status >= 200 && c.status < 300 ? c.status : 'un 2xx', c.body?.message]);
      }
    });
  });

  describe('consultas con un id de B: 200 con la lista vacia y sin datos de B', () => {
    it.each(FILTROS.map((f) => [f.nombre, f] as const))('%s', async (_nombre, f) => {
      const antes = await foto();
      const r = await f.ajena();
      expect(r.status).toBe(200);
      expect(f.filas(r.body)).toEqual([]);
      sinDatosDeB(r);
      expect(await foto()).toEqual(antes);
      // Con el id propio si trae filas: no es que la ruta devuelva siempre vacio.
      const propia = await f.propia();
      expect(propia.status).toBe(200);
      expect(f.filas(propia.body).length).toBeGreaterThan(0);
    });
  });

  /**
   * Los dos casos en los que `productoServicioId` NO se vuelve a mirar
   * (income-invoices.service.ts, comprobarProductos y `origen !== 'copia'`):
   *  a) el producto que ya estaba en las lineas del borrador que se edita o de la factura que se rectifica;
   *  b) las copias (duplicar y «pasar a factura» una proforma).
   * Con una linea antigua de A que ya lleva guardado un producto de B se ve que pasa.
   */
  describe('productoServicioId que ya estaba guardado (dato antiguo con un producto de B)', () => {
    const lineasDe = (invoiceId: string) => prisma.incomeInvoiceLine.findMany({ where: { invoiceId } });
    const soloB = async () => {
      const f = await foto();
      return Object.fromEntries(Object.entries(f).map(([m, filas]) => [m, filas.filter((x) => x.includes(`"companyId":"${B}"`))]));
    };
    /** Ni un dato del producto de B en la respuesta ni en lo guardado: ni nombre, ni referencia, ni precio, ni cuenta. */
    function sinDatosDelProducto(r: request.Response, lineas: Array<{ descripcion: string; precioUnitario: unknown; accountCode: string | null }>) {
      sinDatosDeB(r);
      const texto = JSON.stringify(r.body);
      for (const dato of ['77.77', '55.55', '33.33', '70500099']) expect(texto).not.toContain(dato);
      for (const l of lineas) {
        expect(l.descripcion).not.toContain(MARCA_B);
        expect(Number(l.precioUnitario)).not.toBe(77.77);
        expect(l.accountCode ?? '').not.toContain('70500099');
      }
    }

    it('a) editar el borrador con ese mismo producto: se acepta y se conserva el id, pero no sale ni se usa ningun dato de B', async () => {
      const b = await soloB();
      const r = await pide('put', `/income-invoices/${ids.borradorViejoA}`, { lineas: [linea(120, { descripcion: 'Linea editada', productoServicioId: ids.productoB })] });
      expect([r.status, r.body?.message]).toEqual([200, undefined]);
      const lineas = await lineasDe(ids.borradorViejoA);
      // No hay fuga de datos, pero la mezcla sigue: la linea de A apunta al producto de B.
      expect(lineas.map((l) => l.productoServicioId)).toEqual([ids.productoB]);
      // La cuenta de la linea no sale del producto de B (su 70500099 ni su 705 de servicio).
      expect(lineas.map((l) => l.accountCode)).toEqual([null]);
      sinDatosDelProducto(r, lineas);
      expect(await soloB()).toEqual(b);
    });

    it('a) la excepcion no sirve para meter OTRO producto de B: 400 y el borrador no cambia', async () => {
      const antes = await foto();
      const r = await pide('put', `/income-invoices/${ids.borradorViejoA}`, {
        lineas: [linea(120, { productoServicioId: ids.productoB }), linea(50, { productoServicioId: ids.productoB2 })],
      });
      expect([r.status, r.body?.message]).toEqual([400, 'Línea 2: el producto no está en el catálogo de la empresa.']);
      sinDatosDeB(r);
      expect(await foto()).toEqual(antes);
    });

    it('a) rectificar la factura antigua con ese producto: se acepta; con otro de B, 400', async () => {
      const b = await soloB();
      const otro = await pide('post', '/income-invoices', rectificativa([{ id: ids.facturaViejaA }], { lineas: [linea(-10, { productoServicioId: ids.productoB2 })] }));
      expect([otro.status, otro.body?.message]).toEqual([400, 'Línea 1: el producto no está en el catálogo de la empresa.']);
      const r = await pide('post', '/income-invoices', rectificativa([{ id: ids.facturaViejaA }], { lineas: [linea(-10, { productoServicioId: ids.productoB })] }));
      expect([r.status, r.body?.message]).toEqual([201, undefined]);
      const lineas = await lineasDe(r.body.data.invoice.id);
      expect(lineas.map((l) => l.productoServicioId)).toEqual([ids.productoB]);
      sinDatosDelProducto(r, lineas);
      sinDatosDeB(otro);
      expect(await soloB()).toEqual(b);
    });

    it.each([
      ['duplicar', () => pide('post', `/income-invoices/${ids.facturaViejaA}/duplicar`, {})],
      ['pasar a factura la proforma', () => pide('post', `/income-invoices/${ids.proformaViejaA}/pasar-a-factura`, {})],
    ])('b) %s: la copia no trae ningun dato de B ni toca nada de B', async (_caso, copiar) => {
      const b = await soloB();
      const r = await copiar();
      expect([r.status, r.body?.message]).toEqual([201, undefined]);
      const lineas = await lineasDe(r.body.data.invoice.id);
      expect(lineas).toHaveLength(1);
      expect(lineas[0].descripcion).toBe('Linea antigua');
      sinDatosDelProducto(r, lineas);
      expect(await soloB()).toEqual(b);
    });

    // B7-C3-01 (arreglado; antes, con datos antiguos): la copia es un documento NUEVO de A y salía con el
    // producto de B en su linea (origen 'copia' se salta comprobarProductos). No se ve ningun dato de B,
    // pero la mezcla se propaga a facturas nuevas. Ahora la copia conserva la linea sin el enlace al producto.
    it.each([
      ['duplicar', () => pide('post', `/income-invoices/${ids.facturaViejaA}/duplicar`, {})],
      ['pasar a factura la proforma', () => pide('post', `/income-invoices/${ids.proformaViejaA2}/pasar-a-factura`, {})],
    ])('B7-C3-01 %s: la copia no lleva el producto de otra empresa', async (_caso, copiar) => {
      const r = await copiar();
      expect(r.status).toBe(201);
      const propios = new Set((await prisma.product.findMany({ where: { companyId: A }, select: { id: true } })).map((p) => p.id));
      const ajenos = (await lineasDe(r.body.data.invoice.id)).map((l) => l.productoServicioId).filter((id) => !!id && !propios.has(id));
      expect(ajenos).toEqual([]);
    });
  });
});
