/**
 * Bloque 7, tanda C3 (compras): «cada empresa tiene sus clientes y articulos, no se
 * pueden mezclar ni en contabilidad ni en facturacion». Aqui, sus proveedores y sus
 * facturas de gasto.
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
import { registrarGasto } from '../services/expense-invoices.service';
import { proveedoresService } from '../services/proveedores.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { registrarCobroFactura } from '../services/cobrosPagos.service';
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
const A = `b7c3c-a-${SUFIJO}`;
const B = `b7c3c-b-${SUFIJO}`;
const EMAIL = `b7c3c-${SUFIJO}@test.local`;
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
  proveedorA: '',
  contactoA: '',
  cuentaProveedorA: '',
  bancoA: '',
  gastoA: '', // contabilizada, pendiente de pago
  gastoA2: '', // contabilizada, pendiente (a ella se aplica el abono propio)
  gastoAPagada: '', // pagada entera con un pago propio
  pagoA: '',
  abonoA: '', // abono de la pagada: queda a favor y se puede aplicar a otra factura
  abonoAEditable: '', // otro abono propio, para cambiarle la factura que rectifica
  compensacionA: '',
  inmuebleA: '',
  // De B (ajenos)
  proveedorB: '',
  contactoB: '',
  cuentaProveedorB: '',
  bancoB: '',
  gastoB: '',
  gastoB2: '',
  gastoBPagada: '',
  pagoB: '',
  abonoB: '',
  compensacionB: '',
  inmuebleB: '',
  lecturaGastoB: '',
  archivoB: '',
};

const lin = (precio: number, extra: Record<string, unknown> = {}) => ({ descripcion: 'Concepto', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...extra });
let nFactura = 0;
/** Cuerpo de una factura de gasto (numero distinto en cada llamada: el del proveedor no se repite). */
const gasto = (supplierId: string, precio = 100, extra: Record<string, unknown> = {}) => ({
  proveedor: { id: supplierId },
  numeroFacturaProveedor: `F-${++nFactura}`,
  fechaEmision: '2026-10-10',
  tipoGasto: 'COMPRA',
  lineas: [lin(precio)],
  ...extra,
});
const abono = (supplierId: string, precio: number, originales: unknown[], extra: Record<string, unknown> = {}) =>
  gasto(supplierId, precio, { fechaEmision: '2026-10-20', lineas: [lin(precio, { cuenta: '608' })], rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales }, ...extra });
/** Lo que manda el lector de gastos al confirmar (sin lectura de Azure). */
const leida = (extra: Record<string, unknown>) => ({
  numeroFacturaProveedor: `L-${++nFactura}`,
  fechaEmision: '2026-10-04',
  tipoGasto: 'SUMINISTROS',
  cuentaGasto: '629',
  lineas: [{ descripcion: 'Folletos', cantidad: 1, precioUnitario: 200, tipoIva: 21, tipoRetencion: 0 }],
  totalDocumento: 242,
  tipoDocumento: 'factura',
  ...extra,
});
const inmueble = (extra: Record<string, unknown>) => ({ situacion: 4, tipoVia: 'CL', nombreVia: 'MAYOR', numeroCasa: '1', municipio: 'VALENCIA', codigoMunicipio: '46250', codigoProvincia: '46', codigoPostal: '46001', ...extra });

type Verbo = 'get' | 'post' | 'put' | 'patch' | 'delete';
/** Peticion a la empresa A con el token de su administrador. */
function pide(verbo: Verbo, ruta: string, cuerpo?: unknown, empresa = A) {
  const r = request(app)[verbo](`/companies/${empresa}${ruta}`).set('Authorization', `Bearer ${token}`);
  return cuerpo === undefined ? r : r.send(cuerpo as object);
}
/** POST /archivo (multipart) desde A, con un PDF minimo y la factura que se indique. */
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >>\nfactura');
const subeAlArchivo = (tipo: 'ingreso' | 'gasto', facturaId: string) =>
  request(app).post(`/companies/${A}/archivo`).set('Authorization', `Bearer ${token}`).field('tipo', tipo).field('fecha', '2026-10-10').field('facturaId', facturaId).attach('archivo', PDF, 'factura.pdf');

