/**
 * Rotacion de ENCRYPTION_KEY (SEG-11): vuelve a cifrar con la clave nueva todo
 * lo guardado con la vieja.
 *
 *   - Company.fsApiKeyEnc              (v0, sin contexto)
 *   - VerifactuCertificado.pfxEnc      (v1, contexto «verifactu:<companyId>:pfx»)
 *   - VerifactuCertificado.passEnc     (v1, contexto «verifactu:<companyId>:pass»)
 *   - Empleado.nafEnc                  (v1, contexto «empleado:<companyId>:naf», SEG-06)
 *   - Empleado.discapacidadEnc         (v1, contexto «empleado:<companyId>:discapacidad», SEG-06)
 *
 * Son todos los campos *Enc del esquema (git grep, 21-12-2026). Si se anade
 * otro, hay que sumarlo a CAMPOS de este fichero.
 *
 * Reglas:
 *   - Vacios y nulos se saltan (empresas sin FacturaScripts: fsApiKeyEnc '').
 *   - Idempotente: si un valor ya se descifra con la clave nueva, se salta. Se
 *     puede repetir tras un corte a medias.
 *   - Si un campo de un registro no se descifra con ninguna de las dos claves,
 *     ese registro entero se deja como esta y se cuenta como error.
 *   - Se descifra y se cifra FUERA de la transaccion (el certificado nunca se
 *     abre dentro de una: spec verifactu 2.5); la escritura de cada registro va
 *     en su propia transaccion y solo si el valor no ha cambiado mientras tanto.
 *   - Nunca imprime valores, ni cifrados ni en claro: solo recuentos e ids.
 *
 * Uso: scripts/rotar-encryption-key.ts. Procedimiento en docs/SEGURIDAD_Y_SECRETOS.md.
 */
import type { PrismaClient } from '@prisma/client';
import { claveDesdeHex, cifrarV0Con, cifrarV1Con, descifrarV0Con, descifrarV1Con } from '../utils/cifradoClaves';

/** Los mismos contextos que certificado.service.ts (lo comprueba el test de la rotacion). */
export const contextoPfxRotacion = (companyId: string) => `verifactu:${companyId}:pfx`;
export const contextoPassRotacion = (companyId: string) => `verifactu:${companyId}:pass`;
/** El mismo que nominas/cifradoEmpleado.ts (SEG-06; lo comprueba empleados-cifrado.db.test). Sin importarlo: ese lee config. */
export const contextoEmpleadoRotacion = (companyId: string, campo: 'naf' | 'discapacidad') => `empleado:${companyId}:${campo}`;

export const VARIABLE_CLAVE_ANTERIOR = 'ENCRYPTION_KEY_ANTERIOR';
export const VARIABLE_CLAVE_NUEVA = 'ENCRYPTION_KEY';

type Estado = 'vacio' | 'ya-nueva' | 'recifrar' | 'error';

export interface RecuentoCampo {
  campo: string;
  registros: number;
  vacios: number;
  yaConClaveNueva: number;
  /** Con --simular: los que cambiaria. Sin --simular: los que ha cambiado. */
  recifrados: number;
  errores: number;
}

export interface ResultadoRotacion {
  simulado: boolean;
  campos: RecuentoCampo[];
  /** Registros que cambian (o cambiarian), cada uno en su transaccion. */
  registrosCambiados: number;
  /** Ids de registros que no se han tocado por un error (sin valores). */
  errores: Array<{ modelo: string; id: string; motivo: string }>;
}

interface Claves {
  anterior: Buffer;
  nueva: Buffer;
}

interface Revision {
  estado: Estado;
  nuevo?: string;
}

/** Decide que hacer con un valor cifrado. Nunca lanza ni devuelve el texto en claro. */
function revisar(valor: string | null | undefined, claves: Claves, contexto?: string): Revision {
  if (valor === null || valor === undefined || valor === '') return { estado: 'vacio' };
  const descifrar = (clave: Buffer) => (contexto === undefined ? descifrarV0Con(clave, valor) : descifrarV1Con(clave, valor, contexto));
  try {
    descifrar(claves.nueva);
    return { estado: 'ya-nueva' };
  } catch {
    /* no esta con la nueva: se prueba la vieja */
  }
  let plano: string;
  try {
    plano = descifrar(claves.anterior);
  } catch {
    return { estado: 'error' };
  }
  const nuevo = contexto === undefined ? cifrarV0Con(claves.nueva, plano) : cifrarV1Con(claves.nueva, plano, contexto);
  return { estado: 'recifrar', nuevo };
}

