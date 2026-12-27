/**
 * Bloque 7, tanda E (E4), REGRESION: el certificado .p12 de VERI*FACTU por la API,
 * con una empresa y unos usuarios propios (sufijo al azar) que se borran al acabar.
 *  - quien puede: solo el administrador de la empresa; contable, ventas y solo
 *    lectura 403; el administrador de otra empresa 403; sin token 401;
 *  - lo que se rechaza (no es .p12, mas de 64 KB, contraseña mala, caducado, aun
 *    no valido) no deja nada guardado y no repite la contraseña;
 *  - lo que se guarda va cifrado y la contraseña, el fichero y su clave privada
 *    no aparecen EN CLARO EN NINGUNA COLUMNA de la base (se repasan todas);
 *  - lo que devuelve la API son metadatos: ni el fichero ni la contraseña.
 *
 * Certificados autofirmados generados aqui; ninguna peticion sale del equipo.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';
import { descifrarV1 } from '../utils/crypto';
import { crearCertificado, pkcs12, sujetoRepresentante } from './ayuda-certificados';
import { borrarEmpresas } from './b7-c1-limpieza';

jest.setTimeout(300_000);

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const cif = (letra: 'A' | 'B') => {
  const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
  return `${letra}${siete}${controlCif(siete).cifra}`;
};
const E = `e4cert-${SUFIJO}`;
const OTRA = `e4cert-otra-${SUFIJO}`;
const NIF_E = cif('A');
// Al azar y largas: si aparecen en una columna, es que se han guardado en claro.
const CLAVE = `Buena-${randomBytes(12).toString('hex')}`;
const CLAVE_MALA = `Mala-${randomBytes(12).toString('hex')}`;

let hash = '';
let pfxBueno: Buffer;
let pfxCaducado: Buffer;
let pfxFuturo: Buffer;
let clavePrivadaPem = '';
const tokens: Record<string, string> = {};
const usuarios: string[] = [];

const subir = (t: string | null, pfx: Buffer | null, campos: Record<string, string> = { contrasena: CLAVE }, empresa = E) => {
  let r = request(app).put(`/companies/${empresa}/verifactu/certificado`);
  if (t) r = r.set('Authorization', `Bearer ${t}`);
  if (pfx) r = r.attach('certificado', pfx, 'certificado.p12');
  for (const [k, v] of Object.entries(campos)) r = r.field(k, v);
  return r;
};
const configuracion = (t: string, empresa = E) => request(app).get(`/companies/${empresa}/verifactu/configuracion`).set('Authorization', `Bearer ${t}`);
const guardados = () => prisma.verifactuCertificado.count({ where: { companyId: E } });

/** Cuantas filas de CUALQUIER columna de texto, JSON o binaria de la base contienen cada aguja. */
async function buscarEnTodaLaBase(agujas: Record<string, string>): Promise<{ columnas: number; hallazgos: string[] }> {
  const nombres = Object.keys(agujas);
  const cols = await prisma.$queryRaw<Array<{ t: string; c: string }>>`
    SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND DATA_TYPE IN ('char','varchar','tinytext','text','mediumtext','longtext','json','blob','mediumblob','longblob','varbinary','binary')`;
  const hallazgos: string[] = [];
  for (const { t, c } of cols) {
    if (!/^[A-Za-z0-9_]+$/.test(t) || !/^[A-Za-z0-9_]+$/.test(c)) continue;
    const sumas = nombres.map((_, i) => `COALESCE(SUM(INSTR(\`${c}\`, ?) > 0), 0) AS a${i}`).join(', ');
    const fila = (await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(`SELECT ${sumas} FROM \`${t}\``, ...nombres.map((n) => agujas[n])))[0];
    nombres.forEach((n, i) => {
      if (Number(fila[`a${i}`] ?? 0) > 0) hallazgos.push(`${n} en ${t}.${c}`);
    });
  }
  return { columnas: cols.length, hallazgos };
}

