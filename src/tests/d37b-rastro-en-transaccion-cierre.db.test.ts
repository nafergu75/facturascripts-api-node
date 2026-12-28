/**
 * D37 (pieza de cierre): el rastro de auditoría de las operaciones del cierre se graba DENTRO
 * de la transacción de la operación. Si el rastro no se puede grabar, la operación no queda
 * hecha; si se hace, deja exactamente una fila con la acción y el detalle de siempre.
 *
 * Antes el rastro lo escribía el controlador después de que el servicio ya había confirmado
 * el cambio, y un fallo al escribirlo se callaba: la operación quedaba hecha sin rastro.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize) y una empresa propia que se
 * borra al acabar. Necesita MySQL. Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import * as auditoria from '../services/auditoria.service';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';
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

let E = '';
let R = '';
let admin = '';
let c: Cliente;

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = (accion: string) => prisma.auditLog.findMany({ where: { companyId: E, action: accion }, orderBy: { timestamp: 'asc' } });

describeBd('D37: el rastro del cierre va dentro de la transacción de la operación', () => {
  beforeAll(async () => {
    const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
    E = (await prisma.company.create({ data: { name: `D37b ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    R = `/companies/${E}`;
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `D37b ${SUFIJO} SL`, nif: `B${siete}${controlCif(siete).cifra}` } });
    const email = `d37b-${SUFIJO}@test.local`;
    admin = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } }, select: { id: true } })).id;
    c = como((await authService.login({ email, password: CONTRASENA })).token);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (!E) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: admin }, { companyId: E }] } });
    await borrarEmpresas([E]);
    await prisma.user.deleteMany({ where: { id: admin } });
  }, 120_000);

  describe('ajustes del cuadre de bancos', () => {
    const config = () => prisma.companyCierreConfig.findUniqueOrThrow({ where: { companyId: E }, select: { exigirCuadreBancos: true, toleranciaCuadre: true } });

    it('si el rastro no se puede grabar, el ajuste no cambia', async () => {
      rastroCaido();
      const r = await c.put(`${R}/cuadre-bancos/config`, { exigirCuadreBancos: true, toleranciaCuadre: 2 });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await config()).toEqual({ exigirCuadreBancos: false, toleranciaCuadre: 0.01 });
      expect(await rastro('UPDATE_CIERRE_CONFIG')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie cambia y deja una sola fila, con el antes y el después', async () => {
      const r = await c.put(`${R}/cuadre-bancos/config`, { toleranciaCuadre: 2 });
      expect(r.status).toBe(200);
      expect(await config()).toEqual({ exigirCuadreBancos: false, toleranciaCuadre: 2 });
      const filas = await rastro('UPDATE_CIERRE_CONFIG');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'CIERRE_CONFIG', resourceId: E });
      expect(filas[0].meta).toEqual({
        antes: { exigirCuadreBancos: false, toleranciaCuadre: 0.01 },
        despues: { exigirCuadreBancos: false, toleranciaCuadre: 2 },
      });
      // Se deja como estaba para los casos del cierre.
      await prisma.companyCierreConfig.update({ where: { companyId: E }, data: { toleranciaCuadre: 0.01 } });
    }, 60_000);
  });

  describe('bloquear y desbloquear un mes', () => {
    const mes3 = async () => (await prisma.periodo.findUnique({ where: { companyId_ejercicio_mes: { companyId: E, ejercicio: 2025, mes: 3 } } }))?.estado;
    const cambiar = (estado: string) => c.put(`${R}/periodos/3/estado?ejercicio=2025`, { estado });

    it('si el rastro no se puede grabar, el mes no se bloquea', async () => {
      // Leer los meses los crea: el mes 3 de 2025 parte abierto.
      expect((await c.get(`${R}/periodos?ejercicio=2025`)).status).toBe(200);
      rastroCaido();
      const r = await cambiar('bloqueado');
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await mes3()).toBe('abierto');
      expect(await rastro('BLOQUEAR_MES')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se bloquea y deja una sola fila', async () => {
      const r = await cambiar('bloqueado');
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ mes: 3, estado: 'bloqueado' });
      expect(await mes3()).toBe('bloqueado');
      const filas = await rastro('BLOQUEAR_MES');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'PERIODO', resourceId: '2025-03', meta: null });
    }, 60_000);

    it('si el rastro no se puede grabar, el mes no se desbloquea', async () => {
      rastroCaido();
      const r = await cambiar('abierto');
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await mes3()).toBe('bloqueado');
      expect(await rastro('DESBLOQUEAR_MES')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se desbloquea y deja una sola fila', async () => {
      const r = await cambiar('abierto');
      expect(r.status).toBe(200);
      expect(await mes3()).toBe('abierto');
      const filas = await rastro('DESBLOQUEAR_MES');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'PERIODO', resourceId: '2025-03' });
      expect(await rastro('BLOQUEAR_MES')).toHaveLength(1);
    }, 60_000);

    it('desbloquear con un modelo presentado y confirmación: el rastro lleva los modelos', async () => {
      await prisma.modeloImpuesto.create({ data: { companyId: E, codigo: '303', ejercicio: 2025, periodo: '2T', estado: 'presentado' } });
      expect((await c.put(`${R}/periodos/5/estado?ejercicio=2025`, { estado: 'bloqueado' })).status).toBe(200);
      const r = await c.put(`${R}/periodos/5/estado?ejercicio=2025`, { estado: 'abierto', confirmar: true });
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ estado: 'abierto', aviso: 'modelo_presentado', modelosPresentados: ['303 2T'] });
      const filas = (await rastro('DESBLOQUEAR_MES')).filter((f) => f.resourceId === '2025-05');
      expect(filas).toHaveLength(1);
      expect(filas[0].meta).toEqual({ modelosPresentados: ['303 2T'] });
    }, 60_000);
  });

  describe('cerrar el ejercicio y deshacer el cierre', () => {
    const delCierre = (estado: string) => prisma.journalEntry.count({ where: { companyId: E, estado, origen: { in: ['REGULARIZACION', 'CIERRE', 'APERTURA'] } } });
    const ejercicio = (label: string) => prisma.fiscalYear.findFirst({ where: { companyId: E, label } });
    // D10: este ejercicio lleva avisos que confirmar (IVA en la 472/477 e Impuesto sobre Sociedades sin apuntar, sea cual sea la fecha).
    const aConfirmar = async (): Promise<string[]> => (await c.get(`${R}/periodos/cierre?ejercicio=2026`)).body.data.avisosAConfirmar;
    const cerrar = async (cuerpo?: object) => c.post(`${R}/periodos/cierre?ejercicio=2026`, cuerpo ?? { confirmoAvisos: true, avisosConfirmados: await aConfirmar() });
    const mesesBloqueados = () => prisma.periodo.count({ where: { companyId: E, ejercicio: 2026, estado: { not: 'abierto' } } });
    const deshacer = () => c.delete(`${R}/periodos/cierre?ejercicio=2026`);

    beforeAll(async () => {
      await prisma.fiscalYear.create({ data: { companyId: E, label: '2026', fechaInicio: '2026-01-01', fechaFin: '2026-12-31', estado: 'OPEN' } });
      type L = [cuenta: string, debe: number, haber: number];
      const asientos: Array<[string, string, L[]]> = [
        ['2026-01-02', 'AJUSTE_MANUAL', [['572', 10000, 0], ['100', 0, 10000]]],
        ['2026-03-10', 'FACTURA_INGRESO', [['430', 1210, 0], ['700', 0, 1000], ['477', 0, 210]]],
        ['2026-04-15', 'FACTURA_GASTO', [['600', 400, 0], ['472', 84, 0], ['400', 0, 484]]],
      ];
      for (const [i, [fecha, origen, lineas]] of asientos.entries()) {
        await prisma.journalEntry.create({
          data: {
            companyId: E,
            fecha: new Date(`${fecha}T00:00:00Z`),
            numeroAsiento: `D37-${SUFIJO}-${i + 1}`,
            descripcion: `${origen} ${fecha}`,
            origen,
            estado: 'POSTED',
            lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
          },
        });
      }
    }, 120_000);

    it.each([[{}], [{ confirmoAvisos: false }], [{ confirmoAvisos: 'true' }], [{ confirmoAvisos: 1 }]])(
      'D10: con avisos y sin confirmarlos (%j) no se cierra: 400 con la lista, nada tocado y el intento anotado',
      async (cuerpo) => {
        const avisos = await aConfirmar();
        expect(avisos.some((a) => /^La 472 o la 477 tienen saldo/.test(a))).toBe(true);
        expect(avisos.some((a) => /^No está apuntado el Impuesto sobre Sociedades de 2026/.test(a))).toBe(true);
        const antes = (await rastro('CIERRE_EJERCICIO_BLOQUEADO')).length;

        const r = await cerrar(cuerpo);
        expect(r.status).toBe(400);
        expect(r.body.details).toEqual({ codigo: 'CIERRE_AVISOS_SIN_CONFIRMAR', campo: 'confirmoAvisos', avisos });
        expect(await delCierre('POSTED')).toBe(0);
        expect(await ejercicio('2026')).toMatchObject({ estado: 'OPEN', asientosBloqueados: false, closingDate: null });
        expect(await ejercicio('2027')).toBeNull();
        // Se rechaza antes de bloquear los meses.
        expect(await mesesBloqueados()).toBe(0);
        expect(await rastro('CIERRE_EJERCICIO')).toHaveLength(0);
        const intentos = await rastro('CIERRE_EJERCICIO_BLOQUEADO');
        expect(intentos).toHaveLength(antes + 1);
        expect((intentos[antes].meta as { motivo: string }).motivo).toMatch(/^Antes de cerrar, confirma que has visto estos avisos y que cierras igualmente: /);
        await prisma.auditLog.deleteMany({ where: { companyId: E, action: 'CIERRE_EJERCICIO_BLOQUEADO' } });
      },
      120_000,
    );

    it('si el rastro no se puede grabar, el ejercicio no se cierra', async () => {
      rastroCaido();
      const r = await cerrar();
      // Es un fallo del servidor, no un «ya está cerrado» (409).
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await delCierre('POSTED')).toBe(0);
      expect(await ejercicio('2026')).toMatchObject({ estado: 'OPEN', asientosBloqueados: false, closingDate: null });
      expect(await ejercicio('2027')).toBeNull();
      expect(await rastro('CIERRE_EJERCICIO')).toHaveLength(0);
      // El intento que no se hizo sigue quedando anotado, fuera de la transacción, como siempre.
      const intentos = await rastro('CIERRE_EJERCICIO_BLOQUEADO');
      expect(intentos).toHaveLength(1);
      expect(intentos[0]).toMatchObject({ userId: admin, resourceId: '2026', meta: { motivo: 'Fallo técnico al cerrar: no es un bloqueo del cierre.' } });
    }, 120_000);

    it('con el rastro en pie cierra y deja una sola fila, con el resultado, los asientos y los avisos confirmados (D10)', async () => {
      const avisos = await aConfirmar();
      expect(avisos.length).toBeGreaterThanOrEqual(2);
      const r = await cerrar();
      expect(r.status).toBe(200);
      expect(await delCierre('POSTED')).toBe(3);
      expect((await ejercicio('2026'))?.estado).toBe('CLOSED');
      const filas = await rastro('CIERRE_EJERCICIO');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'EJERCICIO', resourceId: '2026' });
      expect(filas[0].meta).toEqual({ resultadoEjercicio: 600, asientos: r.body.data.numeros, confirmoAvisos: true, avisosConfirmados: avisos });
      expect(Object.keys(r.body.data.numeros).sort()).toEqual(['APERTURA', 'CIERRE', 'REGULARIZACION']);
      expect(await rastro('CIERRE_EJERCICIO_BLOQUEADO')).toHaveLength(1);
    }, 120_000);

    it('si el rastro no se puede grabar, el cierre no se deshace', async () => {
      rastroCaido();
      const r = await deshacer();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await delCierre('POSTED')).toBe(3);
      expect(await delCierre('REVERSED')).toBe(0);
      expect(await ejercicio('2026')).toMatchObject({ estado: 'CLOSED', asientosBloqueados: true });
      expect(await rastro('DESHACER_CIERRE_EJERCICIO')).toHaveLength(0);
    }, 120_000);

    it('con el rastro en pie se deshace y deja una sola fila, con lo anulado', async () => {
      const r = await deshacer();
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ anulados: 3, cuentasAnualesRetiradas: [] });
      expect(await delCierre('POSTED')).toBe(0);
      expect((await ejercicio('2026'))?.estado).toBe('OPEN');
      const filas = await rastro('DESHACER_CIERRE_EJERCICIO');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'EJERCICIO', resourceId: '2026' });
      expect(filas[0].meta).toEqual(r.body.data);
    }, 120_000);
  });

  describe('cuentas anuales: lista, presentada y resolución del Registro', () => {
    const MEMORIA = 'La memoria tiene 1 dato(s) pendiente(s): número y valor nominal de las participaciones.';
    // D36: con la memoria incompleta hay que decir por qué; sin motivo sería un 400 y no llegaría al rastro.
    const MOTIVO_FORZAR = 'Sociedad sin participaciones propias: ese dato no aplica.';
    let id = '';
    const cuentas = () => prisma.annualAccounts.findUniqueOrThrow({ where: { id } });

    beforeAll(async () => {
      // Un ejercicio ya cerrado y una versión en borrador solo por la memoria (sin PDF que rehacer).
      const fy = await prisma.fiscalYear.create({ data: { companyId: E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'CLOSED' } });
      id = (
        await prisma.annualAccounts.create({
          data: { companyId: E, fiscalYearId: fy.id, filePath: 'x.pdf', hash: 'h', status: 'DRAFT', version: 1, isLatestVersion: true, dataJson: { bloqueos: [MEMORIA], bloqueosNoForzables: [] } },
        })
      ).id;
    }, 120_000);

    it('si el rastro no se puede grabar, no quedan marcadas como listas', async () => {
      rastroCaido();
      const r = await c.post(`/annual-accounts/${id}/forzar-lista`, { confirmo: true, motivo: MOTIVO_FORZAR });
      expect(r.status).toBeGreaterThanOrEqual(500);
      const fila = await cuentas();
      expect(fila.status).toBe('DRAFT');
      expect((fila.dataJson as { forzadaLista?: unknown }).forzadaLista).toBeUndefined();
      expect(await rastro('FORCE_READY_ANNUAL_ACCOUNTS')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie quedan listas y hay una sola fila, con los bloqueos asumidos y el motivo (D36)', async () => {
      const r = await c.post(`/annual-accounts/${id}/forzar-lista`, { confirmo: true, motivo: MOTIVO_FORZAR });
      expect(r.status).toBe(200);
      expect(r.body.data.status).toBe('READY');
      expect((await cuentas()).status).toBe('READY');
      const filas = await rastro('FORCE_READY_ANNUAL_ACCOUNTS');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'ANNUAL_ACCOUNTS', resourceId: id });
      expect(filas[0].meta).toEqual({ version: 1, bloqueosAsumidos: [MEMORIA], motivo: MOTIVO_FORZAR });
      expect(((await cuentas()).dataJson as { forzadaLista?: { motivo?: string } }).forzadaLista?.motivo).toBe(MOTIVO_FORZAR);
    }, 60_000);

    it('si el rastro no se puede grabar, no quedan como presentadas', async () => {
      rastroCaido();
      const r = await c.post(`/annual-accounts/${id}/filing`, { filedAt: '2025-05-10', registryEntryNumber: '77' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await cuentas()).toMatchObject({ status: 'READY', filedAt: null, registryEntryNumber: null });
      expect(await rastro('FILE_ANNUAL_ACCOUNTS')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie quedan presentadas y hay una sola fila', async () => {
      const r = await c.post(`/annual-accounts/${id}/filing`, { filedAt: '2025-05-10', registryEntryNumber: '77' });
      expect(r.status).toBe(200);
      expect(await cuentas()).toMatchObject({ status: 'FILED', filedAt: '2025-05-10', registryEntryNumber: '77' });
      const filas = await rastro('FILE_ANNUAL_ACCOUNTS');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'ANNUAL_ACCOUNTS', resourceId: id, meta: null });
    }, 60_000);

    it('si el rastro no se puede grabar, la resolución del Registro no se anota', async () => {
      rastroCaido();
      const r = await c.post(`/annual-accounts/${id}/resolution`, { status: 'APROBADO' });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect((await cuentas()).status).toBe('FILED');
      expect(await rastro('RESOLVE_ANNUAL_ACCOUNTS')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie la resolución queda anotada y hay una sola fila', async () => {
      const r = await c.post(`/annual-accounts/${id}/resolution`, { status: 'APROBADO' });
      expect(r.status).toBe(200);
      expect((await cuentas()).status).toBe('APROBADO');
      const filas = await rastro('RESOLVE_ANNUAL_ACCOUNTS');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'ANNUAL_ACCOUNTS', resourceId: id });
      expect(filas[0].meta).toEqual({ status: 'APROBADO' });
    }, 60_000);
  });

  describe('reabrir un ejercicio cerrado sin asientos de cierre', () => {
    let fyId = '';
    const ejercicio = () => prisma.fiscalYear.findUniqueOrThrow({ where: { id: fyId } });
    const reabrir = () => c.post(`${R}/fiscal-years/${fyId}/reabrir`);

    beforeAll(async () => {
      // 2026 quedó abierto al deshacer el cierre: se marca cerrado a mano, como hacía el botón antiguo.
      fyId = (await prisma.fiscalYear.findFirstOrThrow({ where: { companyId: E, label: '2026' } })).id;
      await prisma.fiscalYear.update({ where: { id: fyId }, data: { estado: 'CLOSED', closingDate: '2026-12-31', asientosBloqueados: true } });
    }, 120_000);

    it('si el rastro no se puede grabar, el ejercicio sigue cerrado', async () => {
      rastroCaido();
      const r = await reabrir();
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await ejercicio()).toMatchObject({ estado: 'CLOSED', closingDate: '2026-12-31', asientosBloqueados: true });
      expect(await rastro('REOPEN_FISCAL_YEAR_SIN_ASIENTOS')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie se reabre y deja una sola fila', async () => {
      const r = await reabrir();
      expect(r.status).toBe(200);
      expect(await ejercicio()).toMatchObject({ estado: 'OPEN', closingDate: null, asientosBloqueados: false });
      const filas = await rastro('REOPEN_FISCAL_YEAR_SIN_ASIENTOS');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'FISCAL_YEAR', resourceId: fyId });
      expect(filas[0].meta).toEqual({ ejercicio: '2026', librosPendientesBorrados: r.body.data.librosPendientesBorrados });
    }, 60_000);
  });
});
