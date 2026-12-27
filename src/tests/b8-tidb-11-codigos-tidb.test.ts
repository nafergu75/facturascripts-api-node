// B8-TIDB-11 (absorbe B8-ABD-14): los choques propios de TiDB (9007, 8022, 8002, 8028,
// «Information schema is changed») se repiten como el 1213; la espera de bloqueo agotada
// (1205) no se repite, pero sale como «base de datos ocupada» (503) y no como error inesperado.
import fs from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import { conReintentoConflicto, esConflictoEscritura } from '../utils/reintento';
import { causaFalloBD, errorFalloBD, esEsperaDeBloqueo, QUE_HACER_GENERICO, TEXTO_BD_OCUPADA } from '../utils/errores-bd';
import { HttpError } from '../utils/http-errors';

jest.mock('../config/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const conocido = (code: string, meta?: Record<string, unknown>, mensaje = 'x') =>
  new Prisma.PrismaClientKnownRequestError(mensaje, { code, clientVersion: 'test', ...(meta ? { meta } : {}) });
const desconocido = (mensaje: string) => new Prisma.PrismaClientUnknownRequestError(mensaje, { clientVersion: 'test' });

const CONFLICTO_9007 = desconocido(
  'Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(Server(ServerError { code: 9007, message: "Write conflict, txnStartTS=1, conflictStartTS=2 [try again later]", state: "HY000" })) })',
);

describe('B8-TIDB-11: esConflictoEscritura con los codigos de TiDB', () => {
  it('P2010 con meta.code 9007, 8022, 8002 u 8028 (texto o numero) es un choque que se repite', () => {
    for (const code of ['9007', '8022', '8002', '8028', 9007, 8022]) {
      expect(esConflictoEscritura(conocido('P2010', { code }))).toBe(true);
    }
  });

  it('un error sin codigo de Prisma (consulta normal o COMMIT) se reconoce por su texto', () => {
    expect(esConflictoEscritura(CONFLICTO_9007)).toBe(true);
    expect(esConflictoEscritura(desconocido('ERROR HY000 (9007): Write conflict'))).toBe(true);
    expect(esConflictoEscritura(desconocido('ServerError { code: 8022, message: "Error: KV error safe to retry" }'))).toBe(true);
    expect(esConflictoEscritura(desconocido('ServerError { code: 8028, message: "Information schema is changed during the execution of the statement" }'))).toBe(true);
    expect(esConflictoEscritura(desconocido('Information schema is changed. [try again later]'))).toBe(true);
    expect(esConflictoEscritura(desconocido('Deadlock found when trying to get lock; try restarting transaction'))).toBe(true);
    // P2010 sin meta.code: tambien por el texto (el del error o el de meta.message).
    expect(esConflictoEscritura(conocido('P2010', undefined, 'Raw query failed. Code: `9007`. Message: `Write conflict`'))).toBe(true);
    expect(esConflictoEscritura(conocido('P2010', { message: 'Deadlock found when trying to get lock' }))).toBe(true);
  });

  it('la espera de bloqueo agotada (1205) y lo que no es un choque NO se repiten', () => {
    for (const e of [
      conocido('P2010', { code: '1205' }),
      conocido('P2010', { code: 1205 }, 'Raw query failed. Code: `1205`. Message: `Lock wait timeout exceeded; try restarting transaction`'),
      desconocido('ServerError { code: 1205, message: "Lock wait timeout exceeded; try restarting transaction" }'),
      conocido('P2010', { code: '1064' }),
      // El codigo manda: un 1064 cuyo texto cita un 9007 no es un choque.
      conocido('P2010', { code: '1064' }, 'You have an error in your SQL syntax near (9007)'),
      // Un numero suelto que contiene o es 9007 (un id, un importe) no es el codigo del error.
      desconocido('Unknown column 9007 in field list'),
      desconocido('Data too long for column referencia: 19007, 90071, 9007.50'),
      desconocido('ServerError { code: 8027, message: "Information schema is out of date" }'),
      // Solo errores de Prisma: un Error cualquiera con ese texto no.
      new Error('ERROR HY000 (9007): Write conflict'),
      new HttpError(409, 'Write conflict'),
    ]) {
      expect(esConflictoEscritura(e)).toBe(false);
    }
  });

  it('conReintentoConflicto repite un 9007 y no un 1205', async () => {
    const azar = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const fn = jest.fn<Promise<string>, []>().mockRejectedValueOnce(conocido('P2010', { code: '9007' })).mockRejectedValueOnce(CONFLICTO_9007).mockResolvedValue('hecho');
      expect(await conReintentoConflicto(fn)).toBe('hecho');
      expect(fn).toHaveBeenCalledTimes(3);

      const espera = conocido('P2010', { code: '1205' });
      const fn2 = jest.fn(async () => {
        throw espera;
      });
      await expect(conReintentoConflicto(fn2)).rejects.toBe(espera);
      expect(fn2).toHaveBeenCalledTimes(1);
    } finally {
      azar.mockRestore();
    }
  });
});

describe('B8-TIDB-11: lo que se dice a la persona', () => {
  it('9007 y 1205 dan «la base de datos estaba ocupada» (503), no «error inesperado»', () => {
    const casos = [
      conocido('P2010', { code: '9007' }),
      CONFLICTO_9007,
      conocido('P2010', { code: '1205' }),
      conocido('P2010', { code: 1205 }, 'Raw query failed. Code: `1205`. Message: `Lock wait timeout exceeded; try restarting transaction`'),
      desconocido('ServerError { code: 1205, message: "Lock wait timeout exceeded; try restarting transaction" }'),
    ];
    for (const e of casos) {
      expect(causaFalloBD(e)).toBe(TEXTO_BD_OCUPADA);
      expect(errorFalloBD(e, QUE_HACER_GENERICO, 'probar')!.statusCode).toBe(503);
    }
  });

  it('esEsperaDeBloqueo: solo el 1205 de un error de Prisma', () => {
    expect(esEsperaDeBloqueo(conocido('P2010', { code: '1205' }))).toBe(true);
    expect(esEsperaDeBloqueo(desconocido('Lock wait timeout exceeded; try restarting transaction'))).toBe(true);
    expect(esEsperaDeBloqueo(conocido('P2010', { code: '1213' }))).toBe(false);
    expect(esEsperaDeBloqueo(conocido('P2028'))).toBe(false);
    expect(esEsperaDeBloqueo(new Error('Lock wait timeout exceeded'))).toBe(false);
  });
});

describe('B8-TIDB-11: un solo criterio (sin copias locales)', () => {
  const leer = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  it.each(['services/treasury.service.ts', 'services/seriesSemilla.service.ts', 'services/verifactu/envio.service.ts', 'services/periodos.service.ts'])(
    '%s usa esConflictoEscritura y no su propia lista de codigos',
    (f) => {
      const src = leer(f);
      expect(src).toContain('esConflictoEscritura(');
      expect(src).not.toMatch(/1213\|deadlock/);
      expect(src).not.toMatch(/e\.code === 'P2034'/);
    },
  );
});
