/**
 * D37 (módulo Impuestos): guardar casillas, recalcular, omitir, recuperar, marcar listo para
 * presentar, presentado fuera de la app (un modelo o el ejercicio entero) y no presentado graban su
 * rastro DENTRO de la transacción de la operación. Si no se puede grabar, no queda nada hecho (ni la
 * fila del calendario que se crea al vuelo, ni el justificante subido) y el error llega a quien lo
 * pidió; si va bien, queda UNA fila como siempre. Sin cambio, no hay fila.
 *
 * App REAL con sesión y permisos. Necesita MySQL. Datos inventados.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { rm } from 'fs/promises';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { guardarModeloManual, idVirtual, omitirModelo } from '../services/impuestosModulo.service';
import { deleteObject, getObject, listObjects } from '../utils/storage';
import { dobleClicConLaPrimeraCaida } from './d37k-ayuda';
import { empresaConAdmin, filas, limpiarEmpresas, rastroCaido, type EmpresaConAdmin } from './d37h-ayuda';
import { Y } from './b9-2-02-r3-ayuda';

let s: EmpresaConAdmin;
let autonomo: EmpresaConAdmin;
let sesion = '';

const ruta = (e: EmpresaConAdmin, r: string) => `/companies/${e.E}/impuestos${r}`;
const carpeta = (e: EmpresaConAdmin) => `impuestos/justificantes/${e.E}/`;
const ficheros = async (e: EmpresaConAdmin) => (await listObjects(carpeta(e))).map((o) => o.key).sort();
const PDF = Buffer.from('%PDF-1.4\n% justificante inventado\n%%EOF\n');

/** Todo lo que una operación deshecha no puede mover. */
const foto = async (e: EmpresaConAdmin) =>
  JSON.stringify([
    await prisma.modeloImpuesto.findMany({ where: { companyId: e.E }, orderBy: { id: 'asc' } }),
    await prisma.auditLog.count({ where: { companyId: e.E } }),
    await ficheros(e),
  ]);

/** Con el rastro caído: 500 y todo como estaba. */
async function seDeshace(e: EmpresaConAdmin, accion: string, pedir: () => PromiseLike<{ status: number }>) {
  const antes = await foto(e);
  rastroCaido(accion);
  const r = await pedir();
  jest.restoreAllMocks();
  expect(r.status).toBe(500);
  expect(await foto(e)).toBe(antes);
}

const modelo = (e: EmpresaConAdmin, codigo: string, periodo: string) =>
  prisma.modeloImpuesto.findUnique({ where: { companyId_codigo_ejercicio_periodo: { companyId: e.E, codigo, ejercicio: Y, periodo } } });

