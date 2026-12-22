/**
 * Rotacion de ENCRYPTION_KEY (SEG-11) sobre BD real, con claves generadas aqui
 * (nunca la real) y datos sinteticos:
 *  - --simular no escribe y dice cuantos cambiaria;
 *  - recifra fsApiKeyEnc (v0) y pfxEnc/passEnc (v1 con su contexto) con la nueva;
 *  - salta vacios y lo que ya esta con la clave nueva; repetir no cambia nada;
 *  - lo que no se descifra con ninguna clave se deja como esta y sale como error;
 *  - el resumen no lleva ni valores cifrados ni en claro.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';
import { cifrarV0Con, cifrarV1Con, descifrarV0Con, descifrarV1Con } from '../utils/cifradoClaves';
import { contextoPass, contextoPfx } from '../services/verifactu/certificado.service';
import { contextoPassRotacion, contextoPfxRotacion, main, rotarClave, clavesDesdeEntorno } from '../services/rotacionClave.service';

jest.setTimeout(120_000);

const prisma = new PrismaClient();
const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const HEX_VIEJA = randomBytes(32).toString('hex');
const HEX_NUEVA = randomBytes(32).toString('hex');
const VIEJA = Buffer.from(HEX_VIEJA, 'hex');
const NUEVA = Buffer.from(HEX_NUEVA, 'hex');
const CLAVES = { anterior: VIEJA, nueva: NUEVA };

const E_VIEJA = `rot-vieja-${SUFIJO}`;
const E_NUEVA = `rot-nueva-${SUFIJO}`;
const E_VACIA = `rot-vacia-${SUFIJO}`;
const E_ROTA = `rot-rota-${SUFIJO}`;
const E_CERT = `rot-cert-${SUFIJO}`;
const E_CERT_ROTO = `rot-certroto-${SUFIJO}`;
const EMPRESAS = [E_VIEJA, E_NUEVA, E_VACIA, E_ROTA, E_CERT, E_CERT_ROTO];

const FS_VIEJA = `fs-clave-vieja-${SUFIJO}`;
const FS_NUEVA = `fs-clave-nueva-${SUFIJO}`;
const PFX = randomBytes(64).toString('base64');
const PASS = `Contraseña ñ ${SUFIJO}`;
const OTRA_CLAVE = randomBytes(32);

const original: Record<string, string> = {};

/** Solo nuestras filas: la base de pruebas tiene las de otros ficheros. */
async function leer() {
  const empresas = await prisma.company.findMany({ where: { id: { in: EMPRESAS } }, select: { id: true, fsApiKeyEnc: true } });
  const certs = await prisma.verifactuCertificado.findMany({ where: { companyId: { in: EMPRESAS } }, select: { companyId: true, pfxEnc: true, passEnc: true } });
  return { fs: Object.fromEntries(empresas.map((e) => [e.id, e.fsApiKeyEnc])), cert: Object.fromEntries(certs.map((c) => [c.companyId, c])) };
}

const certificado = (companyId: string, pfxEnc: string, passEnc: string) => ({
  companyId, pfxEnc, passEnc, titular: 'TITULAR PRUEBA', nifTitular: 'A00000000', emisor: 'CA PRUEBA', numeroSerie: '01',
  validoDesde: new Date('2026-01-01'), caducaEn: new Date('2028-01-01'), huellaSha256: 'a'.repeat(64), subidoPor: 'test',
});

beforeAll(async () => {
  const fs: Record<string, string> = {
    [E_VIEJA]: cifrarV0Con(VIEJA, FS_VIEJA),
    [E_NUEVA]: cifrarV0Con(NUEVA, FS_NUEVA),
    [E_VACIA]: '',
    [E_ROTA]: cifrarV0Con(OTRA_CLAVE, 'de otra clave'),
    [E_CERT]: '',
    [E_CERT_ROTO]: '',
  };
  for (const id of EMPRESAS) {
    await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: fs[id] } });
    original[`fs:${id}`] = fs[id];
  }
  const c1 = certificado(E_CERT, cifrarV1Con(VIEJA, PFX, contextoPfxRotacion(E_CERT)), cifrarV1Con(VIEJA, PASS, contextoPassRotacion(E_CERT)));
  // PFX bien con la vieja, contrasena con una clave que no es ninguna de las dos: no se toca nada del registro.
  const c2 = certificado(E_CERT_ROTO, cifrarV1Con(VIEJA, PFX, contextoPfxRotacion(E_CERT_ROTO)), cifrarV1Con(OTRA_CLAVE, PASS, contextoPassRotacion(E_CERT_ROTO)));
  await prisma.verifactuCertificado.create({ data: c1 });
  await prisma.verifactuCertificado.create({ data: c2 });
  original[`pfx:${E_CERT}`] = c1.pfxEnc;
  original[`pass:${E_CERT}`] = c1.passEnc;
  original[`pfx:${E_CERT_ROTO}`] = c2.pfxEnc;
  original[`pass:${E_CERT_ROTO}`] = c2.passEnc;
});

