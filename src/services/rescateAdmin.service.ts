/**
 * Rescate de un administrador que ha perdido la contrasena (AUT-15). La app no
 * tiene recuperacion por correo: la contrasena de un usuario solo la restablece
 * un administrador global desde el panel. Si el que la pierde es el unico
 * administrador global (o lo son todos), este es el camino.
 *
 * Lo lanza scripts/rescatar-admin.ts (ver README-DEPLOY.md, «Rescate de
 * administrador»). Para un correo dado:
 *   1. genera una contrasena provisional fuerte (la misma funcion que el panel);
 *   2. guarda su hash (utils/password, AUT-10: scrypt con los parametros en el hash);
 *   3. la marca como provisional (debeCambiarContrasena y caducidad de 7 dias),
 *      como cuando un administrador restablece la de otro;
 *   4. cierra todas sus sesiones: los tokens de acceso y de refresco llevan la
 *      huella del hash (`pwd`, auth.service huellaContrasena) y authMiddleware y
 *      /auth/refresh la comparan con la BD en cada peticion; al cambiar el hash
 *      ninguno de los emitidos antes vuelve a valer. No hay tabla de sesiones
 *      abiertas que borrar (RevokedToken solo guarda las cerradas);
 *   5. lo deja en AuditLog (RESCATE_CONTRASENA), en la misma transaccion que el
 *      cambio, sin la contrasena;
 *   6. devuelve la contrasena para que el script la ensene UNA vez por consola.
 *
 * Salvaguardas: sin --confirmar no cambia nada (solo dice a que servidor de
 * base apunta y si el usuario existe); ensena siempre el servidor (solo el
 * host, nunca usuario ni contrasena de la URL); se niega si el correo no tiene
 * usuario; y la URL de la base tiene que venir en DATABASE_URL de forma
 * explicita (no se coge sola de un .env).
 */
import { hostname as nombreEquipo, userInfo } from 'os';
import { PrismaClient } from '@prisma/client';
import { caducidadContrasenaProvisional, generarContrasenaProvisional, hashPassword } from '../utils/password';
import { esBaseDeDatosLocal } from '../utils/seed-demo';

export const ACCION_RESCATE = 'RESCATE_CONTRASENA';
/** userId de AuditLog (NOT NULL): no hay usuario de la app detras, es el script. */
export const ACTOR_RESCATE = 'script:rescatar-admin';

export const SALIDA_RESCATE = { BIEN: 0, ERROR: 1, USO: 2 } as const;

type Escribir = (linea: string) => void;

/** Correo en minusculas y sin espacios, como lo guarda el alta y lo busca el login (AUT-14). */
export function normalizarCorreo(correo: string): string {
  return correo.trim().toLowerCase();
}

const CORREO_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Solo el servidor de la URL de la base (sin usuario, contrasena, puerto ni
 * nombre de la base). Si no se puede leer, un texto fijo: nunca la URL.
 */
export function hostDeLaBd(url: string | undefined): string {
  if (!url) return '(sin DATABASE_URL)';
  try {
    const h = new URL(url).hostname;
    return h || '(URL sin servidor)';
  } catch {
    return '(URL ilegible)';
  }
}

export interface ArgumentosRescate {
  correo: string;
  confirmar: boolean;
}

export function leerArgumentos(argv: readonly string[]): ArgumentosRescate | string {
  let correo: string | undefined;
  let confirmar = false;
  for (const a of argv) {
    if (a === '--confirmar') confirmar = true;
    else if (a.startsWith('-')) return `Opción desconocida: ${a}`;
    else if (correo !== undefined) return 'Indica un solo correo.';
    else correo = a;
  }
  if (!correo) return 'Falta el correo del usuario.';
  const normal = normalizarCorreo(correo);
  if (!CORREO_RE.test(normal) || normal.length > 191) return 'Ese correo no tiene un formato válido.';
  return { correo: normal, confirmar };
}

export interface UsuarioRescate {
  id: string;
  email: string;
  activo: boolean;
  esAdminGlobal: boolean;
}

export async function buscarUsuario(db: PrismaClient, correo: string): Promise<UsuarioRescate | null> {
  const u = await db.user.findUnique({
    where: { email: normalizarCorreo(correo) },
    select: { id: true, email: true, isActive: true, isGlobalAdmin: true },
  });
  return u ? { id: u.id, email: u.email, activo: u.isActive, esAdminGlobal: u.isGlobalAdmin } : null;
}

export interface ResultadoRescate {
  usuario: UsuarioRescate;
  /** En claro: solo para ensenarla una vez. No se guarda ni se registra en ningun sitio. */
  contrasena: string;
  caducaEl: Date;
}

/** Quien lanza el script, para la auditoria (sin datos de la base). */
export function operador(): { usuarioSo: string; equipo: string } {
  let usuarioSo = 'desconocido';
  try {
    usuarioSo = userInfo().username;
  } catch {
    // sin usuario del sistema (contenedores): se queda en desconocido
  }
  return { usuarioSo, equipo: nombreEquipo() };
}

/**
 * Pone una contrasena provisional nueva al usuario del correo. null si no hay
 * usuario con ese correo (no cambia nada).
 */
