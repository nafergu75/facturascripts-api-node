/**
 * B9-1-01: el administrador global entra y ESCRIBE en una empresa desactivada.
 * companyScope solo comprueba que la empresa existe (select { id }); los demás usuarios
 * quedan fuera porque su sesión solo carga empresas activas, pero el administrador
 * global pasa y ningún servicio de escritura mira Company.isActive.
 *
 * Decisión D31: en una empresa desactivada solo se puede consultar, también el administrador
 * global. Las escrituras responden 409 (EMPRESA_DESACTIVADA); los POST que solo calculan
 * (vistas previas) siguen igual; reactivarla desde Administración devuelve la escritura.
 *
 * Por el camino real: la app entera, con el token de un administrador global.
 * Necesita MySQL. Crea un administrador global de usar y tirar (solo BD local o CI).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { rm } from 'fs/promises';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { guardarArtefacto } from '../services/registroMercantil.helpers';
import { hashPassword } from '../utils/password';
import { BD_DE_PRUEBAS, empresaDePrueba, linea, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let adminId = '';
let token = '';
const app = createApp({ limiteIp: 100_000, limiteUsuario: 100_000 });

type VerboAdmin = 'get' | 'post' | 'put' | 'patch' | 'delete';
const conToken = (verbo: VerboAdmin, url: string, cuerpo?: object): Promise<Respuesta> => {
  const r = request(app)[verbo](url).set('Authorization', `Bearer ${token}`);
  return (cuerpo === undefined ? r : r.send(cuerpo)).then((x) => ({ status: x.status, body: x.body }));
};
/** Petición del administrador global (que no es miembro de la empresa) bajo /companies/:id. */
const comoAdmin = (verbo: VerboAdmin, ruta: string, cuerpo?: object): Promise<Respuesta> => conToken(verbo, `/companies/${e.id}${ruta}`, cuerpo);
/** Petición del administrador global fuera de /companies/:id (plataforma, Registro Mercantil). */
const enRaiz = (verbo: VerboAdmin, ruta: string, cuerpo?: object): Promise<Respuesta> => conToken(verbo, ruta, cuerpo);
const borrador = () => comoAdmin('post', '/income-invoices', { customer: { id: e.clienteId }, borrador: true, lineas: [linea(100)] });
const facturas = () => prisma.incomeInvoice.count({ where: { companyId: e.id } });
const activar = (isActive: boolean) => prisma.company.update({ where: { id: e.id }, data: { isActive } });
/** Ejecuta `fn` con la empresa desactivada y la deja activa al terminar, pase lo que pase. */
async function desactivada<T>(fn: () => Promise<T>): Promise<T> {
  await activar(false);
  try {
    return await fn();
  } finally {
    await activar(true);
  }
}
const MENSAJE = 'Esta empresa está desactivada: solo se puede consultar. Reactívala desde Administración para volver a trabajar en ella.';
/** La respuesta es el corte de empresa desactivada (409 con su código y su texto). */
const esCorte = (r: Respuesta) => `${r.status} ${r.body?.details?.codigo ?? '-'}`;
const CORTE = '409 EMPRESA_DESACTIVADA';

