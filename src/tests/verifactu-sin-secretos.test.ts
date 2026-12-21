/**
 * Guardas estaticas de la fase F2 de VERI*FACTU sobre el codigo:
 *  - el PFX y la contraseña cifrados (pfxEnc, passEnc) solo los toca
 *    certificado.service.ts (y el esquema); la copia local del vaciado los
 *    nombra solo para dejarlos vacios, y la rotacion de ENCRYPTION_KEY
 *    (SEG-11) los recifra sin registrarlos en ningun log;
 *  - nadie apaga la comprobacion del servidor TLS (rejectUnauthorized);
 *  - el cliente de la AEAT solo lo usan la prueba de conexion y el envio de
 *    registros (F3), siempre fuera de transaccion (enviarSoap lo comprueba);
 *  - node-forge solo se importa en certificado.ts (abrir el PKCS#12) y nunca
 *    se llama a sus verificaciones de firma.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '..');

function ficheros(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === 'tests' || f === 'node_modules' ? [] : ficheros(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}
const codigo = ficheros(SRC).map((p) => ({ ruta: relative(SRC, p).split('\\').join('/'), texto: readFileSync(p, 'utf8') }));

describe('VERI*FACTU F2: sin secretos ni atajos en el codigo', () => {
  it('pfxEnc y passEnc solo en certificado.service.ts (y en la copia del vaciado, solo para dejarlos fuera)', () => {
    const con = codigo.filter((f) => /\bpfxEnc\b|\bpassEnc\b/.test(f.texto)).map((f) => f.ruta);
    expect(con).toEqual(['services/rotacionClave.service.ts', 'services/vaciadoProduccion/copia.ts', 'services/verifactu/certificado.service.ts']);
    // La rotacion (SEG-11) no usa el logger ni la consola: solo escribe recuentos e ids.
    const rotacion = codigo.find((f) => f.ruta === 'services/rotacionClave.service.ts')!.texto;
    expect(rotacion).not.toMatch(/\blogger\b|console\./);
    // En copia.ts solo salen en la lista de columnas que la copia local deja vacias.
    const copia = codigo.find((f) => f.ruta === 'services/vaciadoProduccion/copia.ts')!.texto;
    const lineas = copia.split('\n').filter((l) => /\bpfxEnc\b|\bpassEnc\b/.test(l));
    expect(lineas).toHaveLength(1);
    expect(lineas[0]).toMatch(/^export const COLUMNAS_SIN_COPIA\b.*\{ VerifactuCertificado: \['pfxEnc', 'passEnc'\] \};\s*$/);
  });

  it('ningun rejectUnauthorized en src', () => {
    expect(codigo.filter((f) => /rejectUnauthorized/.test(f.texto)).map((f) => f.ruta)).toEqual([]);
  });

  it('cliente-aeat solo lo usan la prueba de conexion y el envio (fuera de transaccion)', () => {
    const usan = codigo.filter((f) => /from '[./a-zA-Z]*cliente-aeat'/.test(f.texto)).map((f) => f.ruta);
    expect(usan).toEqual(['services/verifactu/conexion.service.ts', 'services/verifactu/envio.service.ts']);
  });

  it('node-forge solo en certificado.ts, y nunca para verificar firmas', () => {
    const forge = codigo.filter((f) => /from 'node-forge'|require\('node-forge'\)/.test(f.texto)).map((f) => f.ruta);
    expect(forge).toEqual(['services/verifactu/certificado.ts']);
    const texto = codigo.find((f) => f.ruta === 'services/verifactu/certificado.ts')!.texto;
    expect(texto).not.toMatch(/\.verify\(|verifyCertificateChain|createCaStore/);
  });
});
