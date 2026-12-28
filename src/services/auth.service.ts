import jwt from 'jsonwebtoken';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { config } from '../config/env';
import { prisma, type TransaccionBD } from '../config/database';
import {
  contrasenaProvisionalCaducada,
  hashPassword,
  MENSAJE_PROVISIONAL_CADUCADA,
  verificarContraFicticio,
  verificarYMigrar,
  verifyPassword,
} from '../utils/password';
import { badRequest, conflict, unauthorized } from '../utils/http-errors';
import { permisosPorEmpresaDe, personalizadoPorEmpresaDe } from './rbac.service';
import { conCampo, validarContrasena } from './admin.service';
import { registrarAuditoria, registrarAuditoriaEnTransaccion } from './auditoria.service';
import {
  CAMBIO_USUARIO,
  DefinicionLimite,
  devolverIntento,
  LOGIN_CUENTA,
  LOGIN_CUENTA_IP,
  normalizarSujeto,
  Reserva,
  sujetoCuentaIp,
  sumarIntento,
} from './limite-compartido.service';
import { logger } from '../config/logger';

/** Agrupa las membresias del usuario: { companyId: [roles] }. */
export function rolesPorEmpresaDe(memberships: Array<{ companyId: string; role: unknown }>): Record<string, string[]> {
  const mapa: Record<string, string[]> = {};
  for (const m of memberships) {
    const roles = (mapa[m.companyId] ??= []);
    const rol = String(m.role);
    if (!roles.includes(rol)) roles.push(rol);
  }
  return mapa;
}

/**
 * Huella de la contrasena que viaja en los tokens (claim `pwd`): 16 caracteres
 * de un HMAC del hash guardado, con el secreto de los JWT. No revela nada de la
 * contrasena, pero cambia en cuanto se cambia: asi, restablecer la contrasena
 * deja sin valor los tokens emitidos antes (los de acceso y los de refresco).
 */
export function huellaContrasena(passwordHash: string): string {
  return createHmac('sha256', config.jwtSecret).update(passwordHash).digest('hex').slice(0, 16);
}

