/**
 * B8-X-12: casos que la tanda E dejo sin probar (campo noProbado) y que si se
 * pueden probar en local, aqui los de nominas y trabajadores con dos operaciones
 * A LA VEZ. Solo pruebas:
 *  - dos importaciones simultaneas del mismo fichero de nominas no duplican
 *    nominas ni trabajadores;
 *  - dos migraciones del cifrado de trabajadores a la vez cifran cada fila una
 *    sola vez y no pierden ningun dato;
 *  - dos rotaciones de clave a la vez dejan cada valor legible con la clave
 *    nueva, sin doble cifrado.
 *
 * Necesita MySQL. Crea sus empresas (sufijo al azar) y las borra al acabar. NIF
 * y NAF inventados. Cada «persona» que no es la aplicacion lleva su propio
 * cliente (asi, con connection_limit=1, nadie se queda con la unica conexion de
 * otro; con una sola conexion por cliente las peticiones de la aplicacion van
 * una detras de otra, y el resultado que se exige es el mismo).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import * as XLSX from 'xlsx';
import { PrismaClient } from '@prisma/client';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { asegurarPlanContableEmpresa } from '../services/chart-of-accounts.service';
import { controlNaf, letraNif } from '../utils/nif';
import { hashPassword } from '../utils/password';
import { cifrarV1Con, descifrarV1Con } from '../utils/cifradoClaves';
import { main as mainMigracion } from '../services/nominas/migrarCifradoEmpleados';
import { contextoEmpleadoRotacion, rotarClave } from '../services/rotacionClave.service';
import { borrarEmpresas } from './b7-c1-limpieza';

jest.setTimeout(180_000);

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUF = `${Date.now()}${randomBytes(3).toString('hex')}`;
const IMP = `b8x12-imp-${SUF}`;
const MIG = `b8x12-mig-${SUF}`;
const ROT = `b8x12-rot-${SUF}`;
const EMPRESAS = [IMP, MIG, ROT];
const CLAVE = Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'hex');
const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const naf = (num: number) => `28${String(num).padStart(8, '0')}${controlNaf(28, num)}`;
const BASE = 40000000 + Math.floor(Math.random() * 9000000);
let usuarioId = '';
let token = '';

describeBd('B8-X-12: dos operaciones a la vez sobre nominas y trabajadores', () => {
  beforeAll(async () => {
    expect(CLAVE.length).toBe(32);
    for (const id of EMPRESAS) await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    await prisma.legalConfig.create({ data: { companyId: IMP, denominacion: `Empresa ${IMP} SL`, nif: 'B10000000' } });
    await asegurarPlanContableEmpresa(IMP);
    const hash = await hashPassword(randomBytes(18).toString('base64url'));
    const u = await prisma.user.create({
      data: { email: `b8x12-contable-${SUF}@test.local`, passwordHash: hash, memberships: { create: [{ companyId: IMP, role: 'contable' }] } },
      select: { id: true, email: true },
    });
    usuarioId = u.id;
    token = authService.generateToken({ huellaContrasena: huellaContrasena(hash), userId: u.id, email: u.email, roles: [], companies: [] });
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: usuarioId }, { companyId: { in: EMPRESAS } }] } });
    await borrarEmpresas(EMPRESAS);
    await prisma.user.deleteMany({ where: { id: usuarioId } });
  });

  describe('dos importaciones simultaneas del mismo fichero de nominas', () => {
    const NIFS = [nif(BASE + 1), nif(BASE + 2), nif(BASE + 3)];
    const CAB = ['Trabajador', 'Apellidos', 'NIF', 'Mes', 'Tipo', 'Total devengado', 'SS trabajador', 'IRPF', 'Líquido a percibir', 'SS empresa'];
    const fichero = (mes: string): Buffer => {
      const libro = XLSX.utils.book_new();
      const datos = [
        ['Nóminas'],
        [],
        CAB,
        ['Lucía', 'Núñez Ibáñez', NIFS[0], mes, 'Mensual', 1800, 114.3, 270, 1415.7, 540],
        ['Marcos', 'Peña Muñoz', NIFS[1], mes, 'Mensual', 1750, 111.13, 210, 1428.87, 525],
        ['Begoña', 'Ordóñez Güell', NIFS[2], mes, 'Mensual', 1200, 76.2, 60, 1063.8, 360],
      ];
      XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet(datos), 'Nóminas');
      return XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    };
    const importar = (b: Buffer) => request(app).post(`/companies/${IMP}/nominas/importar`).set('Authorization', `Bearer ${token}`).attach('archivo', b, 'nominas.xlsx');
    const estado = async (mes: number) => {
      const ns = await prisma.nomina.findMany({ where: { companyId: IMP, ejercicio: 2026, mes }, select: { empleadoId: true, brutoDinerario: true, estado: true } });
      const emps = await prisma.empleado.findMany({ where: { companyId: IMP }, select: { id: true, nif: true } });
      return {
        nominas: ns.length,
        trabajadoresConNomina: new Set(ns.map((n) => n.empleadoId)).size,
        bruto: Math.round(ns.reduce((s, n) => s + Number(n.brutoDinerario), 0) * 100) / 100,
        empleados: emps.map((e) => e.nif).sort(),
      };
    };

    it('con los trabajadores sin dar de alta todavia: ni nominas ni trabajadores repetidos, y ningun 500', async () => {
      const b = fichero('09/2026');
      const [r1, r2] = await Promise.all([importar(b), importar(b)]);
      const estados = [r1.status, r2.status].sort();
      // Al menos una entra; la otra entra tambien (sustituye) o se rechaza con un 4xx, nunca un 500.
      expect(estados[0]).toBe(201);
      expect(estados[1] === 201 || (estados[1] >= 400 && estados[1] < 500)).toBe(true);
      expect(await estado(9)).toEqual({ nominas: 3, trabajadoresConNomina: 3, bruto: 4750, empleados: [...NIFS].sort() });
      expect(await prisma.journalEntry.count({ where: { companyId: IMP } })).toBe(0);
    });

    it('con los trabajadores ya dados de alta (otro mes): tampoco duplica', async () => {
      const b = fichero('08/2026');
      const [r1, r2] = await Promise.all([importar(b), importar(b)]);
      const estados = [r1.status, r2.status].sort();
      expect(estados[0]).toBe(201);
      expect(estados[1] === 201 || (estados[1] >= 400 && estados[1] < 500)).toBe(true);
      expect(await estado(8)).toEqual({ nominas: 3, trabajadoresConNomina: 3, bruto: 4750, empleados: [...NIFS].sort() });
      // El mes anterior sigue como estaba.
      expect(await estado(9)).toMatchObject({ nominas: 3, bruto: 4750 });
    });
  });

  describe('dos migraciones del cifrado de trabajadores a la vez', () => {
    const TOTAL = 40;
    const ENTORNO = { ENCRYPTION_KEY: process.env.ENCRYPTION_KEY, DATABASE_URL: process.env.DATABASE_URL };
    const ctx = (campo: 'naf' | 'discapacidad') => `empleado:${MIG}:${campo}`;
    async function migrar() {
      const s: string[] = [];
      const codigo = await mainMigracion([], ENTORNO, () => new PrismaClient(), (x) => void s.push(x), { companyIds: [MIG] });
      return { codigo, salida: s.join('') };
    }
    const cambiados = (salida: string) => Number(/Trabajadores cambiados: (\d+) /.exec(salida)?.[1]);

    it('cada fila se cifra una sola vez, ningun dato se pierde y la que llega tarde lo dice', async () => {
      // Un cifrado que se abre: asi cada script sabe que la clave es la de la aplicacion.
      await prisma.empleado.create({ data: { companyId: MIG, nif: nif(BASE + 100), nombre: 'Testigo', nafEnc: cifrarV1Con(CLAVE, naf(57000000), ctx('naf')) } });
      const datos = Array.from({ length: TOTAL }, (_, i) => ({ companyId: MIG, nif: nif(BASE + 101 + i), nombre: `Migra ${i}`, naf: naf(57000001 + i), discapacidad: i % 4 }));
      await prisma.empleado.createMany({ data: datos });
      const porNif = new Map(datos.map((d) => [d.nif, d]));

      const [a, b] = await Promise.all([migrar(), migrar()]);
      // Entre las dos han cambiado cada fila exactamente una vez.
      expect(cambiados(a.salida) + cambiados(b.salida)).toBe(TOTAL);
      // La que se encuentra una fila ya cambiada lo avisa (salida 1); ningun otro error.
      for (const r of [a, b]) {
        const errores = r.salida.split('\n').filter((l) => l.startsWith('  ERROR Empleado '));
        expect(errores.every((l) => l.endsWith('cambio mientras se migraba: volver a ejecutar.'))).toBe(true);
        expect(r.codigo).toBe(errores.length ? 1 : 0);
      }
      const filas = await prisma.empleado.findMany({ where: { companyId: MIG, nombre: { startsWith: 'Migra ' } } });
      expect(filas).toHaveLength(TOTAL);
      for (const f of filas) {
        const d = porNif.get(f.nif)!;
        expect([f.naf, f.discapacidad, descifrarV1Con(CLAVE, f.nafEnc!, ctx('naf')), descifrarV1Con(CLAVE, f.discapacidadEnc!, ctx('discapacidad'))]).toEqual([null, null, d.naf, String(d.discapacidad)]);
      }
      // Otra pasada: nada que hacer.
      expect(await migrar()).toMatchObject({ codigo: 0, salida: expect.stringContaining('Trabajadores cambiados: 0 ') });
    });
  });

  describe('dos rotaciones de clave a la vez', () => {
    const VIEJA = randomBytes(32);
    const NUEVA = randomBytes(32);
    const TOTAL = 30;

    it('cada valor queda con la clave nueva, una sola capa, y nada se pierde', async () => {
      const datos = Array.from({ length: TOTAL }, (_, i) => {
        const n = naf(58000001 + i);
        return {
          companyId: ROT,
          nif: nif(BASE + 201 + i),
          nombre: `Rota ${i}`,
          nafEnc: cifrarV1Con(VIEJA, n, contextoEmpleadoRotacion(ROT, 'naf')),
          discapacidadEnc: i % 3 === 0 ? null : cifrarV1Con(VIEJA, String(i % 4), contextoEmpleadoRotacion(ROT, 'discapacidad')),
          _naf: n,
          _disc: i % 3 === 0 ? null : String(i % 4),
        };
      });
      await prisma.empleado.createMany({ data: datos.map(({ _naf, _disc, ...d }) => d) });
      const porNif = new Map(datos.map((d) => [d.nif, d]));
      const nuestras = () => prisma.empleado.findMany({ where: { companyId: ROT }, orderBy: { id: 'asc' }, select: { id: true, nif: true, nafEnc: true, discapacidadEnc: true } });
      const ids = new Set((await nuestras()).map((f) => f.id));

      const clientes = [new PrismaClient(), new PrismaClient()];
      try {
        const [a, b] = await Promise.all(clientes.map((c) => rotarClave(c, { anterior: VIEJA, nueva: NUEVA }, { simular: false })));
        // De lo nuestro (la base tiene filas de otras pruebas, que no se abren con estas claves): el unico error posible es llegar tarde.
        const erroresNuestros = [...a.errores, ...b.errores].filter((e) => e.modelo === 'Empleado' && ids.has(e.id));
        expect(erroresNuestros.every((e) => e.motivo === 'cambio mientras se rotaba: volver a ejecutar')).toBe(true);
      } finally {
        await Promise.all(clientes.map((c) => c.$disconnect()));
      }
      const despues = await nuestras();
      expect(despues).toHaveLength(TOTAL);
      for (const f of despues) {
        const d = porNif.get(f.nif)!;
        // Con la nueva se abre a la primera (una sola capa) y da el valor de siempre; con la vieja, ya no.
        expect(descifrarV1Con(NUEVA, f.nafEnc!, contextoEmpleadoRotacion(ROT, 'naf'))).toBe(d._naf);
        expect(f.discapacidadEnc === null ? null : descifrarV1Con(NUEVA, f.discapacidadEnc, contextoEmpleadoRotacion(ROT, 'discapacidad'))).toBe(d._disc);
        expect(() => descifrarV1Con(VIEJA, f.nafEnc!, contextoEmpleadoRotacion(ROT, 'naf'))).toThrow();
      }
      // Otra pasada no toca nada de lo nuestro.
      const foto = JSON.stringify(despues);
      await rotarClave(prisma as unknown as PrismaClient, { anterior: VIEJA, nueva: NUEVA }, { simular: false });
      expect(JSON.stringify(await nuestras())).toBe(foto);
    });
  });
});