async function sembrarEmpresa(id: string, nombre: string, nif: string) {
  await prisma.company.create({ data: { id, name: nombre, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, denominacion: nombre, nif } });
  await asegurarPlanContableEmpresa(id);
  await exigirPlanAnteriorAntesDeAlta(id, true, 'test');
}

async function sembrar() {
  const nifB = cif();
  secretosDeB.push(nifB);
  await sembrarEmpresa(A, `Empresa propia ${SUFIJO}`, cif());
  await sembrarEmpresa(B, `${MARCA_B} Empresa SL`, nifB);

  const u = await prisma.user.create({ data: { email: EMAIL, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: A, role: 'admin' } } } });
  expect(u.id).toBeTruthy();
  token = (await authService.login({ email: EMAIL, password: CONTRASENA })).token;

  for (const E of [A, B]) {
    const deB = E === B;
    const nombre = (t: string) => (deB ? `${MARCA_B} ${t}` : `Propio ${t}`);
    const nifProveedor = cif();
    const iban = deB ? 'ES7921000813610123456789' : 'ES9121000418450200051332';
    const ibanProveedor = deB ? 'ES6000491500051234567892' : 'ES1720852066623456789011';
    if (deB) secretosDeB.push(nifProveedor, iban, ibanProveedor);
    const proveedor = String((await proveedoresService.create(E, { nombreFiscal: nombre('Proveedor SL'), nifCif: nifProveedor })).id);
    const contacto = (await prisma.supplierContact.create({ data: { supplierId: proveedor, nombre: nombre('Contacto'), email: deB ? `${MARCA_B}@ajena.test`.toLowerCase() : 'contacto@propia.test' } })).id;
    const cuentaProveedor = (await prisma.supplierBankAccount.create({ data: { supplierId: proveedor, iban: ibanProveedor, banco: nombre('Banco del proveedor') } })).id;
    const banco = (await prisma.bankAccount.create({ data: { companyId: E, iban, bancoNombre: nombre('Banco'), subcuentaCodigo: '5720001' } })).id;
    const alta = async (cuerpo: Record<string, unknown>) => (await registrarGasto(E, cuerpo, { contabilizar: 'POSTED' })).factura.id;
    const g1 = await alta(gasto(proveedor, 100, { lineas: [lin(100, { descripcion: nombre('Linea') })] }));
    const g2 = await alta(gasto(proveedor, 300));
    const pagada = await alta(gasto(proveedor, 100));
    const { cobro } = await registrarCobroFactura(E, 'GASTO', pagada, { cuentaBancariaId: banco, fecha: '2026-10-12' });
    // Abono de una factura ya pagada: queda a favor (se puede aplicar a otra factura del proveedor).
    const aFavor = await alta(abono(proveedor, -50, [{ id: pagada }]));
    // Abono de una pendiente: se compensa solo (deja una CompensacionGasto en la empresa).
    await alta(abono(proveedor, -10, [{ id: g1 }]));
    const compensacion = (await prisma.compensacionGasto.findFirstOrThrow({ where: { companyId: E, facturaId: g1 } })).id;
    const inm = (await prisma.inmuebleArrendado.create({ data: { companyId: E, supplierId: proveedor, situacion: 4, tipoVia: 'CL', nombreVia: deB ? MARCA_B : 'PROPIA', municipio: 'VALENCIA', codigoMunicipio: '46250', codigoProvincia: '46', codigoPostal: '46001' } })).id;
    const comunes = { proveedor, contacto, cuentaProveedor, banco, gasto: g1, gasto2: g2, gastoPagada: pagada, pago: cobro.id, abono: aFavor, compensacion, inmueble: inm };
    /** proveedor -> proveedorA, gasto2 -> gastoA2, gastoPagada -> gastoAPagada... */
    const conLetra = (letra: 'A' | 'B') =>
      Object.fromEntries(Object.entries(comunes).map(([k, val]) => [k === 'gasto2' ? `gasto${letra}2` : k === 'gastoPagada' ? `gasto${letra}Pagada` : `${k}${letra}`, val]));
    if (deB) {
      Object.assign(ids, conLetra('B'));
      ids.lecturaGastoB = (
        await prisma.lecturaDocumento.create({ data: { companyId: B, lector: 'GASTO', estado: 'LISTA', archivoNombre: `${MARCA_B}.pdf`, archivoTipo: 'application/pdf', archivoTamanio: 10, archivoHash: 'a'.repeat(64) } })
      ).id;
      ids.archivoB = (
        await prisma.documentoArchivo.create({
          data: { companyId: B, tipo: 'gasto', numeroFactura: 'F-1', emisor: nombre('Proveedor SL'), nifCif: nifProveedor, fecha: '2026-10-10', mes: 10, trimestre: 4, anio: 2026, archivoNombre: `${MARCA_B}.pdf`, archivoTipo: 'application/pdf', archivoTamanio: 10, archivoPath: `mem://${B}/archivo.pdf`, archivoHash: 'b'.repeat(64), expenseInvoiceId: g1 },
        })
      ).id;
    } else {
      Object.assign(ids, conLetra('A'));
      ids.abonoAEditable = await alta(abono(proveedor, -5, [{ id: pagada }]));
    }
  }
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


