/**
 * Dar o quitar el modo administrador global desde la consola (D30). Lo lanza
 * scripts/hacer-admin-global.sh -> scripts/hacer-admin-global.ts.
 *
 * NOMBRAR a quien no lo era hace, en UNA transaccion y en un solo UPDATE:
 *   1. lo marca como administrador global;
 *   2. le pone una contrasena provisional nueva, con la misma mecanica y la
 *      misma caducidad que el rescate (rescateAdmin.service): al entrar, la app
 *      le obliga a poner una suya;
 *   3. cierra todas sus sesiones (al cambiar el hash deja de valer la huella
 *      `pwd` de los tokens emitidos antes, igual que en el rescate);
 *   4. lo anota en AuditLog (UPDATE_USUARIO, autor ACTOR_ADMIN_GLOBAL), sin la
 *      contrasena.
 * Si algo falla no queda nada a medias: ni administrador sin contrasena nueva,
 * ni contrasena cambiada sin haberla visto. La provisional se ensena UNA vez,
 * despues de confirmada la transaccion.
 *
 * Si ya era administrador global no se toca nada (para cambiarle la contrasena
 * esta el rescate). QUITAR no cambia la contrasena, queda en la auditoria y
 * mantiene la proteccion del ultimo administrador global activo.
 *
 * Antes de preguntar ensena el NOMBRE y el HOST de la base; nunca la URL ni
 * sus credenciales.
 */
import { createInterface } from 'readline';
import { PrismaClient } from '@prisma/client';
import { caducidadContrasenaProvisional, generarContrasenaProvisional, hashPassword } from '../utils/password';
import { esBaseDeDatosLocal } from '../utils/seed-demo';
import { descripcionBaseDeDatos } from './nominas/migrarCifradoEmpleados';
import { buscarUsuario, normalizarCorreo, operador, SALIDA_RESCATE, UsuarioRescate } from './rescateAdmin.service';

/** userId de AuditLog (NOT NULL): no hay usuario de la app detras, es el script. */
export const ACTOR_ADMIN_GLOBAL = 'script:hacer-admin-global';
/** La misma accion que usa el panel al cambiar un usuario. */
export const ACCION_ADMIN_GLOBAL = 'UPDATE_USUARIO';

export const SALIDA_ADMIN_GLOBAL = SALIDA_RESCATE;

const CORREO_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ArgumentosAdminGlobal {
  correo: string;
  quitar: boolean;
}

export function leerArgumentosAdminGlobal(argv: readonly string[]): ArgumentosAdminGlobal | string {
  let correo: string | undefined;
  let quitar = false;
  for (const a of argv) {
    if (a === '--quitar') quitar = true;
    else if (a.startsWith('-')) return `Opción desconocida: ${a}`;
    else if (correo !== undefined) return 'Indica un solo correo.';
    else correo = a;
  }
  if (!correo) return 'Falta el correo del usuario.';
  const normal = normalizarCorreo(correo);
  if (!CORREO_RE.test(normal) || normal.length > 191) return 'Ese correo no tiene un formato válido.';
  return { correo: normal, quitar };
}

export type ResultadoNombrar =
  | { hecho: false; motivo: 'YA_LO_ERA'; usuario: UsuarioRescate }
  | {
      hecho: true;
      usuario: UsuarioRescate;
      /** En claro: solo para ensenarla una vez. No se guarda ni se registra en ningun sitio. */
      contrasena: string;
      caducaEl: Date;
    };

/**
 * Nombra administrador global al usuario del correo. null si no hay usuario
 * con ese correo. Si ya lo era no escribe nada.
 */
