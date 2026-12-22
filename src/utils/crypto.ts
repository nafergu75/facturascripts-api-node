import { config } from '../config/env';
import { dentroDeTransaccion } from '../config/guardaTransaccion';
import { cifrarV0Con, cifrarV1Con, descifrarV0Con, descifrarV1Con } from './cifradoClaves';

/**
 * Cifrado simetrico AES-256-GCM para secretos en reposo (p.ej. las FS_API_KEY
 * de cada empresa). La clave (ENCRYPTION_KEY) son 32 bytes en hex (64 chars).
 *
 * Formato de salida: "<iv_hex>:<authTag_hex>:<ciphertext_hex>".
 * Las primitivas estan en cifradoClaves.ts; decrypt exige IV de 12 bytes y
 * etiqueta de 16 (SEG-11).
 */
const KEY = Buffer.from(config.encryptionKey, 'hex');

export function encrypt(plain: string): string {
  return cifrarV0Con(KEY, plain);
}

export function decrypt(payload: string): string {
  return descifrarV0Con(KEY, payload);
}

// ---------- Version 1 (VERI*FACTU: certificado y su contraseña) ----------
//
// Formato: "v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>", AES-256-GCM con la
// misma ENCRYPTION_KEY y un contexto como datos asociados (AAD): un secreto
// copiado a otra empresa o a otro campo no se descifra. El prefijo de version
// permite rotar la clave sin romper lo guardado.
// Para rotar ENCRYPTION_KEY: scripts/rotar-encryption-key.ts (SEG-11), que
// vuelve a cifrar los certificados y las claves de FacturaScripts.
//
// Ni se cifra ni se descifra dentro de una transaccion (spec verifactu, 2.5):
// el certificado solo se abre fuera, justo antes de usarlo.

function exigirFueraDeTransaccion(): void {
  if (dentroDeTransaccion()) throw new Error('Cifrado v1: no se cifra ni se descifra dentro de una transacción.');
}

/** Cifra `plano` ligado a `contexto` (p. ej. "verifactu:<companyId>:pfx"). */
export function cifrarV1(plano: string, contexto: string): string {
  exigirFueraDeTransaccion();
  return cifrarV1Con(KEY, plano, contexto);
}

/**
 * Descifra lo de cifrarV1 con el mismo contexto. Error si falta el prefijo, el
 * contexto no casa o el dato se ha tocado. El IV y la etiqueta tienen que medir
 * lo que mide cifrarV1: Node aceptaria una etiqueta GCM recortada (4 bytes), que
 * se adivina mucho antes.
 */
export function descifrarV1(texto: string, contexto: string): string {
  exigirFueraDeTransaccion();
  return descifrarV1Con(KEY, texto, contexto);
}
