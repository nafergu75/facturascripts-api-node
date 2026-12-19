import { logger } from '../config/logger';

/**
 * Registra por que Anthropic ha rechazado una lectura, sin el texto del error
 * (puede repetir datos del documento): estado HTTP, tipo de error de la API,
 * clase del SDK y, en fallos de red, el codigo del sistema (ENOTFOUND...).
 * Antes todo acababa en un 400 generico y no se sabia si era saldo, clave o red.
 */
export function registrarFalloAnthropic(origen: string, err: unknown): void {
  const e = err as {
    status?: number;
    name?: string;
    error?: { error?: { type?: string; message?: string } };
    cause?: { code?: string };
    message?: string;
  };
  const texto = e.error?.error?.message ?? e.message ?? '';
  logger.warn(`[ocr-claude] Anthropic rechaza la lectura (${origen})`, {
    http: e.status ?? null,
    tipo: e.error?.error?.type ?? null,
    clase: e.name ?? null,
    red: e.cause?.code ?? null,
    sinSaldo: /credit balance/i.test(texto),
  });
}
