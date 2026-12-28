jest.mock('../config/database', () => ({
  prisma: { company: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => 
    where.id === 'NO-EXISTE' ? null : where.id === 'DESACTIVADA' ? { id: where.id, isActive: false } : where.id === 'ACTIVA' ? { id: where.id, isActive: true } : { id: where.id },
  ) } },
}));

import * as autorizacion from '../middleware/authorize.middleware';
import { authorize } from '../middleware/authorize.middleware';
import { companyScope } from '../middleware/companyScope.middleware';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { AuthUser } from '../types/express';

function correr(mw: ReturnType<typeof authorize> | typeof companyScope, user: AuthUser | undefined, params: Record<string, string> = {}) {
  const req = { user, params, query: {}, body: {} } as never;
  let err: { statusCode?: number } | undefined;
  const res = {} as never;
  const next = (e?: unknown) => { err = e as { statusCode?: number } | undefined; };
  (mw as (r: never, s: never, n: typeof next) => void)(req, res, next);
  return { req: req as { companyId?: string }, err };
}

const global: AuthUser = { userId: 'g', roles: [], companies: [], esAdminGlobal: true };
const adminEmpresa: AuthUser = { userId: 'a', roles: ['admin'], companies: ['1'], esAdminGlobal: false };
const contable: AuthUser = { userId: 'c', roles: ['contable'], companies: ['1'], esAdminGlobal: false };

describe('Multiempresa - authorize(admin:global)', () => {
  it('admin global pasa', () => {
    expect(correr(authorize('admin:global'), global).err).toBeUndefined();
  });
  it('admin de empresa (rol admin) NO pasa a admin:global', () => {
    expect(correr(authorize('admin:global'), adminEmpresa).err?.statusCode).toBe(403);
  });
  it('admin global pasa cualquier permiso normal', () => {
    expect(correr(authorize('contabilidad:write'), global).err).toBeUndefined();
  });
  it('contable no pasa ventas:write pero si contabilidad:read', () => {
    expect(correr(authorize('ventas:write'), contable).err?.statusCode).toBe(403);
    expect(correr(authorize('contabilidad:read'), contable).err).toBeUndefined();
  });
});

/** companyScope comprueba en la BD las empresas del admin global: espera a que llame a next. */
function correrAsync(user: AuthUser, params: Record<string, string>) {
  const req = { user, params, query: {}, body: {} } as never;
  return new Promise<{ req: { companyId?: string }; err?: { statusCode?: number } }>((resolve) => {
    companyScope(req, {} as never, (e?: unknown) => resolve({ req, err: e as { statusCode?: number } | undefined }));
  });
}

describe('Multiempresa - companyScope', () => {
  it('admin global accede a una empresa que NO esta en su token, si existe', async () => {
    const { req, err } = await correrAsync(global, { companyId: '99' });
    expect(err).toBeUndefined();
    expect(req.companyId).toBe('99');
  });
  it('admin global recibe 404 en una empresa que no existe', async () => {
    const { err } = await correrAsync(global, { companyId: 'NO-EXISTE' });
    expect(err?.statusCode).toBe(404);
  });
  it('usuario normal NO accede a empresa ajena', () => {
    expect(correr(companyScope, contable, { companyId: '99' }).err?.statusCode).toBe(403);
  });
  it('usuario normal accede a su empresa', () => {
    expect(correr(companyScope, contable, { companyId: '1' }).err).toBeUndefined();
  });
});

// D31: en una empresa desactivada solo se puede consultar, también el administrador global.
describe('Empresa desactivada - companyScope la marca', () => {
  type ReqMarcada = { companyId?: string; empresaDesactivada?: boolean };
  it('el administrador global entra, y la peticion queda marcada como de empresa desactivada', async () => {
    const { req, err } = await correrAsync(global, { companyId: 'DESACTIVADA' });
    expect(err).toBeUndefined();
    expect(req.companyId).toBe('DESACTIVADA');
    expect((req as ReqMarcada).empresaDesactivada).toBe(true);
  });
  it('una empresa activa, o un simulacro que no trae isActive, no se marca', async () => {
    expect(((await correrAsync(global, { companyId: 'ACTIVA' })).req as ReqMarcada).empresaDesactivada).toBeUndefined();
    expect(((await correrAsync(global, { companyId: '99' })).req as ReqMarcada).empresaDesactivada).toBeUndefined();
  });
});