function recuentoVacio(campo: string): RecuentoCampo {
  return { campo, registros: 0, vacios: 0, yaConClaveNueva: 0, recifrados: 0, errores: 0 };
}

function contar(r: RecuentoCampo, estado: Estado): void {
  r.registros += 1;
  if (estado === 'vacio') r.vacios += 1;
  else if (estado === 'ya-nueva') r.yaConClaveNueva += 1;
  else if (estado === 'recifrar') r.recifrados += 1;
  else r.errores += 1;
}

/** Lee las dos claves de las variables de entorno. Error claro si faltan, estan mal o son iguales. */
export function clavesDesdeEntorno(env: NodeJS.ProcessEnv): Claves {
  const anterior = claveDesdeHex(env[VARIABLE_CLAVE_ANTERIOR], VARIABLE_CLAVE_ANTERIOR);
  const nueva = claveDesdeHex(env[VARIABLE_CLAVE_NUEVA], VARIABLE_CLAVE_NUEVA);
  if (anterior.equals(nueva)) throw new Error(`${VARIABLE_CLAVE_ANTERIOR} y ${VARIABLE_CLAVE_NUEVA} son la misma clave: no hay nada que rotar.`);
  return { anterior, nueva };
}

export async function rotarClave(prisma: PrismaClient, claves: Claves, opciones: { simular: boolean }): Promise<ResultadoRotacion> {
  const { simular } = opciones;
  const rFs = recuentoVacio('Company.fsApiKeyEnc');
  const rPfx = recuentoVacio('VerifactuCertificado.pfxEnc');
  const rPass = recuentoVacio('VerifactuCertificado.passEnc');
  const rNaf = recuentoVacio('Empleado.nafEnc');
  const rDisc = recuentoVacio('Empleado.discapacidadEnc');
  const resultado: ResultadoRotacion = { simulado: simular, campos: [rFs, rPfx, rPass, rNaf, rDisc], registrosCambiados: 0, errores: [] };

  // ---- Claves de FacturaScripts (v0) ----
  const empresas = await prisma.company.findMany({ select: { id: true, fsApiKeyEnc: true }, orderBy: { id: 'asc' } });
  for (const e of empresas) {
    const rev = revisar(e.fsApiKeyEnc, claves);
    if (rev.estado === 'error') {
      contar(rFs, 'error');
      resultado.errores.push({ modelo: 'Company', id: e.id, motivo: 'fsApiKeyEnc no se descifra con ninguna de las dos claves' });
      continue;
    }
    if (rev.estado !== 'recifrar') {
      contar(rFs, rev.estado);
      continue;
    }
    if (!simular) {
      try {
        const n = await prisma.$transaction(async (tx) =>
          tx.company.updateMany({ where: { id: e.id, fsApiKeyEnc: e.fsApiKeyEnc }, data: { fsApiKeyEnc: rev.nuevo! } }),
        );
        if (n.count !== 1) {
          contar(rFs, 'error');
          resultado.errores.push({ modelo: 'Company', id: e.id, motivo: 'cambio mientras se rotaba: volver a ejecutar' });
          continue;
        }
      } catch (err) {
        contar(rFs, 'error');
        resultado.errores.push({ modelo: 'Company', id: e.id, motivo: `no se pudo guardar (${err instanceof Error ? err.name : 'error'})` });
        continue;
      }
    }
    contar(rFs, 'recifrar');
    resultado.registrosCambiados += 1;
  }

  // ---- Certificados de VERI*FACTU (v1, el PFX y su contrasena juntos) ----
  const certificados = await prisma.verifactuCertificado.findMany({
    select: { id: true, companyId: true, pfxEnc: true, passEnc: true },
    orderBy: { id: 'asc' },
  });
  for (const c of certificados) {
    const pfx = revisar(c.pfxEnc, claves, contextoPfxRotacion(c.companyId));
    const pass = revisar(c.passEnc, claves, contextoPassRotacion(c.companyId));
    if (pfx.estado === 'error' || pass.estado === 'error') {
      // El registro entero se queda como esta: un PFX con una clave y la contrasena con otra no sirve.
      // Lo que se iba a recifrar tampoco se toca: cuenta como error.
      const retenido = (e: Estado): Estado => (e === 'recifrar' ? 'error' : e);
      contar(rPfx, retenido(pfx.estado));
      contar(rPass, retenido(pass.estado));
      resultado.errores.push({ modelo: 'VerifactuCertificado', id: c.id, motivo: 'pfxEnc o passEnc no se descifra con ninguna de las dos claves' });
      continue;
    }
    if (pfx.estado !== 'recifrar' && pass.estado !== 'recifrar') {
      contar(rPfx, pfx.estado);
      contar(rPass, pass.estado);
      continue;
    }
    const data: { pfxEnc?: string; passEnc?: string } = {};
    if (pfx.estado === 'recifrar') data.pfxEnc = pfx.nuevo!;
    if (pass.estado === 'recifrar') data.passEnc = pass.nuevo!;
    if (!simular) {
      try {
        const n = await prisma.$transaction(async (tx) =>
          tx.verifactuCertificado.updateMany({ where: { id: c.id, pfxEnc: c.pfxEnc, passEnc: c.passEnc }, data }),
        );
        if (n.count !== 1) {
          contar(rPfx, 'error');
          contar(rPass, 'error');
          resultado.errores.push({ modelo: 'VerifactuCertificado', id: c.id, motivo: 'cambio mientras se rotaba: volver a ejecutar' });
          continue;
        }
      } catch (err) {
        contar(rPfx, 'error');
        contar(rPass, 'error');
        resultado.errores.push({ modelo: 'VerifactuCertificado', id: c.id, motivo: `no se pudo guardar (${err instanceof Error ? err.name : 'error'})` });
        continue;
      }
    }
    contar(rPfx, pfx.estado);
    contar(rPass, pass.estado);
    resultado.registrosCambiados += 1;
  }

  // ---- NAF y discapacidad de los trabajadores (v1, SEG-06; los dos campos de un registro juntos) ----
  const empleados = await prisma.empleado.findMany({
    where: { OR: [{ nafEnc: { not: null } }, { discapacidadEnc: { not: null } }] },
    select: { id: true, companyId: true, nafEnc: true, discapacidadEnc: true },
    orderBy: { id: 'asc' },
  });
  for (const e of empleados) {
    const naf = revisar(e.nafEnc, claves, contextoEmpleadoRotacion(e.companyId, 'naf'));
    const disc = revisar(e.discapacidadEnc, claves, contextoEmpleadoRotacion(e.companyId, 'discapacidad'));
    if (naf.estado === 'error' || disc.estado === 'error') {
      const retenido = (x: Estado): Estado => (x === 'recifrar' ? 'error' : x);
      contar(rNaf, retenido(naf.estado));
      contar(rDisc, retenido(disc.estado));
      resultado.errores.push({ modelo: 'Empleado', id: e.id, motivo: 'nafEnc o discapacidadEnc no se descifra con ninguna de las dos claves' });
      continue;
    }
    if (naf.estado !== 'recifrar' && disc.estado !== 'recifrar') {
      contar(rNaf, naf.estado);
      contar(rDisc, disc.estado);
      continue;
    }
    const data: { nafEnc?: string; discapacidadEnc?: string } = {};
    if (naf.estado === 'recifrar') data.nafEnc = naf.nuevo!;
    if (disc.estado === 'recifrar') data.discapacidadEnc = disc.nuevo!;
    if (!simular) {
      try {
        const n = await prisma.$transaction(async (tx) =>
          tx.empleado.updateMany({ where: { id: e.id, nafEnc: e.nafEnc, discapacidadEnc: e.discapacidadEnc }, data }),
        );
        if (n.count !== 1) {
          contar(rNaf, 'error');
          contar(rDisc, 'error');
          resultado.errores.push({ modelo: 'Empleado', id: e.id, motivo: 'cambio mientras se rotaba: volver a ejecutar' });
          continue;
        }
      } catch (err) {
        contar(rNaf, 'error');
        contar(rDisc, 'error');
        resultado.errores.push({ modelo: 'Empleado', id: e.id, motivo: `no se pudo guardar (${err instanceof Error ? err.name : 'error'})` });
        continue;
      }
    }
    contar(rNaf, naf.estado);
    contar(rDisc, disc.estado);
    resultado.registrosCambiados += 1;
  }

  return resultado;
}

