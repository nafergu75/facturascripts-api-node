/**
 * Bloque 7, tanda C (C3): ids de OTRA empresa en impuestos (180, 349, modelos y
 * declaraciones), en «Traer la contabilidad» (cargas, facturas pendientes y sus cobros,
 * subidas por trozos) y en /usuarios/:userId, por la app REAL (token de login, sesion
 * de la BD, companyScope y authorize). Necesita MySQL.
 *
 * Dos empresas sembradas, A y B, y un administrador de A que NO entra en B. Una fila
 * por relacion: nunca responde 2xx, nada cambia en A ni en B y la respuesta no lleva
 * datos de B.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { borrarSubida, reensamblarSubida, recibirTrozo } from '../services/puestaEnMarcha/subidasTrozos';
import { hashPassword } from '../utils/password';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;


const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const A = `c3otr-a-${SUFIJO}`;
const B = `c3otr-b-${SUFIJO}`;
const EMAIL = `c3otr-${SUFIJO}@test.local`;
const EMAIL_B = `c3otr-b-${SUFIJO}@test.local`;
const CONTRASENA = randomBytes(18).toString('base64url');
/** Lo que solo sabe B: si sale en una respuesta a A, es una fuga. */
const SECRETO = `SECRETOB${SUFIJO}`;
const NIF_PROVEEDOR_B = 'B65432108';
const IBAN_B = 'ES7921000813610123456789';
const JUSTIFICANTE_B = '3031234567890';
const FICHERO_B = Buffer.from(`cuenta;saldo\n572;${SECRETO}\n`);

let token = '';
const ids = {
  proveedorA: '',
  compraA: '',
  partidaA: '',
  cuentaA: '',
  abonoA: '',
  proveedorB: '',
  inmuebleB: '',
  compraB: '',
  modeloB: '',
  cargaB: '',
  partidaB: '',
  cobroB: '',
  cuentaB: '',
  abonoB: '',
  usuarioB: '',
  subidaB: '',
};

type Metodo = 'get' | 'post' | 'put' | 'patch' | 'delete';
const pedir = (metodo: Metodo, ruta: string, cuerpo?: unknown) => {
  const r = request(app)[metodo](`/companies/${A}${ruta}`).set('Authorization', `Bearer ${token}`);
  return cuerpo === undefined ? r : r.send(cuerpo as object);
};

/** Todo lo que estas rutas pueden tocar en las dos empresas, para comparar antes y despues. */
async function foto(): Promise<string> {
  const empresas = { companyId: { in: [A, B] } };
  const porId = { orderBy: { id: 'asc' as const } };
  return JSON.stringify({
    proveedores: await prisma.supplier.findMany({ where: empresas, ...porId }),
    inmuebles: await prisma.inmuebleArrendado.findMany({ where: empresas, ...porId }),
    compras: await prisma.expenseInvoice.findMany({ where: empresas, ...porId }),
    modelos: await prisma.modeloImpuesto.findMany({ where: empresas, ...porId }),
    declaraciones: await prisma.declaracionAeat.findMany({ where: empresas, ...porId }),
    cargas: await prisma.cargaArranque.findMany({ where: empresas, ...porId }),
    partidas: await prisma.partidaPendiente.findMany({ where: empresas, ...porId }),
    cobros: await prisma.invoicePayment.findMany({ where: empresas, ...porId }),
    cuentas: await prisma.bankAccount.findMany({ where: empresas, ...porId }),
    movimientos: await prisma.bankMovement.findMany({ where: empresas, ...porId }),
    asientos: await prisma.journalEntry.findMany({ where: empresas, ...porId }),
    lineas: await prisma.journalEntryLine.findMany({ where: empresas, ...porId }),
    accesos: await prisma.membership.findMany({ where: empresas, ...porId }),
    usuarios: await prisma.user.findMany({ where: { email: { in: [EMAIL, EMAIL_B] } }, ...porId }),
  });
}

function sinDatosDeB(texto: string) {
  expect(texto).not.toContain(SECRETO);
  expect(texto).not.toContain(NIF_PROVEEDOR_B);
  expect(texto).not.toContain(IBAN_B);
  expect(texto).not.toContain(JUSTIFICANTE_B);
  expect(texto).not.toContain(EMAIL_B);
  expect(texto).not.toContain(B);
}