afterAll(async () => {
  await prisma.verifactuCertificado.deleteMany({ where: { companyId: { in: EMPRESAS } } });
  await prisma.company.deleteMany({ where: { id: { in: EMPRESAS } } });
  await prisma.$disconnect();
});

describe('rotacion de ENCRYPTION_KEY (SEG-11)', () => {
  it('los contextos son los mismos que usa el certificado', () => {
    expect(contextoPfxRotacion('x')).toBe(contextoPfx('x'));
    expect(contextoPassRotacion('x')).toBe(contextoPass('x'));
  });

  it('claves: faltan, mal formadas o iguales -> error claro', () => {
    expect(() => clavesDesdeEntorno({})).toThrow(/ENCRYPTION_KEY_ANTERIOR/);
    expect(() => clavesDesdeEntorno({ ENCRYPTION_KEY_ANTERIOR: HEX_VIEJA })).toThrow(/ENCRYPTION_KEY /);
    expect(() => clavesDesdeEntorno({ ENCRYPTION_KEY_ANTERIOR: 'abc', ENCRYPTION_KEY: HEX_NUEVA })).toThrow(/64/);
    expect(() => clavesDesdeEntorno({ ENCRYPTION_KEY_ANTERIOR: HEX_VIEJA, ENCRYPTION_KEY: HEX_VIEJA })).toThrow(/misma/);
  });

  it('--simular no escribe y cuenta lo que cambiaria (sin imprimir valores)', async () => {
    const salida: string[] = [];
    const codigo = await main(['--simular'], { ENCRYPTION_KEY_ANTERIOR: HEX_VIEJA, ENCRYPTION_KEY: HEX_NUEVA }, () => new PrismaClient(), (s) => void salida.push(s));
    const ahora = await leer();
    for (const id of EMPRESAS) expect(ahora.fs[id]).toBe(original[`fs:${id}`]);
    expect(ahora.cert[E_CERT].pfxEnc).toBe(original[`pfx:${E_CERT}`]);
    expect(ahora.cert[E_CERT].passEnc).toBe(original[`pass:${E_CERT}`]);

    const texto = salida.join('');
    expect(texto).toMatch(/SIMULACION/);
    expect(texto).toContain(E_ROTA);
    expect(texto).toContain('VerifactuCertificado');
    // Errores presentes (de nuestras filas) -> codigo 1.
    expect(codigo).toBe(1);
    for (const secreto of [FS_VIEJA, FS_NUEVA, PFX, PASS, HEX_VIEJA, HEX_NUEVA, ...Object.values(original).filter(Boolean)]) {
      expect(texto).not.toContain(secreto);
    }
  });

  it('recifra con la clave nueva, salta vacios y lo ya rotado, y no toca lo que no descifra', async () => {
    const r = await rotarClave(prisma, CLAVES, { simular: false });
    const ahora = await leer();

    // v0 rotado: ya no se abre con la vieja, si con la nueva, mismo texto.
    expect(ahora.fs[E_VIEJA]).not.toBe(original[`fs:${E_VIEJA}`]);
    expect(descifrarV0Con(NUEVA, ahora.fs[E_VIEJA])).toBe(FS_VIEJA);
    expect(() => descifrarV0Con(VIEJA, ahora.fs[E_VIEJA])).toThrow();
    // Ya con la nueva, vacio y roto: igual que estaban.
    expect(ahora.fs[E_NUEVA]).toBe(original[`fs:${E_NUEVA}`]);
    expect(ahora.fs[E_VACIA]).toBe('');
    expect(ahora.fs[E_ROTA]).toBe(original[`fs:${E_ROTA}`]);

    // v1 rotado con su contexto.
    expect(descifrarV1Con(NUEVA, ahora.cert[E_CERT].pfxEnc, contextoPfx(E_CERT))).toBe(PFX);
    expect(descifrarV1Con(NUEVA, ahora.cert[E_CERT].passEnc, contextoPass(E_CERT))).toBe(PASS);
    // Certificado con un campo indescifrable: el registro entero sin tocar.
    expect(ahora.cert[E_CERT_ROTO].pfxEnc).toBe(original[`pfx:${E_CERT_ROTO}`]);
    expect(ahora.cert[E_CERT_ROTO].passEnc).toBe(original[`pass:${E_CERT_ROTO}`]);

    expect(r.errores.map((e) => e.id)).toEqual(expect.arrayContaining([E_ROTA]));
    expect(r.errores.some((e) => e.modelo === 'VerifactuCertificado')).toBe(true);
  });

  it('idempotente: una segunda pasada no cambia nada de lo nuestro', async () => {
    const antes = await leer();
    await rotarClave(prisma, CLAVES, { simular: false });
    const despues = await leer();
    expect(despues).toEqual(antes);
  });
});