export async function nombrarAdminGlobal(db: PrismaClient, correo: string, ahora: Date = new Date()): Promise<ResultadoNombrar | null> {
  const email = normalizarCorreo(correo);
  // Se genera y se hashea fuera de la transaccion (scrypt tarda), y en el formato
  // sal:hash que entiende cualquier version del backend, como el rescate.
  const contrasena = generarContrasenaProvisional();
  const passwordHash = await hashPassword(contrasena, undefined, 'antiguo');
  const caducaEl = caducidadContrasenaProvisional(ahora);

  const r = await db.$transaction(async (tx) => {
    const u = await tx.user.findUnique({ where: { email }, select: { id: true, email: true, isActive: true, isGlobalAdmin: true } });
    if (!u) return null;
    const usuario: UsuarioRescate = { id: u.id, email: u.email, activo: u.isActive, esAdminGlobal: u.isGlobalAdmin };
    if (u.isGlobalAdmin) return { hecho: false as const, usuario };
    // Marca y contrasena en el MISMO UPDATE, y solo si sigue sin serlo: si otro
    // lo nombro entre medias no se le cambia la contrasena.
    const cambio = await tx.user.updateMany({
      where: { id: u.id, isGlobalAdmin: false },
      data: { isGlobalAdmin: true, passwordHash, debeCambiarContrasena: true, contrasenaProvisionalHasta: caducaEl },
    });
    if (cambio.count !== 1) return { hecho: false as const, usuario: { ...usuario, esAdminGlobal: true } };
    await tx.auditLog.create({
      data: {
        userId: ACTOR_ADMIN_GLOBAL,
        companyId: null,
        action: ACCION_ADMIN_GLOBAL,
        resourceType: 'USUARIO',
        resourceId: u.id,
        // Solo QUE se hizo: nunca la contrasena ni su hash.
        meta: {
          email: u.email,
          esAdminGlobal: true,
          contrasenaRestablecida: true,
          contrasenaProvisional: true,
          contrasenaGenerada: true,
          sesionesCerradas: true,
          activo: u.isActive,
          caducaEl: caducaEl.toISOString(),
          ...operador(),
        },
      },
    });
    return { hecho: true as const, usuario: { ...usuario, esAdminGlobal: true } };
  });
  if (!r) return null;
  if (!r.hecho) return { hecho: false, motivo: 'YA_LO_ERA', usuario: r.usuario };
  return { hecho: true, usuario: r.usuario, contrasena, caducaEl };
}

export type ResultadoQuitar =
  | { hecho: true; usuario: UsuarioRescate }
  | { hecho: false; motivo: 'NO_LO_ERA' | 'ULTIMO_ADMIN'; usuario: UsuarioRescate };

/**
 * Quita el modo administrador global. No cambia la contrasena. Se niega si es
 * el unico administrador global activo (se bloquean sus filas para que dos
 * ordenes a la vez no dejen la plataforma sin ninguno). null si no hay usuario.
 */
export async function quitarAdminGlobal(db: PrismaClient, correo: string): Promise<ResultadoQuitar | null> {
  const email = normalizarCorreo(correo);
  return db.$transaction(async (tx) => {
    const u = await tx.user.findUnique({ where: { email }, select: { id: true, email: true, isActive: true, isGlobalAdmin: true } });
    if (!u) return null;
    const usuario: UsuarioRescate = { id: u.id, email: u.email, activo: u.isActive, esAdminGlobal: u.isGlobalAdmin };
    if (!u.isGlobalAdmin) return { hecho: false as const, motivo: 'NO_LO_ERA' as const, usuario };
    if (u.isActive) {
      const admins = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM \`User\` WHERE isGlobalAdmin = 1 AND isActive = 1 FOR UPDATE`;
      if (!admins.some((a) => a.id !== u.id)) return { hecho: false as const, motivo: 'ULTIMO_ADMIN' as const, usuario };
    }
    const cambio = await tx.user.updateMany({ where: { id: u.id, isGlobalAdmin: true }, data: { isGlobalAdmin: false } });
    if (cambio.count !== 1) return { hecho: false as const, motivo: 'NO_LO_ERA' as const, usuario: { ...usuario, esAdminGlobal: false } };
    await tx.auditLog.create({
      data: {
        userId: ACTOR_ADMIN_GLOBAL,
        companyId: null,
        action: ACCION_ADMIN_GLOBAL,
        resourceType: 'USUARIO',
        resourceId: u.id,
        meta: { email: u.email, esAdminGlobal: false, activo: u.isActive, ...operador() },
      },
    });
    return { hecho: true as const, usuario: { ...usuario, esAdminGlobal: false } };
  });
}

type Escribir = (linea: string) => void;

