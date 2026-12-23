import { z } from 'zod';
import { badRequest } from '../utils/http-errors';
import { hoyEspana } from '../utils/fechas';

/**
 * Datos que se anotan al presentar en el Registro Mercantil (expediente de
 * legalizacion o deposito de cuentas). Se validan antes de guardarlos (ARI-07).
 */
const FECHA = /^\d{4}-\d{2}-\d{2}$/;

const texto = (max: number, nombre: string) =>
  z
    .string({ error: (iss) => (iss.input === undefined ? undefined : `${nombre} debe ser texto.`) })
    .trim()
    .max(max, `${nombre}: como máximo ${max} caracteres.`)
    .optional()
    .transform((v) => (v ? v : undefined));

const fecha = z
  .string({ error: (iss) => (iss.input === undefined ? undefined : 'La fecha de presentación debe ser AAAA-MM-DD.') })
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined))
  .refine((v) => v === undefined || (FECHA.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v)), {
    message: 'La fecha de presentación debe ser AAAA-MM-DD.',
  });

/** PATCH /legalization-packages/:id. ACCEPTED no: ese paso es subir la diligencia. */
export const esquemaPresentacionExpediente = z.object({
  status: z.enum(['FILED', 'REJECTED'], { error: 'status debe ser FILED o REJECTED (el expediente se acepta subiendo la diligencia).' }).optional(),
  filedAt: fecha,
  registryOffice: texto(200, 'Registro'),
  registryEntryNumber: texto(100, 'Número de entrada'),
  csvJustificante: texto(100, 'CSV del justificante'),
});

/** POST /annual-accounts/:id/filing */
export const esquemaPresentacionCuentas = z.object({
  filedAt: fecha,
  registryEntryNumber: texto(100, 'Número de entrada'),
  csv: texto(100, 'CSV del justificante'),
});

export function leerPresentacion<T extends z.ZodTypeAny>(esquema: T, body: unknown): z.infer<T> {
  const r = esquema.safeParse(body ?? {});
  if (!r.success) throw badRequest(r.error.issues[0]?.message ?? 'Datos de presentación no válidos.');
  return r.data;
}

/** La presentacion no puede ser futura (hora de Espana) ni anterior al cierre del ejercicio. */
export function comprobarFechaPresentacion(filedAt: string | undefined, fy: { closingDate?: string | null; fechaFin: string }): void {
  if (!filedAt) return;
  if (filedAt > hoyEspana()) throw badRequest('La fecha de presentación no puede ser futura.');
  const cierre = fy.closingDate || fy.fechaFin;
  if (filedAt < cierre) throw badRequest(`La fecha de presentación no puede ser anterior al cierre del ejercicio (${cierre}).`);
}

/** La diligencia tiene que ser un PDF (cabecera %PDF-). */
export function comprobarEsPdf(buf: Buffer): void {
  if (buf.length < 5 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw badRequest('La diligencia tiene que ser un PDF.');
  }
}