/** Texto del resumen: recuentos e ids, nunca valores. */
/**
 * D25: ¿la clave abre el certificado de VERI*FACTU de alguna empresa (o su contraseña)?
 * Vive aqui, y no en quien pregunta, para que esas columnas solo las lean los ficheros
 * autorizados (verifactu-sin-secretos.test.ts). Solo lee y nunca devuelve valores.
 */
export async function claveAbreCertificados(prisma: PrismaClient, clave: Buffer, companyIds?: string[]): Promise<{ cifrados: number; abre: boolean }> {
  const certificados = await prisma.verifactuCertificado.findMany({
    where: companyIds ? { companyId: { in: companyIds } } : {},
    select: { id: true, companyId: true, pfxEnc: true, passEnc: true },
    orderBy: { id: 'asc' },
  });
  let cifrados = 0;
  for (const c of certificados) {
    for (const [valor, contexto] of [[c.pfxEnc, contextoPfxRotacion(c.companyId)], [c.passEnc, contextoPassRotacion(c.companyId)]] as const) {
      if (!valor) continue;
      cifrados += 1;
      try {
        descifrarV1Con(clave, valor, contexto);
        return { cifrados, abre: true };
      } catch {
        // No se abre: se prueba con el siguiente.
      }
    }
  }
  return { cifrados, abre: false };
}

