/**
 * B8-IMP-03: el modelo 190 daba 500 para toda la empresa si un solo trabajador
 * tenia el NAF o la discapacidad cifrados y no se abrian (rotacion de clave a
 * medias, la API con otra clave, un dato estropeado). calcularModelo190 llamaba
 * a descifrarEmpleado, que descifra los dos sin protegerse; y el NAF ni siquiera
 * lo usa el 190.
 *
 * Ahora:
 *  - el 190 no lee el NAF: un NAF ilegible no le afecta (pantalla y fichero bien);
 *  - una discapacidad ilegible no tumba la pantalla, el Excel ni el 190 de
 *    Impuestos: el perceptor sale marcado y con un aviso; el fichero NO se genera
 *    (400 con texto claro) para no declarar «sin discapacidad» por defecto;
 *  - nada del valor cifrado ni del error de descifrado sale en la respuesta.
 *
 * Necesita MySQL. Crea su empresa (sufijo al azar) y la borra al acabar. NIF
 * inventados (con su letra de control).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import nominasRoutes from '../routes/nominas.routes';
import { errorMiddleware } from '../middleware/error.middleware';
import { prisma } from '../config/database';
import { letraNif } from '../utils/nif';
import { cifrarV1Con } from '../utils/cifradoClaves';
import { contabilizarNominas, crearNomina } from '../services/nominas.service';
import { crearEmpleado } from '../services/empleados.service';
import { autorrellenarModelo, idVirtual } from '../services/impuestosModulo.service';
import { asignarNumero } from '../services/declaracionesAeat/declaraciones.service';
import { perceptoresDeNominas, type NominaFiscal, type Perceptor190 } from '../services/nominas/fiscal';
import { erroresFichero190, FALTA_DISCAPACIDAD_ILEGIBLE_190 } from '../services/nominas/modelo190';
import { borrarEmpresas } from './b7-c1-limpieza';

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
const COMPANY = `b8imp03-${SUFIJO}`;
const OTRA = `b8imp03-otra-${SUFIJO}`;
const CLAVE = Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'hex');
const nif = (n: number) => `${String(n).padStart(8, '0')}${letraNif(n)}`;
const NIF_ANA = nif(61000001);
const NIF_BLAS = nif(61000002);
/** Discapacidad cifrada con la clave buena pero con el contexto de otra empresa: no se abre en esta. */
const DISCAPACIDAD_AJENA = cifrarV1Con(CLAVE, '2', `empleado:${OTRA}:discapacidad`);
const NAF_BASURA = 'v1:esto-no-es-un-cifrado';

let ana = '';
let blas = '';

const a = express();
a.use(express.json());
a.use((req, _res, next) => {
  req.user = { userId: 'u1', roles: ['contable'], companies: [COMPANY], rolesPorEmpresa: { [COMPANY]: ['contable'] } } as never;
  req.companyId = COMPANY;
  next();
});
a.use('/nominas', nominasRoutes);
a.use(errorMiddleware);