const NO_ENCONTRADA = 'Factura de gasto no encontrada.';
const SIN_PROVEEDOR = 'Proveedor no encontrado.';

/** Ids de B en el CUERPO o en la QUERY de una peticion a la empresa A. */
const EN_EL_CUERPO: Fila[] = [
  {
    nombre: 'POST /expense-invoices · proveedor.id',
    ajena: () => pide('post', '/expense-invoices', gasto(ids.proveedorB)),
    estado: 404,
    mensaje: SIN_PROVEEDOR,
    control: () => pide('post', '/expense-invoices', gasto(ids.proveedorA)),
  },
  {
    nombre: 'PUT /expense-invoices/:id · proveedor.id',
    ajena: () => pide('put', `/expense-invoices/${ids.gastoA2}`, gasto(ids.proveedorB, 300, { numeroFacturaProveedor: 'F-2' })),
    estado: 404,
    mensaje: SIN_PROVEEDOR,
    control: () => pide('put', `/expense-invoices/${ids.gastoA2}`, gasto(ids.proveedorA, 300, { numeroFacturaProveedor: 'F-2' })),
  },
  {
    nombre: 'POST /expense-invoices · rectificativa.originales[].id',
    ajena: () => pide('post', '/expense-invoices', abono(ids.proveedorA, -5, [{ id: ids.gastoB2 }])),
    estado: 404,
    mensaje: 'No se encuentra la factura que rectifica.',
    control: () => pide('post', '/expense-invoices', abono(ids.proveedorA, -5, [{ id: ids.gastoA2 }])),
  },
  {
    nombre: 'PUT /expense-invoices/:id (abono) · rectificativa.originales[].id',
    ajena: () => pide('put', `/expense-invoices/${ids.abonoAEditable}`, abono(ids.proveedorA, -5, [{ id: ids.gastoB2 }], { numeroFacturaProveedor: 'F-6' })),
    estado: 404,
    mensaje: 'No se encuentra la factura que rectifica.',
    control: () => pide('put', `/expense-invoices/${ids.abonoAEditable}`, abono(ids.proveedorA, -5, [{ id: ids.gastoA2 }], { numeroFacturaProveedor: 'F-6' })),
  },
  {
    nombre: 'POST /expense-invoices/:id/compensaciones · facturaId',
    ajena: () => pide('post', `/expense-invoices/${ids.abonoA}/compensaciones`, { facturaId: ids.gastoB2, importe: 10, fecha: '2026-10-25' }),
    estado: 404,
    mensaje: 'No se encuentra la factura a la que aplicas el abono.',
    control: () => pide('post', `/expense-invoices/${ids.abonoA}/compensaciones`, { facturaId: ids.gastoA2, importe: 10, fecha: '2026-10-25' }),
  },
  {
    nombre: 'POST /expense-invoices/:id/compensaciones/:cid/anular · cid (con un abono propio)',
    ajena: () => pide('post', `/expense-invoices/${ids.abonoA}/compensaciones/${ids.compensacionB}/anular`, {}),
    estado: 404,
    mensaje: 'Aplicación no encontrada.',
  },
  {
    nombre: 'POST /expense-invoices/:id/pagos · cuentaBancariaId',
    ajena: () => pide('post', `/expense-invoices/${ids.gastoA2}/pagos`, { fecha: '2026-10-26', importe: 10, cuentaBancariaId: ids.bancoB }),
    estado: 400,
    mensaje: 'La cuenta bancaria no existe en esta empresa.',
    control: () => pide('post', `/expense-invoices/${ids.gastoA2}/pagos`, { fecha: '2026-10-26', importe: 10, cuentaBancariaId: ids.bancoA }),
  },
  {
    nombre: 'POST /expense-invoices/:id/pagos/:cobroId/anular · cobroId (con una factura propia)',
    ajena: () => pide('post', `/expense-invoices/${ids.gastoAPagada}/pagos/${ids.pagoB}/anular`, {}),
    estado: 404,
    mensaje: 'Pago no encontrado.',
  },
  {
    nombre: 'POST /gastos-extractor/confirmar · proveedor.id',
    ajena: () => pide('post', '/gastos-extractor/confirmar', leida({ proveedor: { id: ids.proveedorB } })),
    estado: 404,
    mensaje: SIN_PROVEEDOR,
    control: () => pide('post', '/gastos-extractor/confirmar', leida({ proveedor: { id: ids.proveedorA } })),
  },
  {
    nombre: 'POST /gastos-extractor/confirmar · lecturaId',
    ajena: () => pide('post', '/gastos-extractor/confirmar', leida({ proveedor: { id: ids.proveedorA }, lecturaId: ids.lecturaGastoB, revisado: true })),
    estado: 404,
    mensaje: 'No se encuentra esa lectura.',
  },
  {
    nombre: 'POST /tax-models/180/inmuebles · supplierId',
    ajena: () => pide('post', '/tax-models/180/inmuebles', inmueble({ supplierId: ids.proveedorB })),
    estado: 400,
    mensaje: 'Elige el proveedor que te alquila el inmueble.',
    control: () => pide('post', '/tax-models/180/inmuebles', inmueble({ supplierId: ids.proveedorA })),
  },
  {
    nombre: 'PUT /tax-models/180/facturas/:invoiceId/inmueble · inmuebleArrendadoId',
    ajena: () => pide('put', `/tax-models/180/facturas/${ids.gastoA}/inmueble`, { inmuebleArrendadoId: ids.inmuebleB }),
    estado: 400,
    mensaje: 'No existe ese inmueble.',
    control: () => pide('put', `/tax-models/180/facturas/${ids.gastoA}/inmueble`, { inmuebleArrendadoId: ids.inmuebleA }),
  },
  {
    nombre: 'PUT /proveedores/:supplierId/contacts/:contactId · contactId (con un proveedor propio)',
    ajena: () => pide('put', `/proveedores/${ids.proveedorA}/contacts/${ids.contactoB}`, { nombre: 'Cambiado desde A' }),
    estado: 404,
    control: () => pide('put', `/proveedores/${ids.proveedorA}/contacts/${ids.contactoA}`, { nombre: 'Propio Contacto' }),
  },
  {
    nombre: 'DELETE /proveedores/:supplierId/contacts/:contactId · contactId (con un proveedor propio)',
    ajena: () => pide('delete', `/proveedores/${ids.proveedorA}/contacts/${ids.contactoB}`),
    estado: 404,
    mensaje: 'Contacto no encontrado.',
  },
  {
    nombre: 'PUT /proveedores/:supplierId/bank-accounts/:accountId · accountId (con un proveedor propio)',
    ajena: () => pide('put', `/proveedores/${ids.proveedorA}/bank-accounts/${ids.cuentaProveedorB}`, { alias: 'Cambiada desde A' }),
    estado: 404,
    mensaje: 'Cuenta bancaria no encontrada.',
    control: () => pide('put', `/proveedores/${ids.proveedorA}/bank-accounts/${ids.cuentaProveedorA}`, { alias: 'Cuenta principal' }),
  },
  {
    nombre: 'PUT /proveedores/:supplierId/bank-accounts/:accountId/set-principal · accountId (con un proveedor propio)',
    ajena: () => pide('put', `/proveedores/${ids.proveedorA}/bank-accounts/${ids.cuentaProveedorB}/set-principal`, {}),
    estado: 404,
    mensaje: 'Cuenta bancaria no encontrada.',
    control: () => pide('put', `/proveedores/${ids.proveedorA}/bank-accounts/${ids.cuentaProveedorA}/set-principal`, {}),
  },
  {
    nombre: 'DELETE /proveedores/:supplierId/bank-accounts/:accountId · accountId (con un proveedor propio)',
    ajena: () => pide('delete', `/proveedores/${ids.proveedorA}/bank-accounts/${ids.cuentaProveedorB}`),
    estado: 404,
    mensaje: 'Cuenta bancaria no encontrada.',
  },
  {
    // Sin control: con la factura propia el fichero se guardaria en el almacenamiento de verdad.
    nombre: 'POST /archivo (gasto) · facturaId',
    ajena: () => subeAlArchivo('gasto', ids.gastoB),
    estado: 404,
    mensaje: 'La factura de gasto indicada no existe.',
  },
];

