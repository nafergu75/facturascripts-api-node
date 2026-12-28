/**
 * D22 con la app real (token, permisos de la BD): las salidas de Contabilidad que no son informes
 * ni asientos y también llevaban las 465 y 460 de cada trabajador: la vista previa del cierre, los
 * ejercicios anteriores y el borrador de la carga de la gestoría. Quien tiene Contabilidad en
 * lectura y NO Nóminas (solo_lectura), al lado del contable. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { guardarSaldosComparativo } from '../services/puestaEnMarcha/puestaEnMarcha.service';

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
type Perfil = 'contable' | 'solo_lectura';
const token: Partial<Record<Perfil, string>> = {};
let E: string;

type Linea = [cuenta: string, debe: number, haber: number];
let n = 0;
const asiento = (fecha: string, descripcion: string, lineas: Linea[], extra: { origen?: string; invoiceType?: string } = {}) =>
  prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00.000Z`),
      numeroAsiento: `AJ-${++n}`,
      descripcion,
      origen: extra.origen ?? 'AJUSTE_MANUAL',
      estado: 'POSTED',
      invoiceType: extra.invoiceType ?? null,
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ accountCode, debe, haber, accountName: accountCode, companyId: E })) },
    },
  });

async function ver(perfil: Perfil, ruta: string) {
  const r = await request(app).get(`/companies/${E}${ruta}`).set('Authorization', `Bearer ${token[perfil]}`);
  expect([ruta, r.status]).toEqual([ruta, 200]);
  return r.body.data;
}

/** Nada de una persona: ni su subcuenta, ni su nombre, ni un importe suyo. */
const RASTROS = [/46[05]0\d/, /trabajador 465/i, /Fulano/, /1873[.,]45/, /987[.,]65/];
const rastrosEn = (x: unknown) => RASTROS.filter((r) => r.test(JSON.stringify(x))).map(String);

