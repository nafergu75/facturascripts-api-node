import { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { forbidden, unauthorized } from '../utils/http-errors';
import { MENSAJE_PROVISIONAL_CADUCADA } from '../utils/password';
import { mismaHuella, sesionDeBd } from '../services/auth.service';
import type { AuthUser } from '../types/express';

/** Lee y valida el JWT del header. Devuelve el usuario del token o el error a devolver. */
function usuarioDelToken(header: string): AuthUser | Error {
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return unauthorized('Falta el token Bearer en el header Authorization.');
  }

  let payload: jwt.JwtPayload;
  try {
    // Solo con el atajo de desarrollo activado de forma explicita
    // (NODE_ENV=development + ALLOW_INSECURE_DEV_AUTH=1) se aceptan tokens
    // sin firma valida, para probar con tokens dummy del frontend.
    if (config.allowInsecureDevAuth) {
      try {
        payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
      } catch {
        // Atajo de desarrollo: decodifica sin validar firma
        const decoded = jwt.decode(token);
        if (!decoded || typeof decoded !== 'object') return unauthorized('Token invalido o no decodificable.');
        payload = decoded as jwt.JwtPayload;
      }
    } else {
      // Modo normal: validacion estricta de la firma
      payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    }
  } catch {
    return unauthorized('Token JWT invalido o expirado.');
  }

  // Un refresh token solo sirve para /auth/refresh, nunca como token de acceso.
  if (payload.type === 'refresh') return unauthorized('Usa el token de acceso, no el de refresco.');
  if (!payload.sub && !payload.userId) return unauthorized('Payload de token invalido.');

  return {
    userId: String(payload.sub ?? payload.userId),
    email: payload.email as string | undefined,
    roles: (payload.roles as string[] | undefined) ?? [],
    rolesPorEmpresa: payload.rolesPorEmpresa as Record<string, string[]> | undefined,
    companies: ((payload.companies as Array<string | number> | undefined) ?? []).map(String),
    esAdminGlobal: payload.esAdminGlobal === true,
    empresaSeleccionada: payload.empresaSeleccionada as string | undefined,
    huellaContrasena: typeof payload.pwd === 'string' ? payload.pwd : undefined,
    sid: typeof payload.sid === 'string' ? payload.sid : undefined,
  };
}

/** details.codigo del 403 de la contrasena provisional (el frontend lleva a cambiarla). */
export const CODIGO_CAMBIO_CONTRASENA = 'CAMBIO_CONTRASENA_OBLIGATORIO';

const errorProvisional = () =>
  forbidden('Antes de seguir tienes que poner una contraseña tuya.', { codigo: CODIGO_CAMBIO_CONTRASENA });

/**
 * Valida el JWT del header `Authorization: Bearer <token>` y puebla req.user.
 *
 * El token dura 24 h y solo "recuerda" como estaba el usuario al entrar. Por
 * eso, ademas de la firma, se mira la BD en cada peticion y se usa lo que dice
 * ella, no el token:
 * - usuario desactivado o borrado -> 401 al momento;
 * - sesion cerrada (POST /auth/logout revoca su `sid`) -> 401 al momento;
 * - contrasena cambiada desde que se emitio el token (huella `pwd`) -> 401;
 * - empresas, rol y permisos (tambien los personalizados) en cada empresa y
 *   modo administrador global: los ACTUALES. Quitar un acceso, bajar un rol,
 *   recortar un permiso o quitar el modo administrador surte efecto en la
 *   siguiente peticion; dar un acceso o un permiso, tambien, sin volver a entrar;
 * - contrasena provisional (la puso un administrador) -> 403 con
 *   details.codigo = CAMBIO_CONTRASENA_OBLIGATORIO en todo salvo GET /auth/me y
 *   POST /auth/cambiar-contrasena. Se comprueba DESPUES de lo anterior: un
 *   token viejo sigue dando 401, no 403;
 * - contrasena provisional caducada -> 401 en todo, tambien en esas dos: la
 *   sesion se cierra y al volver a entrar el login explica que pida otra.
 *
 * companyScope y authorize trabajan despues con estos datos frescos.
 */
function crearAuthMiddleware(permitirProvisional: boolean): RequestHandler {
  return (req, _res, next) => {
    // Algunas rutas repiten authMiddleware en linea: si esta peticion ya se
    // contrasto con la BD, ni se repite la consulta ni se pisan los datos frescos
    // con los del token. El bloqueo de la contrasena provisional se aplica igual.
    if (req.user?.sesionVerificada) {
      if (req.user.debeCambiarContrasena && !permitirProvisional) return next(errorProvisional());
      return next();
    }

    const delToken = usuarioDelToken(req.header('authorization') ?? '');
    if (delToken instanceof Error) return next(delToken);

    sesionDeBd(delToken.userId, delToken.sid)
      .then((bd) => {
        if (!bd) {
          // Atajo de desarrollo: tokens dummy de usuarios que no estan en la BD.
          if (config.allowInsecureDevAuth) {
            req.user = delToken;
            return next();
          }
          return next(unauthorized('Tu usuario ya no existe. Inicia sesión de nuevo.'));
        }
        if (bd.cerrada) return next(unauthorized('Has cerrado esta sesión. Inicia sesión de nuevo.'));
        if (!bd.activo) return next(unauthorized('Tu usuario está desactivado. Habla con el administrador de la plataforma.'));
        // Todo token de acceso lleva la huella de la contrasena (`pwd`), que sale del
        // hash guardado en la BD. Sin ella no vale (AUT-12): quien solo tenga el
        // JWT_SECRET no puede fabricar un token de otro usuario, le falta su hash.
        if (delToken.huellaContrasena === undefined) {
          return next(unauthorized('La sesión es antigua. Inicia sesión de nuevo.'));
        }
        if (!mismaHuella(delToken.huellaContrasena, bd.huellaContrasena)) {
          return next(unauthorized('Tu contraseña ha cambiado. Inicia sesión de nuevo con la nueva.'));
        }
        if (bd.provisionalCaducada) return next(unauthorized(MENSAJE_PROVISIONAL_CADUCADA));
        req.user = {
          ...delToken,
          esAdminGlobal: bd.esAdminGlobal,
          companies: bd.companies,
          roles: bd.roles,
          rolesPorEmpresa: bd.rolesPorEmpresa,
          permisosPorEmpresa: bd.permisosPorEmpresa,
          debeCambiarContrasena: bd.debeCambiarContrasena,
          sesionVerificada: true,
        };
        // El bloqueo sale de la BD, no del token: vale igual para tokens con o
        // sin huella y para los de /auth/refresh o /auth/dev-login.
        if (bd.debeCambiarContrasena && !permitirProvisional) return next(errorProvisional());
        return next();
      })
      .catch(next);
  };
}

/** Para todas las rutas: con contrasena provisional, 403 CAMBIO_CONTRASENA_OBLIGATORIO. */
export const authMiddleware: RequestHandler = crearAuthMiddleware(false);

/** Solo GET /auth/me y POST /auth/cambiar-contrasena: dejan pasar la contrasena provisional. */
export const authMiddlewarePermitiendoProvisional: RequestHandler = crearAuthMiddleware(true);