beforeAll(async () => {
  hash = await hashPassword(randomBytes(18).toString('base64url'));
  const sujeto = sujetoRepresentante(NIF_E, 'EMPRESA E4 SA');
  const bueno = crearCertificado({ sujeto });
  clavePrivadaPem = bueno.clavePem;
  pfxBueno = pkcs12({ cert: bueno, contrasena: CLAVE });
  pfxCaducado = pkcs12({ cert: crearCertificado({ sujeto, desde: new Date(Date.now() - 700 * 86_400_000), hasta: new Date(Date.now() - 86_400_000) }), contrasena: CLAVE });
  pfxFuturo = pkcs12({ cert: crearCertificado({ sujeto, desde: new Date(Date.now() + 5 * 86_400_000), hasta: new Date(Date.now() + 400 * 86_400_000) }), contrasena: CLAVE });

  for (const [id, nif, nombre] of [[E, NIF_E, 'EMPRESA E4 SA'], [OTRA, cif('B'), 'OTRA E4 SL']]) {
    await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: '', fsApiKeyEnc: '' } });
    await prisma.legalConfig.create({ data: { companyId: id, tipoSociedad: id === E ? 'SA' : 'SL', denominacion: nombre, nif } });
  }
  const crear = async (nombre: string, companyId: string, role: 'admin' | 'contable' | 'ventas' | 'solo_lectura') => {
    const u = await prisma.user.create({
      data: { email: `e4cert-${nombre}-${SUFIJO}@test.local`, passwordHash: hash, memberships: { create: [{ companyId, role }] } },
      select: { id: true, email: true },
    });
    usuarios.push(u.id);
    tokens[nombre] = authService.generateToken({ huellaContrasena: huellaContrasena(hash), userId: u.id, email: u.email, roles: [], companies: [] });
  };
  await crear('admin', E, 'admin');
  await crear('contable', E, 'contable');
  await crear('ventas', E, 'ventas');
  await crear('lectura', E, 'solo_lectura');
  await crear('ajeno', OTRA, 'admin');
});

