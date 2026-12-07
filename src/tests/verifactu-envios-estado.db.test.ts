/**
 * Estado de los envios y «Reintentar» (services/verifactu/estadoEnvios.service;
 * plan F3, B3) sobre BD real, sin AEAT (aqui no se envia nada):
 *  - GET envios: pendientes y desde, bloqueados con su codigo, rechazados y con
 *    errores, incidencia y ultimo envio; motivoParado (bloqueado, sin
 *    certificado, caducado y produccion con el candado cerrado); sin XML ni
 *    datos de clientes;
 *  - reintentar: BLOQUEADO -> PENDIENTE (solo campos de envio), bitacora y
 *    AuditLog, una vez por minuto y empresa (en la base, tambien con dos a la vez).
 *
 * Tambien se pasa con DATABASE_URL ...?connection_limit=1 (una sola conexion, como en Vercel).
 */
import { describe, it, expect, beforeAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { config } from '../config/env';
import { controlCif } from '../utils/nif';
import { hoyEspana } from '../utils/fechas';
import { HttpError } from '../utils/http-errors';
import { listarSeries } from '../services/series.service';
import { incomeInvoicesService, type CrearFacturaIngresoDTO } from '../services/income-invoices.service';
import { subirCertificado } from '../services/verifactu/certificado.service';
import { BITACORA_REINTENTO, ESPERA_ENTRE_REINTENTOS_MS, estadoEnvios, reintentarEnvios } from '../services/verifactu/estadoEnvios.service';
import { crearCa, crearCertificado, pkcs12, sujetoRepresentante, type CertificadoPrueba } from './ayuda-certificados';
import { marcarEmpresaPruebas } from './ayuda-empresa-pruebas';

jest.setTimeout(240_000);

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const HOY = hoyEspana();
const CLAVE = 'clave-de-prueba';
const CLIENTE = 'CLIENTE CONFIDENCIAL SL';

const cif = () => {
  const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
  return `A${siete}${controlCif(siete).cifra}`;
};

let ca: CertificadoPrueba;
const clientes: Record<string, string> = {};
const admins: Record<string, string> = {};
let n = 0;

async function empresa(o: { certificado?: boolean; produccion?: boolean; sinConfig?: boolean } = {}): Promise<string> {
  const id = `vfest-${SUFIJO}-${++n}`;
  const nif = cif();
  await prisma.company.create({ data: { id, name: `Estado envíos ${n}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, tipoSociedad: 'SA', denominacion: `EMPRESA ESTADO ${n} SA`, nif } });
  admins[id] = (await prisma.user.create({ data: { email: `vfest-${SUFIJO}-${n}@test.local`, passwordHash: 'x' }, select: { id: true } })).id;
  if (o.sinConfig) return id;
  await listarSeries(id);
  if (o.produccion) {
    await prisma.verifactuConfig.create({ data: { companyId: id, estado: 'ACTIVO', entorno: 'PRODUCCION', activaDesde: new Date(Date.now() - 3_600_000) } });
  } else {
    await prisma.verifactuConfig.create({ data: { companyId: id, estado: 'PRUEBAS', entorno: 'PRUEBAS' } });
    await marcarEmpresaPruebas(prisma, id);
  }
  clientes[id] = (await prisma.customer.create({ data: { companyId: id, nombreFiscal: CLIENTE, nifCif: 'B12345674', pais: 'ES' } })).id;
  if (o.certificado !== false) {
    const cert = crearCertificado({ sujeto: sujetoRepresentante(nif, `EMPRESA ESTADO ${n} SA`), firmante: ca });
    await subirCertificado(id, admins[id], { pfx: pkcs12({ cert, contrasena: CLAVE }), contrasena: CLAVE });
  }
  return id;
}

const emitir = (companyId: string) =>
  incomeInvoicesService.crearIngreso({
    companyId,
    customer: { id: clientes[companyId] },
    fechaEmision: HOY,
    lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: 100, tipoIva: 21 }],
  } as CrearFacturaIngresoDTO);

const registros = (companyId: string) => prisma.verifactuRegistro.findMany({ where: { companyId }, orderBy: { numeroEnCadena: 'asc' } });
const marcar = (ids: string[], data: { estadoEnvio: string; codigoError?: string | null; descripcionError?: string | null }) =>
  prisma.verifactuRegistro.updateMany({ where: { id: { in: ids } }, data });

/** El error HTTP que lanza la promesa (o falla el test). */
async function errorDe(p: Promise<unknown>): Promise<HttpError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error('No ha lanzado');
}

beforeAll(() => {
  ca = crearCa();
});

describe('GET envios: estado por entorno', () => {
  it('sin registros: ningún entorno', async () => {
    const id = await empresa();
    expect(await estadoEnvios(id, true)).toEqual({ entornos: [], puedeReintentar: true });
  });

  it('pendientes, desde el más antiguo y nada parado; sin XML ni datos de clientes', async () => {
    const id = await empresa();
    for (let i = 0; i < 3; i++) await emitir(id);
    const rs = await registros(id);
    const r = await estadoEnvios(id, false);
    expect(r).toEqual({
      puedeReintentar: false,
      entornos: [
        {
          entorno: 'PRUEBAS',
          pendientes: 3,
          desde: rs[0].createdAt.toISOString(),
          incidenciaDesde: null,
          bloqueados: 0,
          rechazados: 0,
          conErrores: 0,
          motivoParado: null,
          codigoBloqueo: null,
          ultimoEnvioEn: null,
        },
      ],
    });
    const texto = JSON.stringify(r);
    expect(texto).not.toMatch(/CONFIDENCIAL|B12345674|<|RegistroAlta/);
  });

  it('bloqueados con el código del primero, rechazados, con errores, incidencia y último envío', async () => {
    const id = await empresa();
    for (let i = 0; i < 6; i++) await emitir(id);
    const rs = await registros(id);
    await marcar([rs[0].id], { estadoEnvio: 'ACEPTADO' });
    await marcar([rs[1].id], { estadoEnvio: 'RECHAZADO', codigoError: '1104' });
    await marcar([rs[2].id], { estadoEnvio: 'ACEPTADO_CON_ERRORES', codigoError: '2000' });
    await marcar([rs[3].id], { estadoEnvio: 'BLOQUEADO', codigoError: '4102', descripcionError: 'El XML no cumple el esquema' });
    await marcar([rs[4].id], { estadoEnvio: 'BLOQUEADO', codigoError: '4999' });
    // El sexto sigue PENDIENTE (detras de los bloqueados).
    const incidencia = new Date(Date.now() - 30 * 60_000);
    const ultimo = new Date(Date.now() - 5 * 60_000);
    await prisma.verifactuCadena.update({ where: { companyId_entorno: { companyId: id, entorno: 'PRUEBAS' } }, data: { incidenciaDesde: incidencia, ultimoEnvioEn: ultimo } });

    const [e] = (await estadoEnvios(id, true)).entornos;
    expect(e).toEqual({
      entorno: 'PRUEBAS',
      pendientes: 1,
      desde: rs[5].createdAt.toISOString(),
      incidenciaDesde: incidencia.toISOString(),
      bloqueados: 2,
      rechazados: 1,
      conErrores: 1,
      motivoParado: 'BLOQUEADO',
      codigoBloqueo: '4102',
      ultimoEnvioEn: ultimo.toISOString(),
    });
  });

  it('un bloqueo sin codigo de la AEAT (solo el faultcode) no da codigoBloqueo', async () => {
    const id = await empresa();
    await emitir(id);
    const [r] = await registros(id);
    await marcar([r.id], { estadoEnvio: 'BLOQUEADO', codigoError: 'Client', descripcionError: 'Algo sin codigo' });
    expect((await estadoEnvios(id, true)).entornos[0]).toMatchObject({ bloqueados: 1, motivoParado: 'BLOQUEADO', codigoBloqueo: null });
  });

  it('un rechazo ya corregido (corregidoPorId) no cuenta', async () => {
    const id = await empresa();
    await emitir(id);
    await emitir(id);
    const rs = await registros(id);
    await prisma.verifactuRegistro.update({ where: { id: rs[0].id }, data: { estadoEnvio: 'RECHAZADO', corregidoPorId: rs[1].id } });
    await marcar([rs[1].id], { estadoEnvio: 'ACEPTADO' });
    const [e] = (await estadoEnvios(id, false)).entornos;
    expect(e).toMatchObject({ pendientes: 0, desde: null, rechazados: 0, conErrores: 0, motivoParado: null });
  });

  it('sin certificado, y con el certificado caducado', async () => {
    const sin = await empresa({ certificado: false });
    await emitir(sin);
    expect((await estadoEnvios(sin, false)).entornos[0]).toMatchObject({ pendientes: 1, motivoParado: 'SIN_CERTIFICADO' });

    const con = await empresa();
    await emitir(con);
    const dentroDeDiezAnios = new Date(Date.now() + 10 * 365 * 86_400_000);
    expect((await estadoEnvios(con, false, dentroDeDiezAnios)).entornos[0]).toMatchObject({ pendientes: 1, motivoParado: 'CERTIFICADO_CADUCADO' });
    // Sin nada pendiente no hay nada parado.
    await marcar((await registros(con)).map((r) => r.id), { estadoEnvio: 'ACEPTADO' });
    expect((await estadoEnvios(con, false, dentroDeDiezAnios)).entornos[0].motivoParado).toBeNull();
  });

  it('PRODUCCION con el candado cerrado', async () => {
    const cfg = config.verifactu as { produccion: boolean };
    const antes = cfg.produccion;
    const id = await empresa({ produccion: true });
    try {
      cfg.produccion = false;
      await emitir(id);
      expect((await estadoEnvios(id, false)).entornos).toEqual([expect.objectContaining({ entorno: 'PRODUCCION', pendientes: 1, motivoParado: 'PRODUCCION_BLOQUEADA' })]);
      cfg.produccion = true;
      expect((await estadoEnvios(id, false)).entornos[0].motivoParado).toBeNull();
    } finally {
      cfg.produccion = antes;
    }
  });
});

describe('reintentar', () => {
  it('BLOQUEADO vuelve a PENDIENTE (solo campos de envío), con bitácora y AuditLog; lo demás no se toca', async () => {
    const id = await empresa();
    for (let i = 0; i < 4; i++) await emitir(id);
    const rs = await registros(id);
    await marcar([rs[0].id], { estadoEnvio: 'RECHAZADO', codigoError: '1104' });
    await marcar([rs[1].id, rs[2].id], { estadoEnvio: 'BLOQUEADO', codigoError: '4102', descripcionError: 'Esquema' });
    const ahora = new Date();

    expect(await reintentarEnvios(id, admins[id], ahora)).toEqual({ reactivados: 2 });
    const despues = await registros(id);
    expect(despues.map((r) => r.estadoEnvio)).toEqual(['RECHAZADO', 'PENDIENTE', 'PENDIENTE', 'PENDIENTE']);
    expect(despues[0].codigoError).toBe('1104');
    for (const r of despues.slice(1, 3)) {
      expect(r).toMatchObject({ codigoError: null, descripcionError: null, bloqueadoHasta: null });
      expect(r.proximoIntento.getTime()).toBe(ahora.getTime());
    }
    // Lo inmutable sigue igual.
    expect(despues.map((r) => [r.huella, r.numeroEnCadena, r.xml])).toEqual(rs.map((r) => [r.huella, r.numeroEnCadena, r.xml]));

    const bit = await prisma.verifactuBitacora.findMany({ where: { companyId: id, tipo: BITACORA_REINTENTO } });
    expect(bit).toHaveLength(1);
    expect(bit[0]).toMatchObject({ usuarioId: admins[id], detalle: expect.objectContaining({ reactivados: 2 }) });
    const audit = await prisma.auditLog.findMany({ where: { companyId: id, action: 'VERIFACTU_REINTENTAR' } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ userId: admins[id], resourceType: 'VERIFACTU_ENVIO' });
    expect((await estadoEnvios(id, true)).entornos[0]).toMatchObject({ bloqueados: 0, pendientes: 3, motivoParado: null, codigoBloqueo: null });
  });

  it('una vez por minuto y empresa: 429 con los segundos que faltan; pasado el minuto, otra vez', async () => {
    const id = await empresa();
    await emitir(id);
    const otra = await empresa();
    const t0 = new Date();
    expect(await reintentarEnvios(id, admins[id], t0)).toEqual({ reactivados: 0 });

    const e = await errorDe(reintentarEnvios(id, admins[id], new Date(t0.getTime() + 18_000)));
    expect(e.statusCode).toBe(429);
    expect(e.message).toBe('Acabas de reintentar el envío. Espera 42 segundos antes de volver a intentarlo.');
    expect(e.details).toMatchObject({ codigo: 'VERIFACTU_REINTENTO_RECIENTE', esperarSegundos: 42 });
    // Otra empresa no comparte el minuto.
    expect(await reintentarEnvios(otra, admins[otra], new Date(t0.getTime() + 18_000))).toEqual({ reactivados: 0 });

    await marcar((await registros(id)).map((r) => r.id), { estadoEnvio: 'BLOQUEADO', codigoError: '4102' });
    expect(await reintentarEnvios(id, admins[id], new Date(t0.getTime() + ESPERA_ENTRE_REINTENTOS_MS))).toEqual({ reactivados: 1 });
    expect(await prisma.verifactuBitacora.count({ where: { companyId: id, tipo: BITACORA_REINTENTO } })).toBe(2);
  });

  it('dos a la vez: uno reactiva y el otro recibe 429', async () => {
    const id = await empresa();
    await emitir(id);
    await emitir(id);
    await marcar((await registros(id)).map((r) => r.id), { estadoEnvio: 'BLOQUEADO', codigoError: '4102' });
    const ahora = new Date();
    const r = await Promise.allSettled([reintentarEnvios(id, admins[id], ahora), reintentarEnvios(id, admins[id], ahora)]);
    const bien = r.filter((x): x is PromiseFulfilledResult<{ reactivados: number }> => x.status === 'fulfilled');
    const mal = r.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
    expect(bien.map((x) => x.value)).toEqual([{ reactivados: 2 }]);
    expect(mal).toHaveLength(1);
    expect((mal[0].reason as HttpError).statusCode).toBe(429);
    expect(await prisma.verifactuBitacora.count({ where: { companyId: id, tipo: BITACORA_REINTENTO } })).toBe(1);
  });

  it('sin configuración de VERI*FACTU: nada que reintentar y sin rastro', async () => {
    const id = await empresa({ sinConfig: true });
    expect(await reintentarEnvios(id, admins[id])).toEqual({ reactivados: 0 });
    expect(await reintentarEnvios(id, admins[id])).toEqual({ reactivados: 0 });
    expect(await prisma.verifactuBitacora.count({ where: { companyId: id } })).toBe(0);
  });
});
