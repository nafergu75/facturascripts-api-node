import 'express';

export interface AuthUser {
  userId: string;
  email?: string;
  /** Roles del usuario en TODAS sus empresas (union). Solo para tokens antiguos y rutas sin empresa. */
  roles: string[];
  /** Roles por empresa: authorize usa los de la empresa de la ruta (req.companyId). */
  rolesPorEmpresa?: Record<string, string[]>;
  /** Ids de las empresas a las que el usuario tiene acceso. */
  companies: string[];
  /** Admin global de plataforma: acceso a todas las empresas + administracion. */
  esAdminGlobal?: boolean;
  /** Empresa seleccionada en el login (si se envio empresaCodigo). */
  empresaSeleccionada?: string;
  /** Huella de la contrasena con la que se emitio el token (claim `pwd`). */
  huellaContrasena?: string;
  /** Id de la sesion del token (logout la revoca). */
  sid?: string;
  /** Permisos efectivos por empresa, calculados en authMiddleware con permisosDeAcceso (BD). */
  permisosPorEmpresa?: Record<string, string[]>;
  /** true: contrasena provisional; solo puede usar /auth/me y /auth/cambiar-contrasena. */
  debeCambiarContrasena?: boolean;
  /**
   * true cuando authMiddleware ya ha cambiado lo que decia el token por lo que
   * dice la BD (activo, empresas, roles y modo administrador actuales).
   */
  sesionVerificada?: boolean;
  [key: string]: unknown;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      companyId?: string;
      /**
       * true cuando la empresa de la peticion esta desactivada (D31): solo se puede
       * consultar. La ponen companyScope y las rutas del Registro Mercantil; solo le
       * llega al administrador global, porque los demas usuarios no entran en ella.
       */
      empresaDesactivada?: boolean;
      /** true en las rutas marcadas con soloCalculo(): usan POST pero no guardan nada. */
      soloCalculo?: boolean;
    }
  }
}