export function resumenRotacion(r: ResultadoRotacion): string {
  const l: string[] = [];
  l.push(r.simulado ? 'SIMULACION (no se ha escrito nada).' : 'ROTACION aplicada.');
  for (const c of r.campos) {
    l.push(
      `  ${c.campo}: ${c.registros} registros; ${r.simulado ? 'cambiaria' : 'recifrados'} ${c.recifrados}; ya con la clave nueva ${c.yaConClaveNueva}; vacios ${c.vacios}; errores ${c.errores}.`,
    );
  }
  l.push(`  Registros ${r.simulado ? 'que cambiarian' : 'cambiados'}: ${r.registrosCambiados}.`);
  for (const e of r.errores) l.push(`  ERROR ${e.modelo} ${e.id}: ${e.motivo}.`);
  const abiertos = r.campos.reduce((n, c) => n + c.recifrados + c.yaConClaveNueva, 0);
  if (abiertos === 0 && r.errores.length > 0) l.push('  AVISO: ningun valor se descifra con estas claves: revisa ENCRYPTION_KEY_ANTERIOR y ENCRYPTION_KEY.');
  return l.join('\n') + '\n';
}

/**
 * Punto de entrada del script. Devuelve el codigo de salida: 0 si todo bien,
 * 1 si hay errores, 2 si faltan argumentos o claves.
 */
export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  crearCliente: () => PrismaClient,
  escribir: (s: string) => void = (s) => void process.stdout.write(s),
): Promise<number> {
  const desconocidos = argv.filter((a) => a !== '--simular');
  if (desconocidos.length > 0) {
    escribir(`Argumento desconocido: ${desconocidos.join(' ')}. Uso: rotar-encryption-key.ts [--simular]\n`);
    return 2;
  }
  let claves: Claves;
  try {
    claves = clavesDesdeEntorno(env);
  } catch (e) {
    escribir(`${e instanceof Error ? e.message : 'Claves no validas.'}\n`);
    return 2;
  }
  const prisma = crearCliente();
  try {
    const r = await rotarClave(prisma, claves, { simular: argv.includes('--simular') });
    escribir(resumenRotacion(r));
    return r.errores.length > 0 ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}