const INMUEBLE = { tipoVia: 'CALLE', nombreVia: 'Mayor', numeroCasa: '1', municipio: 'Valencia', codigoMunicipio: '46250', codigoProvincia: '46', codigoPostal: '46001' };
const MODELO = /Modelo de impuesto no encontrado/;
const CARGA = /Esa carga no existe en esta empresa/;

// nombre | metodo | ruta | cuerpo | estado esperado | aviso esperado
type Fila = [string, Metodo, () => string, (() => unknown) | undefined, number, RegExp];
const RELACIONES: Fila[] = [
  // Modelo 180 (inmuebles alquilados) y 349.
  ['proveedor de B: darle de alta un inmueble en A (supplierId)', 'post', () => '/tax-models/180/inmuebles', () => ({ supplierId: ids.proveedorB, ...INMUEBLE }), 400, /Elige el proveedor que te alquila el inmueble/],
  ['inmueble de B: cambiarlo', 'put', () => `/tax-models/180/inmuebles/${ids.inmuebleB}`, () => ({ nombreVia: 'Cambiada desde A', activo: false }), 404, /No existe ese inmueble/],
  ['compra de B: ponerle inmueble', 'put', () => `/tax-models/180/facturas/${ids.compraB}/inmueble`, () => ({ inmuebleArrendadoId: null }), 404, /No existe esa factura de gasto/],
  ['inmueble de B: ponerselo a una compra de A (inmuebleArrendadoId)', 'put', () => `/tax-models/180/facturas/${ids.compraA}/inmueble`, () => ({ inmuebleArrendadoId: ids.inmuebleB }), 400, /No existe ese inmueble/],
  ['compra de B: ponerle la clave del 349', 'put', () => `/tax-models/349/compras/${ids.compraB}/clave`, () => ({ clave: 'A' }), 404, /No existe esa factura de gasto/],
  // Modelos del calendario fiscal.
  ['modelo de B: verlo', 'get', () => `/impuestos/modelos/${ids.modeloB}`, undefined, 404, MODELO],
  ['modelo de B: recalcularlo', 'post', () => `/impuestos/modelos/${ids.modeloB}/recalcular`, () => ({}), 404, MODELO],
  ['modelo de B: guardar sus casillas', 'put', () => `/impuestos/modelos/${ids.modeloB}`, () => ({ casillas: { '01': 1 } }), 404, MODELO],
  ['modelo de B: omitirlo', 'post', () => `/impuestos/modelos/${ids.modeloB}/omitir`, () => ({}), 404, MODELO],
  ['modelo de B: recuperarlo', 'post', () => `/impuestos/modelos/${ids.modeloB}/recuperar`, () => ({}), 404, MODELO],
  ['modelo de B: marcarlo listo para presentar', 'post', () => `/impuestos/modelos/${ids.modeloB}/listo-para-presentar`, () => ({}), 404, MODELO],
  ['modelo de B: marcarlo no presentado', 'post', () => `/impuestos/modelos/${ids.modeloB}/no-presentado`, () => ({}), 404, MODELO],
  ['modelo de B: marcarlo presentado fuera de la app', 'post', () => `/impuestos/modelos/${ids.modeloB}/presentado-fuera-app`, () => ({}), 404, MODELO],
  ['modelo de B: su fichero', 'get', () => `/impuestos/modelos/${ids.modeloB}/txt`, undefined, 404, MODELO],
  ['modelo de B: su PDF', 'get', () => `/impuestos/modelos/${ids.modeloB}/pdf`, undefined, 404, MODELO],
  ['modelo de B: su justificante', 'get', () => `/impuestos/modelos/${ids.modeloB}/justificante`, undefined, 404, MODELO],
  // Traer la contabilidad: cargas.
  ['carga de B: analizarla', 'post', () => `/arranque/2027/cargas/${ids.cargaB}/analizar`, () => ({}), 404, CARGA],
  ['carga de B: quitarle un fichero', 'delete', () => `/arranque/2027/cargas/${ids.cargaB}/ficheros/${'a'.repeat(64)}`, undefined, 404, CARGA],
  ['carga de B: confirmarla', 'post', () => `/arranque/2027/cargas/${ids.cargaB}/confirmar`, () => ({ huella: 'h' }), 404, CARGA],
  ['carga de B: aplicarla', 'post', () => `/arranque/2027/cargas/${ids.cargaB}/aplicar`, () => ({}), 404, CARGA],
  ['carga de B: ver que se desharia', 'get', () => `/arranque/2027/cargas/${ids.cargaB}/deshacer`, undefined, 404, CARGA],
  ['carga de B: deshacerla', 'delete', () => `/arranque/2027/cargas/${ids.cargaB}`, undefined, 404, CARGA],
  // Traer la contabilidad: facturas pendientes y sus cobros.
  ['factura pendiente de B: verla', 'get', () => `/arranque/partidas/${ids.partidaB}`, undefined, 404, /Factura pendiente no encontrada/],
  ['factura pendiente de B: cobrarla', 'post', () => `/arranque/partidas/${ids.partidaB}/liquidar`, () => ({ fecha: '2027-01-15', caja: true }), 404, /Factura pendiente no encontrada/],
  ['cuenta bancaria de B: cobrar con ella una factura pendiente de A', 'post', () => `/arranque/partidas/${ids.partidaA}/liquidar`, () => ({ fecha: '2027-01-15', cuentaBancariaId: ids.cuentaB }), 400, /La cuenta bancaria no existe en esta empresa/],
  ['cobro de una factura pendiente de B: anularlo', 'post', () => `/arranque/partidas/liquidaciones/${ids.cobroB}/anular`, () => ({}), 404, /Cobro o pago no encontrado/],
  ['factura pendiente de B: casarla con un abono del banco de A (partidaId)', 'post', () => `/bancos/movimientos/${ids.abonoA}/conciliar-partida`, () => ({ partidaId: ids.partidaB }), 404, /Factura pendiente no encontrada/],
  ['abono del banco de B: casarlo con una factura pendiente de A', 'post', () => `/bancos/movimientos/${ids.abonoB}/conciliar-partida`, () => ({ partidaId: ids.partidaA }), 400, /Movimiento bancario no encontrado/],
  // Subidas por trozos.
  ['subida por trozos de B: usarla en una carga de A (subidaIds)', 'post', () => '/arranque/2027/cargas', () => ({ subidaIds: [ids.subidaB] }), 400, /La subida no existe o ha caducado/],
  ['subida por trozos de B: usarla en la vista previa del plan de A (subidaId)', 'post', () => '/puesta-en-marcha/plan/vista-previa', () => ({ subidaId: ids.subidaB }), 400, /La subida no existe o ha caducado/],
  // Usuarios.
  ['usuario que solo entra en B: cambiarle el rol', 'put', () => `/usuarios/${ids.usuarioB}`, () => ({ rol: 'admin' }), 404, /Ese usuario no tiene acceso a esta empresa/],
  ['usuario que solo entra en B: darle una contraseña provisional', 'post', () => `/usuarios/${ids.usuarioB}/contrasena-provisional`, () => ({}), 404, /Ese usuario no tiene acceso a esta empresa/],
  ['usuario que solo entra en B: quitarlo', 'delete', () => `/usuarios/${ids.usuarioB}`, undefined, 404, /Ese usuario no tiene acceso a esta empresa/],
];

