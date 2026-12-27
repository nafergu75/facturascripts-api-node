// Almacenamiento en Vercel Blob.
//
// Regresion: los ficheros (libros oficiales, cuentas anuales, facturas
// archivadas, documentos del lector) se subian con access 'public' y una ruta
// predecible (registro-mercantil/<companyId>/<fyId>/<nombre>): cualquiera que
// adivinara los ids podia descargar la contabilidad sin autenticarse. Ademas,
// sin allowOverwrite, re-subir la misma ruta (p. ej. el resumen mensual) fallaba.
const put = jest.fn(async (pathname: string) => ({ url: `https://store.private.blob.vercel-storage.com/${pathname}` }));
const get = jest.fn();
jest.mock('@vercel/blob', () => ({ put, get }));

process.env.BLOB_READ_WRITE_TOKEN = 'token-de-prueba';
// Como en produccion: las claves van a la raiz del almacen, sin carpeta de entorno (B4).
process.env.VERCEL_ENV = 'production';

import { promises as fsp } from 'fs';
import { getObject, putObject } from '../utils/storage';

function streamDe(texto: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(texto));
      c.close();
    },
  });
}

beforeEach(() => jest.clearAllMocks());

describe('storage en Vercel Blob', () => {
  it('sube en privado y permite sobrescribir la misma ruta', async () => {
    const ref = await putObject('registro-mercantil/1/fy/libro.pdf', Buffer.from('pdf'), 'application/pdf');
    expect(put).toHaveBeenCalledWith(
      'registro-mercantil/1/fy/libro.pdf',
      expect.any(Buffer),
      expect.objectContaining({ access: 'private', allowOverwrite: true, token: 'token-de-prueba' }),
    );
    expect(ref).toContain('libro.pdf');
  });

  it('lee los blobs con el token (get privado), no con un fetch anonimo', async () => {
    get.mockResolvedValue({ statusCode: 200, stream: streamDe('contenido'), headers: new Headers(), blob: {} });
    const fetchEspia = jest.spyOn(global, 'fetch');

    const buf = await getObject('https://store.private.blob.vercel-storage.com/a/b.pdf');

    expect(get).toHaveBeenCalledWith(
      'https://store.private.blob.vercel-storage.com/a/b.pdf',
      expect.objectContaining({ access: 'private', token: 'token-de-prueba' }),
    );
    expect(fetchEspia).not.toHaveBeenCalled();
    expect(buf.toString()).toBe('contenido');
    fetchEspia.mockRestore();
  });

  it('si el blob no existe, lanza un error claro', async () => {
    get.mockResolvedValue(null);
    await expect(getObject('https://store.private.blob.vercel-storage.com/no/existe.pdf')).rejects.toThrow(/no existe/);
  });
});

// SEG-16: getObject descargaba cualquier URL http(s) (SSRF) y leia cualquier
// ruta relativa al directorio del proceso (.env, codigo...). Solo debe leer
// blobs propios y ficheros dentro de storage/, como ya hacia deleteObject.
describe('getObject solo lee referencias propias', () => {
  it.each([
    '../.env',
    '.env',
    'src/app.ts',
    'storage/../.env',
    'storage/../../fuera.txt',
    'storage\\..\\.env',
    '/etc/passwd',
    'C:/Windows/win.ini',
  ])('rechaza la ruta %s sin leer el disco', async (ref) => {
    const leer = jest.spyOn(fsp, 'readFile');
    await expect(getObject(ref)).rejects.toThrow(/no válida/);
    expect(leer).not.toHaveBeenCalled();
    leer.mockRestore();
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'https://ejemplo.com/factura.pdf',
    'http://store.private.blob.vercel-storage.com/a.pdf',
    'https://blob.vercel-storage.com.ejemplo.com/a.pdf',
  ])('rechaza la URL %s sin llamar a fetch ni al Blob', async (ref) => {
    const fetchEspia = jest.spyOn(global, 'fetch');
    await expect(getObject(ref)).rejects.toThrow(/no válida/);
    expect(fetchEspia).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    fetchEspia.mockRestore();
  });

  it('el mensaje de error no repite la referencia', async () => {
    const err = await getObject('../secreto-xyz').catch((e: Error) => e);
    expect((err as Error).message).toMatch(/no válida/);
    expect((err as Error).message).not.toContain('secreto-xyz');
  });

  it('sigue leyendo una ruta local storage/... como la que devuelve putObject', async () => {
    const leer = jest.spyOn(fsp, 'readFile').mockResolvedValue(Buffer.from('local'));
    const buf = await getObject('storage/registro-mercantil/1/fy/libro.pdf');
    expect(buf.toString()).toBe('local');
    expect(String(leer.mock.calls[0][0]).replace(/\\/g, '/')).toMatch(/\/storage\/registro-mercantil\/1\/fy\/libro\.pdf$/);
    leer.mockRestore();
  });

  it('lee un fichero local con dos puntos seguidos en el nombre (factura..pdf)', async () => {
    const leer = jest.spyOn(fsp, 'readFile').mockResolvedValue(Buffer.from('local'));
    const buf = await getObject('storage/extractor-ia/1234-factura..pdf');
    expect(buf.toString()).toBe('local');
    expect(String(leer.mock.calls[0][0]).replace(/\\/g, '/')).toMatch(/\/storage\/extractor-ia\/1234-factura\.\.pdf$/);
    leer.mockRestore();
  });

  it('si el blob no existe, el error no repite la referencia', async () => {
    get.mockResolvedValue(null);
    const err = await getObject('https://store.private.blob.vercel-storage.com/secreto-xyz/a.pdf').catch((e: Error) => e);
    expect((err as Error).message).toMatch(/no existe/);
    expect((err as Error).message).not.toContain('secreto-xyz');
  });
});
