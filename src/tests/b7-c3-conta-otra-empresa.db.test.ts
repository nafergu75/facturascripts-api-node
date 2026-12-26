/**
 * Bloque 7, tanda C (C3): ids de OTRA empresa en contabilidad, por la app REAL (token
 * de login, sesion de la BD, companyScope y authorize). Necesita MySQL.
 *
 * Dos empresas sembradas, A y B, y un administrador de A que NO entra en B. Una fila
 * por relacion: plan contable y subcuentas, asientos y sus lineas, informes de
 * terceros, archivo de cierres, ejercicios (tambien las rutas del Registro Mercantil,
 * que van sin /companies), inmovilizado y contabilizar una factura. Nunca responde
 * 2xx, nada cambia en A ni en B y la respuesta no lleva datos de B.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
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
const A = `c3con-a-${SUFIJO}`;
const B = `c3con-b-${SUFIJO}`;
const EMAIL = `c3con-${SUFIJO}@test.local`;
const CONTRASENA = randomBytes(18).toString('base64url');
/** Lo que solo sabe B: si sale en una respuesta a A, es una fuga. */
const SECRETO = `SECRETOB${SUFIJO}`;
const NIF_CLIENTE_B = 'B76543214';
const NIF_PROVEEDOR_B = 'B65432108';
/** Cuenta madre que solo existe en el plan de B. */
const MADRE_DE_B = '62907';

let token = '';
const ids = {
  asientoA: '',
  lineaA: '',
  subcuentaB: '',
  asientoB: '',
  lineaB: '',
  clienteB: '',
  proveedorB: '',
  archivoCierreB: '',
  ejercicioB: '',
  activoB: '',
  ventaB: '',
  compraB: '',
};

type Metodo = 'get' | 'post' | 'put' | 'patch' | 'delete';
const pedir = (metodo: Metodo, ruta: string, cuerpo?: unknown) => {
  const r = request(app)[metodo](ruta).set('Authorization', `Bearer ${token}`);
  return cuerpo === undefined ? r : r.send(cuerpo as object);
};
/** Ruta dentro de la empresa A. */
const a = (ruta: string) => `/companies/${A}${ruta}`;

/** Todo lo contable de las dos empresas, para comparar antes y despues. */
async function foto(): Promise<string> {
  const empresas = { companyId: { in: [A, B] } };
  const porId = { orderBy: { id: 'asc' as const } };
  return JSON.stringify({
    plan: await prisma.chartOfAccounts.findMany({ where: empresas, ...porId }),
    asientos: await prisma.journalEntry.findMany({ where: empresas, ...porId }),
    lineas: await prisma.journalEntryLine.findMany({ where: empresas, ...porId }),
    clientes: await prisma.customer.findMany({ where: empresas, ...porId }),
    proveedores: await prisma.supplier.findMany({ where: empresas, ...porId }),
    cierres: await prisma.accountingClosure.findMany({ where: empresas, ...porId }),
    archivos: await prisma.accountingClosureFile.findMany({ where: empresas, ...porId }),
    ejercicios: await prisma.fiscalYear.findMany({ where: empresas, ...porId }),
    periodos: await prisma.periodo.findMany({ where: empresas }),
    activos: await prisma.activoFijo.findMany({ where: empresas, ...porId }),
    ventas: await prisma.incomeInvoice.findMany({ where: empresas, ...porId }),
    compras: await prisma.expenseInvoice.findMany({ where: empresas, ...porId }),
    libroIva: await prisma.vATBook.count({ where: empresas }),
  });
}

function sinDatosDeB(texto: string) {
  expect(texto).not.toContain(SECRETO);
  expect(texto).not.toContain(NIF_CLIENTE_B);
  expect(texto).not.toContain(NIF_PROVEEDOR_B);
  expect(texto).not.toContain(B);
}

const ASIENTO = { fecha: '2026-03-12', descripcion: 'Cambiado desde A', lineas: [{ cuenta: '629', debe: 8, haber: 0, concepto: 'x' }, { cuenta: '572', debe: 0, haber: 8, concepto: 'x' }] };