describe('Empresa desactivada - authorize corta las escrituras', () => {
  type Handler = ReturnType<typeof authorize>;
  type Err = { statusCode?: number; message?: string; details?: { codigo?: string } } | undefined;
  /** Pasa una peticion del administrador global por el middleware y devuelve el error (o undefined). */
  const pasar = (mw: Handler, method: string, extra: Record<string, unknown> = { empresaDesactivada: true }): Err => {
    let err: Err;
    mw({ user: global, companyId: 'DESACTIVADA', method, params: {}, query: {}, body: {}, ...extra } as never, {} as never, ((e?: unknown) => { err = e as Err; }) as never);
    return err;
  };
  // Los dos ayudantes nuevos, por nombre: si no existen la prueba falla, no revienta el fichero.
  const { soloCalculo, soloConsultaSiDesactivada } = autorizacion as unknown as { soloCalculo?: (h: Handler) => Handler; soloConsultaSiDesactivada?: Handler };

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s con permiso de escritura: 409 EMPRESA_DESACTIVADA', (metodo) => {
    for (const mw of [authorize('ventas:write'), authorize('admin:empresa'), authorize('config:write'), authorize('compras:write', 'contabilidad:write')]) {
      const err = pasar(mw, metodo);
      expect(`${err?.statusCode} ${err?.details?.codigo}`).toBe('409 EMPRESA_DESACTIVADA');
      expect(err?.message).toBe('Esta empresa está desactivada: solo se puede consultar. Reactívala desde Administración para volver a trabajar en ella.');
    }
  });
  it('las consultas pasan: GET con cualquier permiso', () => {
    for (const metodo of ['GET', 'HEAD', 'OPTIONS']) {
      expect(pasar(authorize('ventas:write'), metodo)).toBeUndefined();
      expect(pasar(authorize('admin:empresa'), metodo)).toBeUndefined();
    }
  });
  it('un POST que pide un permiso de lectura pasa (vistas previas con permiso de lectura)', () => {
    expect(pasar(authorize('impuestos:read'), 'POST')).toBeUndefined();
    expect(pasar(authorize('compras:read', 'compras:write'), 'POST')).toBeUndefined();
  });
  it('un POST marcado como solo calculo pasa, pero sigue pidiendo su permiso', () => {
    expect(typeof soloCalculo).toBe('function');
    expect(pasar(soloCalculo!(authorize('contabilidad:write')), 'POST')).toBeUndefined();
    // La marca no regala el permiso: a quien no lo tiene, 403 como siempre.
    const next = jest.fn();
    soloCalculo!(authorize('contabilidad:write'))({ user: { ...contable, roles: ['ventas'] }, companyId: '1', method: 'POST' } as never, {} as never, next);
    expect((next.mock.calls[0][0] as Err)?.statusCode).toBe(403);
  });
  it('con la empresa activa nada cambia', () => {
    for (const metodo of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(pasar(authorize('ventas:write'), metodo, {})).toBeUndefined();
  });
  // Las rutas de plataforma (/admin) no pasan por companyScope ni por el cargador del Registro
  // Mercantil: su peticion llega SIN la marca y por eso se puede reactivar la empresa. Lo que
  // las deja escribir es que no llevan la marca, no el permiso 'admin:global': con la marca,
  // authorize cortaria igual. (Ojo: el tercer argumento de pasar() SUSTITUYE al valor por
  // defecto, asi que aqui la marca se pone o se quita a proposito en cada llamada.)
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('rutas de plataforma (sin empresa), %s: sin la marca admin:global escribe; con la marca se cortaria', (metodo) => {
    // Sin la marca (ausente, undefined o false): pasa. Falla si authorize cortase por metodo o por permiso sin mirarla.
    for (const sinMarca of [{}, { empresaDesactivada: undefined }, { empresaDesactivada: false }]) {
      expect(pasar(authorize('admin:global'), metodo, { companyId: undefined, ...sinMarca })).toBeUndefined();
      expect(pasar(authorize('admin:global'), metodo, sinMarca)).toBeUndefined();
    }
    // Con la marca y un permiso que no es de lectura: 409, tambien con 'admin:global' y sin empresa en la peticion.
    for (const extra of [{ empresaDesactivada: true }, { empresaDesactivada: true, companyId: undefined }]) {
      const err = pasar(authorize('admin:global'), metodo, extra);
      expect(`${err?.statusCode} ${err?.details?.codigo}`).toBe('409 EMPRESA_DESACTIVADA');
    }
  });
  it('las rutas de plataforma (/admin) se montan antes de companyScope y no usan ni companyScope ni el cargador del Registro Mercantil', () => {
    const leer = (ruta: string) => readFileSync(join(__dirname, '..', 'routes', ruta), 'utf-8');
    const indice = leer('index.ts');
    const montajeAdmin = indice.indexOf("router.use('/admin', adminRoutes);");
    const montajeScope = indice.indexOf('scoped.use(companyScope);');
    expect(montajeAdmin).toBeGreaterThan(-1);
    expect(montajeScope).toBeGreaterThan(montajeAdmin);
    // La marca solo se pone en dos sitios: companyScope y el cargador del Registro Mercantil.
    expect(leer('admin.routes.ts')).not.toMatch(/companyScope|empresaDelRecurso|empresaDesactivada/);
  });
  it('soloConsultaSiDesactivada (rutas sin authorize, como Carmen): 409 al escribir, y deja consultar', () => {
    expect(typeof soloConsultaSiDesactivada).toBe('function');
    const err = pasar(soloConsultaSiDesactivada!, 'POST');
    expect(`${err?.statusCode} ${err?.details?.codigo}`).toBe('409 EMPRESA_DESACTIVADA');
    expect(pasar(soloConsultaSiDesactivada!, 'DELETE')?.statusCode).toBe(409);
    expect(pasar(soloConsultaSiDesactivada!, 'GET')).toBeUndefined();
    expect(pasar(soloConsultaSiDesactivada!, 'POST', {})).toBeUndefined();
  });
});