export async function rescatarUsuario(db: PrismaClient, correo: string, ahora: Date = new Date()): Promise<ResultadoRescate | null> {
  const email = normalizarCorreo(correo);
  // Se genera y se hashea fuera de la transaccion: scrypt tarda.
  const contrasena = generarContrasenaProvisional();
  // Siempre el formato antiguo sal:hash, sea cual sea PASSWORD_HASH_FORMATO en la
  // maquina que lo lanza: lo entiende cualquier version del backend (antes y
  // despues de AUT-10). En la fase 2 el login lo rehace al entrar.
  const passwordHash = await hashPassword(contrasena, undefined, 'antiguo');
  const caducaEl = caducidadContrasenaProvisional(ahora);

  const usuario = await db.$transaction(async (tx) => {
    const u = await tx.user.findUnique({ where: { email }, select: { id: true, email: true, isActive: true, isGlobalAdmin: true } });
    if (!u) return null;
    await tx.user.update({
      where: { id: u.id },
      data: { passwordHash, debeCambiarContrasena: true, contrasenaProvisionalHasta: caducaEl },
    });
    await tx.auditLog.create({
      data: {
        userId: ACTOR_RESCATE,
        companyId: null,
        action: ACCION_RESCATE,
        resourceType: 'USUARIO',
        resourceId: u.id,
        // Solo QUE se hizo: nunca la contrasena ni su hash.
        meta: {
          email: u.email,
          contrasenaRestablecida: true,
          contrasenaProvisional: true,
          contrasenaGenerada: true,
          sesionesCerradas: true,
          esAdminGlobal: u.isGlobalAdmin,
          activo: u.isActive,
          caducaEl: caducaEl.toISOString(),
          ...operador(),
        },
      },
    });
    return { id: u.id, email: u.email, activo: u.isActive, esAdminGlobal: u.isGlobalAdmin };
  });
  return usuario ? { usuario, contrasena, caducaEl } : null;
}

export interface DependenciasRescate {
  /** Crea el cliente de la base con la URL explicita (se cierra al acabar). */
  crearBd?: (url: string) => PrismaClient;
  escribir?: Escribir;
  ahora?: Date;
}

const crearBdPorDefecto = (url: string) => new PrismaClient({ datasources: { db: { url } }, log: [] });
const escribirPorDefecto: Escribir = (l) => {
  process.stdout.write(`${l}\n`);
};

/**
 * Orden completa del script. Devuelve el codigo de salida: 0 hecho, 1 no hay
 * usuario o error, 2 uso (argumentos, falta DATABASE_URL o falta --confirmar).
 */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, deps: DependenciasRescate = {}): Promise<number> {
  const escribir = deps.escribir ?? escribirPorDefecto;
  const uso = 'Uso: DATABASE_URL=... npx ts-node scripts/rescatar-admin.ts <correo> --confirmar';
  const args = leerArgumentos(argv);
  if (typeof args === 'string') {
    escribir(args);
    escribir(uso);
    return SALIDA_RESCATE.USO;
  }
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    escribir('Falta DATABASE_URL: pásala de forma explícita para que se vea contra qué base se ejecuta.');
    escribir(uso);
    return SALIDA_RESCATE.USO;
  }

  const host = hostDeLaBd(url);
  escribir(`Base de datos: servidor ${host}${esBaseDeDatosLocal(url) ? ' (local)' : ' (NO es local: puede ser PRODUCCIÓN)'}`);

  const db = (deps.crearBd ?? crearBdPorDefecto)(url);
  try {
    const usuario = await buscarUsuario(db, args.correo);
    if (!usuario) {
      escribir(`No hay ningún usuario con el correo ${args.correo}. No se ha cambiado nada.`);
      return SALIDA_RESCATE.ERROR;
    }
    escribir(`Usuario: ${usuario.email} · activo: ${usuario.activo ? 'sí' : 'no'} · administrador global: ${usuario.esAdminGlobal ? 'sí' : 'no'}`);
    if (!usuario.activo) escribir('AVISO: está DESACTIVADO. Con la contraseña nueva no podrá entrar hasta que otro administrador lo reactive.');
    if (!args.confirmar) {
      escribir('No se ha cambiado nada. Para ponerle una contraseña provisional y cerrar sus sesiones, repite con --confirmar.');
      return SALIDA_RESCATE.USO;
    }

    const r = await rescatarUsuario(db, args.correo, deps.ahora);
    if (!r) {
      escribir(`No hay ningún usuario con el correo ${args.correo}. No se ha cambiado nada.`);
      return SALIDA_RESCATE.ERROR;
    }
    escribir('');
    escribir('Contraseña provisional (se muestra SOLO esta vez; no queda guardada en ningún sitio):');
    escribir(`  ${r.contrasena}`);
    escribir('');
    escribir(`Vale hasta el ${r.caducaEl.toISOString()}. Al entrar, la app le obligará a poner una suya.`);
    escribir('Todas sus sesiones abiertas se han cerrado. Queda anotado en la auditoría (RESCATE_CONTRASENA).');
    return SALIDA_RESCATE.BIEN;
  } catch (e) {
    // Solo el tipo de error: el mensaje de Prisma puede llevar la URL de la base.
    escribir(`ERROR: no se ha podido completar (${e instanceof Error ? e.name : 'error'}). Revisa la conexión con la base.`);
    return SALIDA_RESCATE.ERROR;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}
