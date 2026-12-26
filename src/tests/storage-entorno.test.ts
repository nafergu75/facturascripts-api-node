// B4 (bloque 7): el almacen de ficheros separa vista previa y desarrollo de produccion.
// Con el mismo token, una vista previa escribia en las mismas rutas que produccion
// (previsibles y con allowOverwrite) y la limpieza de subidas borraba las de todos.
const put = jest.fn(async (pathname: string) => ({ url: `https://store.private.blob.vercel-storage.com/${pathname}` }));
const get = jest.fn();
const del = jest.fn();
const list = jest.fn();
jest.mock('@vercel/blob', () => ({ put, get, del, list }));

process.env.BLOB_READ_WRITE_TOKEN = 'token-de-prueba';
process.env.VERCEL_ENV = 'preview';

import { deleteObject, deleteObjects, getObject, getObjectByKey, listObjects, putObject, selectorAlmacen } from '../utils/storage';

const stream = (texto: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(texto));
      c.close();
    },
  });
const BLOB = 'https://store.private.blob.vercel-storage.com';

beforeEach(() => jest.clearAllMocks());

describe('selector del almacen', () => {
  it.each([
    ['sin token: disco local', {}, { proveedor: 'disco', prefijo: '' }],
    ['sin token aunque haya VERCEL_ENV: disco local', { VERCEL_ENV: 'preview' }, { proveedor: 'disco', prefijo: '' }],
    ['produccion: Blob en la raiz, como siempre', { BLOB_READ_WRITE_TOKEN: 't', VERCEL_ENV: 'production' }, { proveedor: 'blob', prefijo: '' }],
    ['vista previa: su carpeta', { BLOB_READ_WRITE_TOKEN: 't', VERCEL_ENV: 'preview' }, { proveedor: 'blob', prefijo: 'preview/' }],
    ['desarrollo: su carpeta', { BLOB_READ_WRITE_TOKEN: 't', VERCEL_ENV: 'development' }, { proveedor: 'blob', prefijo: 'development/' }],
    ['token sin VERCEL_ENV: raiz, como antes', { BLOB_READ_WRITE_TOKEN: 't' }, { proveedor: 'blob', prefijo: '' }],
    ['un valor raro no se usa para formar la ruta', { BLOB_READ_WRITE_TOKEN: 't', VERCEL_ENV: '../produccion' }, { proveedor: 'blob', prefijo: '' }],
    ['mayusculas o espacios no cuentan como vista previa', { BLOB_READ_WRITE_TOKEN: 't', VERCEL_ENV: 'Preview ' }, { proveedor: 'blob', prefijo: '' }],
  ])('%s', (_n, fuente, esperado) => {
    expect(selectorAlmacen(fuente as NodeJS.ProcessEnv)).toEqual(esperado);
  });
});

describe('en una vista previa, las claves van bajo preview/', () => {
  it('subir: la ruta lleva la carpeta del entorno y no puede pisar la de produccion', async () => {
    const ref = await putObject('registro-mercantil/1/fy/libro.pdf', Buffer.from('pdf'), 'application/pdf');
    expect(put).toHaveBeenCalledWith('preview/registro-mercantil/1/fy/libro.pdf', expect.any(Buffer), expect.objectContaining({ access: 'private' }));
    expect(ref).toBe(`${BLOB}/preview/registro-mercantil/1/fy/libro.pdf`);
  });

  it('leer y borrar por clave', async () => {
    get.mockResolvedValue({ statusCode: 200, stream: stream('trozo') });
    expect((await getObjectByKey('puesta-en-marcha/subidas/E/1'))!.toString()).toBe('trozo');
    expect(get).toHaveBeenCalledWith('preview/puesta-en-marcha/subidas/E/1', expect.objectContaining({ access: 'private' }));
    await deleteObjects(['arranque/E/c/a', 'arranque/E/c/b']);
    expect(del).toHaveBeenCalledWith(['preview/arranque/E/c/a', 'preview/arranque/E/c/b'], expect.anything());
  });

  it('listar: solo su carpeta, y devuelve las claves sin ella', async () => {
    list.mockResolvedValue({ blobs: [{ pathname: 'preview/puesta-en-marcha/subidas/E/1', uploadedAt: '2026-12-26T10:00:00Z' }], hasMore: false });
    expect(await listObjects('puesta-en-marcha/subidas/')).toEqual([{ key: 'puesta-en-marcha/subidas/E/1', fecha: new Date('2026-12-26T10:00:00Z') }]);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'preview/puesta-en-marcha/subidas/' }));
  });

  it('lo ya guardado se sigue leyendo por su referencia, este donde este', async () => {
    get.mockResolvedValue({ statusCode: 200, stream: stream('libro'), headers: new Headers(), blob: {} });
    expect((await getObject(`${BLOB}/registro-mercantil/1/fy/libro.pdf`)).toString()).toBe('libro');
    expect(get).toHaveBeenCalledWith(`${BLOB}/registro-mercantil/1/fy/libro.pdf`, expect.anything());
  });

  it('borrar por referencia: lo de su carpeta si; un fichero de fuera (produccion) no se toca', async () => {
    await deleteObject(`${BLOB}/registro-mercantil/1/fy/libro.pdf`);
    await deleteObject(`${BLOB}/previewX/otro.pdf`);
    expect(del).not.toHaveBeenCalled();
    await deleteObject(`${BLOB}/preview/lector/1/doc.pdf`);
    expect(del).toHaveBeenCalledWith(`${BLOB}/preview/lector/1/doc.pdf`, expect.anything());
  });
});