/** Ids de B en la RUTA de una peticion a la empresa A. */
const EN_LA_RUTA: Fila[] = [
  // Facturas de gasto
  { nombre: 'GET /expense-invoices/:id', ajena: () => pide('get', `/expense-invoices/${ids.gastoB}`), estado: 404, mensaje: NO_ENCONTRADA, control: () => pide('get', `/expense-invoices/${ids.gastoA}`) },
  { nombre: 'GET /compras/:id', ajena: () => pide('get', `/compras/${ids.gastoB}`), estado: 404, mensaje: NO_ENCONTRADA, control: () => pide('get', `/compras/${ids.gastoA}`) },
  { nombre: 'PUT /expense-invoices/:id', ajena: () => pide('put', `/expense-invoices/${ids.gastoB2}`, gasto(ids.proveedorA, 1)), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'PUT /expense-invoices/:id (con su propio proveedor de B)', ajena: () => pide('put', `/expense-invoices/${ids.gastoB2}`, gasto(ids.proveedorB, 1)), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'POST /expense-invoices/:id/anular', ajena: () => pide('post', `/expense-invoices/${ids.gastoB2}/anular`, { motivo: 'Desde A' }), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'PATCH /expense-invoices/:id/estado', ajena: () => pide('patch', `/expense-invoices/${ids.gastoB2}/estado`, { nuevoEstado: 'CONFIRMED' }), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'GET /expense-invoices/:id/rectificar', ajena: () => pide('get', `/expense-invoices/${ids.gastoB}/rectificar`), estado: 404, mensaje: NO_ENCONTRADA, control: () => pide('get', `/expense-invoices/${ids.gastoA}/rectificar`) },
  // Pagos
  { nombre: 'GET /expense-invoices/:id/pagos', ajena: () => pide('get', `/expense-invoices/${ids.gastoBPagada}/pagos`), estado: 404, mensaje: NO_ENCONTRADA, control: () => pide('get', `/expense-invoices/${ids.gastoAPagada}/pagos`) },
  { nombre: 'POST /expense-invoices/:id/pagos (factura de B, cuenta propia)', ajena: () => pide('post', `/expense-invoices/${ids.gastoB2}/pagos`, { fecha: '2026-10-26', importe: 10, cuentaBancariaId: ids.bancoA }), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'POST /expense-invoices/:id/pagos (factura y cuenta de B)', ajena: () => pide('post', `/expense-invoices/${ids.gastoB2}/pagos`, { fecha: '2026-10-26', importe: 10, cuentaBancariaId: ids.bancoB }), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'POST /expense-invoices/:id/pagos/:cobroId/anular (factura y pago de B)', ajena: () => pide('post', `/expense-invoices/${ids.gastoBPagada}/pagos/${ids.pagoB}/anular`, {}), estado: 404, mensaje: 'Pago no encontrado.' },
  // Compensaciones de abonos
  { nombre: 'POST /expense-invoices/:id/compensaciones (abono de B a una factura propia)', ajena: () => pide('post', `/expense-invoices/${ids.abonoB}/compensaciones`, { facturaId: ids.gastoA2, importe: 10, fecha: '2026-10-25' }), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'POST /expense-invoices/:id/compensaciones (abono y factura de B)', ajena: () => pide('post', `/expense-invoices/${ids.abonoB}/compensaciones`, { facturaId: ids.gastoB2, importe: 10, fecha: '2026-10-25' }), estado: 404, mensaje: NO_ENCONTRADA },
  { nombre: 'POST /expense-invoices/:id/compensaciones/:cid/anular (abono y compensacion de B)', ajena: () => pide('post', `/expense-invoices/${ids.abonoB}/compensaciones/${ids.compensacionB}/anular`, {}), estado: 404, mensaje: 'Aplicación no encontrada.' },
  // Proveedores y su ficha
  { nombre: 'GET /proveedores/:id', ajena: () => pide('get', `/proveedores/${ids.proveedorB}`), estado: 404, mensaje: SIN_PROVEEDOR, control: () => pide('get', `/proveedores/${ids.proveedorA}`) },
  { nombre: 'PUT /proveedores/:id', ajena: () => pide('put', `/proveedores/${ids.proveedorB}`, { nombreFiscal: 'Cambiado desde A' }), estado: 404, mensaje: SIN_PROVEEDOR, control: () => pide('put', `/proveedores/${ids.proveedorA}`, { nombreFiscal: 'Propio Proveedor SL' }) },
  { nombre: 'PATCH /proveedores/:id', ajena: () => pide('patch', `/proveedores/${ids.proveedorB}`, { nombreFiscal: 'Cambiado desde A' }), estado: 404, mensaje: SIN_PROVEEDOR, control: () => pide('patch', `/proveedores/${ids.proveedorA}`, { nombreFiscal: 'Propio Proveedor SL' }) },
  { nombre: 'DELETE /proveedores/:id', ajena: () => pide('delete', `/proveedores/${ids.proveedorB}`), estado: 404, mensaje: SIN_PROVEEDOR },
  { nombre: 'GET /proveedores/:supplierId/contacts', ajena: () => pide('get', `/proveedores/${ids.proveedorB}/contacts`), estado: 404, mensaje: SIN_PROVEEDOR, control: () => pide('get', `/proveedores/${ids.proveedorA}/contacts`) },
  { nombre: 'POST /proveedores/:supplierId/contacts', ajena: () => pide('post', `/proveedores/${ids.proveedorB}/contacts`, { nombre: 'Metido desde A' }), estado: 404, mensaje: SIN_PROVEEDOR },
  { nombre: 'PUT /proveedores/:supplierId/contacts/:contactId (proveedor y contacto de B)', ajena: () => pide('put', `/proveedores/${ids.proveedorB}/contacts/${ids.contactoB}`, { nombre: 'Cambiado desde A' }), estado: 404, mensaje: SIN_PROVEEDOR },
  { nombre: 'DELETE /proveedores/:supplierId/contacts/:contactId (proveedor y contacto de B)', ajena: () => pide('delete', `/proveedores/${ids.proveedorB}/contacts/${ids.contactoB}`), estado: 404, mensaje: SIN_PROVEEDOR },
  { nombre: 'GET /proveedores/:supplierId/bank-accounts', ajena: () => pide('get', `/proveedores/${ids.proveedorB}/bank-accounts`), estado: 404, mensaje: SIN_PROVEEDOR, control: () => pide('get', `/proveedores/${ids.proveedorA}/bank-accounts`) },
  { nombre: 'POST /proveedores/:supplierId/bank-accounts', ajena: () => pide('post', `/proveedores/${ids.proveedorB}/bank-accounts`, { iban: 'ES2114650100722030876293' }), estado: 404, mensaje: SIN_PROVEEDOR },
  { nombre: 'PUT /proveedores/:supplierId/bank-accounts/:accountId (proveedor y cuenta de B)', ajena: () => pide('put', `/proveedores/${ids.proveedorB}/bank-accounts/${ids.cuentaProveedorB}`, { alias: 'Cambiada desde A' }), estado: 404, mensaje: SIN_PROVEEDOR },
  { nombre: 'PUT /proveedores/:supplierId/bank-accounts/:accountId/set-principal (proveedor y cuenta de B)', ajena: () => pide('put', `/proveedores/${ids.proveedorB}/bank-accounts/${ids.cuentaProveedorB}/set-principal`, {}), estado: 404, mensaje: SIN_PROVEEDOR },
  { nombre: 'DELETE /proveedores/:supplierId/bank-accounts/:accountId (proveedor y cuenta de B)', ajena: () => pide('delete', `/proveedores/${ids.proveedorB}/bank-accounts/${ids.cuentaProveedorB}`), estado: 404, mensaje: SIN_PROVEEDOR },
  { nombre: 'GET /proveedores/:supplierId/audit-trail', ajena: () => pide('get', `/proveedores/${ids.proveedorB}/audit-trail`), estado: 404, mensaje: SIN_PROVEEDOR, control: () => pide('get', `/proveedores/${ids.proveedorA}/audit-trail`) },
  { nombre: 'GET /proveedores/:supplierId/invoices', ajena: () => pide('get', `/proveedores/${ids.proveedorB}/invoices`), estado: 404, mensaje: SIN_PROVEEDOR, control: () => pide('get', `/proveedores/${ids.proveedorA}/invoices`) },
  { nombre: 'GET /proveedores/:supplierId/export', ajena: () => pide('get', `/proveedores/${ids.proveedorB}/export`), estado: 404, mensaje: SIN_PROVEEDOR, control: () => pide('get', `/proveedores/${ids.proveedorA}/export`) },
  // Modelos 180 y 349: inmuebles y claves de las compras
  { nombre: 'PUT /tax-models/180/inmuebles/:id', ajena: () => pide('put', `/tax-models/180/inmuebles/${ids.inmuebleB}`, { nombreVia: 'CAMBIADA DESDE A' }), estado: 404, mensaje: 'No existe ese inmueble.', control: () => pide('put', `/tax-models/180/inmuebles/${ids.inmuebleA}`, { nombreVia: 'PROPIA' }) },
  { nombre: 'PUT /tax-models/180/facturas/:invoiceId/inmueble (factura de B, sin inmueble)', ajena: () => pide('put', `/tax-models/180/facturas/${ids.gastoB}/inmueble`, { inmuebleArrendadoId: null }), estado: 404, mensaje: 'No existe esa factura de gasto.' },
  { nombre: 'PUT /tax-models/180/facturas/:invoiceId/inmueble (factura e inmueble de B)', ajena: () => pide('put', `/tax-models/180/facturas/${ids.gastoB}/inmueble`, { inmuebleArrendadoId: ids.inmuebleB }), estado: 404, mensaje: 'No existe esa factura de gasto.' },
  { nombre: 'PUT /tax-models/349/compras/:invoiceId/clave', ajena: () => pide('put', `/tax-models/349/compras/${ids.gastoB}/clave`, { clave: 'A' }), estado: 404, mensaje: 'No existe esa factura de gasto.', control: () => pide('put', `/tax-models/349/compras/${ids.gastoA}/clave`, { clave: null }) },
  // Lector de facturas de gasto
  { nombre: 'GET /gastos-extractor/lecturas/:id', ajena: () => pide('get', `/gastos-extractor/lecturas/${ids.lecturaGastoB}`), estado: 404, mensaje: 'No se encuentra esa lectura.' },
  { nombre: 'POST /gastos-extractor/lecturas/:id/descartar', ajena: () => pide('post', `/gastos-extractor/lecturas/${ids.lecturaGastoB}/descartar`, {}), estado: 404, mensaje: 'No se encuentra esa lectura.' },
  { nombre: 'POST /gastos-extractor/lecturas/:id/origen-tercero', ajena: () => pide('post', `/gastos-extractor/lecturas/${ids.lecturaGastoB}/origen-tercero`, { origen: 'ES' }), estado: 404, mensaje: 'No se encuentra esa lectura.' },
  { nombre: 'POST /gastos-extractor/lecturas/:id/manual', ajena: () => pide('post', `/gastos-extractor/lecturas/${ids.lecturaGastoB}/manual`, {}), estado: 404, mensaje: 'No se encuentra esa lectura.' },
  // Archivo
  { nombre: 'GET /archivo/:id', ajena: () => pide('get', `/archivo/${ids.archivoB}`), estado: 404, mensaje: 'Documento no encontrado' },
  { nombre: 'GET /archivo/:id/descargar', ajena: () => pide('get', `/archivo/${ids.archivoB}/descargar`), estado: 404, mensaje: 'Documento no encontrado' },
  { nombre: 'PATCH /archivo/:id/estado', ajena: () => pide('patch', `/archivo/${ids.archivoB}/estado`, { estado: 'anulado', observaciones: 'Desde A' }), estado: 404, mensaje: 'Documento no encontrado' },
  { nombre: 'DELETE /archivo/:id', ajena: () => pide('delete', `/archivo/${ids.archivoB}`), estado: 404, mensaje: 'Documento no encontrado' },
];

