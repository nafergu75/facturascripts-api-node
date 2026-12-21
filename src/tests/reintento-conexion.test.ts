// Reintento de consultas cuando no se puede conectar con la base de datos.
//
// Regresion: tras un rato sin uso, la primera peticion en Vercel (a menudo el
// login) tardaba mas de 5 s en conectar con TiDB y devolvia un 500.
import { Prisma } from '@prisma/client';
import { conReintento, esErrorDeConexion, reintentablePara } from '../config/reintentoConexion';

jest.mock('../config/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));

const sinConexion = () =>
  new Prisma.PrismaClientInitializationError("Can't reach database server at `gateway01.example:4000`", '5.22.0');

describe('reintento de conexion', () => {
  it('reconoce los errores de conexion y no los demas', () => {
    expect(esErrorDeConexion(sinConexion())).toBe(true);
    expect(esErrorDeConexion({ code: 'P1001' })).toBe(true);
    expect(esErrorDeConexion(new Error('Timed out fetching a new connection from the connection pool'))).toBe(true);
    expect(esErrorDeConexion({ code: 'P2002', message: 'Unique constraint failed' })).toBe(false);
    expect(esErrorDeConexion(new Error('Credenciales invalidas.'))).toBe(false);
  });

  it('si la base de datos tarda en despertar, el segundo intento responde', async () => {
    const consulta = jest.fn().mockRejectedValueOnce(sinConexion()).mockResolvedValueOnce({ id: 'u1' });
    await expect(conReintento(consulta, 'user.findUnique', [0, 0])).resolves.toEqual({ id: 'u1' });
    expect(consulta).toHaveBeenCalledTimes(2);
  });

  it('se rinde tras los reintentos y devuelve el error original', async () => {
    const consulta = jest.fn().mockRejectedValue(sinConexion());
    await expect(conReintento(consulta, 'user.findUnique', [0, 0])).rejects.toBeInstanceOf(Prisma.PrismaClientInitializationError);
    expect(consulta).toHaveBeenCalledTimes(3);
  });

  it('otros errores no se reintentan (una escritura repetida podria duplicar)', async () => {
    const duplicado = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    const consulta = jest.fn().mockRejectedValue(duplicado);
    await expect(conReintento(consulta, 'user.create', [0, 0])).rejects.toBe(duplicado);
    expect(consulta).toHaveBeenCalledTimes(1);
  });
});

// CAL-15: P1008 (tiempo agotado), P1017 y «Server has closed the connection»
// pueden llegar DESPUES de que el servidor ejecutara la consulta. Repetir una
// lectura no hace dano; repetir una escritura puede duplicarla. Las escrituras
// solo se repiten si la consulta no llego a salir (sin conexion, pool agotado).
describe('CAL-15 reintento de escrituras', () => {
  const cerrada = () => Object.assign(new Error('Server has closed the connection.'), { code: 'P1017' });
  const timeout = () => Object.assign(new Error('Operations timed out'), { code: 'P1008' });

  it('un create que falla con P1017 se intenta una sola vez y propaga el error', async () => {
    const error = cerrada();
    const consulta = jest.fn().mockRejectedValue(error);
    await expect(conReintento(consulta, 'invoice.create', [0, 0], reintentablePara('create'))).rejects.toBe(error);
    expect(consulta).toHaveBeenCalledTimes(1);
  });

  it('ninguna escritura se repite ante P1008, P1017 o una conexion cerrada', () => {
    for (const op of ['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']) {
      expect(reintentablePara(op)(cerrada())).toBe(false);
      expect(reintentablePara(op)(timeout())).toBe(false);
      expect(reintentablePara(op)(new Error('Server has closed the connection'))).toBe(false);
    }
  });

  it('un findMany con P1017 si se reintenta', async () => {
    const consulta = jest.fn().mockRejectedValueOnce(cerrada()).mockResolvedValueOnce([]);
    await expect(conReintento(consulta, 'invoice.findMany', [0, 0], reintentablePara('findMany'))).resolves.toEqual([]);
    expect(consulta).toHaveBeenCalledTimes(2);
  });

  it('un create sin conexion (P1001, arranque o pool agotado) si se reintenta', async () => {
    const consulta = jest.fn().mockRejectedValueOnce({ code: 'P1001' }).mockRejectedValueOnce(sinConexion()).mockResolvedValueOnce({ id: 'f1' });
    await expect(conReintento(consulta, 'invoice.create', [0, 0, 0], reintentablePara('create'))).resolves.toEqual({ id: 'f1' });
    expect(consulta).toHaveBeenCalledTimes(3);
    expect(reintentablePara('create')({ code: 'P2024' })).toBe(true);
  });

  it('dentro del callback de una transaccion el pool agotado no se repite, ni en lectura ni en escritura', () => {
    expect(reintentablePara('findMany', true)({ code: 'P2024' })).toBe(false);
    expect(reintentablePara('create', true)({ code: 'P2024' })).toBe(false);
    expect(reintentablePara('create', true)({ code: 'P1001' })).toBe(true);
  });
});
