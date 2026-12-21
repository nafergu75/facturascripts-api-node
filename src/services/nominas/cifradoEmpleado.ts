/**
 * Cifrado en reposo del NAF y de la discapacidad de los trabajadores (SEG-06).
 *
 *   - Se cifran con cifrarV1 (AES-256-GCM, ENCRYPTION_KEY) y el contexto
 *     «empleado:<companyId>:<campo>»: copiado a otra empresa o a otro campo, no
 *     se descifra.
 *   - Escritura: solo en nafEnc / discapacidadEnc; las columnas en claro (naf,
 *     discapacidad) se ponen a NULL.
 *   - Lectura: la cifrada y, si no hay, la antigua en claro (datos de antes de
 *     SEG-06 que aun no ha pasado scripts/migrar-cifrado-empleados.ts).
 *   - cifrarV1 no se puede llamar dentro de una transaccion: quien escriba en
 *     una (importacion de nominas) cifra antes de abrirla.
 *
 * NIF e IBAN quedan en claro: ver docs/SEGURIDAD_Y_SECRETOS.md, «Cifrado de
 * datos personales en reposo».
 */
import { cifrarV1, descifrarV1 } from '../../utils/crypto';

export type CampoCifradoEmpleado = 'naf' | 'discapacidad';

export const contextoEmpleado = (companyId: string, campo: CampoCifradoEmpleado): string => `empleado:${companyId}:${campo}`;

const GRADOS = new Set([0, 1, 2, 3]);

export function cifrarNaf(companyId: string, naf: string | null | undefined): string | null {
  return naf ? cifrarV1(naf, contextoEmpleado(companyId, 'naf')) : null;
}

export function cifrarDiscapacidad(companyId: string, discapacidad: number | null | undefined): string | null {
  if (discapacidad === null || discapacidad === undefined) return null;
  if (!GRADOS.has(discapacidad)) throw new Error('Discapacidad no valida: tiene que ser 0, 1, 2 o 3.');
  return cifrarV1(String(discapacidad), contextoEmpleado(companyId, 'discapacidad'));
}

interface FilaNaf {
  companyId: string;
  naf: string | null;
  nafEnc: string | null;
}
interface FilaDiscapacidad {
  companyId: string;
  discapacidad: number | null;
  discapacidadEnc: string | null;
}

/** NAF del trabajador: el cifrado o, si no hay, el antiguo en claro. */
export function leerNaf(e: FilaNaf): string | null {
  if (e.nafEnc) return descifrarV1(e.nafEnc, contextoEmpleado(e.companyId, 'naf'));
  return e.naf ?? null;
}

/** Discapacidad del trabajador (0..3): la cifrada o, si no hay, la antigua en claro. */
export function leerDiscapacidad(e: FilaDiscapacidad): number | null {
  if (e.discapacidadEnc) {
    const n = Number(descifrarV1(e.discapacidadEnc, contextoEmpleado(e.companyId, 'discapacidad')));
    if (!GRADOS.has(n)) throw new Error('Discapacidad cifrada no valida.');
    return n;
  }
  return e.discapacidad ?? null;
}

/** La fila con naf y discapacidad ya descifrados (y sin las columnas cifradas). */
export function descifrarEmpleado<T extends FilaNaf & FilaDiscapacidad>(e: T): Omit<T, 'nafEnc' | 'discapacidadEnc'> {
  const { nafEnc: _n, discapacidadEnc: _d, ...resto } = e;
  return { ...resto, naf: leerNaf(e), discapacidad: leerDiscapacidad(e) };
}

/**
 * Datos de escritura de los campos presentes en `d` (undefined = no se tocan):
 * el valor cifrado y la columna en claro a NULL.
 */
export function datosCifradosEmpleado(
  companyId: string,
  d: { naf?: string | null; discapacidad?: number | null },
): { naf?: null; nafEnc?: string | null; discapacidad?: null; discapacidadEnc?: string | null } {
  const out: { naf?: null; nafEnc?: string | null; discapacidad?: null; discapacidadEnc?: string | null } = {};
  if (d.naf !== undefined) {
    out.naf = null;
    out.nafEnc = cifrarNaf(companyId, d.naf);
  }
  if (d.discapacidad !== undefined) {
    out.discapacidad = null;
    out.discapacidadEnc = cifrarDiscapacidad(companyId, d.discapacidad);
  }
  return out;
}
