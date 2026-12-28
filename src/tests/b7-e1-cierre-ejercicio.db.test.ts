/**
 * Bloque 7, tanda E (E1): cierre del ejercicio con la app REAL (token, sesion, empresa
 * de la ruta y authorize) y una empresa propia que se borra al acabar. Necesita MySQL.
 *
 * Recorre el ciclo entero en orden: quien puede cerrar, cierre con borradores, cierre,
 * que no se pueda apuntar despues, inventario y balance, deshacer, dos cierres a la vez
 * y volver a cerrar con la apertura del año siguiente.
 *
 * Los dos fallos reales de la tanda E (B7-E1-01 y B7-E1-02) estan arreglados: sus tests
 * eran `it.failing` y ahora son tests normales.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { rm } from 'fs/promises';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { generarLibroInventarios } from '../services/cuentasAnuales.service';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';
import { como, saldosPorCuenta, type Cliente } from './b7-e1-ayuda';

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
type Perfil = 'admin' | 'contable' | 'ventas' | 'solo_lectura';
const PERFILES: Perfil[] = ['admin', 'contable', 'ventas', 'solo_lectura'];

let E = '';
let R = '';
let fyId = '';
const c = {} as Record<Perfil, Cliente>;
const usuarios: string[] = [];

type L = [cuenta: string, debe: number, haber: number];
let n = 0;
/** Asiento puesto a mano en la base (los datos de partida y los borradores). */
async function asiento(fecha: string, estado: string, origen: string, lineas: L[]) {
  n += 1;
  return prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `E1-${SUFIJO}-${n}`,
      descripcion: `${origen} ${fecha}`,
      origen,
      estado,
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, accountName: accountCode, debe, haber, companyId: E })) },
    },
  });
}
const en2026 = { fecha: { gte: new Date('2026-01-01T00:00:00Z'), lt: new Date('2027-01-01T00:00:00Z') } };
const desde2027 = { fecha: { gte: new Date('2027-01-01T00:00:00Z') } };
const euros = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v !== 0).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v / 100]));
const delCierre = (estado: string) => prisma.journalEntry.findMany({ where: { companyId: E, estado, origen: { in: ['REGULARIZACION', 'CIERRE', 'APERTURA'] } }, include: { lineas: true }, orderBy: { numeroAsiento: 'asc' } });
const meses = async (ejercicio: number) => (await prisma.periodo.findMany({ where: { companyId: E, ejercicio } })).map((p) => p.estado);
const auditoria = async (accion: string) => prisma.auditLog.findMany({ where: { companyId: E, action: accion }, orderBy: { timestamp: 'asc' } });
const ejercicio = async (label: string) => prisma.fiscalYear.findFirst({ where: { companyId: E, label } });
/** D36: marcar como lista con la memoria incompleta pide el motivo. */
const MOTIVO_FORZAR = 'Sociedad sin participaciones propias: ese dato no aplica.';
// D10: con la confirmación de los avisos (año sin terminar, IVA, Impuesto sobre Sociedades); sin ella el cierre da 400.
const avisosVistos = async (): Promise<string[]> => (await vista()).avisosAConfirmar;
const cerrar = async (perfil: Perfil = 'admin', avisos?: string[]) =>
  c[perfil].post(`${R}/periodos/cierre?ejercicio=2026`, { confirmoAvisos: true, avisosConfirmados: avisos ?? (await avisosVistos()) });
const deshacer = (perfil: Perfil = 'admin') => c[perfil].delete(`${R}/periodos/cierre?ejercicio=2026`);
const vista = async (perfil: Perfil = 'admin') => (await c[perfil].get(`${R}/periodos/cierre?ejercicio=2026`)).body.data;

// Saldos de partida (debe - haber). Resultado de 2026: 1.000 de ventas - 400 de compras = 600.
const PARTIDA = { '100': -10000, '400': -484, '430': 1210, '472': 84, '477': -210, '572': 10000, '600': 400, '700': -1000 };
const BALANCE_CIERRE = { '100': -10000, '129': -600, '400': -484, '430': 1210, '472': 84, '477': -210, '572': 10000 };