afterAll(async () => {
  await borrarEmpresas([E, OTRA]);
  await prisma.auditLog.deleteMany({ where: { userId: { in: usuarios } } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
});

describe('E4: certificado .p12 de VERI*FACTU', () => {
  it('solo lo toca el administrador de la empresa: los demas perfiles 403, sin token 401', async () => {
    expect((await subir(null, pfxBueno)).status).toBe(401);
    for (const perfil of ['contable', 'ventas', 'lectura']) {
      const t = tokens[perfil];
      expect((await subir(t, pfxBueno)).status).toBe(403);
      expect((await configuracion(t)).status).toBe(403);
      expect((await request(app).delete(`/companies/${E}/verifactu/certificado`).set('Authorization', `Bearer ${t}`)).status).toBe(403);
      expect((await request(app).post(`/companies/${E}/verifactu/certificado/probar`).set('Authorization', `Bearer ${t}`).send({})).status).toBe(403);
    }
    expect(await guardados()).toBe(0);
  });

  it('el administrador de otra empresa no entra (403) y no deja nada', async () => {
    const r = await subir(tokens.ajeno, pfxBueno);
    expect(r.status).toBe(403);
    expect((await configuracion(tokens.ajeno)).status).toBe(403);
    expect(await guardados()).toBe(0);
  });

  it('lo que no vale se rechaza con su motivo, sin guardar nada y sin repetir la contraseña', async () => {
    const casos: Array<[string, Buffer | null, Record<string, string>, string]> = [
      ['sin fichero', null, { contrasena: CLAVE }, 'VERIFACTU_CERT_FICHERO'],
      ['no es un .p12', randomBytes(2048), { contrasena: CLAVE }, 'VERIFACTU_CERT_FICHERO'],
      ['un PEM', Buffer.from(clavePrivadaPem.replace(/PRIVATE KEY/g, 'CERTIFICATE')), { contrasena: CLAVE }, 'VERIFACTU_CERT_FICHERO'],
      ['mas de 64 KB', Buffer.alloc(64 * 1024 + 1, 7), { contrasena: CLAVE }, 'VERIFACTU_CERT_GRANDE'],
      ['contraseña mala', pfxBueno, { contrasena: CLAVE_MALA }, 'VERIFACTU_CERT_CONTRASENA'],
      ['sin contraseña', pfxBueno, {}, 'VERIFACTU_CERT_CONTRASENA'],
      ['caducado', pfxCaducado, { contrasena: CLAVE }, 'VERIFACTU_CERT_CADUCADO'],
      ['aun no valido', pfxFuturo, { contrasena: CLAVE }, 'VERIFACTU_CERT_AUN_NO_VALIDO'],
    ];
    for (const [caso, pfx, campos, codigo] of casos) {
      const r = await subir(tokens.admin, pfx, campos);
      expect([caso, r.status, r.body?.details?.codigo]).toEqual([caso, 400, codigo]);
      const texto = JSON.stringify(r.body);
      expect(texto).not.toContain(CLAVE);
      expect(texto).not.toContain(CLAVE_MALA);
    }
    expect(await guardados()).toBe(0);
  });

  it('el bueno se guarda cifrado y ligado a la empresa; la API solo devuelve metadatos', async () => {
    const r = await subir(tokens.admin, pfxBueno);
    expect(r.status).toBe(200);
    const texto = JSON.stringify(r.body) + JSON.stringify((await configuracion(tokens.admin)).body);
    expect(texto).not.toContain(CLAVE);
    expect(texto).not.toMatch(/pfxEnc|passEnc|"v1:/);
    const b64 = pfxBueno.toString('base64');
    for (let i = 0; i + 40 <= b64.length; i += 40) expect(texto).not.toContain(b64.slice(i, i + 40));

    const fila = await prisma.verifactuCertificado.findUniqueOrThrow({ where: { companyId: E } });
    expect(fila.pfxEnc).toMatch(/^v1:/);
    expect(fila.passEnc).toMatch(/^v1:/);
    expect(Buffer.from(descifrarV1(fila.pfxEnc, `verifactu:${E}:pfx`), 'base64').equals(pfxBueno)).toBe(true);
    expect(descifrarV1(fila.passEnc, `verifactu:${E}:pass`)).toBe(CLAVE);
    // Copiado a otra empresa, o un campo por el otro, no se descifra.
    expect(() => descifrarV1(fila.pfxEnc, `verifactu:${OTRA}:pfx`)).toThrow();
    expect(() => descifrarV1(fila.passEnc, `verifactu:${E}:pfx`)).toThrow();
  });

  it('nada en claro en ninguna columna de la base: ni contraseñas, ni el fichero, ni su clave privada', async () => {
    const b64 = pfxBueno.toString('base64');
    const cuerpoClave = clavePrivadaPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    const r = await buscarEnTodaLaBase({
      // Control: el NIF si esta guardado en claro; si no sale, la busqueda no vale.
      control: NIF_E,
      'contraseña buena': CLAVE,
      'contraseña mala': CLAVE_MALA,
      'fichero (base64, principio)': b64.slice(0, 48),
      'fichero (base64, mitad)': b64.slice(1000, 1048),
      'fichero (hex)': pfxBueno.toString('hex').slice(200, 264),
      'fichero (binario)': pfxBueno.subarray(100, 132).toString('latin1'),
      'clave privada (PEM)': cuerpoClave.slice(64, 112),
    });
    expect(r.columnas).toBeGreaterThan(100);
    expect(r.hallazgos.filter((h) => h.startsWith('control')).length).toBeGreaterThan(0);
    expect(r.hallazgos.filter((h) => !h.startsWith('control'))).toEqual([]);
  });

  it('borrarlo lo quita de la base y queda anotado sin secretos', async () => {
    const r = await request(app).delete(`/companies/${E}/verifactu/certificado`).set('Authorization', `Bearer ${tokens.admin}`);
    expect(r.status).toBe(200);
    expect(await guardados()).toBe(0);
    const bitacora = await prisma.verifactuBitacora.findMany({ where: { companyId: E }, select: { tipo: true, detalle: true } });
    expect(bitacora.map((b) => b.tipo).sort()).toEqual(['CERT_BORRADO', 'CERT_SUBIDO']);
    expect(JSON.stringify(bitacora)).not.toContain(CLAVE);
  });
});
