/**
 * D37 (pieza de nóminas): el rastro de crear, editar, borrar, importar, contabilizar y anular
 * nóminas, y el de pagar y anular el pago de los líquidos, de los seguros sociales y del 111,
 * se graba DENTRO de la transacción de cada operación. Si el rastro no se puede escribir, la
 * operación no queda hecha; en el caso normal hay exactamente una fila, con el detalle de
 * siempre (los importes de la nómina incluidos).
 *
 * App REAL (token con su sesión) y una empresa propia que se borra al acabar. Necesita MySQL.
 * Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import * as auditoria from '../services/auditoria.service';
import { hashPassword } from '../utils/password';
import { controlCif, letraNif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';
import { como, type Cliente } from './b7-e1-ayuda';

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
const CONTRASENA = randomBytes(18).toString('base64url');
const IMPORTES = { brutoDinerario: 2000, ssTrabajador: 127, irpf: 300, liquido: 1573, ssEmpresa: 600 };
const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;

let E = '';
let N = '';
let admin = '';
let empleadoId = '';
let banco = '';
let nominaId = '';
let c: Cliente;

/**
 * Falla al escribir el rastro de ESA acción (las demás se graban de verdad): al anular un pago,
 * REVERTIR_ASIENTO ya iba dentro, y tumbarlo todo no probaría nada de la acción que se mira.
 */
function rastroCaido(accion: string): void {
  const real = auditoria.registrarAuditoriaEnTransaccion;
  jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockImplementation(async (tx, log) => {
    if (log.action === accion) throw new Error('rastro caído');
    await real(tx, log);
  });
}
const rastro = (action: string) => prisma.auditLog.findMany({ where: { companyId: E, action }, orderBy: { timestamp: 'asc' } });
const nomina = (id = nominaId) => prisma.nomina.findUnique({ where: { id } });
const asientos = (estado?: string) => prisma.journalEntry.count({ where: { companyId: E, ...(estado ? { estado } : {}) } });
const seguros = () => prisma.liquidacionSS.findFirst({ where: { companyId: E, ejercicio: 2026, mes: 1 } });

/** La operación, con el rastro de esa acción caído: error y ninguna fila nueva. */
async function conRastroCaido(accion: string, pedir: () => PromiseLike<{ status: number }>): Promise<void> {
  const antes = (await rastro(accion)).length;
  rastroCaido(accion);
  const r = await pedir();
  jest.restoreAllMocks();
  expect(r.status).toBeGreaterThanOrEqual(500);
  expect(await rastro(accion)).toHaveLength(antes);
}