describeBd('cierre del ejercicio con la app real (bloque 7, tanda E, E1)', () => {
  beforeAll(async () => {
    const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
    E = (await prisma.company.create({ data: { name: `B7E1 Cierre ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    R = `/companies/${E}`;
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `B7E1 Cierre ${SUFIJO} SL`, nif: `B${siete}${controlCif(siete).cifra}` } });
    fyId = (await prisma.fiscalYear.create({ data: { companyId: E, label: '2026', fechaInicio: '2026-01-01', fechaFin: '2026-12-31', estado: 'OPEN' } })).id;
    await asiento('2026-01-02', 'POSTED', 'AJUSTE_MANUAL', [['572', 10000, 0], ['100', 0, 10000]]);
    await asiento('2026-03-10', 'POSTED', 'FACTURA_INGRESO', [['430', 1210, 0], ['700', 0, 1000], ['477', 0, 210]]);
    await asiento('2026-04-15', 'POSTED', 'FACTURA_GASTO', [['600', 400, 0], ['472', 84, 0], ['400', 0, 484]]);
    const hash = await hashPassword(CONTRASENA);
    for (const perfil of PERFILES) {
      const email = `b7e1-${perfil}-${SUFIJO}@test.local`;
      const u = await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } }, select: { id: true } });
      usuarios.push(u.id);
      c[perfil] = como((await authService.login({ email, password: CONTRASENA })).token);
    }
  });

  afterAll(async () => {
    if (!E) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: E }] } });
    await borrarEmpresas([E]);
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
    // Los PDF de las cuentas anuales que genera el ultimo caso (almacenamiento en disco de las pruebas).
    await rm(`storage/registro-mercantil/${E}`, { recursive: true, force: true });
  });

  it('la vista previa la ve quien lee Contabilidad; cerrar y deshacer, solo el administrador de la empresa', async () => {
    const estados: Record<string, number[]> = {};
    for (const perfil of PERFILES) {
      estados[perfil] = [(await c[perfil].get(`${R}/periodos/cierre?ejercicio=2026`)).status, perfil === 'admin' ? 0 : (await cerrar(perfil)).status, perfil === 'admin' ? 0 : (await deshacer(perfil)).status];
    }
    //                         vista  cerrar deshacer (0 = no se prueba aqui: el administrador lo hace mas abajo)
    expect(estados).toEqual({ admin: [200, 0, 0], contable: [200, 403, 403], ventas: [403, 403, 403], solo_lectura: [200, 403, 403] });
    expect(await delCierre('POSTED')).toHaveLength(0);
    expect((await ejercicio('2026'))?.estado).toBe('OPEN');
  });

  it('con asientos en borrador no cierra: 400 con sus numeros y el efecto en el resultado, y no toca nada', async () => {
    const b1 = await asiento('2026-12-15', 'DRAFT', 'AJUSTE_MANUAL', [['628', 300, 0], ['410', 0, 300]]);
    const b2 = await asiento('2026-12-28', 'PENDING_REVIEW', 'AJUSTE_MANUAL', [['572', 100, 0], ['430', 0, 100]]);
    const v = await vista('contable');
    expect(v.puedeCerrar).toBe(false);
    expect(v.resultado).toBe(600);
    expect(v.borradores).toMatchObject({ total: 2, efectoResultado: -300 });
    const r = await cerrar();
    expect(r.status).toBe(400);
    expect(r.body.message).toBe(v.motivosBloqueo.join(' '));
    expect(r.body.message).toContain(`Hay 2 asiento(s) en borrador con fecha de 2026 (${b1.numeroAsiento}, ${b2.numeroAsiento})`);
    expect(r.body.message).toContain('Con ellos el resultado sería 300.00 € en lugar de 600.00 €.');
    // Nada cambia: ni asientos, ni ejercicio, ni meses; y el intento queda en la auditoria.
    expect(await delCierre('POSTED')).toHaveLength(0);
    expect((await ejercicio('2026'))?.estado).toBe('OPEN');
    expect((await meses(2026)).every((m) => m === 'abierto')).toBe(true);
    const intentos = await auditoria('CIERRE_EJERCICIO_BLOQUEADO');
    expect(intentos.at(-1)).toMatchObject({ userId: usuarios[0], resourceId: '2026', meta: { motivo: r.body.message } });
    await prisma.journalEntry.updateMany({ where: { id: { in: [b1.id, b2.id] } }, data: { estado: 'REVERSED' } });
  });

  it('cierra: regularizacion, cierre y apertura cuadran; el resultado es el de Perdidas y Ganancias', async () => {
    const antes = await vista();
    expect(antes.puedeCerrar).toBe(true);
    // El cierre no liquida el IVA: solo avisa de que la 472 y la 477 tienen saldo.
    expect(antes.avisos.join(' ')).toMatch(/472 o la 477 tienen saldo/);
    const pyg = (await c.contable.get(`${R}/informes-contables/perdidas-ganancias?ejercicio=2026`)).body.data;
    const resultadoPyg = pyg.tabla.filas.find((f: { celdas: unknown[] }) => String(f.celdas[0]).startsWith('D) RESULTADO DEL EJERCICIO')).celdas[1];
    expect(resultadoPyg).toBe(600);

    const r = await cerrar();
    expect(r.status).toBe(200);
    expect(r.body.data.resultadoEjercicio).toBe(resultadoPyg);

    const asientos = await delCierre('POSTED');
    expect(asientos.map((a) => [a.origen, a.fecha.toISOString().slice(0, 10)])).toEqual([['APERTURA', '2027-01-01'], ['CIERRE', '2026-12-31'], ['REGULARIZACION', '2026-12-31']]);
    for (const a of asientos) {
      const debe = a.lineas.reduce((s, l) => s + Math.round(Number(l.debe) * 100), 0);
      const haber = a.lineas.reduce((s, l) => s + Math.round(Number(l.haber) * 100), 0);
      expect([a.origen, debe]).toEqual([a.origen, haber]);
    }
    const de = (origen: string) => euros(new Map(asientos.find((a) => a.origen === origen)!.lineas.map((l) => [l.accountCode, Math.round(Number(l.debe) * 100) - Math.round(Number(l.haber) * 100)])));
    // Regularizacion: grupos 6 y 7 a cero contra la 129 (beneficio: 129 al haber).
    expect(de('REGULARIZACION')).toEqual({ '129': -600, '600': -400, '700': 1000 });
    // El cierre salda el balance y la apertura lo reproduce cuenta a cuenta (con el IVA sin liquidar tal cual).
    expect(de('APERTURA')).toEqual(BALANCE_CIERRE);
    expect(de('CIERRE')).toEqual(Object.fromEntries(Object.entries(BALANCE_CIERRE).map(([k, v]) => [k, -v])));
    // Con los tres asientos, 2026 queda a cero en todas las cuentas y 2027 abre con el balance.
    expect(euros(await saldosPorCuenta(E, en2026))).toEqual({});
    expect(euros(await saldosPorCuenta(E, desde2027))).toEqual(BALANCE_CIERRE);

    expect(await ejercicio('2026')).toMatchObject({ estado: 'CLOSED', asientosBloqueados: true, closingDate: '2026-12-31' });
    expect((await ejercicio('2027'))?.estado).toBe('OPEN');
    expect((await meses(2026)).every((m) => m === 'bloqueado')).toBe(true);
    expect((await auditoria('CIERRE_EJERCICIO')).at(-1)).toMatchObject({ userId: usuarios[0], resourceId: '2026', meta: { resultadoEjercicio: 600 } });
  });

  it('pedir el cierre otra vez da 409 y no hay una segunda apertura', async () => {
    const r = await cerrar();
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/^El ejercicio 2026 ya está cerrado \(CIERRE-\d+, REGUL-\d+\)\. Si tienes que rehacerlo, usa "Deshacer cierre"\.$/);
    expect((await delCierre('POSTED')).map((a) => a.origen)).toEqual(['APERTURA', 'CIERRE', 'REGULARIZACION']);
  });

  it('con 2026 cerrado no se apunta en 2026 ni se desbloquean sus meses; en 2027, si', async () => {
    const cuerpo = (fecha: string) => ({ fecha, descripcion: 'Apunte tras el cierre', lineas: [{ cuenta: '600', debe: 50, haber: 0 }, { cuenta: '572', debe: 0, haber: 50 }] });
    const en26 = await c.contable.post(`${R}/accounting/journal-entries`, cuerpo('2026-12-30'));
    expect(en26.status).toBe(400);
    // B7-E1-O1: el mensaje no manda a «desbloquea ese mes» (con el ejercicio cerrado eso da 409, abajo):
    // dice que el ejercicio esta cerrado y que hay que deshacer el cierre.
    const texto = JSON.stringify(en26.body);
    expect(texto).toContain('con fecha 30/12/2026: el ejercicio 2026 está cerrado.');
    expect(texto).toContain('deshaz antes el cierre en Contabilidad > Cierre y traspaso de saldos.');
    expect(texto).not.toMatch(/desbloquea ese mes/);
    expect(texto).toContain('"motivo":"ejercicio_cerrado"');
    const desbloqueo = await c.contable.put(`${R}/periodos/12/estado?ejercicio=2026`, { estado: 'abierto', confirmar: true });
    expect(desbloqueo.status).toBe(409);
    expect(desbloqueo.body.details).toMatchObject({ motivo: 'ejercicio_cerrado' });
    expect((await c.contable.post(`${R}/accounting/journal-entries`, cuerpo('2026-12-30'))).status).toBe(400);
    expect(await prisma.journalEntry.count({ where: { companyId: E, descripcion: 'Apunte tras el cierre' } })).toBe(0);
    const en27 = await c.contable.post(`${R}/accounting/journal-entries`, cuerpo('2027-01-02'));
    expect(en27.status).toBe(201);
    await prisma.journalEntry.delete({ where: { id: en27.body.journalEntryId } });
  });

  it('tras el cierre, el balance y el libro de inventarios siguen saliendo y cuadran entre si', async () => {
    const balance = (await c.solo_lectura.get(`${R}/informes-contables/balance?ejercicio=2026`)).body.data;
    expect(balance.cuadra).toBe(true);
    const total = (titulo: string) => balance.tabla.filas.find((f: { celdas: unknown[] }) => String(f.celdas[0]).startsWith(titulo)).celdas[1];
    expect(total('TOTAL ACTIVO')).toBe(11294);
    expect(total('TOTAL PATRIMONIO NETO Y PASIVO')).toBe(11294);
    expect(total('A) PATRIMONIO NETO') + total('B) PASIVO NO CORRIENTE') + total('C) PASIVO CORRIENTE')).toBe(11294);
    // Inventario de cierre: el balance antes del asiento de cierre, por subcuenta. Suma cero.
    const inv = await generarLibroInventarios(E, 2026);
    expect(Object.fromEntries(inv.balanceCierre.map((p) => [p.codigo, p.importe]))).toEqual(BALANCE_CIERRE);
    expect(inv.balanceCierre.reduce((s, p) => s + Math.round(p.importe * 100), 0)).toBe(0);
    expect(inv.balanceCierre.filter((p) => p.importe > 0).reduce((s, p) => s + p.importe, 0)).toBe(total('TOTAL ACTIVO'));
    // Y el inicial de 2027 es ese mismo inventario, leido del asiento de apertura.
    const inv27 = await generarLibroInventarios(E, 2027);
    expect(inv27.origenApertura).toBe('ASIENTO_APERTURA');
    expect(Object.fromEntries(inv27.balanceApertura.map((p) => [p.codigo, p.importe]))).toEqual(BALANCE_CIERRE);
  });

  it('deshacer el cierre anula los tres asientos, reabre el ejercicio, deja obsoletos los libros generados y queda en la auditoria', async () => {
    await prisma.legalBook.updateMany({ where: { companyId: E, fiscalYearId: fyId, type: 'DIARIO' }, data: { status: 'GENERATED', filePath: 'storage/x/libro-DIARIO.pdf', hash: 'h' } });
    const r = await deshacer();
    expect(r.status).toBe(200);
    // B8-CIE-05-R1: los meses los bloqueó este cierre y deshacerlo no los desbloquea.
    expect(r.body.data).toEqual({ anulados: 3, mesesBloqueados: 12, cuentasAnualesRetiradas: [] });
    expect(await delCierre('POSTED')).toHaveLength(0);
    expect((await delCierre('REVERSED')).map((a) => a.origen)).toEqual(['APERTURA', 'CIERRE', 'REGULARIZACION']);
    expect(euros(await saldosPorCuenta(E, en2026))).toEqual(PARTIDA);
    expect(euros(await saldosPorCuenta(E, desde2027))).toEqual({});
    expect(await ejercicio('2026')).toMatchObject({ estado: 'OPEN', asientosBloqueados: false, closingDate: null, legalizationDeadline: null });
    // Los libros pendientes (sin PDF) desaparecen; el generado queda OBSOLETO.
    expect((await prisma.legalBook.findMany({ where: { companyId: E } })).map((l) => [l.type, l.status])).toEqual([['DIARIO', 'OBSOLETO']]);
    expect((await auditoria('DESHACER_CIERRE_EJERCICIO')).at(-1)).toMatchObject({ userId: usuarios[0], resourceId: '2026', meta: { anulados: 3 } });
    // La auditoria se consulta por la API, y solo el administrador.
    const api = await c.admin.get(`${R}/auditoria?take=1`);
    expect(api.body.data.filas[0]).toMatchObject({ action: 'DESHACER_CIERRE_EJERCICIO', resourceType: 'EJERCICIO', resourceId: '2026' });
    expect((await c.contable.get(`${R}/auditoria?take=1`)).status).toBe(403);
    // Deshacer dos veces no hace nada mas.
    const otra = await deshacer();
    expect([otra.status, otra.body.message]).toEqual([400, 'El ejercicio no está cerrado.']);
  });

  it('dos cierres a la vez: se hace uno solo (un juego de asientos, una apertura)', async () => {
    const avisos = await avisosVistos();
    const respuestas = await Promise.all([cerrar('admin', avisos), cerrar('admin', avisos)]);
    expect(respuestas.filter((r) => r.status === 200)).toHaveLength(1);
    const asientos = await delCierre('POSTED');
    expect(asientos.map((a) => a.origen)).toEqual(['APERTURA', 'CIERRE', 'REGULARIZACION']);
    expect(euros(await saldosPorCuenta(E, en2026))).toEqual({});
    expect(euros(await saldosPorCuenta(E, desde2027))).toEqual(BALANCE_CIERRE);
    expect((await ejercicio('2026'))?.estado).toBe('CLOSED');
    expect(await auditoria('CIERRE_EJERCICIO')).toHaveLength(2); // el primer cierre y este
  });

  // B7-E1-01: de dos cierres a la vez, el que pierde recibia un 500 (las dos pasaban la comprobacion
  // de dentro de la transaccion y la segunda chocaba con el indice unico del numero de asiento:
  // Prisma P2002 sin tratar). Ahora el cierre bloquea la fila del ejercicio y el que espera ve el
  // cierre del otro: 409 con el mensaje del cierre ya hecho, que es lo que queda en la auditoria.
  it('de dos cierres a la vez, el que pierde recibe un 409 «ya está cerrado», no un 500', async () => {
    const estados: number[] = [];
    const mensajes: string[] = [];
    for (let vuelta = 0; vuelta < 3; vuelta += 1) {
      expect((await deshacer()).status).toBe(200);
      const avisos = await avisosVistos();
      const respuestas = await Promise.all([cerrar('admin', avisos), cerrar('admin', avisos)]);
      estados.push(...respuestas.map((r) => r.status).sort());
      mensajes.push(...respuestas.filter((r) => r.status !== 200).map((r) => r.body.message as string));
      expect((await delCierre('POSTED')).map((a) => a.origen)).toEqual(['APERTURA', 'CIERRE', 'REGULARIZACION']);
    }
    expect(estados).toEqual([200, 409, 200, 409, 200, 409]);
    for (const m of mensajes) expect(m).toMatch(/^El ejercicio 2026 ya está cerrado \(CIERRE-\d+, REGUL-\d+\)\. Si tienes que rehacerlo, usa "Deshacer cierre"\.$/);
    // La auditoria del intento guarda ese mensaje, no el error interno de la base con rutas del codigo.
    const motivos = (await auditoria('CIERRE_EJERCICIO_BLOQUEADO')).slice(-3).map((a) => (a.meta as { motivo: string }).motivo);
    expect(motivos).toEqual(mensajes);
    expect(motivos.join(' ')).not.toMatch(/prisma|invocation|\.ts|src/i);
  });

  // B7-E1-02: las cuentas anuales «Listas para presentar» sobrevivian a deshacer el cierre y, tras
  // corregir la contabilidad y volver a cerrar, se anotaban como presentadas con cifras viejas.
  // Ahora deshacer el cierre las devuelve a borrador (como los libros, que pasan a OBSOLETO), sin
  // la marca de forzada y con un bloqueo que no se fuerza; y la presentacion las rechaza (409).
  it('unas cuentas anuales generadas antes de deshacer el cierre no se pueden presentar ni forzar tras volver a cerrar', async () => {
    const generadas = await c.contable.post(`/fiscal-years/${fyId}/annual-accounts/generate`, { modelo: 'PYME' });
    expect(generadas.status).toBe(201);
    const id = generadas.body.data.accountId as string;
    expect((await c.admin.post(`/annual-accounts/${id}/forzar-lista`, { confirmo: true, motivo: MOTIVO_FORZAR })).status).toBe(200);
    const antes = await prisma.annualAccounts.findUniqueOrThrow({ where: { id } });
    expect(antes.status).toBe('READY');
    expect((antes.dataJson as { estados: { pyg: { resultadoEjercicio: number } } }).estados.pyg.resultadoEjercicio).toBe(600);
    // Una ya presentada (de otra version) no se toca al deshacer.
    const presentada = await prisma.annualAccounts.create({ data: { companyId: E, fiscalYearId: fyId, filePath: 'x.pdf', hash: 'h', status: 'FILED', version: 0, isLatestVersion: false, dataJson: { bloqueos: [] } } });

    // Se deshace el cierre: la version lista vuelve a borrador y queda dicho en la respuesta y en la auditoria.
    const d = await deshacer();
    expect(d.status).toBe(200);
    expect(d.body.data.cuentasAnualesRetiradas).toEqual([{ id, version: 1, estadoAnterior: 'READY', forzada: true }]);
    expect((await auditoria('DESHACER_CIERRE_EJERCICIO')).at(-1)).toMatchObject({ userId: usuarios[0], meta: { cuentasAnualesRetiradas: [{ id, estadoAnterior: 'READY', forzada: true }] } });
    const retirada = await prisma.annualAccounts.findUniqueOrThrow({ where: { id } });
    const datos = retirada.dataJson as { forzadaLista?: unknown; bloqueosNoForzables: string[]; cierreDeshecho: { estadoAnterior: string; forzadaLista: { userId: string } } };
    expect(retirada.status).toBe('DRAFT');
    expect(datos.forzadaLista).toBeUndefined();
    expect(datos.bloqueosNoForzables.join(' ')).toMatch(/Se deshizo el cierre del ejercicio/);
    expect(datos.cierreDeshecho).toMatchObject({ estadoAnterior: 'READY', forzadaLista: { userId: usuarios[0] } });
    expect((await prisma.annualAccounts.findUniqueOrThrow({ where: { id: presentada.id } })).status).toBe('FILED');

    // Entra un gasto de 100 que faltaba y se vuelve a cerrar: el resultado ya es 500.
    await prisma.periodo.updateMany({ where: { companyId: E, ejercicio: 2026 }, data: { estado: 'abierto' } });
    await asiento('2026-11-20', 'POSTED', 'FACTURA_GASTO', [['600', 100, 0], ['400', 0, 100]]);
    const cierre = await cerrar();
    expect([cierre.status, cierre.body.data?.resultadoEjercicio]).toEqual([200, 500]);

    const presentar = await c.contable.post(`/annual-accounts/${id}/filing`, {});
    expect(presentar.status).toBe(409);
    expect(presentar.body.message).toMatch(/genera una versión nueva/);
    const forzar = await c.admin.post(`/annual-accounts/${id}/forzar-lista`, { confirmo: true });
    expect(forzar.status).toBe(409);
    expect((await prisma.annualAccounts.findUniqueOrThrow({ where: { id } })).status).toBe('DRAFT');

    // Red: una version que siguiera READY de antes de este arreglo (generada antes del cierre vigente) tampoco se presenta.
    await prisma.annualAccounts.update({ where: { id }, data: { status: 'READY', dataJson: { bloqueos: [] } } });
    const vieja = await c.contable.post(`/annual-accounts/${id}/filing`, {});
    expect([vieja.status, vieja.body.message]).toEqual([409, expect.stringMatching(/antes del cierre actual/)]);
    expect((await prisma.annualAccounts.findUniqueOrThrow({ where: { id } })).status).toBe('READY');

    // Una version nueva, generada tras el cierre vigente, si se puede marcar como lista, con las cifras de ahora.
    // (Que ademas se presenta lo comprueba b7-e2-cuentas-anuales, con un ejercicio ya terminado.)
    const nueva = await c.contable.post(`/fiscal-years/${fyId}/annual-accounts/generate`, { modelo: 'PYME' });
    const lista = await c.admin.post(`/annual-accounts/${nueva.body.data.accountId}/forzar-lista`, { confirmo: true, motivo: MOTIVO_FORZAR });
    expect([lista.status, lista.body.data.status]).toEqual([200, 'READY']);
    expect((lista.body.data.dataJson as { estados: { pyg: { resultadoEjercicio: number } } }).estados.pyg.resultadoEjercicio).toBe(500);
  });
});