/** Compara dos huellas sin dar pistas por el tiempo que tarda. */
export function mismaHuella(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Estado ACTUAL del usuario en la BD: con esto se decide cada peticion, no con el token. */
export interface SesionBd {
  /** La sesion del token (su `sid`) se cerro con logout. */
  cerrada: boolean;
  activo: boolean;
  esAdminGlobal: boolean;
  huellaContrasena: string;
  companies: string[];
  roles: string[];
  rolesPorEmpresa: Record<string, string[]>;
  /** Permisos efectivos en cada empresa (rbac.service, permisosDeAcceso): tambien los personalizados. */
  permisosPorEmpresa: Record<string, string[]>;
  /** Contrasena provisional: hasta cambiarla solo puede usar /auth/me y /auth/cambiar-contrasena. */
  debeCambiarContrasena: boolean;
  /** La provisional ha caducado: ni eso, 401 (tiene que pedir otra al administrador). */
  provisionalCaducada: boolean;
}

/**
 * Accesos a empresas activas. Una empresa desactivada en Administracion deja de
 * aparecer en el login, en /auth/me y en la lista de cada peticion, asi que sus
 * miembros no pueden seguir trabajando en ella. Si la consulta no trae la
 * empresa (mocks antiguos de tests), se da por activa.
 */
export function soloEmpresasActivas<T extends { company?: { isActive?: boolean | null } | null }>(memberships: T[]): T[] {
  return memberships.filter((m) => m.company?.isActive !== false);
}

/**
 * Lee de la BD lo que el token solo "recuerda" del momento del login: si el
 * usuario sigue activo, si es administrador global, sus empresas con su rol y
 * sus permisos (tambien los personalizados), si tiene una contrasena
 * provisional y la huella de su contrasena. null si el usuario no existe.
 */
export async function sesionDeBd(userId: string, sid?: string): Promise<SesionBd | null> {
  // La sesion cerrada se mira a la vez que el usuario: no alarga la peticion.
  const [u, cerrada] = await Promise.all([
   prisma.user.findUnique({
    where: { id: userId },
    select: {
      isActive: true,
      isGlobalAdmin: true,
      passwordHash: true,
      debeCambiarContrasena: true,
      contrasenaProvisionalHasta: true,
      // Solo empresas activas: una desactivada deja de contar en la siguiente
      // peticion, aunque el token la siga nombrando (companyScope da 403). El
      // filtro va en la propia consulta de accesos: ninguna consulta mas.
      memberships: {
        where: { company: { isActive: true } },
        select: { companyId: true, role: true, permisosPersonalizados: true },
      },
    },
   }),
   sesionCerrada(sid),
  ]);
  if (!u) return null;
  const memberships = u.memberships;
  return {
    cerrada,
    activo: u.isActive,
    esAdminGlobal: u.isGlobalAdmin,
    huellaContrasena: huellaContrasena(u.passwordHash),
    companies: memberships.map((m) => m.companyId),
    roles: Array.from(new Set(memberships.map((m) => String(m.role)))),
    rolesPorEmpresa: rolesPorEmpresaDe(memberships),
    permisosPorEmpresa: permisosPorEmpresaDe(memberships, u.isGlobalAdmin),
    // `=== true`: un prisma simulado (tests) que no traiga el campo no bloquea.
    debeCambiarContrasena: u.debeCambiarContrasena === true,
    provisionalCaducada: contrasenaProvisionalCaducada(u),
  };
}

export interface LoginInput {
  email: string;
  password: string;
  /** "Codigo de acceso" de empresa (opcional). Si se envia, valida acceso a ESA
   *  empresa y la marca como seleccionada en la respuesta/token. Si NO se envia,
   *  se devuelve la lista de empresas para que el front elija. */
  empresaCodigo?: string;
}

/** Datos de la peticion que el login necesita ademas del cuerpo. */
export interface ContextoLogin {
  ip?: string;
  /** Intento ya reservado por el limite por cuenta (limiteCompartido, LOGIN_CUENTA). */
  reserva?: Reserva & { intentos: number };
  /** Intento ya reservado por el limite por correo + IP (LOGIN_CUENTA_IP, AUT-06). */
  reservaIp?: Reserva & { intentos: number };
}

/** userId de AuditLog (NOT NULL) cuando el correo no tiene usuario. */
export const USUARIO_DESCONOCIDO = '-';

export type MotivoFalloLogin = 'credenciales' | 'provisional_caducada' | 'empresa_desactivada' | 'sin_acceso_empresa';

/**
 * Deja rastro de un inicio de sesion fallido (AUT-03, CFG-06): LOGIN_FALLIDO en
 * AuditLog (accion distinta de LOGIN, que es la que usa el «ultimo acceso»).
 * Nunca la contrasena ni el correo en claro (SEG-14): con usuario basta su
 * userId; con un correo sin usuario, el dominio y una huella corta
 * (minimizacion, decision D2). La IP y el User-Agent van en sus columnas.
 *
 * `cuenta`: el fallo suma a los limites por cuenta (solo la contrasena
 * erronea): por correo + IP (LOGIN_CUENTA_IP) y por correo (LOGIN_CUENTA).
 * Por HTTP los intentos ya estan reservados (ctx.reservaIp, ctx.reserva) y se
 * dejan contados; en una llamada directa al servicio se cuentan aqui. En el
 * fallo numero max exacto de cada uno se anota ademas LOGIN_BLOQUEADO, una vez
 * por ventana y ambito.
 *
 * Si el registro falla, el login sigue respondiendo el 401 de siempre.
 */
async function registrarFalloLogin(p: {
  email: string;
  userId?: string;
  motivo: MotivoFalloLogin;
  ctx: ContextoLogin;
  cuenta: boolean;
}): Promise<void> {
  try {
    const email = normalizarSujeto(p.email);
    const quien: Record<string, string> = p.userId
      ? {}
      : { dominio: email.split('@')[1] ?? '', emailHash: createHash('sha256').update(email).digest('hex').slice(0, 16) };
    const bloqueos: Array<{ ambito: string; hasta: Date }> = [];
    if (p.cuenta) {
      const limites: Array<[DefinicionLimite, string, (Reserva & { intentos: number }) | undefined]> = [
        [LOGIN_CUENTA_IP, sujetoCuentaIp(email, p.ctx.ip), p.ctx.reservaIp],
        [LOGIN_CUENTA, email, p.ctx.reserva],
      ];
      for (const [def, sujeto, reservada] of limites) {
        let r = reservada;
        if (!r) {
          const s = await sumarIntento(def.ambito, sujeto, def.ventanaMs);
          r = { ...s.reserva, intentos: s.intentos };
        }
        if (r.intentos === def.max) bloqueos.push({ ambito: def.ambito, hasta: r.caducaEn });
      }
    }
    const base = { userId: p.userId ?? USUARIO_DESCONOCIDO, companyId: undefined, resourceType: 'AUTH', resourceId: p.userId };
    const origen = { ip: p.ctx.ip };
    await registrarAuditoria({ ...base, action: 'LOGIN_FALLIDO', meta: { motivo: p.motivo, ...quien } }, origen);
    for (const b of bloqueos) {
      await registrarAuditoria({ ...base, action: 'LOGIN_BLOQUEADO', meta: { ambito: b.ambito, hasta: b.hasta.toISOString(), ...quien } }, origen);
    }
  } catch (err) {
    logger.warn('[auth] no se ha podido registrar un inicio de sesion fallido', { error: (err as { name?: string })?.name ?? 'Error' });
  }
}

/** Claims que viajan dentro del JWT de acceso. */
export interface AuthClaims {
  userId: string;
  email: string;
  roles: string[];
  /** Roles por empresa. Sin esto, admin en una empresa seria admin en todas. */
  rolesPorEmpresa?: Record<string, string[]>;
  companies: string[];
  /** Admin global de plataforma: acceso a todas las empresas + administracion. */
  esAdminGlobal?: boolean;
  /** Empresa seleccionada en el login (si se envio empresaCodigo). */
  empresaSeleccionada?: string;
  /** Huella de la contrasena (huellaContrasena): el token deja de valer si se cambia. */
  huellaContrasena?: string;
  /** Id de la sesion (comun al token de acceso y a sus refresh): cerrar sesion la revoca entera. */
  sid?: string;
}

/** Lo que dura un refresh token: una sesion cerrada se recuerda ese tiempo. */
const DIAS_REFRESH = 7;
/** Clave de una sesion cerrada en RevokedToken (misma tabla que los jti de los refresh). */
const claveSesion = (sid: string) => `sid:${sid}`;

/** ¿Se ha cerrado esta sesion (logout)? Sin sid (tokens anteriores) no se puede saber: false. */
export async function sesionCerrada(sid: string | undefined): Promise<boolean> {
  if (!sid) return false;
  return (await prisma.revokedToken.findUnique({ where: { jti: claveSesion(sid) }, select: { jti: true } })) !== null;
}

/** Cierra la sesion: ni su token de acceso ni sus refresh vuelven a valer. Idempotente. */
async function cerrarSesion(sid: string, userId: string): Promise<void> {
  await prisma.revokedToken.upsert({
    where: { jti: claveSesion(sid) },
    // Un dia de margen sobre la vida de un refresh: ninguno de esa sesion sobrevive a la entrada.
    create: { jti: claveSesion(sid), userId, expiresAt: new Date(Date.now() + (DIAS_REFRESH + 1) * 86_400_000) },
    update: {},
  });
}

export interface EmpresaLogin {
  companyId: string;
  codigo: string | null;
  nombre: string;
}

export interface LoginResult {
  token: string;
  /** Token de refresco (7 dias) para POST /auth/refresh. */
  refreshToken: string;
  user: {
    id: string;
    email: string;
    roles: string[];
    companies: string[];
    esAdminGlobal: boolean;
    /**
     * Permisos efectivos (misma tabla que usa authorize). El frontend filtra el
     * menu con ellos: `roles` son nombres de rol ('contable'), no permisos.
     */
    permisos: string[];
    /** Permisos efectivos en cada empresa del usuario (tambien los personalizados). */
    permisosPorEmpresa: Record<string, string[]>;
    /** Roles en cada empresa (para mostrar "Contable", "Ventas"... en el menu). */
    rolesPorEmpresa: Record<string, string[]>;
    /** true en las empresas donde sus permisos estan ajustados a medida. */
    personalizadoPorEmpresa: Record<string, boolean>;
    /** Contrasena provisional: tiene que poner una suya antes de usar nada mas. */
    debeCambiarContrasena: boolean;
  };
  empresas: EmpresaLogin[];
  empresaSeleccionada?: string;
}

/** Usuario leido con sus accesos (include memberships + company: trae todas las columnas). */
interface UsuarioConAccesos {
  id: string;
  email: string;
  passwordHash: string;
  isGlobalAdmin: boolean;
  debeCambiarContrasena?: boolean | null;
  memberships: Array<{ companyId: string; role: unknown; permisosPersonalizados?: unknown; company: { codigo: string | null; name: string; isActive?: boolean | null } }>;
}

/**
 * Lo que devuelven login, refresh, devLogin, me y cambiarContrasena, calculado
 * en un solo sitio (antes habia cuatro copias). Los permisos salen de la BD con
 * permisosDeAcceso; los claims del token no cambian.
 */
function resultadoDeSesion(usuario: UsuarioConAccesos, empresaSeleccionada?: string) {
  const user = { ...usuario, memberships: soloEmpresasActivas(usuario.memberships) };
  const esAdminGlobal = user.isGlobalAdmin;
  const companies = user.memberships.map((m) => m.companyId);
  const roles = Array.from(new Set(user.memberships.map((m) => String(m.role))));
  const empresas: EmpresaLogin[] = user.memberships.map((m) => ({ companyId: m.companyId, codigo: m.company.codigo, nombre: m.company.name }));
  const rolesPorEmpresa = rolesPorEmpresaDe(user.memberships);
  const permisosPorEmpresa = permisosPorEmpresaDe(user.memberships, esAdminGlobal);
  const claims: AuthClaims = {
    userId: user.id,
    email: user.email,
    roles,
    rolesPorEmpresa,
    companies,
    esAdminGlobal,
    empresaSeleccionada,
    huellaContrasena: huellaContrasena(user.passwordHash),
  };
  return {
    claims,
    user: {
      id: user.id,
      email: user.email,
      roles,
      companies,
      esAdminGlobal,
      // Permisos en la empresa activa (la seleccionada o la primera), no la union.
      permisos: permisosPorEmpresa[empresaSeleccionada ?? companies[0]] ?? (esAdminGlobal ? ['*'] : []),
      permisosPorEmpresa,
      rolesPorEmpresa,
      personalizadoPorEmpresa: personalizadoPorEmpresaDe(user.memberships),
      debeCambiarContrasena: user.debeCambiarContrasena === true,
    },
    empresas,
  };
}

/**
 * Usuario del login por su correo (AUT-14). El alta guarda el correo en
 * minusculas y sin espacios, asi que se busca asi. Si no aparece, se busca sin
 * distinguir mayusculas, para que un usuario antiguo guardado con mayusculas no
 * se quede fuera con una colacion binaria (TiDB utf8mb4_bin). Solo vale si hay
 * una unica coincidencia: con dos que solo cambian en mayusculas no se elige.
 */
async function usuarioDelLogin(email: string) {
  const incluir = { memberships: { include: { company: true } } } as const;
  const directo = await prisma.user.findUnique({ where: { email }, include: incluir });
  if (directo) return directo;
  let filas: Array<{ id: string }> = [];
  try {
    filas = await prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM \`User\` WHERE LOWER(email) = ${email} LIMIT 2`;
  } catch {
    // Busqueda de respaldo: si falla, es como no encontrarlo (401 de credenciales).
    return null;
  }
  if (filas.length !== 1) return null;
  return prisma.user.findUnique({ where: { id: String(filas[0].id) }, include: incluir });
}

/**
 * Guarda el hash rehecho con los parametros vigentes (AUT-10) y devuelve el que
 * queda en la BD, que es el que firma la huella del token. Solo se cambia si
 * sigue estando el antiguo: si otro login lo acaba de migrar, o la contrasena
 * ha cambiado entre medias, no se pisa y se usa el que haya. Si falla la BD, el
 * login sigue con el antiguo (se migrara en el siguiente).
 */
async function guardarHashMigrado(userId: string, antiguo: string, nuevo: string): Promise<string> {
  try {
    const r = await prisma.user.updateMany({ where: { id: userId, passwordHash: antiguo }, data: { passwordHash: nuevo } });
    if (r.count === 1) return nuevo;
    const ahora = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    return ahora?.passwordHash ?? antiguo;
  } catch (err) {
    logger.warn('[auth] no se ha podido guardar el hash de contrasena migrado', { error: (err as { name?: string })?.name ?? 'Error' });
    return antiguo;
  }
}

export const authService = {
  async login(input: LoginInput, ctx: ContextoLogin = {}): Promise<LoginResult> {
    // AUT-14: correo en minusculas y sin espacios, como lo guarda el alta.
    const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
    const user = email ? await usuarioDelLogin(email) : null;

    // Cada fallo deja rastro (registrarFalloLogin) con await y ANTES del throw:
    // el texto y el codigo de los errores no cambian.
    const fallo = (motivo: MotivoFalloLogin, cuenta: boolean) =>
      registrarFalloLogin({ email, userId: user?.id, motivo, ctx, cuenta });

    // Contrasenas hasheadas con scrypt y los parametros en el hash (utils/password, AUT-10).
    // Sin usuario o desactivado se calcula scrypt igual (AUT-07): el tiempo de
    // respuesta no puede delatar que correos tienen cuenta.
    const verificacion =
      user && user.isActive
        ? await verificarYMigrar(input.password ?? '', user.passwordHash)
        : { ok: await verificarContraFicticio(input.password ?? '') };
    if (!user || !user.isActive || !verificacion.ok) {
      await fallo('credenciales', true);
      throw unauthorized('Credenciales invalidas.');
    }
    // AUT-10, fase 2 (PASSWORD_HASH_FORMATO=scrypt): hash del formato antiguo (o con
    // otros parametros) => se rehace ya. En la fase 1 nunca hay nuevoHash.
    if (verificacion.nuevoHash) {
      user.passwordHash = await guardarHashMigrado(user.id, user.passwordHash, verificacion.nuevoHash);
    }
    // La contrasena es buena: los intentos reservados por los limites por cuenta
    // se devuelven ya, asi los fallos de mas abajo no suman (solo cuenta probar contrasenas).
    await devolverIntento(ctx.reservaIp);
    await devolverIntento(ctx.reserva);
    // Despues de comprobar la contrasena: solo quien la sabe se entera de que caduco.
    if (contrasenaProvisionalCaducada(user)) {
      await fallo('provisional_caducada', false);
      throw unauthorized(MENSAJE_PROVISIONAL_CADUCADA);
    }

    // Seccion 5 — empresaCodigo opcional: valida acceso a esa empresa concreta.
    let empresaSeleccionada: string | undefined;
    if (input.empresaCodigo) {
      const elegida = soloEmpresasActivas(user.memberships).find((m) => m.company.codigo === input.empresaCodigo);
      const desactivada = user.memberships.some((m) => m.company.codigo === input.empresaCodigo && m.company.isActive === false);
      if (desactivada && !user.isGlobalAdmin) {
        await fallo('empresa_desactivada', false);
        throw unauthorized(`La empresa '${input.empresaCodigo}' está desactivada. Habla con el administrador de la plataforma.`);
      }
      if (!elegida && !user.isGlobalAdmin) {
        await fallo('sin_acceso_empresa', false);
        throw unauthorized(`El usuario no tiene acceso a la empresa '${input.empresaCodigo}'.`);
      }
      empresaSeleccionada = elegida?.companyId;
    }

    const r = resultadoDeSesion(user, empresaSeleccionada);
    return {
      ...this.tokensDeSesion(r.claims, user),
      user: r.user,
      empresas: r.empresas,
      empresaSeleccionada,
    };
  },

  /**
   * Emite un nuevo access token a partir de un refresh token valido. Recarga el
   * usuario de BD (roles/empresas FRESCOS: revocaciones surten efecto aqui).
   * Rotacion + revocacion por jti: cada refresh consume el jti anterior (se marca
   * revocado) y emite uno nuevo. Si el mismo refresh token se reutiliza (robado +
   * original), la segunda llamada falla porque su jti ya esta en RevokedToken.
   *
   * Tambien se rechaza si la contrasena ha cambiado desde que se emitio (huella
   * `pwd`): restablecer la contrasena echa a quien la estuviera usando, aunque
   * tuviera un refresh token. Los refresh tokens sin huella (anteriores a esta
   * comprobacion) tampoco valen: obligan una vez a volver a entrar.
   *
   * Con contrasena provisional se puede refrescar, pero el token nuevo sigue
   * bloqueado en authMiddleware (el bloqueo sale de la BD, no del token). Con
   * la provisional caducada, no: 401.
   */
  async refresh(refreshToken: string): Promise<LoginResult> {
    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(refreshToken ?? '', config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    } catch {
      throw unauthorized('Refresh token invalido o expirado.');
    }
    if (payload.type !== 'refresh' || !payload.sub) throw unauthorized('El token no es de tipo refresh.');

    const sid = typeof payload.sid === 'string' ? payload.sid : undefined;
    if (payload.jti) {
      const revocado = await prisma.revokedToken.findUnique({ where: { jti: payload.jti } });
      if (revocado) {
        // Un refresh ya usado que vuelve: alguien tiene una copia. Se cierra la
        // sesion entera (tambien el refresh nuevo y el token de acceso que salieron de el).
        if (sid) await cerrarSesion(sid, String(payload.sub));
        throw unauthorized('Refresh token revocado. Inicia sesion de nuevo.');
      }
    }
    // Un refresh sin sesion (anterior al 20-12-2026) no se puede cerrar: no se renueva (bloque 7, B3).
    if (!sid) throw unauthorized('La sesión es antigua. Inicia sesión de nuevo.');
    if (await sesionCerrada(sid)) throw unauthorized('La sesión se ha cerrado. Inicia sesion de nuevo.');

    const user = await prisma.user.findUnique({
      where: { id: String(payload.sub) },
      include: { memberships: { include: { company: true } } },
    });
    if (!user || !user.isActive) throw unauthorized('Usuario inactivo o inexistente.');

    const emailDelPayload = payload.email as string | undefined;
    if (emailDelPayload && emailDelPayload !== user.email) {
      throw unauthorized('Tu email ha cambiado. Inicia sesión de nuevo.');
    }

    if (!mismaHuella(payload.pwd, huellaContrasena(user.passwordHash))) {
      throw unauthorized('Tu contraseña ha cambiado o la sesión es antigua. Inicia sesión de nuevo.');
    }
    if (contrasenaProvisionalCaducada(user)) throw unauthorized(MENSAJE_PROVISIONAL_CADUCADA);

    // Limpieza oportunista de revocaciones ya expiradas (evita crecimiento indefinido
    // de la tabla sin necesidad de un cron dedicado).
    await prisma.revokedToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });

    // Revoca el jti consumido (rotacion: ya no se podra volver a usar este refresh).
    if (payload.jti && payload.exp) {
      try {
        await prisma.revokedToken.create({
          data: { jti: payload.jti, userId: user.id, expiresAt: new Date(payload.exp * 1000) },
        });
      } catch {
        // Dos refrescos a la vez con el mismo token: el segundo no emite nada (401, no 500).
        throw unauthorized('Refresh token revocado. Inicia sesion de nuevo.');
      }
    }

    const r = resultadoDeSesion(user);
    return {
      ...this.tokensDeSesion(r.claims, user, sid),
      user: r.user,
      empresas: r.empresas,
    };
  },

  /**
   * Cierra la sesion (logout). Vale con el refresh token, con el token de acceso
   * o con los dos: se revoca el refresh (jti) y la sesion entera (sid), asi que
   * el token de acceso deja de valer en la siguiente peticion, no a las 24 h.
   * Idempotente: tokens invalidos, caducados o sin sid no fallan.
   */
  async logout(refreshToken?: string, accessToken?: string): Promise<void> {
    const leer = (token: string | undefined): jwt.JwtPayload | null => {
      if (!token || typeof token !== 'string') return null;
      try {
        // Caducado tambien vale para CERRAR (la firma se exige igual): el token de
        // acceso dura 24 h y el refresh de su sesion, 7 dias.
        return jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'], ignoreExpiration: true }) as jwt.JwtPayload;
      } catch {
        return null; // firma invalida: nada que revocar
      }
    };
    const refresco = leer(refreshToken);
    const acceso = leer(accessToken);

    if (refresco?.type === 'refresh' && refresco.jti && refresco.exp && refresco.sub) {
      await prisma.revokedToken.upsert({
        where: { jti: refresco.jti },
        create: { jti: refresco.jti, userId: String(refresco.sub), expiresAt: new Date(refresco.exp * 1000) },
        update: {},
      });
    }
    for (const p of [refresco, acceso]) {
      if (p?.sub && typeof p.sid === 'string') await cerrarSesion(p.sid, String(p.sub));
    }
  },

  /** Los dos tokens de una sesion, con el mismo sid. Sin `sid`, sesion nueva. */
  tokensDeSesion(claims: AuthClaims, user: { id: string; passwordHash: string }, sid: string = randomUUID()): { token: string; refreshToken: string } {
    return { token: this.generateToken({ ...claims, sid }), refreshToken: this.signRefreshToken(user.id, user.passwordHash, sid) };
  },

  /**
   * Firma un refresh token con jti unico (necesario para poder revocarlo
   * individualmente) y la huella de la contrasena actual. Sin passwordHash no
   * lleva huella y refresh() lo rechaza: solo sirve para cerrar sesion.
   */
  signRefreshToken(userId: string, passwordHash?: string, sid?: string): string {
    const pwd = passwordHash ? huellaContrasena(passwordHash) : undefined;
    return jwt.sign({ sub: userId, type: 'refresh', jti: randomUUID(), pwd, sid }, config.jwtSecret, { expiresIn: `${DIAS_REFRESH}d` });
  },

  /** Emite un access token firmado con los claims del usuario. */
  generateToken(user: AuthClaims, expiresIn: string | number = '24h'): string {
    return jwt.sign(
      {
        sub: user.userId,
        email: user.email,
        roles: user.roles,
        rolesPorEmpresa: user.rolesPorEmpresa,
        companies: user.companies,
        esAdminGlobal: user.esAdminGlobal ?? false,
        empresaSeleccionada: user.empresaSeleccionada,
        pwd: user.huellaContrasena,
        // Siempre con sesion: el middleware rechaza los tokens sin ella (bloque 7, B3).
        sid: user.sid ?? randomUUID(),
      },
      config.jwtSecret,
      { expiresIn: expiresIn as jwt.SignOptions['expiresIn'] },
    );
  },

  /**
   * DEV ONLY: Login sin credenciales (para desarrollo local). Solo con
   * config.devLoginPermitido (AUT-13): NODE_ENV=development,
   * ALLOW_INSECURE_DEV_AUTH=1 y fuera de Vercel. La ruta ya no se registra sin
   * eso; esto es el segundo candado.
   */
  async devLogin(): Promise<LoginResult> {
    if (!config.devLoginPermitido) {
      throw unauthorized('Dev login solo disponible en desarrollo.');
    }
    const user = await prisma.user.findUnique({
      where: { email: 'demo@empresa.com' },
      include: { memberships: { include: { company: true } } },
    });
    if (!user) throw unauthorized('Usuario demo no encontrado. Ejecuta: npx prisma db seed');

    const empresaSeleccionada = soloEmpresasActivas(user.memberships)[0]?.companyId;
    const r = resultadoDeSesion(user, empresaSeleccionada);
    return {
      ...this.tokensDeSesion(r.claims, user),
      user: r.user,
      empresas: r.empresas,
      empresaSeleccionada,
    };
  },

  /**
   * Usuario de la sesion con sus permisos ACTUALES (GET /auth/me). El frontend
   * filtra el menu con los permisos que guardo al iniciar sesion; si cambian
   * (rol nuevo, permisos a medida) los refresca aqui sin volver a entrar.
   * Responde tambien con contrasena provisional, para que el frontend sepa que
   * tiene que llevarle a cambiarla.
   */
  async me(userId: string): Promise<Omit<LoginResult, 'token' | 'refreshToken'>> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { memberships: { include: { company: true } } },
    });
    if (!user || !user.isActive) throw unauthorized('Usuario inactivo o inexistente.');
    const r = resultadoDeSesion(user);
    return { user: r.user, empresas: r.empresas };
  },

  /**
   * El usuario cambia SU contrasena (POST /auth/cambiar-contrasena): la
   * provisional obligatoria y, mas adelante, desde Configuracion. Pide la
   * actual. Los errores de datos son 400 (nunca 401: el frontend cierra la
   * sesion con cualquier 401) y llevan `details.campo`.
   *
   * La escritura es condicional al hash leido: si un administrador la
   * restablece justo a la vez, no se pisa (409). Devuelve tokens NUEVOS con la
   * huella nueva; los anteriores, de acceso y de refresco, dejan de valer solos.
   *
   * D37: con `actor`, el rastro (CAMBIAR_CONTRASENA_PROPIA) va en la misma transaccion que el
   * cambio. Solo dice si era la provisional: nunca ninguna de las dos contrasenas.
   */
  async cambiarContrasena(
    userId: string,
    actual: string,
    nueva: string,
    reserva?: Reserva,
    actor?: { userId: string },
  ): Promise<LoginResult> {
    const incluir = { memberships: { include: { company: true } } } as const;
    const user = await prisma.user.findUnique({ where: { id: userId }, include: incluir });
    if (!user || !user.isActive) throw unauthorized('Usuario inactivo o inexistente.');
    // authMiddleware ya lo para; esto cubre que caduque justo entre medias.
    if (contrasenaProvisionalCaducada(user)) throw unauthorized(MENSAJE_PROVISIONAL_CADUCADA);

    // Limite por usuario (CAMBIO_USUARIO), compartido entre instancias: solo
    // cuenta la actual erronea. Por HTTP el intento ya esta reservado
    // (limiteCompartido) y se queda; en una llamada directa se suma aqui, con
    // la misma clave que la ruta (`usuario:<id>`).
    if (!(await verifyPassword(actual ?? '', user.passwordHash))) {
      if (!reserva) {
        try {
          await sumarIntento(CAMBIO_USUARIO.ambito, `usuario:${userId}`, CAMBIO_USUARIO.ventanaMs);
        } catch {
          /* el servicio ya cae a memoria; esto es solo una red */
        }
      }
      throw badRequest('La contraseña actual no es correcta.', { campo: 'actual' });
    }
    // La actual es buena: se devuelve la reserva. Asi el 400 de «nueva igual a
    // la actual», el de una nueva que no vale o el 409 no cuentan como probar contrasenas.
    await devolverIntento(reserva);
    conCampo('nueva', () => validarContrasena(nueva, user.email));
    if (await verifyPassword(nueva, user.passwordHash)) {
      throw badRequest('La nueva contraseña tiene que ser distinta de la actual.', { campo: 'nueva' });
    }

    // Se hashea fuera de la transaccion (scrypt tarda): no la retiene abierta.
    const nuevoHash = await hashPassword(nueva);
    const guardar = async (db: TransaccionBD) => {
      const r = await db.user.updateMany({
        where: { id: userId, passwordHash: user.passwordHash },
        data: { passwordHash: nuevoHash, debeCambiarContrasena: false, contrasenaProvisionalHasta: null },
      });
      if (r.count === 0) throw conflict('Tu contraseña acaba de cambiar desde otro sitio. Vuelve a entrar.');
    };
    if (actor) {
      await prisma.$transaction(async (tx) => {
        await guardar(tx);
        await registrarAuditoriaEnTransaccion(tx, {
          userId: actor.userId,
          action: 'CAMBIAR_CONTRASENA_PROPIA',
          resourceType: 'USUARIO',
          resourceId: userId,
          meta: { eraProvisional: user.debeCambiarContrasena === true },
        });
      });
    } else {
      await guardar(prisma);
    }

    const ahora = await prisma.user.findUnique({ where: { id: userId }, include: incluir });
    if (!ahora || !ahora.isActive) throw unauthorized('Usuario inactivo o inexistente.');
    const s = resultadoDeSesion(ahora);
    return {
      ...this.tokensDeSesion(s.claims, ahora),
      user: s.user,
      empresas: s.empresas,
    };
  },
};
