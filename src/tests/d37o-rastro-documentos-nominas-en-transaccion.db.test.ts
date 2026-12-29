/**
 * D37 (R5, PDF de nóminas): el rastro de subir un documento y de borrarlo se graba DENTRO de la
 * transacción de la operación. Antes lo escribía el controlador, después y aparte.
 *
 *  A) si el rastro no se puede grabar: 500, no cambia ninguna fila, no queda el fichero nuevo y el
 *     recibo anterior de la nómina sigue activo y con su PDF;
 *  B) en el caso normal queda UNA fila, con la acción y el detalle de siempre;
 *  C) repetir el borrado no cambia nada y no deja otra fila.
 *
 * Por la ruta HTTP real. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { crearEmpleado } from '../services/empleados.service';
import { crearNomina } from '../services/nominas.service';
import { letraNif } from '../utils/nif';
import { hashPassword } from '../utils/password';
import { deleteObject, listObjects } from '../utils/storage';
import { BD_DE_PRUEBAS, dobleClicConLaPrimeraCaida, prepararEntorno, type Entorno } from './d37k-ayuda';
import { rastroCaido } from './d37n-ayuda';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let x: Entorno;
let nominaId = '';
let otraNominaId = '';

const pdf = (texto: string) => Buffer.from(`%PDF-1.4\n${texto}\n%%EOF`);
const ficheros = async () => (await listObjects(`nominas/${x.E}/`)).map((o) => o.key).sort();
const documentos = () => prisma.documentoArchivo.findMany({ where: { companyId: x.E }, orderBy: { uploadedAt: 'asc' } });
const foto = async () => ({ documentos: await documentos(), ficheros: await ficheros(), rastro: await prisma.auditLog.count({ where: { companyId: x.E } }) });
let cabecera = '';
const subir = (texto: string, campos: Record<string, string> = {}) => {
  const r = request(app).post(`/companies/${x.E}/nominas/periodos/2026/3/documentos`).set('Authorization', cabecera);
  for (const [k, v] of Object.entries(campos)) r.field(k, v);
  return r.attach('archivo', pdf(texto), { filename: 'recibo.pdf', contentType: 'application/pdf' });
};
const borrar = (id: string) => request(app).delete(`/companies/${x.E}/nominas/documentos/${id}`).set('Authorization', cabecera);
const descargar = (id: string) => request(app).get(`/companies/${x.E}/nominas/documentos/${id}/descargar`).set('Authorization', cabecera);

describeBd('D37: el rastro de los documentos de nóminas va en la transacción de la operación', () => {
  beforeAll(async () => {
    x = await prepararEntorno();
    // El token de la ayuda va dentro de su cliente: aquí hace falta para mandar el fichero (multipart).
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: x.admin }, select: { email: true } });
    const contrasena = randomBytes(18).toString('base64url');
    await prisma.user.update({ where: { id: x.admin }, data: { passwordHash: await hashPassword(contrasena) } });
    cabecera = `Bearer ${(await authService.login({ email, password: contrasena })).token}`;
    const n = 71000000 + (Date.now() % 900000);
    const empleado = await crearEmpleado(x.E, { nif: `${n}${letraNif(n)}`, nombre: 'Persona', apellidos: 'De Prueba' });
    const importes = { brutoDinerario: 800, ssTrabajador: 50.8, irpf: 16, liquido: 733.2, ssEmpresa: 240 };
    nominaId = (await crearNomina(x.E, { empleadoId: empleado.id, ejercicio: 2026, mes: 3, ...importes })).id;
    otraNominaId = (await crearNomina(x.E, { empleadoId: empleado.id, ejercicio: 2026, mes: 3, tipo: 'EXTRA', ...importes })).id;
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    for (const f of await documentos()) await deleteObject(f.archivoPath);
    await x.limpiar();
  }, 120_000);

  it('subir: sin rastro no queda ni la fila ni el fichero; con él, una sola fila', async () => {
    const antes = await foto();
    rastroCaido('SUBIR_DOCUMENTO_NOMINAS');
    expect((await subir('RNT de marzo', { tipo: 'rnt' })).status).toBe(500);
    jest.restoreAllMocks();
    expect(await foto()).toEqual(antes);

    const r = await subir('RNT de marzo', { tipo: 'rnt' });
    expect(r.status).toBe(201);
    const filas = await x.rastro('SUBIR_DOCUMENTO_NOMINAS');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'NOMINA', resourceId: r.body.data.id });
    expect(filas[0].meta).toEqual({ ejercicio: 2026, mes: 3, clase: 'rnt', nominaId: null });
  }, 60_000);

  it('sustituir el recibo de una nómina: si no se guarda, el anterior sigue activo y con su PDF', async () => {
    const primero = (await subir('recibo equivocado', { nominaId })).body.data.id as string;
    const antes = await foto();
    rastroCaido('SUBIR_DOCUMENTO_NOMINAS');
    expect((await subir('recibo bueno', { nominaId })).status).toBe(500);
    jest.restoreAllMocks();
    expect(await foto()).toEqual(antes);
    expect((await descargar(primero)).status).toBe(200);

    const segundo = await subir('recibo bueno', { nominaId });
    expect(segundo.status).toBe(201);
    expect((await prisma.documentoArchivo.findUniqueOrThrow({ where: { id: primero } })).estado).toBe('reemplazado');
    expect((await descargar(primero)).status).toBe(404);
    expect((await descargar(segundo.body.data.id)).status).toBe(200);
    expect(await ficheros()).toHaveLength(antes.ficheros.length);
    const filas = (await x.rastro('SUBIR_DOCUMENTO_NOMINAS')).filter((f) => f.resourceId === segundo.body.data.id);
    expect(filas).toHaveLength(1);
    expect(filas[0].meta).toEqual({ ejercicio: 2026, mes: 3, clase: 'nomina', nominaId });
  }, 60_000);

  it('doble clic y la primera se deshace: el PDF de la segunda no se borra', async () => {
    const [a, b] = await dobleClicConLaPrimeraCaida(() => subir('recibo de la extra', { nominaId: otraNominaId }));
    expect([a.status, b.status]).toEqual([500, 201]);
    expect((await descargar(b.body.data.id)).status).toBe(200);
  }, 90_000);

  it('borrar: sin rastro sigue activo y con su PDF; con él, una sola fila, y repetirlo ninguna más', async () => {
    const id = (await subir('RLC de marzo', { tipo: 'rlc' })).body.data.id as string;
    const antes = await foto();
    rastroCaido('ANULAR_DOCUMENTO_NOMINAS');
    expect((await borrar(id)).status).toBe(500);
    jest.restoreAllMocks();
    expect(await foto()).toEqual(antes);
    expect((await descargar(id)).status).toBe(200);

    expect((await borrar(id)).status).toBe(200);
    expect((await prisma.documentoArchivo.findUniqueOrThrow({ where: { id } })).estado).toBe('anulado');
    expect(await ficheros()).toHaveLength(antes.ficheros.length - 1);
    expect((await borrar(id)).status).toBe(200);
    const filas = await x.rastro('ANULAR_DOCUMENTO_NOMINAS');
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ userId: x.admin, resourceType: 'NOMINA', resourceId: id, meta: null });
  }, 60_000);
});
