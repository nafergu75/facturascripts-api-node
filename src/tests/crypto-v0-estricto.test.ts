/**
 * SEG-11: el descifrado v0 (decrypt, las claves de FacturaScripts) exige lo que
 * escribe encrypt: IV de 12 bytes y etiqueta GCM de 16. Node aceptaria una
 * etiqueta recortada (4 bytes) o un IV de otro largo.
 */
import { createCipheriv, randomBytes } from 'crypto';
import { decrypt, encrypt } from '../utils/crypto';

const KEY = Buffer.from(process.env.ENCRYPTION_KEY as string, 'hex');

/** Cifra a mano con un IV del largo pedido (lo que encrypt nunca hace). */
function cifrarConIv(plano: string, iv: Buffer): string {
  const c = createCipheriv('aes-256-gcm', KEY, iv);
  const datos = Buffer.concat([c.update(plano, 'utf8'), c.final()]);
  return [iv.toString('hex'), c.getAuthTag().toString('hex'), datos.toString('hex')].join(':');
}

describe('decrypt v0 estricto (SEG-11)', () => {
  it('ida y vuelta como siempre', () => {
    expect(decrypt(encrypt('clave FS con ñ'))).toBe('clave FS con ñ');
  });

  it('rechaza una etiqueta GCM recortada (que Node daria por buena)', () => {
    const [iv, tag, datos] = encrypt('clave FS').split(':');
    expect(() => decrypt(`${iv}:${tag.slice(0, 8)}:${datos}`)).toThrow(/formato/i);
    expect(() => decrypt(`${iv}:${tag.slice(0, 24)}:${datos}`)).toThrow(/formato/i);
  });

  it('rechaza un IV que no mide 12 bytes, aunque el dato sea autentico', () => {
    const conIv16 = cifrarConIv('clave FS', randomBytes(16));
    expect(() => decrypt(conIv16)).toThrow(/formato/i);
    const conIv8 = cifrarConIv('clave FS', randomBytes(8));
    expect(() => decrypt(conIv8)).toThrow(/formato/i);
  });

  it('rechaza hexadecimal invalido o partes de mas', () => {
    const [iv, tag, datos] = encrypt('clave FS').split(':');
    expect(() => decrypt(`${iv}:${tag}:${datos}0`)).toThrow(/formato/i);
    expect(() => decrypt(`${iv}:${tag}:${datos}zz`)).toThrow(/formato/i);
    expect(() => decrypt(`${iv}:${tag}:${datos}:extra`)).toThrow(/formato/i);
    expect(() => decrypt('')).toThrow(/formato/i);
  });
});
