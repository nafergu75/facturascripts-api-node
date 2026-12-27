/**
 * Migracion de datos de SEG-06: cifra el NAF y la discapacidad que siguen en
 * claro en Empleado (altas anteriores a SEG-06) y pone a NULL la columna en
 * claro. La lanza Ignacio con scripts/migrar-cifrado-empleados.ts despues de
 * aplicar el esquema (prisma/arreglos/2026-12-21-SEG-06.sql).
 *
 * Reglas:
 *   - Idempotente: solo mira las filas con naf o discapacidad en claro; una
 *     segunda pasada no encuentra nada que hacer.
 *   - Si la fila ya tiene el valor cifrado (lo escribio la app), el cifrado
 *     manda: solo se pone a NULL el claro. Pero antes se comprueba que ese
 *     cifrado se abre con la clave y el contexto de la fila (B7-E5-H1): si no
 *     se abre, la fila se deja entera como esta y sale como error (salida 1).
 *   - Antes de empezar (B7-E5-H2), si ya hay valores cifrados en Empleado y
 *     ninguno se abre con la clave recibida, la clave no es la de la aplicacion:
 *     el script se niega (salida 2) sin tocar nada, tambien con --simular. Si
 *     no hay ningun valor cifrado, no hay con que comprobarla y sigue.
 *   - Un dato en claro que no se puede cifrar (B8-IMP-09: discapacidad fuera
 *     de 0..3; B8-X-04: NAF que cifrado no cabe en la columna) se deja como
 *     esta y sale como error, pero el otro dato de la fila se cifra igual.
 *   - Cada fila se escribe sola y solo si no ha cambiado mientras tanto.
 *   - Con --simular no escribe nada: solo cuenta.
 *   - Lo primero que escribe (B7-E5-H4) es el nombre de la base y su host, para
 *     ver contra que base va antes de tocar nada. Sin usuario ni contraseña.
 *   - Cada 500 filas escribe «… N de M» (B8-IMP-10): si el proceso se corta,
 *     queda en pantalla hasta donde llego.
 *   - Nunca imprime valores, ni cifrados ni en claro: solo recuentos e ids.
 *   - No lee config (como la rotacion de clave): la clave llega como parametro
 *     (ENCRYPTION_KEY del entorno en el script).
 */
import type { PrismaClient } from '@prisma/client';
import { claveDesdeHex, cifrarV1Con, descifrarV1Con } from '../../utils/cifradoClaves';
import { contextoEmpleadoRotacion as contexto } from '../rotacionClave.service';

export interface ResultadoMigracionEmpleados {
  simulado: boolean;
  /** Filas con algun dato en claro. */
  revisados: number;
  /** Con --simular: las que cambiaria. Sin --simular: las que ha cambiado. */
  registrosCambiados: number;
  nafCifrados: number;
  discapacidadesCifradas: number;
  errores: Array<{ id: string; motivo: string }>;
  /** B8-IMP-07: los mismos recuentos por empresa (companyId); `errores` es el numero de lineas ERROR de sus filas. */
  porEmpresa: Record<string, RecuentoEmpresa>;
}

export interface RecuentoEmpresa {
  revisados: number;
  registrosCambiados: number;
  nafCifrados: number;
  discapacidadesCifradas: number;
  errores: number;
}

/** El cifrado se abre con esa clave y ese contexto (y, si se pide, lo descifrado vale). Nunca devuelve el valor. */
function seAbre(clave: Buffer, cifrado: string, ctx: string, vale: (plano: string) => boolean = () => true): boolean {
  try {
    return vale(descifrarV1Con(clave, cifrado, ctx));
  } catch {
    return false;
  }
}
const esGrado = (plano: string) => ['0', '1', '2', '3'].includes(plano);
/** Empleado.nafEnc y discapacidadEnc son VARCHAR(255) (prisma/schema.prisma). */
const LARGO_COLUMNA_ENC = 255;
/** B8-IMP-10: cada cuantas filas se avisa del avance. */
const CADA_CUANTAS = 500;