describeBd('B8-IMP-03: el 190 con un dato cifrado de un trabajador que no se abre', () => {
  beforeAll(async () => {
    expect(CLAVE.length).toBe(32);
    await prisma.company.create({ data: { id: COMPANY, name: 'B8 IMP 03 SL', fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: COMPANY, denominacion: 'B8 IMP 03 SL', nif: 'B12345674', personaContacto: 'Contacto Prueba', telefono: '600000000' } });
    const e1 = await crearEmpleado(COMPANY, { nif: NIF_ANA, nombre: 'Ana', apellidos: 'Ilegible Uno', provincia: '46', anioNacimiento: 1980, situacionFamiliar: 3, discapacidad: 2 });
    await crearNomina(COMPANY, { empleadoId: e1.id, ejercicio: 2025, mes: 3, brutoDinerario: 2000, ssTrabajador: 127, irpf: 300, liquido: 1573, ssEmpresa: 600 });
    const e2 = await crearEmpleado(COMPANY, { nif: NIF_BLAS, nombre: 'Blas', apellidos: 'Legible Dos', provincia: '28', anioNacimiento: 1990, situacionFamiliar: 3, discapacidad: 1 });
    await crearNomina(COMPANY, { empleadoId: e2.id, ejercicio: 2025, mes: 3, brutoDinerario: 1500, ssTrabajador: 95.25, irpf: 150, liquido: 1254.75, ssEmpresa: 450 });
    await contabilizarNominas(COMPANY, 2025, 3);
    await asignarNumero(COMPANY, 'u1', '190', 2025, '0A');
    ana = e1.id;
    blas = e2.id;
  }, 120000);

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { companyId: COMPANY } });
    await borrarEmpresas([COMPANY]);
  }, 120000);

  it('con todo legible: perceptores sin marca y fichero con la discapacidad de cada uno', async () => {
    const r = await request(a).get('/nominas/190/2025/perceptores');
    expect(r.status).toBe(200);
    const ps = r.body.data.perceptores as Perceptor190[];
    expect(ps.map((p) => [p.nif, p.discapacidad, p.faltan])).toEqual([
      [NIF_ANA, 2, []],
      [NIF_BLAS, 1, []],
    ]);
    const f = await request(a).get('/nominas/190/2025/fichero');
    expect(f.status).toBe(200);
  });

  it('discapacidad ilegible: la pantalla, el Excel y el 190 de Impuestos salen (con la marca y un aviso); el fichero, 400 con texto claro', async () => {
    await prisma.empleado.update({ where: { id: ana }, data: { discapacidadEnc: DISCAPACIDAD_AJENA } });

    const r = await request(a).get('/nominas/190/2025/perceptores');
    expect(r.status).toBe(200);
    const ps = r.body.data.perceptores as Perceptor190[];
    const pAna = ps.find((p) => p.nif === NIF_ANA)!;
    const pBlas = ps.find((p) => p.nif === NIF_BLAS)!;
    expect(pAna.faltan).toEqual([FALTA_DISCAPACIDAD_ILEGIBLE_190]);
    expect(pAna.discapacidad).toBeNull();
    // El resto del registro, igual que siempre.
    expect(pAna).toMatchObject({ clave: 'A', percepcionIntegra: 2000, retenciones: 300, gastosDeducibles: 127 });
    expect(pBlas).toMatchObject({ discapacidad: 1, faltan: [] });
    const avisos = (r.body.data.avisos as string[]).join('\n');
    expect(avisos).toMatch(/discapacidad de 1 trabajador.*no se puede leer/);
    // El aviso de «completa la ficha» no cuenta este caso: no es un dato que falte en la ficha.
    expect(avisos).not.toMatch(/les faltan datos para el fichero/);
    // Los totales no cambian.
    expect(r.body.data.totales).toMatchObject({ registros: 2, perceptores: 2, percepciones: 3500, retenciones: 450 });

    const excel = await request(a).get('/nominas/190/2025/perceptores?formato=xlsx');
    expect(excel.status).toBe(200);

    await expect(autorrellenarModelo(COMPANY, idVirtual('190', 2025, '0A'))).resolves.toBeDefined();

    const f = await request(a).get('/nominas/190/2025/fichero');
    expect(f.status).toBe(400);
    const cuerpo = JSON.stringify(f.body);
    expect(cuerpo).toMatch(/Ilegible Uno Ana: la discapacidad está guardada protegida y no se puede leer/);
    // Ni el valor cifrado ni el detalle del descifrado.
    for (const texto of [JSON.stringify(r.body), cuerpo]) {
      expect(texto).not.toContain(DISCAPACIDAD_AJENA);
      expect(texto).not.toMatch(/v1:|decrypt|Unsupported state|authenticate|auth tag/i);
    }
  });

  it('solo el NAF ilegible: el 190 no lo usa; pantalla sin marca y fichero correcto', async () => {
    await prisma.empleado.update({ where: { id: ana }, data: { discapacidadEnc: cifrarV1Con(CLAVE, '2', `empleado:${COMPANY}:discapacidad`) } });
    await prisma.empleado.update({ where: { id: blas }, data: { nafEnc: NAF_BASURA } });

    const r = await request(a).get('/nominas/190/2025/perceptores');
    expect(r.status).toBe(200);
    const ps = r.body.data.perceptores as Perceptor190[];
    expect(ps.map((p) => [p.nif, p.discapacidad, p.faltan])).toEqual([
      [NIF_ANA, 2, []],
      [NIF_BLAS, 1, []],
    ]);
    expect((r.body.data.avisos as string[]).join('\n')).not.toMatch(/no se puede leer/);

    const f = await request(a).get('/nominas/190/2025/fichero');
    expect(f.status).toBe(200);
    const regs = String(f.text).replace(/\r\n$/, '').split('\r\n');
    expect(regs).toHaveLength(3);
    expect(f.text).not.toContain(NAF_BASURA);
  });

  it('R1: la clave no lleva datos personales (E/01) y la discapacidad no se abre: sin marca, sin aviso y el fichero se genera', async () => {
    // Deja el NAF de Blas como estaba y pone a Ana de administradora (E/01) con la discapacidad ilegible.
    await prisma.empleado.update({ where: { id: blas }, data: { nafEnc: null } });
    await prisma.empleado.update({ where: { id: ana }, data: { clave190: 'E', subclave190: '01', discapacidadEnc: DISCAPACIDAD_AJENA } });

    const r = await request(a).get('/nominas/190/2025/perceptores');
    expect(r.status).toBe(200);
    const ps = r.body.data.perceptores as Perceptor190[];
    const pAna = ps.find((p) => p.nif === NIF_ANA)!;
    expect(pAna).toMatchObject({ clave: 'E', subclave: '01', faltan: [] });
    expect((r.body.data.avisos as string[]).join('\n')).not.toMatch(/no se puede leer/);

    const f = await request(a).get('/nominas/190/2025/fichero');
    expect(f.status).toBe(200);
    expect(String(f.text).replace(/\r\n$/, '').split('\r\n')).toHaveLength(3);
    expect(f.text).not.toContain(DISCAPACIDAD_AJENA);

    // Con una clave que sí lleva datos personales (B/01) vuelve a negarse.
    await prisma.empleado.update({ where: { id: ana }, data: { clave190: 'B', subclave190: '01' } });
    const f2 = await request(a).get('/nominas/190/2025/fichero');
    expect(f2.status).toBe(400);
    expect(JSON.stringify(f2.body)).toMatch(/la discapacidad está guardada protegida y no se puede leer/);
  });
});