export interface DependenciasAdminGlobal {
  /** Crea el cliente de la base con la URL explicita (se cierra al acabar). */
  crearBd?: (url: string) => PrismaClient;
  escribir?: Escribir;
  /** Hace la pregunta y devuelve lo que se conteste (una linea). */
  preguntar?: (pregunta: string) => Promise<string>;
  ahora?: Date;
}

const crearBdPorDefecto = (url: string) => new PrismaClient({ datasources: { db: { url } }, log: [] });
const escribirPorDefecto: Escribir = (l) => {
  process.stdout.write(`${l}\n`);
};
/** Lee una linea de la entrada. Sin respuesta (entrada cerrada): cadena vacia, que es «no». */
const preguntarPorDefecto = (pregunta: string) =>
  new Promise<string>((resolver) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    let contestada = false;
    rl.question(pregunta, (r) => {
      contestada = true;
      rl.close();
      resolver(r);
    });
    rl.once('close', () => {
      if (!contestada) resolver('');
    });
  });

/** Vale s, si, SI, sí... (empieza por s), como preguntaba el script de antes. */
function esSi(respuesta: string): boolean {
  return /^s/i.test(respuesta.replace(/\s/g, ''));
}

/**
 * Orden completa del script. Devuelve el codigo de salida: 0 hecho, cancelado o
 * nada que cambiar; 1 no hay usuario, ultimo administrador o error; 2 uso
 * (argumentos o falta DATABASE_URL).
 */