export async function migrarCifradoEmpleados(
  prisma: PrismaClient,
  opciones: { simular: boolean; clave: Buffer; companyIds?: string[]; alAvanzar?: (hechas: number, total: number) => void },
): Promise<ResultadoMigracionEmpleados> {
  const { simular, clave, companyIds, alAvanzar } = opciones;
  const r: ResultadoMigracionEmpleados = { simulado: simular, revisados: 0, registrosCambiados: 0, nafCifrados: 0, discapacidadesCifradas: 0, errores: [], porEmpresa: {} };
  const filas = await prisma.empleado.findMany({
    where: {
      ...(companyIds ? { companyId: { in: companyIds } } : {}),
      OR: [{ naf: { not: null } }, { discapacidad: { not: null } }],
    },
    select: { id: true, companyId: true, naf: true, nafEnc: true, discapacidad: true, discapacidadEnc: true },
    orderBy: { id: 'asc' },
  });
  for (const e of filas) {
    // B8-IMP-10: aviso cada CADA_CUANTAS filas ya tratadas (solo recuentos), para que un proceso cortado deje rastro.
    if (alAvanzar && r.revisados > 0 && r.revisados % CADA_CUANTAS === 0) alAvanzar(r.revisados, filas.length);
    r.revisados += 1;
    // B8-IMP-07: lo mismo, por empresa.
    const emp = (r.porEmpresa[e.companyId] ??= { revisados: 0, registrosCambiados: 0, nafCifrados: 0, discapacidadesCifradas: 0, errores: 0 });
    emp.revisados += 1;
    const error = (motivo: string): void => {
      r.errores.push({ id: e.id, motivo });
      emp.errores += 1;
    };
    const data: { naf?: null; nafEnc?: string; discapacidad?: null; discapacidadEnc?: string } = {};
    // B7-E5-H1: el claro solo se borra si el cifrado que ya hay se puede leer.
    if (e.naf !== null && e.nafEnc && !seAbre(clave, e.nafEnc, contexto(e.companyId, 'naf'))) {
      error('el NAF cifrado que ya hay no se puede leer con esta clave: se deja como esta');
      continue;
    }
    if (e.discapacidad !== null && e.discapacidadEnc && !seAbre(clave, e.discapacidadEnc, contexto(e.companyId, 'discapacidad'), esGrado)) {
      error('la discapacidad cifrada que ya hay no se puede leer con esta clave: se deja como esta');
      continue;
    }
    if (e.naf !== null) {
      const nafEnc = !e.nafEnc && e.naf !== '' ? cifrarV1Con(clave, e.naf, contexto(e.companyId, 'naf')) : undefined;
      if (nafEnc !== undefined && nafEnc.length > LARGO_COLUMNA_ENC) {
        // B8-X-04: no cabe en la columna (un NAF real tiene 12 cifras). Se dice por que; la discapacidad de la fila sigue.
        error('NAF demasiado largo para cifrarlo: corrige el dato');
      } else {
        data.naf = null;
        if (nafEnc !== undefined) data.nafEnc = nafEnc;
      }
    }
    if (e.discapacidad !== null) {
      if (![0, 1, 2, 3].includes(e.discapacidad)) {
        // B8-IMP-09: el error es solo de la discapacidad; el NAF de la fila se cifra igual.
        error('discapacidad fuera de 0..3: se deja como esta');
      } else {
        data.discapacidad = null;
        if (!e.discapacidadEnc) data.discapacidadEnc = cifrarV1Con(clave, String(e.discapacidad), contexto(e.companyId, 'discapacidad'));
      }
    }
    // Nada que escribir en esta fila (su error ya esta apuntado).
    if (Object.keys(data).length === 0) continue;
    if (!simular) {
      try {
        const n = await prisma.empleado.updateMany({ where: { id: e.id, naf: e.naf, discapacidad: e.discapacidad, nafEnc: e.nafEnc, discapacidadEnc: e.discapacidadEnc }, data });
        if (n.count !== 1) {
          error('cambio mientras se migraba: volver a ejecutar');
          continue;
        }
      } catch (err) {
        error(`no se pudo guardar (${err instanceof Error ? err.name : 'error'})`);
        continue;
      }
    }
    if (data.nafEnc) {
      r.nafCifrados += 1;
      emp.nafCifrados += 1;
    }
    if (data.discapacidadEnc) {
      r.discapacidadesCifradas += 1;
      emp.discapacidadesCifradas += 1;
    }
    r.registrosCambiados += 1;
    emp.registrosCambiados += 1;
  }
  return r;
}

/**
 * B7-E5-H2: ¿la clave recibida es la de la aplicacion? Busca entre los valores
 * cifrados que ya hay en Empleado (los escribio la aplicacion) uno que se abra
 * con ella. Basta uno: un valor estropeado suelto no bloquea la migracion (ese
 * sale despues como error de su fila). Solo lee.
 */
export async function claveAbreLoCifrado(
  prisma: PrismaClient,
  clave: Buffer,
  companyIds?: string[],
): Promise<{ cifrados: number; abre: boolean }> {
  const LOTE = 500;
  let cifrados = 0;
  let desde: string | undefined;
  for (;;) {
    const filas = await prisma.empleado.findMany({
      where: {
        ...(companyIds ? { companyId: { in: companyIds } } : {}),
        ...(desde ? { id: { gt: desde } } : {}),
        OR: [{ nafEnc: { not: null } }, { discapacidadEnc: { not: null } }],
      },
      select: { id: true, companyId: true, nafEnc: true, discapacidadEnc: true },
      orderBy: { id: 'asc' },
      take: LOTE,
    });
    for (const e of filas) {
      if (e.nafEnc) {
        cifrados += 1;
        if (seAbre(clave, e.nafEnc, contexto(e.companyId, 'naf'))) return { cifrados, abre: true };
      }
      if (e.discapacidadEnc) {
        cifrados += 1;
        if (seAbre(clave, e.discapacidadEnc, contexto(e.companyId, 'discapacidad'))) return { cifrados, abre: true };
      }
    }
    if (filas.length < LOTE) return { cifrados, abre: false };
    desde = filas[filas.length - 1].id;
  }
}

