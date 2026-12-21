// ARI-V2: getObject lee los blobs sin la cache de @vercel/blob. Un libro que se
// regenera con la misma ruta podia descargarse (o entrar en el ZIP) con la
// version anterior durante hasta 60 segundos.
const get = jest.fn();
jest.mock('@vercel/blob', () => ({ put: jest.fn(), get }));

process.env.BLOB_READ_WRITE_TOKEN = 'token-de-prueba';

import { getObject } from '../utils/storage';

function streamDe(texto: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(texto));
      c.close();
    },
  });
}

describe('getObject sin cache', () => {
  it('pasa useCache: false al get de Vercel Blob', async () => {
    get.mockResolvedValue({ statusCode: 200, stream: streamDe('pdf nuevo'), headers: new Headers(), blob: {} });
    const buf = await getObject('https://store.private.blob.vercel-storage.com/registro-mercantil/c/fy/libro-DIARIO.pdf');
    expect(get).toHaveBeenCalledWith(
      'https://store.private.blob.vercel-storage.com/registro-mercantil/c/fy/libro-DIARIO.pdf',
      expect.objectContaining({ access: 'private', useCache: false }),
    );
    expect(buf.toString()).toBe('pdf nuevo');
  });
});