export async function mainAdminGlobal(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: DependenciasAdminGlobal = {},
): Promise<number> {
  const escribir = deps.escribir ?? escribirPorDefecto;
  const preguntar = deps.preguntar ?? preguntarPorDefecto;
  const uso = 'Uso: bash scripts/hacer-admin-global.sh <correo> [--quitar]';
  const args = leerArgumentosAdminGlobal(argv);
  if (typeof args === 'string') {
    escribir(args);
    escribir(uso);
    return SALIDA_ADMIN_GLOBAL.USO;
  }
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    escribir('Falta DATABASE_URL. No se ha cambiado nada.');
    escribir(uso);
    return SALIDA_ADMIN_GLOBAL.USO;
  }
  // Nombre y host de la base, antes de leer y de escribir. Si no se pueden
  // ensenar, no se sigue: no se escribe a ciegas.
  const base = descripcionBaseDeDatos(url);
  escribir(`${base}${esBaseDeDatosLocal(url) ? ' Es local.' : ' NO es local: puede ser PRODUCCIÓN.'}`);
  if (!base.includes('«')) {
    escribir('Sin saber a qué base va no se sigue. No se ha cambiado nada.');
    return SALIDA_ADMIN_GLOBAL.USO;
  }

  const db = (deps.crearBd ?? crearBdPorDefecto)(url);
  let escribiendo = false;
  try {
    const usuario = await buscarUsuario(db, args.correo);
    if (!usuario) {
      escribir(`No hay ningún usuario con el correo ${args.correo}. Revisa el correo. No se ha cambiado nada.`);
      return SALIDA_ADMIN_GLOBAL.ERROR;
    }
    const [empresas, adminsActivos] = await Promise.all([
      db.membership.count({ where: { userId: usuario.id } }),
      db.user.count({ where: { isGlobalAdmin: true, isActive: true } }),
    ]);
    escribir('');
    escribir('Usuario afectado:');
    escribir(`  Correo:               ${usuario.email}`);
    escribir(`  Activo:               ${usuario.activo ? 'sí' : 'no'}`);
    escribir(`  Administrador global: ${usuario.esAdminGlobal ? 'sí' : 'no'}`);
    escribir(`  Empresas con acceso:  ${empresas}`);
    escribir(`  Administradores globales activos ahora: ${adminsActivos}`);
    escribir('');

    const ULTIMO =
      'Es el único administrador global activo. Nombra antes a otro para no dejar la plataforma sin administrador. No se ha cambiado nada.';
    const YA_LO_ERA =
      'Ya lo era; no se ha cambiado nada (tampoco su contraseña). Para cambiarle la contraseña usa el rescate: scripts/rescatar-admin.ts.';

    if (args.quitar) {
      if (!usuario.esAdminGlobal) {
        escribir('No es administrador global: no hay nada que quitar.');
        return SALIDA_ADMIN_GLOBAL.BIEN;
      }
      if (usuario.activo && adminsActivos <= 1) {
        escribir(ULTIMO);
        return SALIDA_ADMIN_GLOBAL.ERROR;
      }
      if (!esSi(await preguntar(`¿Quitar el modo administrador global a ${usuario.email}? (s/N) `))) {
        escribir('Cancelado. No se ha cambiado nada.');
        return SALIDA_ADMIN_GLOBAL.BIEN;
      }
      escribiendo = true;
      const r = await quitarAdminGlobal(db, args.correo);
      if (!r) {
        escribir(`No hay ningún usuario con el correo ${args.correo}. No se ha cambiado nada.`);
        return SALIDA_ADMIN_GLOBAL.ERROR;
      }
      if (!r.hecho) {
        escribir(r.motivo === 'ULTIMO_ADMIN' ? ULTIMO : 'No es administrador global: no hay nada que quitar.');
        return r.motivo === 'ULTIMO_ADMIN' ? SALIDA_ADMIN_GLOBAL.ERROR : SALIDA_ADMIN_GLOBAL.BIEN;
      }
      escribir(`LISTO. ${r.usuario.email} ya no es administrador global. Lo pierde al momento: la pantalla de Administración`);
      escribir('y el acceso a las empresas de las que no es miembro. Sigue entrando en las suyas con el rol que tenga');
      escribir('en cada una y con su contraseña de siempre (no se ha cambiado). Queda anotado en la auditoría.');
      return SALIDA_ADMIN_GLOBAL.BIEN;
    }

    if (usuario.esAdminGlobal) {
      escribir(YA_LO_ERA);
      return SALIDA_ADMIN_GLOBAL.BIEN;
    }
    if (!usuario.activo) escribir('AVISO: este usuario está DESACTIVADO; no podrá entrar hasta que se reactive.');
    escribir('Se le pondrá una contraseña provisional NUEVA (la que tiene deja de valer) y se cerrarán sus sesiones.');
    escribir('La provisional se enseña una sola vez, aquí: tenla a la vista antes de decir que sí.');
    if (!esSi(await preguntar(`¿Dar el modo administrador global (todas las empresas y todos los permisos) a ${usuario.email}? (s/N) `))) {
      escribir('Cancelado. No se ha cambiado nada.');
      return SALIDA_ADMIN_GLOBAL.BIEN;
    }
    escribiendo = true;
    const r = await nombrarAdminGlobal(db, args.correo, deps.ahora);
    if (!r) {
      escribir(`No hay ningún usuario con el correo ${args.correo}. No se ha cambiado nada.`);
      return SALIDA_ADMIN_GLOBAL.ERROR;
    }
    if (!r.hecho) {
      escribir(YA_LO_ERA);
      return SALIDA_ADMIN_GLOBAL.BIEN;
    }
    escribir('');
    escribir(`LISTO. ${r.usuario.email} es administrador global.`);
    escribir('Contraseña provisional (se muestra SOLO esta vez; no queda guardada en ningún sitio):');
    escribir(`  ${r.contrasena}`);
    escribir('');
    escribir(`Vale hasta el ${r.caducaEl.toISOString()}. Al entrar, la app le obligará a poner una suya.`);
    escribir('Todas sus sesiones abiertas se han cerrado: tiene que volver a entrar con la provisional.');
    escribir('Queda anotado en la auditoría. Si la provisional se pierde o caduca: scripts/rescatar-admin.ts.');
    return SALIDA_ADMIN_GLOBAL.BIEN;
  } catch (e) {
    // Solo el tipo de error: el mensaje de Prisma puede llevar la URL de la base.
    escribir(`ERROR: no se ha podido completar (${e instanceof Error ? e.name : 'error'}). Revisa la conexión con la base.`);
    escribir(
      escribiendo
        ? 'El cambio va en una sola transacción: o se hizo entero o no se hizo. Vuelve a lanzar el script para ver cómo ha quedado; si ya figura como administrador y no has visto la contraseña, usa scripts/rescatar-admin.ts.'
        : 'No se ha cambiado nada.',
    );
    return SALIDA_ADMIN_GLOBAL.ERROR;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}