/** Texto del resumen: recuentos e ids, nunca valores. */
export function resumenMigracionEmpleados(r: ResultadoMigracionEmpleados): string {
  const l: string[] = [];
  // B8-IMP-10: con errores no se dice «aplicada» (alguna fila se ha quedado como estaba).
  const aplicada = r.errores.length > 0 ? 'MIGRACION con errores: revisa las lineas ERROR y vuelve a lanzarla.' : 'MIGRACION aplicada.';
  l.push(r.simulado ? 'SIMULACION (no se ha escrito nada).' : aplicada);
  l.push(`  Trabajadores con datos en claro: ${r.revisados}.`);
  l.push(`  Trabajadores ${r.simulado ? 'que cambiarian' : 'cambiados'}: ${r.registrosCambiados} (NAF cifrados ${r.nafCifrados}; discapacidades cifradas ${r.discapacidadesCifradas}).`);
  // B8-IMP-07: una linea por empresa, por su id (sin nombre ni valores). Las tres de arriba no cambian.
  for (const [companyId, c] of Object.entries(r.porEmpresa).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    l.push(
      `  Empresa ${companyId}: con datos en claro ${c.revisados}; ${r.simulado ? 'cambiarian' : 'cambiados'} ${c.registrosCambiados} (NAF cifrados ${c.nafCifrados}; discapacidades cifradas ${c.discapacidadesCifradas}); errores ${c.errores}.`,
    );
  }
  for (const e of r.errores) l.push(`  ERROR Empleado ${e.id}: ${e.motivo}.`);
  return l.join('\n') + '\n';
}

/**
 * B7-E5-H4: a que base va el script, para leerlo antes de que escriba. Solo el
 * nombre de la base y el host (con su puerto): ni el usuario, ni la contraseña,
 * ni los parametros de la direccion.
 */
export function descripcionBaseDeDatos(url: string | undefined): string {
  try {
    const u = new URL(url ?? '');
    const nombre = decodeURIComponent(u.pathname.replace(/^\//, ''));
    // B7-E5-R1: una contraseña con «/» sin codificar deja parte de ella en la ruta: no se imprime.
    if (u.hostname && nombre && !/[@/:?#\s]/.test(nombre) && !u.password.includes('/')) return `Base de datos: «${nombre}» en ${u.host}.`;
  } catch {
    // Sin el detalle: el error de URL repite la direccion entera.
  }
  return 'Base de datos: no se ha podido leer de DATABASE_URL (falta o no es una direccion valida).';
}

/**
 * Punto de entrada del script. Devuelve el codigo de salida: 0 si todo bien,
 * 1 si hay errores, 2 si faltan argumentos o la clave, o si la clave no es la
 * de la aplicacion.
 */
export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  crearCliente: () => PrismaClient,
  escribir: (s: string) => void = (s) => void process.stdout.write(s),
  opciones: { companyIds?: string[] } = {},
): Promise<number> {
  const desconocidos = argv.filter((a) => a !== '--simular');
  if (desconocidos.length > 0) {
    escribir(`Argumento desconocido: ${desconocidos.join(' ')}. Uso: migrar-cifrado-empleados.ts [--simular]\n`);
    return 2;
  }
  let clave: Buffer;
  try {
    clave = claveDesdeHex(env.ENCRYPTION_KEY, 'ENCRYPTION_KEY');
  } catch (e) {
    escribir(`${e instanceof Error ? e.message : 'Clave no valida.'}\n`);
    return 2;
  }
  escribir(`${descripcionBaseDeDatos(env.DATABASE_URL)}\n`);
  const prisma = crearCliente();
  try {
    const prueba = await claveAbreLoCifrado(prisma, clave, opciones.companyIds);
    if (prueba.cifrados > 0 && !prueba.abre) {
      escribir(
        `La ENCRYPTION_KEY recibida no abre ninguno de los ${prueba.cifrados} valores cifrados que ya hay en Empleado: la clave no es la de la aplicacion (o esos valores estan estropeados). No se ha tocado nada.\n`,
      );
      return 2;
    }
    const r = await migrarCifradoEmpleados(prisma, {
      simular: argv.includes('--simular'),
      clave,
      companyIds: opciones.companyIds,
      alAvanzar: (hechas, total) => escribir(`  … ${hechas} de ${total}\n`),
    });
    escribir(resumenMigracionEmpleados(r));
    return r.errores.length > 0 ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}