describeBd('impuestos, traer la contabilidad y usuarios: ids de otra empresa (bloque 7, C3)', () => {
  beforeAll(async () => {
    for (const id of [A, B]) {
      await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
      await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Empresa ${id} SL`, nif: 'B10000000' } });
      await asegurarPlanContableEmpresa(id);
    }
    const compra = (companyId: string, supplierId: string, numero: string) =>
      prisma.expenseInvoice.create({
        data: { companyId, supplierId, serie: 'G', numero: 1, numeroCompleto: numero, numeroFacturaProveedor: numero, fechaEmision: '2026-03-10', fechaVencimiento: '2026-03-10', baseTotal: 100, ivaTotal: 21, totalFactura: 121 },
      });
    const carga = (companyId: string) =>
      prisma.cargaArranque.create({ data: { companyId, ejercicio: 2027, version: 1, tipo: 'CON_DIARIO', estado: 'BORRADOR', ficheros: [], createdBy: 'siembra' } });
    const partida = (companyId: string, cargaId: string, numeroDocumento: string) =>
      prisma.partidaPendiente.create({ data: { companyId, cargaId, tipo: 'COBRO', subcuenta: '4300001', numeroDocumento, importeOriginal: 100, importePendiente: 100 } });
    const abono = (companyId: string, cuentaBancariaId: string, concepto: string) =>
      prisma.bankMovement.create({ data: { companyId, cuentaBancariaId, fecha: '2026-03-10', importe: 100, concepto, origen: 'csv' } });

    // A: lo justo para llegar a las comprobaciones que miran un id del cuerpo.
    ids.proveedorA = (await prisma.supplier.create({ data: { companyId: A, nombreFiscal: 'Casero de A', nifCif: 'B76543214' } })).id;
    ids.compraA = (await compra(A, ids.proveedorA, 'G-A-1')).id;
    ids.partidaA = (await partida(A, (await carga(A)).id, 'F25-A-1')).id;
    ids.cuentaA = (await prisma.bankAccount.create({ data: { companyId: A, iban: 'ES9121000418450200051332', bancoNombre: 'Banco de A', subcuentaCodigo: '5720001' } })).id;
    ids.abonoA = (await abono(A, ids.cuentaA, 'Cobro de A')).id;

    // B: lo que A no debe poder tocar ni ver.
    ids.proveedorB = (await prisma.supplier.create({ data: { companyId: B, nombreFiscal: `Casero ${SECRETO}`, nifCif: NIF_PROVEEDOR_B } })).id;
    ids.inmuebleB = (await prisma.inmuebleArrendado.create({ data: { companyId: B, supplierId: ids.proveedorB, ...INMUEBLE, nombreVia: `Via ${SECRETO}`.slice(0, 50) } })).id;
    ids.compraB = (await compra(B, ids.proveedorB, `G-${SECRETO}`)).id;
    ids.modeloB = (await prisma.modeloImpuesto.create({ data: { companyId: B, codigo: '303', ejercicio: 2026, periodo: '1T', estado: 'vigente', casillas: { '71': 4321.09 }, datos: { nota: SECRETO } } })).id;
    await prisma.declaracionAeat.create({
      data: { companyId: B, codigo: '303', ejercicio: 2026, periodo: '1T', secuencia: 1, tipo: 'N', estado: 'presentada', justificante: JUSTIFICANTE_B, fechaPresentacion: '2026-04-20', casillas: { '71': 4321.09 }, datos: { nota: SECRETO } },
    });
    ids.cargaB = (await carga(B)).id;
    ids.partidaB = (await partida(B, ids.cargaB, `F25-${SECRETO}`)).id;
    ids.cuentaB = (await prisma.bankAccount.create({ data: { companyId: B, iban: IBAN_B, bancoNombre: `Banco ${SECRETO}`, subcuentaCodigo: '5720001' } })).id;
    ids.abonoB = (await abono(B, ids.cuentaB, `Cobro ${SECRETO}`)).id;
    ids.cobroB = (
      await prisma.invoicePayment.create({ data: { companyId: B, invoiceType: 'PARTIDA', invoiceId: ids.partidaB, fecha: '2026-03-10', importe: 40, cuentaTesoreria: '5720001', bankAccountId: ids.cuentaB, nota: SECRETO } })
    ).id;
    const hash = await hashPassword(CONTRASENA);
    ids.usuarioB = (await prisma.user.create({ data: { email: EMAIL_B, passwordHash: hash, nombre: `Usuario ${SECRETO}`, memberships: { create: { companyId: B, role: 'contable' } } } })).id;
    ids.subidaB = (await recibirTrozo(B, { indice: 0, total: 1, nombre: 'plan.csv', tamano: FICHERO_B.length }, FICHERO_B)).subidaId;

    await prisma.user.create({ data: { email: EMAIL, passwordHash: hash, memberships: { create: { companyId: A, role: 'admin' } } } });
    token = (await authService.login({ email: EMAIL, password: CONTRASENA })).token;
  });

  afterAll(async () => {
    const empresas = { companyId: { in: [A, B] } };
    if (ids.subidaB) await borrarSubida(B, ids.subidaB);
    const usuarios = (await prisma.user.findMany({ where: { email: { in: [EMAIL, EMAIL_B] } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, empresas] } });
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
    await prisma.invoicePayment.deleteMany({ where: empresas });
    await prisma.partidaPendiente.deleteMany({ where: empresas });
    await prisma.cargaArranque.deleteMany({ where: empresas });
    await prisma.declaracionAeat.deleteMany({ where: empresas });
    await prisma.modeloImpuesto.deleteMany({ where: empresas });
    await prisma.expenseInvoice.deleteMany({ where: empresas });
    await prisma.inmuebleArrendado.deleteMany({ where: empresas });
    await prisma.supplier.deleteMany({ where: empresas });
    await prisma.bankMovement.deleteMany({ where: empresas });
    await prisma.bankAccount.deleteMany({ where: empresas });
    await prisma.journalEntry.deleteMany({ where: empresas });
    await prisma.chartOfAccounts.deleteMany({ where: empresas });
    await prisma.legalConfig.deleteMany({ where: empresas });
    await prisma.company.deleteMany({ where: { id: { in: [A, B] } } });
  });

  it('el administrador de A entra en A, ve su factura pendiente, y no entra en B', async () => {
    const propia = await pedir('get', `/arranque/partidas/${ids.partidaA}`);
    expect(propia.status).toBe(200);
    expect(JSON.stringify(propia.body)).toContain('F25-A-1');
    const enB = await request(app).get(`/companies/${B}/arranque/partidas/${ids.partidaB}`).set('Authorization', `Bearer ${token}`);
    expect(enB.status).toBe(403);
    expect(enB.text).not.toContain(SECRETO);
  });

  it.each(RELACIONES)('%s', async (_nombre, metodo, ruta, cuerpo, estado, aviso) => {
    const antes = await foto();
    const res = await pedir(metodo, ruta(), cuerpo?.());

    expect({ estado: res.status, aviso: res.body?.message ?? res.body?.error }).toEqual({ estado, aviso: expect.stringMatching(aviso) });
    sinDatosDeB(res.text);
    expect(await foto()).toBe(antes);
  });

  it('la subida por trozos de B sigue entera despues de pedirla y de descartarla desde A', async () => {
    // Descartar una subida que no es de A no encuentra nada que borrar: lo que importa es que la de B no se toca.
    for (const ruta of [`/puesta-en-marcha/subidas/${ids.subidaB}`, `/nominas/importar/subidas/${ids.subidaB}`]) {
      const res = await pedir('delete', ruta);
      expect(res.status).toBeLessThan(500);
      sinDatosDeB(res.text);
    }
    const sigue = await reensamblarSubida(B, ids.subidaB);
    expect(sigue.buffer.equals(FICHERO_B)).toBe(true);
    expect(await prisma.cargaArranque.count({ where: { companyId: A, NOT: { createdBy: 'siembra' } } })).toBe(0);
  });

  describe('filtros y listados con datos de B: responden, pero sin ellos', () => {
    it('los inmuebles por proveedor de B (supplierId) salen vacios; sin filtro, A no ve el de B', async () => {
      const antes = await foto();
      const filtrado = await pedir('get', `/tax-models/180/inmuebles?supplierId=${ids.proveedorB}`);
      expect(filtrado.status).toBe(200);
      expect(filtrado.body.data).toEqual([]);
      sinDatosDeB(filtrado.text);
      const todos = await pedir('get', '/tax-models/180/inmuebles');
      expect(todos.status).toBe(200);
      expect(todos.text).not.toContain(ids.inmuebleB);
      sinDatosDeB(todos.text);
      expect(await foto()).toBe(antes);
    });

    it('el historial de declaraciones del mismo modelo y periodo no trae la de B', async () => {
      const antes = await foto();
      const res = await pedir('get', '/tax-models/303/declaraciones?ejercicio=2026&periodo=1T');
      expect(res.status).toBe(200);
      sinDatosDeB(res.text);
      expect(res.text).not.toContain('4321.09');
      expect(await foto()).toBe(antes);
    });

    it('el calendario de modelos, las facturas pendientes y los usuarios de A no traen nada de B', async () => {
      for (const ruta of ['/impuestos/modelos?ejercicio=2026', '/arranque/partidas', '/arranque/2027', '/usuarios']) {
        const res = await pedir('get', ruta);
        expect({ ruta, estado: res.status }).toEqual({ ruta, estado: 200 });
        sinDatosDeB(res.text);
        for (const id of [ids.modeloB, ids.partidaB, ids.cargaB, ids.usuarioB, ids.cobroB]) expect(res.text).not.toContain(id);
        expect(res.text).not.toContain('4321.09');
      }
    });
  });
});
