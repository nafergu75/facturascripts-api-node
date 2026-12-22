import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/**
 * Primitivas AES-256-GCM con la clave como parametro (SEG-11). Las usan
 * utils/crypto.ts (con ENCRYPTION_KEY) y la rotacion de clave
 * (services/rotacionClave.service.ts), que necesita la clave vieja y la nueva
 * a la vez. No leen config: el script de rotacion no exige el resto del .env.
 *
 *   v0: "<iv_hex>:<authTag_hex>:<ciphertext_hex>"          (claves de FacturaScripts)
 *   v1: "v1:<iv_hex>:<authTag_hex>:<ciphertext_hex>" + AAD (certificado VERI*FACTU)
 *
 * IV de 12 bytes y etiqueta de 16, siempre: Node aceptaria una etiqueta GCM
 * recortada (4 bytes), que se adivina mucho antes.
 */
export const PREFIJO_V1 = 'v1:';

/** IV de 12 bytes, etiqueta de 16 y datos en hexadecimal: lo que se escribe, y nada mas. */
const FORMATO = /^([0-9a-f]{24}):([0-9a-f]{32}):((?:[0-9a-f]{2})*)$/;

/** Clave de 32 bytes a partir de 64 caracteres hexadecimales. */
export function claveDesdeHex(hex: string | undefined, nombre = 'la clave'): Buffer {
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${nombre} debe tener 64 caracteres hexadecimales (32 bytes).`);
  return Buffer.from(hex, 'hex');
}

function cifrar(clave: Buffer, plano: string, aad?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', clave, iv, { authTagLength: 16 });
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plano, 'utf8'), cipher.final()]);
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), enc.toString('hex')].join(':');
}

function descifrar(clave: Buffer, cuerpo: string, aad: string | undefined, error: string): string {
  const m = FORMATO.exec(cuerpo);
  if (!m) throw new Error(error);
  const [, ivHex, tagHex, dataHex] = m;
  const decipher = createDecipheriv('aes-256-gcm', clave, Buffer.from(ivHex, 'hex'), { authTagLength: 16 });
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}

export function cifrarV0Con(clave: Buffer, plano: string): string {
  return cifrar(clave, plano);
}

/**
 * Descifra v0. Las mayusculas en el hexadecimal se toleran (datos antiguos
 * escritos a mano); el largo del IV y de la etiqueta, no.
 */
export function descifrarV0Con(clave: Buffer, texto: string): string {
  if (typeof texto !== 'string') throw new Error('Formato de secreto cifrado invalido.');
  return descifrar(clave, texto.toLowerCase(), undefined, 'Formato de secreto cifrado invalido.');
}

export function cifrarV1Con(clave: Buffer, plano: string, contexto: string): string {
  if (!contexto) throw new Error('Cifrado v1: falta el contexto.');
  return `${PREFIJO_V1}${cifrar(clave, plano, contexto)}`;
}

export function descifrarV1Con(clave: Buffer, texto: string, contexto: string): string {
  if (typeof texto !== 'string' || !texto.startsWith(PREFIJO_V1)) throw new Error('Cifrado v1: falta el prefijo de versión.');
  return descifrar(clave, texto.slice(PREFIJO_V1.length), contexto, 'Cifrado v1: formato no válido.');
}