describe('B8-IMP-03 (sin base): la marca en perceptoresDeNominas y en erroresFichero190', () => {
  const nomina = (empleadoId: string, extra: Partial<NominaFiscal> = {}): NominaFiscal =>
    ({
      empleadoId,
      ejercicio: 2025,
      mes: 1,
      ejercicioDevengo: null,
      fechaPago: '2025-01-31',
      estado: 'CONTABILIZADA',
      tipo: 'ORDINARIA',
      brutoDinerario: 1000,
      indemnizacionSujeta: 0,
      indemnizacionExenta: 0,
      dietasExentas: 0,
      especieValoracion: 0,
      ingresoACuenta: 0,
      ingresoACuentaRepercutido: false,
      irpf: 100,
      ssTrabajador: 60,
      ...extra,
    }) as unknown as NominaFiscal;
  const ficha = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, nif: nif(62000001), nombre: 'Eva', apellidos: 'Marca', provincia: '46', anioNacimiento: 1985, situacionFamiliar: 3, nifConyuge: null, discapacidad: null, movilidadGeografica: null, tipoContrato: 'INDEFINIDO', clave190: 'A', subclave190: null, ...extra }) as never;
  const declarante = { nif: 'B12345674', nombre: 'Empresa SL', telefono: '600000000', contacto: 'Contacto Prueba', numeroDeclaracion: '1902025000001' } as never;

  it('discapacidad ilegible: el registro de clave A lleva la marca y discapacidad null; el de rentas exentas (L), no', () => {
    const ps = perceptoresDeNominas(2025, [nomina('e1', { dietasExentas: 50 } as never)], new Map([['e1', ficha('e1', { discapacidadIlegible: true })]]));
    const A = ps.find((p) => p.clave === 'A')!;
    const L = ps.find((p) => p.clave === 'L')!;
    expect(A.faltan).toEqual([FALTA_DISCAPACIDAD_ILEGIBLE_190]);
    expect(A.discapacidad).toBeNull();
    expect(L.faltan).toEqual([]);
    const errores = erroresFichero190(declarante, ps);
    expect(errores).toEqual([expect.stringMatching(/^Marca Eva: la discapacidad está guardada protegida y no se puede leer/)]);
  });

  it('sin la marca: la discapacidad sin dato sigue saliendo 0 y no hay errores', () => {
    const ps = perceptoresDeNominas(2025, [nomina('e1')], new Map([['e1', ficha('e1')]]));
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ discapacidad: 0, faltan: [] });
    expect(erroresFichero190(declarante, ps)).toEqual([]);
  });

  it.each([
    ['E', '01'],
    ['B', '02'],
    ['G', '01'],
  ])('R1: discapacidad ilegible con clave %s/%s (el registro no lleva datos personales): sin marca y el fichero no se niega', (clave190, subclave190) => {
    const ps = perceptoresDeNominas(2025, [nomina('e1')], new Map([['e1', ficha('e1', { clave190, subclave190, discapacidadIlegible: true })]]));
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ clave: clave190, subclave: subclave190, faltan: [] });
    expect(erroresFichero190(declarante, ps)).toEqual([]);
    // Aunque la marca llegara puesta, erroresFichero190 no niega el fichero por un dato que no va en ese registro.
    expect(erroresFichero190(declarante, [{ ...ps[0], faltan: [FALTA_DISCAPACIDAD_ILEGIBLE_190] }])).toEqual([]);
  });

  it.each([
    ['C', null],
    ['B', '01'],
    ['B', '03'],
    ['B', '04'],
    ['B', '99'],
  ])('R1: discapacidad ilegible con clave %s/%s (sí lleva datos personales): sigue con la marca y niega el fichero', (clave190, subclave190) => {
    const ps = perceptoresDeNominas(2025, [nomina('e1')], new Map([['e1', ficha('e1', { clave190, subclave190, discapacidadIlegible: true })]]));
    expect(ps).toHaveLength(1);
    expect(ps[0].faltan).toEqual([FALTA_DISCAPACIDAD_ILEGIBLE_190]);
    expect(erroresFichero190(declarante, ps)).toEqual(expect.arrayContaining([expect.stringMatching(/^Marca Eva: la discapacidad está guardada protegida y no se puede leer/)]));
  });
});