/** Consultas que filtran por la empresa: el codigo no da error, da la lista de A filtrada (vacia). */
const FILTROS: Array<{ nombre: string; ajena: () => request.Test; propia: () => request.Test; filas: (cuerpo: { data: Record<string, unknown> }) => unknown[] }> = [
  {
    nombre: 'GET /expense-invoices?supplierId=',
    ajena: () => pide('get', `/expense-invoices?supplierId=${ids.proveedorB}`),
    propia: () => pide('get', `/expense-invoices?supplierId=${ids.proveedorA}`),
    filas: (c) => c.data.items as unknown[],
  },
  {
    // La ruta lleva una factura de B: el codigo no da 404, da sus compensaciones filtradas por la empresa (ninguna).
    nombre: 'GET /expense-invoices/:id/compensaciones',
    ajena: () => pide('get', `/expense-invoices/${ids.gastoB}/compensaciones`),
    propia: () => pide('get', `/expense-invoices/${ids.gastoA}/compensaciones`),
    filas: (c) => c.data as unknown as unknown[],
  },
  {
    nombre: 'GET /expense-invoices/originales?supplierId=',
    ajena: () => pide('get', `/expense-invoices/originales?supplierId=${ids.proveedorB}`),
    propia: () => pide('get', `/expense-invoices/originales?supplierId=${ids.proveedorA}`),
    filas: (c) => (Array.isArray(c.data) ? c.data : Object.values(c.data).filter(Array.isArray).flat()) as unknown[],
  },
  {
    nombre: 'GET /tax-models/180/inmuebles?supplierId=',
    ajena: () => pide('get', `/tax-models/180/inmuebles?supplierId=${ids.proveedorB}`),
    propia: () => pide('get', `/tax-models/180/inmuebles?supplierId=${ids.proveedorA}`),
    filas: (c) => c.data as unknown as unknown[],
  },
];