// nombre | metodo | ruta | cuerpo | estado esperado | aviso esperado
type Fila = [string, Metodo, () => string, (() => unknown) | undefined, number, RegExp];
const RELACIONES: Fila[] = [
  // Plan contable y subcuentas.
  ['cuenta madre que solo esta en el plan de B (parentCodigo)', 'post', () => a('/accounting/chart-of-accounts'), () => ({ codigo: `${MADRE_DE_B}1`, nombre: 'Colada desde A', parentCodigo: MADRE_DE_B }), 400, /Cuenta padre 62907 no encontrada/],
  ['subcuenta de B: cambiarla (chart-of-accounts)', 'patch', () => a(`/accounting/chart-of-accounts/${ids.subcuentaB}`), () => ({ nombre: 'Cambiada desde A', activo: false }), 404, /Cuenta no encontrada/],
  ['subcuenta de B: cambiarla (plan-contable)', 'put', () => a(`/plan-contable/subcuentas/${ids.subcuentaB}`), () => ({ nombre: 'Cambiada desde A' }), 404, /Subcuenta no encontrada/],
  ['subcuenta de B: leerla con un cambio vacio (plan-contable)', 'put', () => a(`/plan-contable/subcuentas/${ids.subcuentaB}`), () => ({}), 404, /Subcuenta no encontrada/],
  ['subcuenta de B: desactivarla (plan-contable)', 'delete', () => a(`/plan-contable/subcuentas/${ids.subcuentaB}`), undefined, 404, /Subcuenta no encontrada/],
  // Asientos.
  ['asiento de B: verlo', 'get', () => a(`/accounting/journal-entries/${ids.asientoB}`), undefined, 404, /Asiento .* no encontrado/],
  ['asiento de B: cambiarlo', 'put', () => a(`/accounting/journal-entries/${ids.asientoB}`), () => ASIENTO, 404, /Asiento .* no encontrado/],
  ['asiento de B: anularlo', 'post', () => a(`/accounting/journal-entries/${ids.asientoB}/anular`), () => ({ motivo: 'ajeno' }), 404, /Asiento .* no encontrado/],
  ['asiento de B: aprobarlo', 'post', () => a(`/accounting/journal-entries/${ids.asientoB}/approve`), () => ({}), 404, /Asiento .* no encontrado/],
  ['asiento de B: ajustar una linea suya', 'patch', () => a(`/accounting/journal-entries/${ids.asientoB}/lines/${ids.lineaB}`), () => ({ debe: 1 }), 404, /Asiento .* no encontrado/],
  ['linea de un asiento de B, pedida por un asiento de A', 'patch', () => a(`/accounting/journal-entries/${ids.asientoA}/lines/${ids.lineaB}`), () => ({ debe: 1 }), 404, /no pertenece a este asiento/],
  // Informes de terceros.
  ['cliente de B: su ficha contable', 'get', () => a(`/informes-contables/terceros/clientes/${ids.clienteB}?ejercicio=2026`), undefined, 404, /Cliente no encontrado/],
  ['proveedor de B: su ficha contable', 'get', () => a(`/informes-contables/terceros/proveedores/${ids.proveedorB}?ejercicio=2026`), undefined, 404, /Proveedor no encontrado/],
  ['cliente de B: su libro mayor', 'get', () => a(`/informes-contables/mayor?ejercicio=2026&tipoTercero=cliente&tercero=${ids.clienteB}`), undefined, 404, /Cliente no encontrado/],
  ['proveedor de B: su libro mayor', 'get', () => a(`/informes-contables/mayor?ejercicio=2026&tipoTercero=proveedor&tercero=${ids.proveedorB}`), undefined, 404, /Proveedor no encontrado/],
  // Cierres y su archivo.
  ['documento del archivo de cierres de B: descargarlo', 'get', () => a(`/accounting/closures/2025/files/${ids.archivoCierreB}/descargar`), undefined, 404, /no está en el archivo de cierres/],
  // Ejercicios.
  ['ejercicio de B: reabrirlo', 'post', () => a(`/fiscal-years/${ids.ejercicioB}/reabrir`), () => ({}), 404, /Ejercicio contable no encontrado/],
  ['ejercicio de B: sus plazos (Registro Mercantil)', 'get', () => `/fiscal-years/${ids.ejercicioB}/deadlines`, undefined, 404, /Recurso no encontrado/],
  ['ejercicio de B: cambiar las fechas de las cuentas', 'put', () => `/fiscal-years/${ids.ejercicioB}/fechas-cuentas`, () => ({ fechaFormulacion: '2026-03-01', fechaAprobacionJunta: '2026-06-01' }), 404, /Recurso no encontrado/],
  ['ejercicio de B: sus libros', 'get', () => `/fiscal-years/${ids.ejercicioB}/books`, undefined, 404, /Recurso no encontrado/],
  ['ejercicio de B: generar sus libros', 'post', () => `/fiscal-years/${ids.ejercicioB}/books/generate`, () => ({}), 404, /Recurso no encontrado/],
  ['ejercicio de B: leer su memoria', 'get', () => `/fiscal-years/${ids.ejercicioB}/memoria`, undefined, 404, /Recurso no encontrado/],
  ['ejercicio de B: guardar su memoria', 'put', () => `/fiscal-years/${ids.ejercicioB}/memoria`, () => ({ notas: { actividad: 'Colado desde A' } }), 404, /Recurso no encontrado/],
  ['ejercicio de B: generar sus cuentas anuales', 'post', () => `/fiscal-years/${ids.ejercicioB}/annual-accounts/generate`, () => ({}), 404, /Recurso no encontrado/],
  // Inmovilizado.
  ['bien de B: cambiarlo', 'put', () => a(`/inmovilizado/${ids.activoB}`), () => ({ descripcion: 'Cambiado desde A' }), 404, /Ese bien no existe en esta empresa/],
  ['bien de B: darlo de baja', 'post', () => a(`/inmovilizado/${ids.activoB}/baja`), () => ({ fechaBaja: '2026-06-30' }), 404, /Ese bien no existe en esta empresa/],
  // Contabilizar una factura.
  ['factura emitida de B: contabilizarla', 'post', () => a(`/accounting/contabilizar/${ids.ventaB}?tipo=INGRESO`), () => ({}), 404, /Factura de ingreso .* no encontrada/],
  ['factura recibida de B: contabilizarla', 'post', () => a(`/accounting/contabilizar/${ids.compraB}?tipo=GASTO`), () => ({}), 404, /Factura de gasto .* no encontrada/],
];