describeBd('B9-1-01: el administrador global en una empresa desactivada', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-1-01', { planContable: true });
    const email = `b9-1-01-global-${Date.now()}${randomBytes(3).toString('hex')}@test.local`;
    const contrasena = randomBytes(18).toString('base64url');
    adminId = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(contrasena), isGlobalAdmin: true } })).id;
    token = (await authService.login({ email, password: contrasena })).token;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
    // Los ficheros de mentira de la prueba de los cargadores del Registro Mercantil (almacén local).
    await rm(`storage/registro-mercantil/${e.id}`, { recursive: true, force: true });
    const bruto = new PrismaClient();
    try {
      await bruto.auditLog.deleteMany({ where: { userId: adminId } });
      await bruto.user.deleteMany({ where: { id: adminId } });
    } finally {
      await bruto.$disconnect();
    }
  }, 120_000);

  it('control: con la empresa activa, el administrador global crea un borrador (201)', async () => {
    const r = await borrador();
    expect(r.status).toBe(201);
    expect(await facturas()).toBe(1);
  });

  it('control: con la empresa desactivada, el administrador global sigue pudiendo consultarla (200)', async () => {
    await activar(false);
    try {
      expect((await comoAdmin('get', '/income-invoices')).status).toBe(200);
    } finally {
      await activar(true);
    }
  });

  // Decisión D31 del propietario: en una empresa desactivada solo se puede consultar,
  // también el administrador global. El corte va por permiso de escritura (authorize).
  it('con la empresa desactivada, el administrador global NO crea documentos en ella', async () => {
    const antes = await facturas();
    await desactivada(async () => {
      const r = await borrador();
      expect(esCorte(r)).toBe(CORTE);
      expect(r.body.message).toBe(MENSAJE);
      expect(await facturas()).toBe(antes);
    });
  });

  it('con la empresa desactivada, las escrituras responden 409 y no dejan nada en la base', async () => {
    const factura = await prisma.incomeInvoice.findFirstOrThrow({ where: { companyId: e.id }, select: { id: true, estado: true } });
    // En texto: los importes son Decimal y dos lecturas iguales no pasan toEqual como objetos.
    const foto = async () => JSON.stringify({
      clientes: await prisma.customer.findMany({ where: { companyId: e.id }, orderBy: { id: 'asc' } }),
      factura: await prisma.incomeInvoice.findUnique({ where: { id: factura.id } }),
      ajustes: await prisma.ajustesFacturacion.findMany({ where: { companyId: e.id } }),
      series: await prisma.invoiceSeries.count({ where: { companyId: e.id } }),
      auditoria: await prisma.auditLog.count({ where: { companyId: e.id } }),
    });
    const antes = await foto();
    await desactivada(async () => {
      const respuestas = {
        'POST /clientes': await comoAdmin('post', '/clientes', { nombreFiscal: 'No Debe Existir SL', nifCif: 'B30000004' }),
        'PUT /clientes/:id': await comoAdmin('put', `/clientes/${e.clienteId}`, { nombreFiscal: 'Nombre Cambiado SL' }),
        'DELETE /clientes/:id': await comoAdmin('delete', `/clientes/${e.clienteId}`),
        'PATCH /income-invoices/:id/status': await comoAdmin('patch', `/income-invoices/${factura.id}/status`, { estado: 'ANULADA' }),
        'DELETE /income-invoices/:id': await comoAdmin('delete', `/income-invoices/${factura.id}`),
        'PUT /ajustes-facturacion': await comoAdmin('put', '/ajustes-facturacion', {}),
        'POST /series': await comoAdmin('post', '/series', { codigo: 'ZZ', nombre: 'No debe existir' }),
        'PUT /legal-config': await comoAdmin('put', '/legal-config', { denominacion: 'Otra' }),
      };
      expect(Object.fromEntries(Object.entries(respuestas).map(([k, r]) => [k, esCorte(r)]))).toEqual(Object.fromEntries(Object.keys(respuestas).map((k) => [k, CORTE])));
    });
    expect(await foto()).toBe(antes);
  });

  it('con la empresa desactivada, Carmen no atiende ni guarda nada (409)', async () => {
    const guardado = async () => ({
      sesiones: await prisma.chatSession.count({ where: { companyId: e.id } }),
      llamadasIA: await prisma.carmenLlamadaIA.count({ where: { companyId: e.id } }),
    });
    const antes = await guardado();
    await desactivada(async () => {
      // Cuerpo vacío a propósito: si el corte faltara, Carmen respondería 400 sin llegar a la IA.
      expect(esCorte(await comoAdmin('post', '/chat-assistant', {}))).toBe(CORTE);
      expect(esCorte(await comoAdmin('post', '/chat-assistant/mensajes/no-existe/valoracion', { valoracion: 1 }))).toBe(CORTE);
      expect(esCorte(await comoAdmin('delete', '/chat-assistant/no-existe'))).toBe(CORTE);
      // Consultar lo que ya había sigue funcionando.
      expect((await comoAdmin('get', '/chat-assistant/sesiones')).status).toBe(200);
    });
    expect(await guardado()).toEqual(antes);
  });

  // Los POST que solo calculan no se cortan: responden lo mismo que con la empresa activa.
  // Se compara activa contra desactivada (no se fija un número: sin fichero varias dan 400).
  it('con la empresa desactivada, las vistas previas y los cálculos responden igual que con la empresa activa', async () => {
    const saldos = [
      { codigo: '572', nombre: 'Bancos', saldo: 100 },
      { codigo: '100', nombre: 'Capital social', saldo: -100 },
    ];
    const calculos: Array<[string, object]> = [
      ['/ajustes-fiscales/vista-previa', {}],
      ['/income-invoices/sugerir-operacion', {}],
      ['/impuestos/generate-pdf', {}],
      ['/puesta-en-marcha/apertura/vista-previa', { ejercicio: 2026, cuentas: saldos }],
      ['/puesta-en-marcha/diario/vista-previa', {}],
      ['/puesta-en-marcha/comparativo/vista-previa', { ejercicio: 2025, cuentas: saldos }],
      ['/puesta-en-marcha/plan/vista-previa', {}],
      ['/nominas/importar/vista-previa', {}],
      ['/conciliacion/proponer?ejercicio=2026', []],
      ['/usuarios/comprobar-correo', { email: 'nadie-b9-1-01@test.local' }],
    ];
    const pasada = async () => {
      const salida: Record<string, string> = {};
      for (const [ruta, cuerpo] of calculos) {
        const r = await comoAdmin('post', ruta, cuerpo);
        salida[ruta] = `${r.status} ${r.body?.details?.codigo ?? '-'} ${JSON.stringify(r.body?.data ?? null).length}`;
      }
      return salida;
    };
    const activa = await pasada();
    const inactiva = await desactivada(pasada);
    expect(inactiva).toEqual(activa);
    expect(Object.values(inactiva).filter((v) => v.includes('EMPRESA_DESACTIVADA'))).toEqual([]);
    // La comparación no es de 400 contra 400 en todas: al menos estas calculan de verdad.
    for (const ruta of ['/puesta-en-marcha/apertura/vista-previa', '/puesta-en-marcha/comparativo/vista-previa', '/conciliacion/proponer?ejercicio=2026', '/usuarios/comprobar-correo']) {
      expect(`${ruta} ${inactiva[ruta].split(' ')[0]}`).toBe(`${ruta} 200`);
    }
  });

  it('con la empresa desactivada, una consulta con permiso de administrador sigue funcionando (GET /usuarios, 200)', async () => {
    await desactivada(async () => {
      expect((await comoAdmin('get', '/usuarios')).status).toBe(200);
      expect((await comoAdmin('get', '/clientes')).status).toBe(200);
    });
  });

  it('el administrador global reactiva la empresa desde Administración y vuelve a escribir en ella', async () => {
    const antes = await facturas();
    try {
      expect((await enRaiz('patch', `/admin/empresas/${e.id}`, { activa: false })).status).toBe(200);
      expect(esCorte(await borrador())).toBe(CORTE);
      expect(await facturas()).toBe(antes);
      expect((await enRaiz('patch', `/admin/empresas/${e.id}`, { activa: true })).status).toBe(200);
      expect((await borrador()).status).toBe(201);
      expect(await facturas()).toBe(antes + 1);
    } finally {
      await activar(true);
    }
  });

  // Registro Mercantil: rutas sin empresa en la URL (no pasan por companyScope).
  it('Registro Mercantil: con la empresa desactivada se consulta pero no se escribe', async () => {
    const fy = await prisma.fiscalYear.create({ data: { companyId: e.id, label: '2025', fechaInicio: '2025-01-01', fechaFin: '2025-12-31' } });
    const lecturaActiva = await enRaiz('get', `/fiscal-years/${fy.id}/deadlines`);
    expect(lecturaActiva.status).toBe(200);
    await desactivada(async () => {
      expect((await enRaiz('get', `/fiscal-years/${fy.id}/deadlines`)).status).toBe(200);
      expect((await enRaiz('get', `/fiscal-years/${fy.id}/books`)).status).toBe(200);
      expect(esCorte(await enRaiz('put', `/fiscal-years/${fy.id}/fechas-cuentas`, { fechaFormulacion: '2026-03-01' }))).toBe(CORTE);
      expect(esCorte(await enRaiz('put', `/fiscal-years/${fy.id}/memoria`, { notas: {} }))).toBe(CORTE);
      expect(esCorte(await enRaiz('post', `/fiscal-years/${fy.id}/books/generate`, {}))).toBe(CORTE);
    });
    const despues = await prisma.fiscalYear.findUniqueOrThrow({ where: { id: fy.id } });
    expect({ formulacion: despues.fechaFormulacion, memoria: despues.memoriaNotas, libros: await prisma.legalBook.count({ where: { fiscalYearId: fy.id } }) }).toEqual({ formulacion: null, memoria: null, libros: 0 });
    // Con la empresa activa, la misma escritura no se corta.
    expect(esCorte(await enRaiz('put', `/fiscal-years/${fy.id}/fechas-cuentas`, { fechaFormulacion: '2026-03-01' }))).not.toBe(CORTE);
  });

  // Los otros tres cargadores del Registro Mercantil (:bookId, :packageId y :id de cuentas anuales)
  // comparten la función del de :fyId, pero cada uno se registra por separado: si alguien separa
  // uno y olvida la marca, sus escrituras volverían a entrar en una empresa desactivada.
  it('Registro Mercantil: los cargadores de :bookId, :packageId y :id también dejan consultar y cortan la escritura', async () => {
    const fy = await prisma.fiscalYear.create({ data: { companyId: e.id, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'CLOSED' } });
    const fichero = (nombre: string) => guardarArtefacto(e.id, fy.id, nombre, Buffer.from('%PDF-1.4 fichero de mentira b9-1-01'));
    const comun = { companyId: e.id, fiscalYearId: fy.id, hash: 'no-es-una-huella' };
    const libro = await prisma.legalBook.create({ data: { ...comun, type: 'DIARIO', filePath: await fichero('libro-DIARIO.pdf') } });
    const expediente = await prisma.legalizationPackage.create({ data: { ...comun, zipPath: await fichero('expediente.zip') } });
    const cuentas = await prisma.annualAccounts.create({ data: { ...comun, filePath: await fichero('cuentas.pdf'), status: 'READY' } });
    const borradorCuentas = await prisma.annualAccounts.create({ data: { ...comun, filePath: await fichero('cuentas-borrador.pdf'), status: 'DRAFT', version: 2 } });

    const lecturas = async () => ({
      'GET /books/:bookId/download': (await enRaiz('get', `/books/${libro.id}/download`)).status,
      'GET /legalization-packages/:packageId/download': (await enRaiz('get', `/legalization-packages/${expediente.id}/download`)).status,
      'GET /annual-accounts/:id/download': (await enRaiz('get', `/annual-accounts/${cuentas.id}/download`)).status,
    });
    const presentacion = { filedAt: '2025-06-30', registryEntryNumber: '1/2025/1' };
    // :bookId no tiene ruta de escritura (solo la descarga): sus escrituras van por :fyId, ya probado arriba.
    const escrituras = async () => ({
      'PATCH /legalization-packages/:packageId': esCorte(await enRaiz('patch', `/legalization-packages/${expediente.id}`, { ...presentacion, registryOffice: 'Valencia' })),
      'POST /legalization-packages/:packageId/diligence': esCorte(await enRaiz('post', `/legalization-packages/${expediente.id}/diligence`, { contenidoBase64: Buffer.from('%PDF-1.4 diligencia').toString('base64') })),
      'POST /annual-accounts/:id/filing': esCorte(await enRaiz('post', `/annual-accounts/${cuentas.id}/filing`, presentacion)),
      'POST /annual-accounts/:id/resolution': esCorte(await enRaiz('post', `/annual-accounts/${cuentas.id}/resolution`, { status: 'APROBADO' })),
      'POST /annual-accounts/:id/forzar-lista': esCorte(await enRaiz('post', `/annual-accounts/${borradorCuentas.id}/forzar-lista`, { confirmo: true })),
    });
    const foto = async () => JSON.stringify({
      libro: await prisma.legalBook.findUnique({ where: { id: libro.id } }),
      expediente: await prisma.legalizationPackage.findUnique({ where: { id: expediente.id } }),
      cuentas: await prisma.annualAccounts.findMany({ where: { fiscalYearId: fy.id }, orderBy: { version: 'asc' } }),
    });
    const todasLeen = { 'GET /books/:bookId/download': 200, 'GET /legalization-packages/:packageId/download': 200, 'GET /annual-accounts/:id/download': 200 };

    // Control: con la empresa activa, las tres descargas funcionan.
    expect(await lecturas()).toEqual(todasLeen);
    const antes = await foto();
    await desactivada(async () => {
      expect(await lecturas()).toEqual(todasLeen);
      const cortes = await escrituras();
      expect(cortes).toEqual(Object.fromEntries(Object.keys(cortes).map((k) => [k, CORTE])));
    });
    expect(await foto()).toBe(antes);
    // Control: con la empresa activa, ninguna de esas escrituras se corta por empresa desactivada.
    expect(Object.values(await escrituras()).filter((v) => v === CORTE)).toEqual([]);
  });

  // No cambia con D31: un usuario de la empresa (aunque sea su administrador) se queda sin acceso.
  it('control: un usuario normal de la empresa desactivada sigue sin acceso, tampoco para consultar (403)', async () => {
    await desactivada(async () => {
      expect((await e.pide('get', '/income-invoices')).status).toBe(403);
      expect((await e.pide('post', '/clientes', { nombreFiscal: 'No Debe Existir SL', nifCif: 'B30000004' })).status).toBe(403);
    });
    expect((await e.pide('get', '/income-invoices')).status).toBe(200);
  });
});