function sinDatosDeB(r: request.Response) {
  const texto = `${r.text ?? ''} ${JSON.stringify(r.body ?? {})} ${JSON.stringify(r.headers)}`;
  for (const secreto of secretosDeB) expect(texto).not.toContain(secreto);
}


describeBd('compras: ids de otra empresa (bloque 7, C3)', () => {
  beforeAll(async () => {
    await sembrar();
  }, 120_000);

  afterAll(async () => {
    await limpiar();
  }, 120_000);

  it('el administrador de A no entra en B (403) y B tiene lo sembrado', async () => {
    for (const ruta of ['/proveedores', '/expense-invoices', '/compras', `/expense-invoices/${ids.gastoB}`, `/proveedores/${ids.proveedorB}`, `/proveedores/${ids.proveedorB}/bank-accounts`]) {
      const r = await pide('get', ruta, undefined, B);
      expect([ruta, r.status]).toEqual([ruta, 403]);
      sinDatosDeB(r);
    }
    expect(await prisma.supplier.count({ where: { companyId: B } })).toBe(1);
    expect(await prisma.expenseInvoice.count({ where: { companyId: B } })).toBe(5);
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

    it('GET /compras?supplierId= (alias antiguo, no filtra por proveedor): solo salen facturas de A', async () => {
      const antes = await foto();
      const r = await pide('get', `/compras?supplierId=${ids.proveedorB}`);
      expect(r.status).toBe(200);
      const filas = r.body.data.items as Array<{ id: string; codproveedor: string }>;
      expect(filas.length).toBeGreaterThan(0);
      const deA = new Set((await prisma.expenseInvoice.findMany({ where: { companyId: A }, select: { id: true } })).map((f) => f.id));
      expect(filas.filter((f) => !deA.has(f.id))).toEqual([]);
      expect(filas.filter((f) => f.codproveedor !== ids.proveedorA)).toEqual([]);
      sinDatosDeB(r);
      expect(await foto()).toEqual(antes);
    });
  });
});