describeBd('contabilidad: ids de otra empresa (bloque 7, C3)', () => {
  beforeAll(async () => {
    for (const id of [A, B]) {
      await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
      await prisma.legalConfig.create({ data: { companyId: id, denominacion: `Empresa ${id} SL`, nif: 'B10000000' } });
      await asegurarPlanContableEmpresa(id);
    }
    const asiento = (companyId: string, descripcion: string) =>
      prisma.journalEntry.create({
        data: {
          companyId,
          fecha: new Date('2026-03-10T00:00:00Z'),
          numeroAsiento: `AJUSTE-${SUFIJO}`,
          descripcion,
          origen: 'AJUSTE_MANUAL',
          estado: 'DRAFT',
          lineas: {
            create: [
              { companyId, accountCode: '629', accountName: 'Otros servicios', debe: 50, haber: 0, referencia: descripcion },
              { companyId, accountCode: '572', accountName: 'Bancos', debe: 0, haber: 50, referencia: descripcion },
            ],
          },
        },
        include: { lineas: true },
      });
    const deA = await asiento(A, 'Asiento de A');
    ids.asientoA = deA.id;
    ids.lineaA = deA.lineas[0].id;

    // --- B: lo que A no debe poder tocar ni ver ---
    const madre629 = await prisma.chartOfAccounts.findFirstOrThrow({ where: { companyId: B, codigo: '629' } });
    const propia = (codigo: string, nombre: string) =>
      prisma.chartOfAccounts.create({
        data: { companyId: B, codigo, nombre, grupo: 6, nivel: madre629.nivel + 1, naturaleza: madre629.naturaleza, tipoUso: madre629.tipoUso, esBasePGC: false, esPersonalizadaEmpresa: true, parentId: madre629.id, parentCodigo: '629' },
      });
    await propia(MADRE_DE_B, `Madre ${SECRETO}`);
    ids.subcuentaB = (await propia('6290077', `Subcuenta ${SECRETO}`)).id;
    const deB = await asiento(B, `Asiento ${SECRETO}`);
    ids.asientoB = deB.id;
    ids.lineaB = deB.lineas[0].id;
    ids.clienteB = (await prisma.customer.create({ data: { companyId: B, nombreFiscal: `Cliente ${SECRETO}`, nifCif: NIF_CLIENTE_B, subcuenta430: '4300001' } })).id;
    ids.proveedorB = (await prisma.supplier.create({ data: { companyId: B, nombreFiscal: `Proveedor ${SECRETO}`, nifCif: NIF_PROVEEDOR_B, subcuenta400: '4000001' } })).id;
    const cierre = await prisma.accountingClosure.create({ data: { companyId: B, ejercicio: 2025, estado: 'CERRADO' } });
    ids.archivoCierreB = (
      await prisma.accountingClosureFile.create({
        data: { closureId: cierre.id, companyId: B, nombre: `balance-${SECRETO}.pdf`, tipoArchivo: 'PDF', mimeType: 'application/pdf', fileSize: 10, storagePath: `cierres/${B}/2025/balance.pdf`, ejercicio: 2025, tipoContenido: 'BALANCE_GENERAL' },
      })
    ).id;
    ids.ejercicioB = (await prisma.fiscalYear.create({ data: { companyId: B, label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31', estado: 'CLOSED', closingDate: '2025-12-31' } })).id;
    ids.activoB = (
      await prisma.activoFijo.create({
        data: { companyId: B, descripcion: `Furgoneta ${SECRETO}`, subcuentaBien: '218', subcuentaAmortAcum: '2818', subcuentaDotacion: '681', fechaAlta: '2026-01-10', fechaInicioAmortizacion: '2026-01-10', coste: 12000, coeficiente: 16 },
      })
    ).id;
    ids.ventaB = (
      await prisma.incomeInvoice.create({
        data: { companyId: B, customerId: ids.clienteB, serie: 'F', numero: 1, numeroCompleto: `F-${SECRETO}`, fechaEmision: '2026-03-10', fechaVencimiento: '2026-03-10', tipoOperacion: 'NACIONAL', baseTotal: 100, ivaTotal: 21, totalFactura: 121 },
      })
    ).id;
    ids.compraB = (
      await prisma.expenseInvoice.create({
        data: { companyId: B, supplierId: ids.proveedorB, serie: 'G', numero: 1, numeroCompleto: `G-${SECRETO}`, numeroFacturaProveedor: `FP-${SECRETO}`, fechaEmision: '2026-03-10', fechaVencimiento: '2026-03-10', baseTotal: 100, ivaTotal: 21, totalFactura: 121 },
      })
    ).id;

    await prisma.user.create({ data: { email: EMAIL, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: A, role: 'admin' } } } });
    token = (await authService.login({ email: EMAIL, password: CONTRASENA })).token;
  });

  afterAll(async () => {
    const empresas = { companyId: { in: [A, B] } };
    const usuarios = (await prisma.user.findMany({ where: { email: EMAIL }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, empresas] } });
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
    await prisma.vATBook.deleteMany({ where: empresas });
    await prisma.incomeInvoice.deleteMany({ where: empresas });
    await prisma.expenseInvoice.deleteMany({ where: empresas });
    await prisma.customer.deleteMany({ where: empresas });
    await prisma.supplier.deleteMany({ where: empresas });
    await prisma.activoFijo.deleteMany({ where: empresas });
    await prisma.fiscalYear.deleteMany({ where: empresas });
    await prisma.periodo.deleteMany({ where: empresas });
    await prisma.accountingClosure.deleteMany({ where: empresas });
    await prisma.journalEntry.deleteMany({ where: empresas });
    await prisma.chartOfAccounts.deleteMany({ where: empresas });
    await prisma.legalConfig.deleteMany({ where: empresas });
    await prisma.company.deleteMany({ where: { id: { in: [A, B] } } });
  });

  it('el administrador de A entra en A, ve su asiento, y no entra en B', async () => {
    const propio = await pedir('get', a(`/accounting/journal-entries/${ids.asientoA}`));
    expect(propio.status).toBe(200);
    expect(JSON.stringify(propio.body)).toContain('Asiento de A');
    const enB = await pedir('get', `/companies/${B}/accounting/journal-entries/${ids.asientoB}`);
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

  it('los informes de terceros de A no traen a los de B', async () => {
    for (const tipo of ['clientes', 'proveedores']) {
      const res = await pedir('get', a(`/informes-contables/terceros/${tipo}?ejercicio=2026`));
      expect(res.status).toBe(200);
      sinDatosDeB(res.text);
    }
    const buscado = await pedir('get', a(`/informes-contables/buscar-tercero?q=${SECRETO}`));
    expect(buscado.status).toBe(200);
    // La respuesta puede repetir lo buscado; lo que no puede traer es la ficha de B.
    expect(buscado.text).not.toContain(`Cliente ${SECRETO}`);
    expect(buscado.text).not.toContain(`Proveedor ${SECRETO}`);
    expect(buscado.text).not.toContain(NIF_CLIENTE_B);
    expect(buscado.text).not.toContain(ids.clienteB);
    expect(buscado.text).not.toContain(ids.proveedorB);
  });

  it('el plan y las subcuentas de A no traen las de B', async () => {
    for (const ruta of ['/plan-contable/subcuentas', '/accounting/chart-of-accounts']) {
      const res = await pedir('get', a(ruta));
      expect(res.status).toBe(200);
      sinDatosDeB(res.text);
      expect(res.text).not.toContain(ids.subcuentaB);
    }
    const porCodigo = await pedir('get', a(`/accounting/chart-of-accounts/${MADRE_DE_B}`));
    expect(porCodigo.status).toBe(404);
    sinDatosDeB(porCodigo.text);
  });
});