describeBd('D22: cierre, ejercicios anteriores y arranque sin permiso de Nóminas', () => {
  beforeAll(async () => {
    E = (await prisma.company.create({ data: { name: `D22C ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    const hash = await hashPassword(CONTRASENA);
    for (const perfil of ['contable', 'solo_lectura'] as Perfil[]) {
      const email = `d22c-${perfil}-${SUFIJO}@test.local`;
      await prisma.user.create({ data: { email, passwordHash: hash, memberships: { create: { companyId: E, role: perfil } } } });
      token[perfil] = (await authService.login({ email, password: CONTRASENA })).token;
    }
  });

  afterAll(async () => {
    const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUFIJO}@test.local` } }, select: { id: true } })).map((u) => u.id);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: E }] } });
    await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
    await prisma.journalEntry.deleteMany({ where: { companyId: E } });
    await prisma.chartOfAccounts.deleteMany({ where: { companyId: E } });
    await prisma.priorYearData.deleteMany({ where: { companyId: E } });
    await prisma.fiscalYear.deleteMany({ where: { companyId: E } });
    await prisma.company.deleteMany({ where: { id: E } });
  });

  it('la vista previa del cierre funde las 465 y 460 y cuadra igual que la del contable', async () => {
    for (const [codigo, nombre] of [['4650001', 'Fulano de Tal'], ['4650002', 'Remuneraciones pendientes - trabajador 4650002']]) {
      await prisma.chartOfAccounts.create({ data: { companyId: E, codigo, nombre, grupo: 4, nivel: 7, naturaleza: 'PASIVO', tipoUso: 'BALANCE', esBasePGC: false } });
    }
    for (const [sub, bruto] of [['4650001', 2000], ['4650002', 1873.45], ['4650003', 1200.1]] as const) {
      await asiento('2026-03-31', `Nómina 03/2026 - trabajador ${sub}`, [['640000', bruto, 0], [sub, 0, bruto]], { origen: 'NOMINA', invoiceType: 'NOMINA' });
    }
    // Al tercero se le paga de más: su 465 queda deudora. Y un anticipo.
    await asiento('2026-04-05', 'Pago nóminas 03/2026', [['4650003', 1250.1, 0], ['5720001', 0, 1250.1]], { origen: 'NOMINA_PAGO', invoiceType: 'NOMINA_PAGO' });
    await asiento('2026-04-30', 'Anticipos', [['4600007', 987.65, 0], ['4600008', 100, 0], ['5720001', 0, 1087.65]]);

    interface Vista { ingresos: number; gastos: number; resultado: number; asientos: Array<{ tipo: string; debe: number; haber: number; lineas: Array<{ cuenta: string; nombre: string; debe: number; haber: number }> }> }
    const l: Vista = await ver('solo_lectura', '/periodos/cierre?ejercicio=2026');
    const c: Vista = await ver('contable', '/periodos/cierre?ejercicio=2026');
    expect(rastrosEn(l)).toEqual([]);
    expect(rastrosEn(c).length).toBeGreaterThan(2);
    const deTrabajadores = (v: Vista, tipo: string) => v.asientos.find((a) => a.tipo === tipo)!.lineas.filter((x) => /^46[05]/.test(x.cuenta));
    expect(deTrabajadores(l, 'APERTURA')).toEqual([
      { cuenta: '460', nombre: 'Anticipos de remuneraciones', debe: 1087.65, haber: 0 },
      { cuenta: '465', nombre: 'Remuneraciones pendientes de pago', debe: 50, haber: 3873.45 },
    ]);
    expect(deTrabajadores(l, 'CIERRE').map((x) => [x.cuenta, x.debe, x.haber])).toEqual([['460', 0, 1087.65], ['465', 3873.45, 50]]);
    // Lo demás no cambia.
    const resto = (v: Vista) => ({ ...v, asientos: v.asientos.map((a) => ({ ...a, lineas: a.lineas.filter((x) => !/^(46[05]|64[01])/.test(x.cuenta)) })) });
    expect(resto(l)).toEqual(resto(c));
    expect(deTrabajadores(c, 'APERTURA')).toHaveLength(5);
  });

  it('los ejercicios anteriores y la comparativa funden las 465 y 460 de los saldos guardados', async () => {
    const cuentas = [
      { codigo: '100000', nombre: 'Capital social', saldo: -3000 },
      { codigo: '4600007', nombre: 'Anticipo Fulano', saldo: 100.1 },
      { codigo: '4600008', nombre: 'Anticipo Fulano Dos', saldo: 200.2 },
      { codigo: '4650001', nombre: 'Fulano Uno', saldo: -1873.45 },
      { codigo: '4650002', nombre: 'Fulano Dos', saldo: -987.65 },
      { codigo: '5720001', nombre: 'Banco', saldo: 5560.8 },
    ];
    await guardarSaldosComparativo(E, 2024, cuentas, 'todo', 'Importado');
    await guardarSaldosComparativo(E, 2025, cuentas, 'todo', 'Importado');
    const leer = (json: string) => JSON.parse(json).cuentas;
    const fundidas = [
      cuentas[0],
      { codigo: '460', nombre: 'Anticipos de remuneraciones', saldo: 300.3 },
      { codigo: '465', nombre: 'Remuneraciones pendientes de pago', saldo: -2861.1 },
      cuentas[5],
    ];
    const todas = async (perfil: Perfil): Promise<Array<{ datosJSON: string }>> => {
      const c = (await ver(perfil, '/accounting/closures/comparativas/2024/2025')).comparativa;
      return [...(await ver(perfil, '/accounting/closures/prior-years')).ejercicios, (await ver(perfil, '/accounting/closures/prior-years/2025')).datos, c.ejercicio1, c.ejercicio2];
    };
    const l = await todas('solo_lectura');
    expect(l).toHaveLength(5);
    expect(rastrosEn(l)).toEqual([]);
    for (const d of l) expect(leer(d.datosJSON)).toEqual(fundidas);
    for (const d of await todas('contable')) expect(leer(d.datosJSON)).toEqual(cuentas);
    // Un texto libre que no son los saldos de la app no se puede fundir: no sale.
    await prisma.priorYearData.update({ where: { companyId_ejercicio: { companyId: E, ejercicio: 2025 } }, data: { datosJSON: 'Fulano Uno 4650001: 1873,45' } });
    expect((await ver('solo_lectura', '/accounting/closures/prior-years/2025')).datos.datosJSON).toBeNull();
    expect((await ver('contable', '/accounting/closures/prior-years/2025')).datos.datosJSON).toContain('4650001');
  });
});
