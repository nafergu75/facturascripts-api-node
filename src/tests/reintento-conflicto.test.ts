// B2 (bloque 7): que es un conflicto de escritura y como se repite la transaccion.
import { Prisma } from '@prisma/client';
import { conReintentoConflicto, esConflictoEscritura } from '../utils/reintento';
import { HttpError } from '../utils/http-errors';

const conocido = (code: string, meta?: Record<string, unknown>) => new Prisma.PrismaClientKnownRequestError('x', { code, clientVersion: 'test', ...(meta ? { meta } : {}) });

describe('esConflictoEscritura', () => {
  it('P2034 y el 1213 de una consulta directa lo son', () => {
    expect(esConflictoEscritura(conocido('P2034'))).toBe(true);
    expect(esConflictoEscritura(conocido('P2010', { code: '1213' }))).toBe(true);
    expect(esConflictoEscritura(conocido('P2010', { code: 1213 }))).toBe(true);
  });

  it('lo demas no: otro error directo, duplicado, corte de conexion, tiempo agotado, errores propios', () => {
    for (const e of [conocido('P2010', { code: '1064' }), conocido('P2010'), conocido('P2002'), conocido('P1017'), conocido('P2028'), new Error('deadlock'), new HttpError(409, 'ya existe'), null]) {
      expect(esConflictoEscritura(e)).toBe(false);
    }
  });
});

describe('conReintentoConflicto', () => {
  let azar: jest.SpiedFunction<typeof Math.random>;
  beforeEach(() => {
    azar = jest.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => azar.mockRestore());

  it('sin choque devuelve el valor a la primera', async () => {
    const fn = jest.fn(async () => 7);
    expect(await conReintentoConflicto(fn)).toBe(7);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('repite mientras choque y devuelve el valor cuando deja de chocar', async () => {
    const fn = jest.fn<Promise<string>, []>().mockRejectedValueOnce(conocido('P2034')).mockRejectedValueOnce(conocido('P2010', { code: '1213' })).mockResolvedValue('hecho');
    expect(await conReintentoConflicto(fn)).toBe('hecho');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('agotados los intentos sale el error original', async () => {
    const error = conocido('P2034');
    const fn = jest.fn(async () => {
      throw error;
    });
    await expect(conReintentoConflicto(fn, 2)).rejects.toBe(error);
    expect(fn).toHaveBeenCalledTimes(3); // el primero y dos repeticiones
  });

  it('un error que no es un choque no se repite', async () => {
    for (const error of [conocido('P1017'), conocido('P2002'), new HttpError(409, 'ya existe')]) {
      const fn = jest.fn(async () => {
        throw error;
      });
      await expect(conReintentoConflicto(fn)).rejects.toBe(error);
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });
});
