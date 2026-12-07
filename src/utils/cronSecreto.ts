import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { config } from '../config/env';
import { HttpError } from './http-errors';

/**
 * Las tareas programadas (/cron/...) se protegen con `Authorization: Bearer
 * CRON_SECRET`, comparado en tiempo constante. Sin secreto configurado, 503;
 * si no casa, 401.
 */
export function exigirSecretoCron(req: Request): void {
  const secreto = config.cronSecret;
  if (!secreto) throw new HttpError(503, 'La tarea programada no está configurada (CRON_SECRET).');
  const recibido = Buffer.from(req.get('authorization') ?? '');
  const esperado = Buffer.from(`Bearer ${secreto}`);
  if (recibido.length !== esperado.length || !timingSafeEqual(recibido, esperado)) throw new HttpError(401, 'No autorizado.');
}
