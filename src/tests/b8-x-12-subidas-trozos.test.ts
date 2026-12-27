/**
 * B8-X-12: casos que la tanda E dejo sin probar (campo noProbado), aqui los de
 * la subida por trozos (la usan «Traer la contabilidad» y la importacion de
 * nominas): trozos que llegan desordenados, repetidos o a medias. Solo pruebas.
 *
 * Sin base de datos: almacenamiento LOCAL (sin BLOB_READ_WRITE_TOKEN, como en CI).
 */
import { describe, it, expect } from '@jest/globals';
import { randomBytes } from 'crypto';
import { borrarSubida, reensamblarSubida, recibirTrozo } from '../services/puestaEnMarcha/subidasTrozos';

const EMPRESA = `b8x12-subidas-${Date.now()}`;
const TROZO = 64 * 1024;
const partes = (fichero: Buffer) => Array.from({ length: Math.ceil(fichero.length / TROZO) }, (_, i) => fichero.subarray(i * TROZO, (i + 1) * TROZO));

/** Abre la subida con el trozo 0 y devuelve su id y los trozos. */
async function abrir(fichero: Buffer, nombre = 'nominas.xlsx') {
  const ps = partes(fichero);
  const r = await recibirTrozo(EMPRESA, { indice: 0, total: ps.length, nombre, tamano: fichero.length }, ps[0]);
  return { id: r.subidaId, ps };
}
const mandar = (id: string, ps: Buffer[], i: number) => recibirTrozo(EMPRESA, { subidaId: id, indice: i, total: ps.length }, ps[i]);

describe('B8-X-12: subida por trozos, desordenados, repetidos o a medias', () => {
  it('los trozos pueden llegar en cualquier orden: el fichero sale identico', async () => {
    const fichero = randomBytes(TROZO * 4 + 777);
    const { id, ps } = await abrir(fichero);
    expect(ps).toHaveLength(5);
    for (const i of [3, 1, 4, 2]) await mandar(id, ps, i);
    expect((await reensamblarSubida(EMPRESA, id)).buffer.equals(fichero)).toBe(true);
    await borrarSubida(EMPRESA, id);
  });

  it('el ultimo trozo antes que los de en medio: no se reensambla hasta que estan todos, y dice cual falta', async () => {
    const fichero = randomBytes(TROZO * 3 + 10);
    const { id, ps } = await abrir(fichero);
    // El ultimo llega antes que el 2 y el 3: la subida aun no esta entera.
    await mandar(id, ps, 3);
    await expect(reensamblarSubida(EMPRESA, id)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/Falta el trozo 2 de 4/) });
    await mandar(id, ps, 1);
    await expect(reensamblarSubida(EMPRESA, id)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/Falta el trozo 3 de 4/) });
    await mandar(id, ps, 2);
    expect((await reensamblarSubida(EMPRESA, id)).buffer.equals(fichero)).toBe(true);
    await borrarSubida(EMPRESA, id);
  });

  it('un trozo repetido (reintento del navegador) no estropea el fichero', async () => {
    const fichero = randomBytes(TROZO * 2 + 5);
    const { id, ps } = await abrir(fichero);
    await mandar(id, ps, 1);
    await mandar(id, ps, 1);
    await mandar(id, ps, 2);
    await mandar(id, ps, 2);
    expect((await reensamblarSubida(EMPRESA, id)).buffer.equals(fichero)).toBe(true);
    await borrarSubida(EMPRESA, id);
  });

  it('un trozo que no es el primero necesita el id de su subida, y el mismo numero de trozos que al abrirla', async () => {
    const fichero = randomBytes(TROZO * 2 + 5);
    const { id, ps } = await abrir(fichero);
    await expect(recibirTrozo(EMPRESA, { indice: 1, total: ps.length }, ps[1])).rejects.toMatchObject({ statusCode: 400, message: 'El identificador de la subida no es válido.' });
    await expect(recibirTrozo(EMPRESA, { subidaId: id, indice: 1, total: ps.length + 1 }, ps[1])).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/número de trozos no coincide/) });
    await expect(recibirTrozo(EMPRESA, { subidaId: id, indice: ps.length, total: ps.length }, ps[1])).rejects.toMatchObject({ statusCode: 400, message: 'El índice del trozo no es válido.' });
    // Una subida que no existe (id bien formado).
    await expect(recibirTrozo(EMPRESA, { subidaId: '00000000-0000-4000-8000-000000000000', indice: 1, total: ps.length }, ps[1])).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/no existe o ha caducado/) });
    await borrarSubida(EMPRESA, id);
  });

  it('todos los trozos presentes pero con un trozo de otro tamaño: no se da por bueno un fichero distinto del anunciado', async () => {
    const fichero = randomBytes(TROZO * 2 + 5);
    const { id, ps } = await abrir(fichero);
    await mandar(id, ps, 1);
    // El ultimo llega cortado (sin hash que lo delate).
    await recibirTrozo(EMPRESA, { subidaId: id, indice: 2, total: ps.length }, ps[2].subarray(0, 2));
    await expect(reensamblarSubida(EMPRESA, id)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/no tiene el tamaño esperado/) });
    await borrarSubida(EMPRESA, id);
  });

  it('borrada la subida, ya no se reensambla ni admite mas trozos', async () => {
    const fichero = randomBytes(TROZO + 5);
    const { id, ps } = await abrir(fichero);
    await mandar(id, ps, 1);
    await borrarSubida(EMPRESA, id);
    await expect(reensamblarSubida(EMPRESA, id)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/no existe o ha caducado/) });
    await expect(mandar(id, ps, 1)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/no existe o ha caducado/) });
  });
});