describeBd('D37: el rastro de las nóminas va en la misma transacción', () => {
  beforeAll(async () => {
    const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
    E = (await prisma.company.create({ data: { name: `D37 nominas ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    N = `/companies/${E}/nominas`;
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `D37 ${SUFIJO} SL`, nif: `B${siete}${controlCif(siete).cifra}` } });
    banco = (await prisma.bankAccount.create({ data: { companyId: E, iban: 'ES9121000418450200051332', bancoNombre: 'Banco Prueba', subcuentaCodigo: '572001' }, select: { id: true } })).id;
    empleadoId = (await prisma.empleado.create({ data: { companyId: E, nif: nif(37_000_001), nombre: 'Persona', apellidos: 'De Mentira' }, select: { id: true } })).id;
    const email = `d37-nominas-${SUFIJO}@test.local`;
    admin = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } }, select: { id: true } })).id;
    c = como((await authService.login({ email, password: CONTRASENA })).token);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /**
   * La edición a medias va por su propia conexión, como si la atendiera otra instancia: en
   * producción cada una tiene una sola y con el mismo cliente la petición no llegaría a leer.
   */
  const otroServidor = new PrismaClient();
  afterAll(() => otroServidor.$disconnect());

  afterAll(async () => {
    if (!E) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: admin }, { companyId: E }] } });
    await borrarEmpresas([E]);
    await prisma.user.deleteMany({ where: { id: admin } });
  }, 120_000);

  // --- Alta, edición y borrado ---

  it('crear: si el rastro falla, no queda la nómina', async () => {
    await conRastroCaido('CREAR_NOMINA', () => c.post(N, { empleadoId, ejercicio: 2026, mes: 1, ...IMPORTES }));
    expect(await prisma.nomina.count({ where: { companyId: E } })).toBe(0);
  }, 60_000);

  it('crear: una fila, con los importes', async () => {
    const r = await c.post(N, { empleadoId, ejercicio: 2026, mes: 1, ...IMPORTES });
    expect(r.status).toBe(201);
    nominaId = r.body.data.id;
    const filas = await rastro('CREAR_NOMINA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: nominaId });
    expect(filas[0].meta).toEqual({
      empleadoId,
      ejercicio: 2026,
      mes: 1,
      tipo: 'ORDINARIA',
      ejercicioDevengo: null,
      fechaPago: '2026-01-31',
      dietasExentas: 0,
      especieValoracion: 0,
      ingresoACuenta: 0,
      ingresoACuentaRepercutido: false,
      indemnizacionExenta: 0,
      indemnizacionSujeta: 0,
      porcentajeIrpf: null,
      anticipos: 0,
      embargos: 0,
      otrasDeducciones: 0,
      ...IMPORTES,
    });
  }, 60_000);

  it('crear dos veces la misma sigue dando 409 y no deja rastro', async () => {
    const r = await c.post(N, { empleadoId, ejercicio: 2026, mes: 1, ...IMPORTES });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/ya tiene una nómina ordinaria de 01\/2026/);
    expect(await rastro('CREAR_NOMINA')).toHaveLength(1);
  }, 60_000);

  it('editar: si el rastro falla, la nómina conserva sus importes', async () => {
    await conRastroCaido('EDITAR_NOMINA', () => c.put(`${N}/${nominaId}`, { irpf: 320, liquido: 1553 }));
    const n = await nomina();
    expect([Number(n?.irpf), Number(n?.liquido)]).toEqual([300, 1573]);
  }, 60_000);

  it('editar: una fila, solo con lo que cambia (antes y después)', async () => {
    const r = await c.put(`${N}/${nominaId}`, { irpf: 320, liquido: 1553 });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ irpf: 320, liquido: 1553 });
    const filas = await rastro('EDITAR_NOMINA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: nominaId });
    expect(filas[0].meta).toEqual({ empleadoId, cambios: { irpf: { antes: 300, despues: 320 }, liquido: { antes: 1573, despues: 1553 } } });
  }, 60_000);

  it('borrar: si el rastro falla, la nómina sigue; si no, se borra con una fila', async () => {
    const otra = (await c.post(N, { empleadoId, ejercicio: 2026, mes: 2, ...IMPORTES })).body.data.id as string;
    await conRastroCaido('BORRAR_NOMINA', () => c.delete(`${N}/${otra}`));
    expect(await nomina(otra)).not.toBeNull();

    expect((await c.delete(`${N}/${otra}`)).status).toBe(200);
    expect(await nomina(otra)).toBeNull();
    const filas = await rastro('BORRAR_NOMINA');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: otra, meta: null });
  }, 60_000);

  // --- Contabilizar y anular ---

  it('contabilizar: si el rastro falla, sigue en borrador y sin asiento', async () => {
    await conRastroCaido('CONTABILIZAR_NOMINAS', () => c.post(`${N}/periodos/2026/1/contabilizar`));
    expect((await nomina())?.estado).toBe('BORRADOR');
    expect(await asientos()).toBe(0);
  }, 60_000);

  it('contabilizar: una fila con sus asientos', async () => {
    const r = await c.post(`${N}/periodos/2026/1/contabilizar`);
    expect(r.status).toBe(201);
    const filas = await rastro('CONTABILIZAR_NOMINAS');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-01' });
    expect(filas[0].meta).toEqual({ asientos: [r.body.data.asientos[0].numero], subcuentasCreadas: r.body.data.subcuentasCreadas });
  }, 60_000);

  it('anular: si el rastro falla, sigue contabilizada; si no, vuelve a borrador con una fila', async () => {
    await conRastroCaido('ANULAR_NOMINAS', () => c.post(`${N}/periodos/2026/1/anular`, { motivo: 'Importe mal' }));
    expect((await nomina())?.estado).toBe('CONTABILIZADA');
    expect(await asientos('REVERSED')).toBe(0);

    const r = await c.post(`${N}/periodos/2026/1/anular`, { motivo: 'Importe mal' });
    expect(r.status).toBe(200);
    expect((await nomina())?.estado).toBe('BORRADOR');
    const filas = await rastro('ANULAR_NOMINAS');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-01' });
    expect(filas[0].meta).toEqual({ motivo: 'Importe mal', anuladas: 1, estadoFinal: 'BORRADOR', revertidos: r.body.data.asientosRevertidos, contraasientos: [] });
    expect(r.body.data.asientosRevertidos).toHaveLength(1);
  }, 60_000);

  // --- Pagos ---

  it('pagar los líquidos: si el rastro falla, sigue sin pagar; si no, se paga con una fila', async () => {
    expect((await c.post(`${N}/periodos/2026/1/contabilizar`)).status).toBe(201);
    const pago = () => c.post(`${N}/periodos/2026/1/pago`, { fecha: '2026-01-31', cuentaBancariaId: banco });
    const antes = await asientos();
    await conRastroCaido('PAGAR_NOMINAS', pago);
    expect((await nomina())?.estado).toBe('CONTABILIZADA');
    expect(await asientos()).toBe(antes);

    const r = await pago();
    expect(r.status).toBe(201);
    expect((await nomina())?.estado).toBe('PAGADA');
    const filas = await rastro('PAGAR_NOMINAS');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-01' });
    expect(filas[0].meta).toEqual({ asiento: r.body.data.asiento.numero, importe: 1553, nominas: 1, movimientoId: null });
  }, 60_000);

  it('anular el pago de los líquidos: si el rastro falla, sigue pagada; si no, una fila', async () => {
    const anular = () => c.post(`${N}/periodos/2026/1/pago/anular`, { motivo: 'Banco equivocado' });
    const anulados = await asientos('REVERSED');
    await conRastroCaido('ANULAR_PAGO_NOMINAS', anular);
    expect((await nomina())?.estado).toBe('PAGADA');
    expect(await asientos('REVERSED')).toBe(anulados);

    const r = await anular();
    expect(r.status).toBe(200);
    expect((await nomina())?.estado).toBe('CONTABILIZADA');
    const filas = await rastro('ANULAR_PAGO_NOMINAS');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-01' });
    expect(filas[0].meta).toEqual({ motivo: 'Banco equivocado', nominas: 1, revertidos: r.body.data.asientosRevertidos, contraasientos: [] });
    expect(r.body.data.asientosRevertidos).toHaveLength(1);
  }, 60_000);

  it('pagar los seguros sociales: si el rastro falla, siguen pendientes; si no, una fila', async () => {
    const pago = () => c.post(`${N}/seguros-sociales/2026/1/pago`, { fecha: '2026-02-27', cuentaBancariaId: banco, totalRlc: 730 });
    const antes = await asientos();
    await conRastroCaido('PAGAR_SEGUROS_SOCIALES', pago);
    expect((await seguros())?.estado).not.toBe('PAGADA');
    expect(await asientos()).toBe(antes);

    const r = await pago();
    expect(r.status).toBe(201);
    expect((await seguros())?.estado).toBe('PAGADA');
    const filas = await rastro('PAGAR_SEGUROS_SOCIALES');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-01' });
    expect(filas[0].meta).toEqual({ tipo: 'NORMAL', asiento: r.body.data.asiento.numero, importe: 730, diferencia: 3 });
  }, 60_000);

  it('anular el pago de los seguros sociales: si el rastro falla, siguen pagados; si no, una fila', async () => {
    const anular = () => c.post(`${N}/seguros-sociales/2026/1/pago/anular`, { motivo: 'RLC equivocado' });
    const anulados = await asientos('REVERSED');
    await conRastroCaido('ANULAR_PAGO_SEGUROS_SOCIALES', anular);
    expect((await seguros())?.estado).toBe('PAGADA');
    expect(await asientos('REVERSED')).toBe(anulados);

    const r = await anular();
    expect(r.status).toBe(200);
    expect((await seguros())?.estado).toBe('PENDIENTE');
    const filas = await rastro('ANULAR_PAGO_SEGUROS_SOCIALES');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-01' });
    expect(filas[0].meta).toEqual({ tipo: 'NORMAL', motivo: 'RLC equivocado', revertido: r.body.data.asientoRevertido, contraasiento: null });
    expect(r.body.data.asientoRevertido).toBeTruthy();
  }, 60_000);

  // G6-R6: la complementaria comparte mes (y resourceId) con la normal: el rastro dice cuál es.
  it('pagar y anular los seguros sociales complementarios: el rastro lleva el tipo', async () => {
    const pagados = (await rastro('PAGAR_SEGUROS_SOCIALES')).length;
    const anulados = (await rastro('ANULAR_PAGO_SEGUROS_SOCIALES')).length;
    const ruta = `${N}/seguros-sociales/2026/1/pago`;
    const pago = await c.post(ruta, { tipo: 'COMPLEMENTARIA', fecha: '2026-02-27', cuentaBancariaId: banco, totalRlc: 80 });
    expect(pago.status).toBe(201);
    const anulacion = await c.post(`${ruta}/anular`, { tipo: 'COMPLEMENTARIA', motivo: 'Era de otro mes' });
    expect(anulacion.status).toBe(200);

    const filasPago = (await rastro('PAGAR_SEGUROS_SOCIALES')).slice(pagados);
    const filasAnulacion = (await rastro('ANULAR_PAGO_SEGUROS_SOCIALES')).slice(anulados);
    expect(filasPago.map((f) => f.meta)).toEqual([{ tipo: 'COMPLEMENTARIA', asiento: pago.body.data.asiento.numero, importe: 80, diferencia: 80 }]);
    expect(filasAnulacion.map((f) => f.meta)).toEqual([
      { tipo: 'COMPLEMENTARIA', motivo: 'Era de otro mes', revertido: anulacion.body.data.asientoRevertido, contraasiento: null },
    ]);
  }, 60_000);

  it('pagar el 111: si el rastro falla, sigue sin pagar; si no, una fila', async () => {
    const pago = () => c.post(`${N}/retenciones/2026/1T/pago`, { fecha: '2026-04-15', cuentaBancariaId: banco });
    const antes = await asientos();
    await conRastroCaido('PAGAR_MODELO_111', pago);
    expect(await asientos()).toBe(antes);

    const r = await pago();
    expect(r.status).toBe(201);
    expect(await asientos()).toBe(antes + 1);
    const filas = await rastro('PAGAR_MODELO_111');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-1T' });
    expect(filas[0].meta).toEqual({ asiento: r.body.data.asiento.numero, importe: 320 });
  }, 60_000);

  it('anular el pago del 111: si el rastro falla, sigue pagado; si no, una fila', async () => {
    const anular = () => c.post(`${N}/retenciones/2026/1T/pago/anular`, { motivo: 'Fecha equivocada' });
    const anulados = await asientos('REVERSED');
    await conRastroCaido('ANULAR_PAGO_MODELO_111', anular);
    expect(await asientos('REVERSED')).toBe(anulados);

    const r = await anular();
    expect(r.status).toBe(200);
    expect(await asientos('REVERSED')).toBe(anulados + 1);
    const filas = await rastro('ANULAR_PAGO_MODELO_111');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: '2026-1T' });
    expect(filas[0].meta).toEqual({ motivo: 'Fecha equivocada', revertido: r.body.data.asientoRevertido, contraasiento: null });
    expect(r.body.data.asientoRevertido).toBeTruthy();
  }, 60_000);

  // --- Importación ---

  const filaImportada = (mes: number) => ({ nif: nif(37_000_002), nombre: 'Otra', apellidos: 'Persona De Mentira', ejercicio: 2026, mes, tipo: 'ORDINARIA', ...IMPORTES });

  it('importar: si el rastro falla, no quedan ni las nóminas ni el trabajador nuevo', async () => {
    await conRastroCaido('IMPORTAR_NOMINAS', () => c.post(`${N}/importar`, { filas: [filaImportada(5)] }));
    expect(await prisma.nomina.count({ where: { companyId: E, mes: 5 } })).toBe(0);
    expect(await prisma.empleado.count({ where: { companyId: E } })).toBe(1);
  }, 60_000);

  it('importar: una fila con lo creado', async () => {
    const r = await c.post(`${N}/importar`, { filas: [filaImportada(5)] });
    expect(r.status).toBe(201);
    const filas = await rastro('IMPORTAR_NOMINAS');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'NOMINA', resourceId: r.body.data.loteImportacionId });
    expect(filas[0].meta).toEqual({ nominasCreadas: 1, nominasSustituidas: 0, empleadosCreados: 1, periodos: [{ ejercicio: 2026, mes: 5 }], contabilizadas: 0 });
  }, 60_000);

  // La importación y la contabilización de cada mes son transacciones distintas: cada una lleva
  // su rastro. Si falla el de contabilizar, los asientos no quedan, pero la importación sí (y consta).
  it('importar y contabilizar: si falla el rastro de contabilizar, la importación consta y no hay asientos', async () => {
    const antes = await asientos();
    await conRastroCaido('CONTABILIZAR_NOMINAS', () => c.post(`${N}/importar`, { filas: [filaImportada(6)], contabilizar: true }));
    expect(await asientos()).toBe(antes);
    expect((await prisma.nomina.findMany({ where: { companyId: E, mes: 6 } })).map((n) => n.estado)).toEqual(['BORRADOR']);
    expect(await rastro('IMPORTAR_NOMINAS')).toHaveLength(2);
  }, 60_000);

  it('importar y contabilizar: una fila de la importación y una por cada mes contabilizado', async () => {
    const contabilizadas = (await rastro('CONTABILIZAR_NOMINAS')).length;
    const r = await c.post(`${N}/importar`, { filas: [filaImportada(7)], contabilizar: true });
    expect(r.status).toBe(201);
    const importadas = await rastro('IMPORTAR_NOMINAS');
    expect(importadas).toHaveLength(3);
    expect(importadas[2].meta).toEqual({ nominasCreadas: 1, nominasSustituidas: 0, empleadosCreados: 0, periodos: [{ ejercicio: 2026, mes: 7 }], contabilizadas: 0, contabilizar: true });
    const filas = await rastro('CONTABILIZAR_NOMINAS');
    expect(filas).toHaveLength(contabilizadas + 1);
    const [mes] = r.body.data.contabilizacion;
    expect(filas[filas.length - 1]).toMatchObject({ userId: admin, resourceId: '2026-07' });
    expect(filas[filas.length - 1].meta).toEqual({ asientos: [mes.asientos[0].numero], subcuentasCreadas: mes.subcuentasCreadas });
  }, 60_000);

  // --- Dos ediciones a la vez (G6-R2) ---

  const borrador = async (mes: number) => (await c.post(N, { empleadoId, ejercicio: 2026, mes, ...IMPORTES })).body.data.id as string;
  const ediciones = async (id: string) => (await rastro('EDITAR_NOMINA')).filter((f) => f.resourceId === id);

  it('editar mientras otra edición está a medias: 409, sin pisarla y sin rastro', async () => {
    const id = await borrador(9);
    let bloqueada!: () => void;
    let confirmar!: () => void;
    const conBloqueo = new Promise<void>((r) => (bloqueada = r));
    const alConfirmar = new Promise<void>((r) => (confirmar = r));
    // La otra edición: tiene la fila bloqueada y aún no ha confirmado.
    const otra = otroServidor.$transaction(
      async (tx) => {
        await tx.nomina.update({ where: { id }, data: { irpf: 320, liquido: 1553 } });
        bloqueada();
        await alConfirmar;
      },
      { timeout: 20_000 },
    );
    await conBloqueo;
    // Esta lee la nómina de antes y se queda esperando el bloqueo.
    const [r] = await Promise.all([
      c.put(`${N}/${id}`, { anticipos: 100, liquido: 1473 }),
      new Promise((listo) => setTimeout(listo, 1500)).then(confirmar),
    ]);
    await otra;
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/ha cambiado mientras la editabas/);
    const n = await nomina(id);
    expect([Number(n?.irpf), Number(n?.anticipos), Number(n?.liquido)]).toEqual([320, 0, 1553]);
    expect(await ediciones(id)).toHaveLength(0);
  }, 60_000);

  it('dos ediciones a la vez: el rastro cuenta lo que queda en la nómina', async () => {
    const id = await borrador(10);
    for (let i = 0; i < 5; i++) {
      await prisma.nomina.update({ where: { id }, data: { irpf: 300, anticipos: 0, liquido: 1573 } });
      const previas = (await ediciones(id)).length;
      const rs = await Promise.all([c.put(`${N}/${id}`, { irpf: 320, liquido: 1553 }), c.put(`${N}/${id}`, { anticipos: 100, liquido: 1473 })]);
      const estados = rs.map((r) => r.status);
      // Según el orden, la segunda ve la primera ya guardada (y no cuadra: 400) o choca con ella (409).
      expect(estados).toContain(200);
      expect(estados.filter((s) => ![200, 400, 409].includes(s))).toEqual([]);
      const filas = (await ediciones(id)).slice(previas);
      expect(filas).toHaveLength(estados.filter((s) => s === 200).length);
      const guardada = (await nomina(id)) as unknown as Record<string, unknown>;
      const ultimo: Record<string, unknown> = {};
      for (const f of filas) {
        for (const [campo, v] of Object.entries((f.meta as { cambios: Record<string, { despues: unknown }> }).cambios)) ultimo[campo] = v.despues;
      }
      expect(Object.fromEntries(Object.keys(ultimo).map((k) => [k, Number(guardada[k])]))).toEqual(ultimo);
    }
  }, 60_000);

  // --- Contabilizar a la vez que se edita (C1-01) ---

  it('contabilizar mientras una edición está a medias: 409, y el asiento nunca lleva las cifras de antes', async () => {
    const id = await borrador(11);
    const irpfDelAsiento = async () => {
      const lineas = await prisma.journalEntryLine.findMany({ where: { companyId: E, accountCode: { startsWith: '4751' }, entry: { invoiceId: id } } });
      return lineas.length ? lineas.reduce((a, l) => a + Number(l.haber), 0) : null;
    };
    const situacion = async (status: number) => {
      const n = await nomina(id);
      return { status, estado: n?.estado, irpfGuardado: Number(n?.irpf), irpfDelAsiento: await irpfDelAsiento() };
    };
    let bloqueada!: () => void;
    let confirmar!: () => void;
    const conBloqueo = new Promise<void>((r) => (bloqueada = r));
    const alConfirmar = new Promise<void>((r) => (confirmar = r));
    const edicion = otroServidor.$transaction(
      async (tx) => {
        await tx.nomina.update({ where: { id }, data: { irpf: 320, liquido: 1553 } });
        bloqueada();
        await alConfirmar;
      },
      { timeout: 20_000 },
    );
    await conBloqueo;
    // Lee la nómina de antes (300) y se queda esperando el bloqueo.
    const [r] = await Promise.all([
      c.post(`${N}/periodos/2026/11/contabilizar`),
      new Promise((listo) => setTimeout(listo, 1500)).then(confirmar),
    ]);
    await edicion;
    expect(await situacion(r.status)).toEqual({ status: 409, estado: 'BORRADOR', irpfGuardado: 320, irpfDelAsiento: null });
    expect(r.body.message).toMatch(/ha cambiado mientras se contabilizaba/);

    // Al repetir, el asiento sale con lo guardado.
    const otraVez = await c.post(`${N}/periodos/2026/11/contabilizar`);
    expect(await situacion(otraVez.status)).toEqual({ status: 201, estado: 'CONTABILIZADA', irpfGuardado: 320, irpfDelAsiento: 320 });
  }, 60_000);
});