describe('D37: el rastro del módulo Impuestos va dentro de la transacción de cada operación', () => {
  beforeAll(async () => {
    s = await empresaConAdmin('d37m-imp');
    autonomo = await empresaConAdmin('d37m-aut');
    const alguna = s.c.get(ruta(s, `/modelos?ejercicio=${Y - 5}`));
    sesion = alguna.get('Authorization');
    expect((await alguna).status).toBe(200);
    await prisma.legalConfig.update({ where: { companyId: autonomo.E }, data: { tipoSociedad: 'AUTONOMO' } });
  }, 120_000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    for (const e of [s, autonomo]) if (e) await rm(`storage/${carpeta(e)}`, { recursive: true, force: true });
    await limpiarEmpresas();
  }, 120_000);

  describe('guardar casillas', () => {
    const virtual = idVirtual('111', Y, '1T');
    const guardar = (id: string, casillas: object) => s.c.put(ruta(s, `/modelos/${id}`), { casillas });

    it('sin rastro no se guarda, ni queda creada la fila del calendario', async () => {
      await seDeshace(s, 'MODELO_EDITAR_CASILLAS', () => guardar(virtual, { nota: 'a mano' }));
      expect(await modelo(s, '111', '1T')).toBeNull();
    });

    it('con rastro queda una fila con el antes y el después', async () => {
      expect((await guardar(virtual, { nota: 'a mano' })).status).toBe(200);
      const f = await modelo(s, '111', '1T');
      const r = await filas(s.E, 'MODELO_EDITAR_CASILLAS');
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ userId: s.admin, resourceType: 'MODELO_IMPUESTO', resourceId: f!.id });
      expect(r[0].meta).toEqual({ codigo: '111', ejercicio: Y, periodo: '1T', origen: 'manual-mixto', casillas: { nota: { antes: null, despues: 'a mano' } } });
    });

    it('sin rastro, una fila que ya existía se queda como estaba', async () => {
      const f = await modelo(s, '111', '1T');
      await seDeshace(s, 'MODELO_EDITAR_CASILLAS', () => guardar(f!.id, { nota: 'otra' }));
    });

    it('guardar lo mismo que ya hay no deja otra fila', async () => {
      const f = await modelo(s, '111', '1T');
      expect((await guardar(f!.id, { nota: 'a mano' })).status).toBe(200);
      expect(await filas(s.E, 'MODELO_EDITAR_CASILLAS')).toHaveLength(1);
    });

    it('dos casillas distintas a la vez, en un modelo sin fila: quedan las dos y cada una con su rastro', async () => {
      const v = idVirtual('111', Y, '2T');
      const r = await Promise.all([guardar(v, { uno: 1 }), guardar(v, { dos: 2 })]);
      expect(r.map((x) => x.status)).toEqual([200, 200]);
      expect((await modelo(s, '111', '2T'))!.casillas).toEqual({ uno: 1, dos: 2 });
      expect(await filas(s.E, 'MODELO_EDITAR_CASILLAS')).toHaveLength(3);
    });
  });

  describe('recalcular', () => {
    const recalcular = (id: string) => s.c.post(ruta(s, `/modelos/${id}/recalcular`));

    it('sin rastro no se pierde lo editado a mano', async () => {
      const f = await modelo(s, '111', '1T');
      await seDeshace(s, 'MODELO_RECALCULAR', () => recalcular(f!.id));
      expect((await modelo(s, '111', '1T'))!.origen).toBe('manual-mixto');
    });

    it('con rastro queda una fila, aunque se pida tres veces a la vez; sobre lo ya recalculado, ninguna más', async () => {
      const f = await modelo(s, '111', '1T');
      const r = await Promise.all([recalcular(f!.id), recalcular(f!.id), recalcular(f!.id)]);
      expect(r.map((x) => x.status)).toEqual([200, 200, 200]);
      const rastro = await filas(s.E, 'MODELO_RECALCULAR');
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ userId: s.admin, resourceType: 'MODELO_IMPUESTO', resourceId: f!.id });
      expect(rastro[0].meta).toMatchObject({ codigo: '111', ejercicio: Y, periodo: '1T', origenAntes: 'manual-mixto', casillas: { nota: { antes: 'a mano', despues: null } } });
      expect(Object.keys(rastro[0].meta as object).sort()).toEqual(['casillas', 'codigo', 'ejercicio', 'origenAntes', 'periodo']);
      expect((await recalcular(f!.id)).status).toBe(200);
      expect(await filas(s.E, 'MODELO_RECALCULAR')).toHaveLength(1);
    });
  });

  describe('omitir y recuperar', () => {
    const virtual = idVirtual('115', Y, '1T');
    const omitir = (id: string) => s.c.post(ruta(s, `/modelos/${id}/omitir`));
    const recuperar = (id: string) => s.c.post(ruta(s, `/modelos/${id}/recuperar`));

    it('sin rastro no se omite, ni queda creada la fila', async () => {
      await seDeshace(s, 'MODELO_OMITIR', () => omitir(virtual));
      expect(await modelo(s, '115', '1T')).toBeNull();
    });
    it('omitirlo tres veces a la vez: una fila con el estado de antes', async () => {
      const r = await Promise.all([omitir(virtual), omitir(virtual), omitir(virtual)]);
      expect(r.map((x) => x.status)).toEqual([200, 200, 200]);
      const f = await modelo(s, '115', '1T');
      expect(f!.estado).toBe('omitido');
      const rastro = await filas(s.E, 'MODELO_OMITIR');
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ userId: s.admin, resourceType: 'MODELO_IMPUESTO', resourceId: f!.id });
      expect(rastro[0].meta).toEqual({ codigo: '115', ejercicio: Y, periodo: '1T', estadoAntes: 'vigente' });
    });
    it('sin rastro sigue omitido', async () => {
      const f = await modelo(s, '115', '1T');
      await seDeshace(s, 'MODELO_RECUPERAR', () => recuperar(f!.id));
    });
    it('al recuperarlo queda una fila, y repetirlo no deja otra', async () => {
      const f = await modelo(s, '115', '1T');
      expect((await recuperar(f!.id)).status).toBe(200);
      expect((await recuperar(f!.id)).status).toBe(200);
      const rastro = await filas(s.E, 'MODELO_RECUPERAR');
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ userId: s.admin, resourceType: 'MODELO_IMPUESTO', resourceId: f!.id });
      expect(rastro[0].meta).toEqual({ codigo: '115', ejercicio: Y, periodo: '1T', estadoAntes: 'omitido' });
    });
  });

  describe('listo para presentar (130, sin historial)', () => {
    const virtual = idVirtual('130', Y, '1T');
    const justificante = { numero: '1302025ABC123', fecha: `${Y}-04-15` };
    const listo = () => autonomo.c.post(ruta(autonomo, `/modelos/${virtual}/listo-para-presentar`), { justificante });

    it('sin rastro no queda presentado, ni creada la fila', async () => {
      await seDeshace(autonomo, 'MODELO_LISTO_PRESENTAR', listo);
      expect(await modelo(autonomo, '130', '1T')).toBeNull();
    });
    it('con rastro queda una fila con el justificante', async () => {
      expect((await listo()).status).toBe(200);
      expect((await modelo(autonomo, '130', '1T'))!.estado).toBe('presentado');
      const rastro = await filas(autonomo.E, 'MODELO_LISTO_PRESENTAR');
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ userId: autonomo.admin, resourceType: 'MODELO_IMPUESTO', resourceId: virtual });
      expect(rastro[0].meta).toEqual({ codigo: '130', periodo: `${Y}Q1`, justificante });
    });
  });

  describe('presentado fuera de la app', () => {
    const marcar = (periodo: string, conFichero = true) => {
      const r = request(app)
        .post(ruta(s, `/modelos/${idVirtual('303', Y, periodo)}/presentado-fuera-app`))
        .set('Authorization', sesion);
      return conFichero ? r.attach('justificante', PDF, { filename: 'justificante.pdf', contentType: 'application/pdf' }) : r;
    };
    const noPresentado = (id: string) => s.c.post(ruta(s, `/modelos/${id}/no-presentado`));

    it('sin rastro no queda presentado, ni la fila creada, ni el justificante suelto', async () => {
      await seDeshace(s, 'MODELO_PRESENTADO_FUERA_APP', () => marcar('1T'));
      expect(await modelo(s, '303', '1T')).toBeNull();
      expect(await ficheros(s)).toEqual([]);
    });

    it('con rastro queda una fila y el justificante guardado; repetirlo da 409 y no deja nada', async () => {
      expect((await marcar('1T')).status).toBe(200);
      const f = await modelo(s, '303', '1T');
      expect((await getObject(f!.justificanteRef!)).equals(PDF)).toBe(true);
      expect((await marcar('1T')).status).toBe(409);
      expect(await ficheros(s)).toHaveLength(1);
      const rastro = await filas(s.E, 'MODELO_PRESENTADO_FUERA_APP');
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ userId: s.admin, resourceType: 'MODELO_IMPUESTO', resourceId: f!.id });
      expect(rastro[0].meta).toEqual({ codigo: '303', periodo: `${Y}Q1`, justificante: true });
    });

    it('dos a la vez: una lo marca y la otra recibe 409; queda un solo rastro y un solo fichero, el que se usa', async () => {
      const r = await Promise.all([marcar('2T'), marcar('2T')]);
      expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
      const f = await modelo(s, '303', '2T');
      expect((await getObject(f!.justificanteRef!)).equals(PDF)).toBe(true);
      expect(await ficheros(s)).toHaveLength(2);
      expect(await filas(s.E, 'MODELO_PRESENTADO_FUERA_APP')).toHaveLength(2);
    });

    it('doble clic con la primera caída: la que se deshace borra solo su fichero', async () => {
      const r = await dobleClicConLaPrimeraCaida(() => marcar('3T'));
      expect(r.map((x) => x.status)).toEqual([500, 200]);
      const f = await modelo(s, '303', '3T');
      expect((await getObject(f!.justificanteRef!)).equals(PDF)).toBe(true);
      expect(await ficheros(s)).toHaveLength(3);
    });

    it('«no presentado»: sin rastro sigue presentado y con su justificante', async () => {
      const f = await modelo(s, '303', '1T');
      await seDeshace(s, 'MODELO_NO_PRESENTADO_FUERA_APP', () => noPresentado(f!.id));
    });

    it('«no presentado» tres veces a la vez: vuelve a pendiente con una sola fila', async () => {
      const f = await modelo(s, '303', '1T');
      const r = await Promise.all([noPresentado(f!.id), noPresentado(f!.id), noPresentado(f!.id)]);
      expect(r.map((x) => x.status)).toEqual([200, 200, 200]);
      expect(await modelo(s, '303', '1T')).toMatchObject({ estado: 'vigente', origen: null, justificanteRef: null, justificanteNombre: null });
      const rastro = await filas(s.E, 'MODELO_NO_PRESENTADO_FUERA_APP');
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ userId: s.admin, resourceType: 'MODELO_IMPUESTO', resourceId: f!.id });
      expect(rastro[0].meta).toEqual({ codigo: '303', periodo: `${Y}Q1` });
      await deleteObject(f!.justificanteRef!); // no se borra al deshacer: se limpia aquí
    });
  });

  describe('ejercicio entero presentado fuera de la app', () => {
    const marcar = () => autonomo.c.post(ruta(autonomo, `/ejercicios/${Y}/presentado-fuera-app`));

    it('sin rastro no se marca ni se crea ningún modelo', () => seDeshace(autonomo, 'EJERCICIO_PRESENTADO_FUERA_APP', marcar));

    it('dos a la vez: una sola fila, con todos los modelos marcados; repetirlo no deja otra', async () => {
      const r = await Promise.all([marcar(), marcar()]);
      expect(r.map((x) => x.status)).toEqual([200, 200]);
      const marcados = r.map((x) => (x.body.data.marcados as Array<{ codigo: string; periodoEtiqueta: string }>).map((m) => `${m.codigo} ${m.periodoEtiqueta}`)).filter((m) => m.length);
      expect(marcados).toHaveLength(1);
      expect(marcados[0]).toContain(`303 ${Y}Q1`);
      expect(marcados[0]).not.toContain(`130 ${Y}Q1`); // ya estaba presentado
      expect((await marcar()).status).toBe(200);
      const rastro = await filas(autonomo.E, 'EJERCICIO_PRESENTADO_FUERA_APP');
      expect(rastro).toHaveLength(1);
      expect(rastro[0]).toMatchObject({ userId: autonomo.admin, resourceType: 'MODELO_IMPUESTO', resourceId: String(Y) });
      expect(rastro[0].meta).toEqual({ ejercicio: Y, modelos: marcados[0] });
    });
  });

  it('sin usuario (procesos internos) se cambia igual y no se deja rastro', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: s.E } });
    await omitirModelo(s.E, idVirtual('115', Y, '4T'));
    await guardarModeloManual(s.E, idVirtual('115', Y, '3T'), { nota: 'interna' });
    expect((await modelo(s, '115', '4T'))!.estado).toBe('omitido');
    expect((await modelo(s, '115', '3T'))!.casillas).toEqual({ nota: 'interna' });
    expect(await prisma.auditLog.count({ where: { companyId: s.E } })).toBe(antes);
  });
});
