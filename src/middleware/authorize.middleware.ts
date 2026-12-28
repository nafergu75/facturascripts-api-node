import { RequestHandler } from 'express';
import { conflict, forbidden, unauthorized } from '../utils/http-errors';
import { autorizado } from '../services/rbac.service';

/**
 * Middleware de autorizacion por permiso. Deriva los permisos de los roles del
 * usuario y exige el permiso indicado. Los roles y el modo administrador son
 * los ACTUALES de la BD: authMiddleware sustituye con ellos lo que traia el JWT.
 *
 * Uso: router.post('/', authorize('contabilidad:write'), handler)
 * Con varios permisos basta con tener UNO: authorize('compras:write', 'ventas:write').
 *
 * Empresa desactivada (D31): solo se puede consultar, tambien el administrador
 * global (el unico que entra en ella). Quien tiene el permiso recibe 409
 * EMPRESA_DESACTIVADA si la ruta ESCRIBE. Una ruta escribe cuando no es GET y
 * ninguno de sus permisos es de lectura (':read'); las que usan POST con un
 * permiso de escritura pero solo calculan (vistas previas) se marcan con
 * soloCalculo(authorize('...')). El corte vive aqui: una ruta de empresa sin
 * authorize tiene que llevar soloConsultaSiDesactivada o se queda sin el.
 * La lista de rutas y su clasificacion: tests/empresa-desactivada-rutas.test.ts.
 */
const METODOS_DE_CONSULTA = new Set(['GET', 'HEAD', 'OPTIONS']);

const errorEmpresaDesactivada = () =>
  conflict('Esta empresa está desactivada: solo se puede consultar. Reactívala desde Administración para volver a trabajar en ella.', {
    codigo: 'EMPRESA_DESACTIVADA',
  });

export function authorize(...permisosNecesarios: string[]): RequestHandler {
  if (permisosNecesarios.length === 0) throw new Error('authorize() necesita al menos un permiso.');
  return (req, _res, next) => {
    if (!req.user) return next(unauthorized('Usuario no autenticado.'));

    // Misma regla que Carmen (rbac.service, cubrePermisos): 'admin:global' es
    // EXCLUSIVO del admin global de plataforma (el comodin de rol no lo concede);
    // el admin global tiene acceso a todo lo demas; y en rutas de empresa cuentan
    // solo los roles en ESA empresa (tokens antiguos: la lista general).
    if (autorizado(req.user, req.companyId, permisosNecesarios)) {
      const escribe = !METODOS_DE_CONSULTA.has(req.method) && !req.soloCalculo && !permisosNecesarios.some((p) => p.endsWith(':read'));
      return next(req.empresaDesactivada && escribe ? errorEmpresaDesactivada() : undefined);
    }
    if (permisosNecesarios.length === 1 && permisosNecesarios[0] === 'admin:global') {
      return next(forbidden('Esto solo lo puede hacer un administrador global de la plataforma.'));
    }
    // Texto para la persona, sin codigos; los codigos van en details para el frontend.
    return next(
      forbidden('No tienes permiso para esto en esta empresa. Si lo necesitas, pídeselo al administrador.', { permisos: permisosNecesarios }),
    );
  };
}

/**
 * Marca una ruta que usa POST con un permiso de escritura pero NO guarda nada
 * (vistas previas, propuestas): sigue funcionando en una empresa desactivada.
 * Envuelve a authorize para que el permiso se siga leyendo en la propia ruta:
 * router.post('/vista-previa', soloCalculo(authorize('contabilidad:write')), handler).
 * Antes de marcar una ruta hay que leer su controlador y su servicio enteros.
 */
export function soloCalculo(permiso: RequestHandler): RequestHandler {
  return (req, res, next) => {
    req.soloCalculo = true;
    return permiso(req, res, next);
  };
}

/**
 * Para las rutas de empresa que escriben y no llevan authorize (Carmen):
 * en una empresa desactivada responden 409 en vez de atender.
 */
export const soloConsultaSiDesactivada: RequestHandler = (req, _res, next) =>
  next(req.empresaDesactivada && !METODOS_DE_CONSULTA.has(req.method) ? errorEmpresaDesactivada() : undefined);
