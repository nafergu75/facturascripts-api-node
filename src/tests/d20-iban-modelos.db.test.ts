/**
 * D20: en las pantallas de los modelos el IBAN de la empresa se enseña tapado (solo el
 * país y el final), y un IBAN tapado nunca llega a grabarse:
 *  - el detalle del modelo (recalcular, consultar, guardar) y su copia PDF informativa;
 *  - las filas de /tax-models (una y la lista);
 *  - si al guardar llega el IBAN tapado y es el del guardado, se conserva el guardado;
 *    si es otro, 400;
 *  - el rastro anota que la cuenta ha cambiado aunque las dos se vean igual tapadas;
 *  - lo guardado y el fichero oficial para Hacienda siguen con el IBAN ENTERO.
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import * as pdfA from '../utils/pdf-a';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUF = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `d20-${SUF}`;
const CONTRASENA = randomBytes(18).toString('base64url');
const app = createApp({ limiteIp: 100_000, limiteUsuario: 100_000 });
// Un trimestre ya pasado, sea cual sea el día en que se lance la prueba.
const EJERCICIO = new Date().getFullYear() - 1;
const MODELO = `cal-111-${EJERCICIO}-1T`;
const IBAN = 'ES9121000418450200051332';
const TAPADO = 'ES** **** **** 1332';

let token = '';
let id = '';

const pide = (verbo: 'get' | 'post' | 'put', ruta: string, cuerpo?: object) => {
  const r = request(app)[verbo](`/companies/${E}${ruta}`).set('Authorization', `Bearer ${token}`);
  return cuerpo === undefined ? r : r.send(cuerpo);
};
const guardado = async () => ((await prisma.modeloImpuesto.findUniqueOrThrow({ where: { id } })).casillas ?? {}) as Record<string, unknown>;

async function limpiar(): Promise<void> {
  const usuarios = (await prisma.user.findMany({ where: { email: { endsWith: `-${SUF}@test.local` } }, select: { id: true } })).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: usuarios } }, { companyId: E }] } });
  const modelos = Prisma.dmmf.datamodel.models.filter((m) => m.name !== 'Company' && m.fields.some((f) => f.name === 'companyId'));
  for (let pasada = 0; pasada < 6; pasada++) {
    let quedan = 0;
    for (const m of modelos) {
      const tabla = (prisma as unknown as Record<string, { deleteMany: (a: unknown) => Promise<unknown> }>)[m.name.charAt(0).toLowerCase() + m.name.slice(1)];
      try {
        await tabla.deleteMany({ where: { companyId: E } });
      } catch {
        quedan += 1;
      }
    }
    if (!quedan) break;
  }
  await prisma.user.deleteMany({ where: { id: { in: usuarios } } });
  await prisma.company.deleteMany({ where: { id: E } });
}

describeBd('D20: el IBAN de la empresa va tapado en las pantallas de los modelos y entero en lo guardado y en el fichero', () => {
  beforeAll(async () => {
    await prisma.company.create({
      data: { id: E, name: `Empresa ${E}`, fsBaseUrl: 'http://localhost', fsApiKeyEnc: 'k', isActive: true, createdAt: new Date('2020-01-01T00:00:00Z') },
    });
    await prisma.legalConfig.create({ data: { companyId: E, denominacion: `Empresa ${E}`, nif: 'B10000008' } });
    await prisma.bankAccount.create({ data: { companyId: E, iban: IBAN, bancoNombre: 'Banco', subcuentaCodigo: '57200001' } });
    const email = `admin-${SUF}@test.local`;
    await prisma.user.create({ data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } } });
    token = (await authService.login({ email, password: CONTRASENA })).token;
  }, 120_000);

  afterAll(async () => {
    await limpiar();
  }, 120_000);

  it('recalcular y consultar el modelo: config_iban tapado en la respuesta, entero en lo guardado', async () => {
    const r = await pide('post', `/impuestos/modelos/${MODELO}/recalcular`, {});
    expect(r.status).toBe(200);
    id = String(r.body.data.resumen.id);
    expect(r.body.data.casillas.config_iban).toBe(TAPADO);
    expect(JSON.stringify(r.body)).not.toContain(IBAN);

    const d = await pide('get', `/impuestos/modelos/${id}`);
    expect(d.status).toBe(200);
    expect(d.body.data.casillas.config_iban).toBe(TAPADO);
    expect(JSON.stringify(d.body)).not.toContain(IBAN);

    expect((await guardado()).config_iban).toBe(IBAN);
  }, 60_000);

  it('guardar solo el IBAN tapado, que es el guardado: no cambia nada y el modelo sigue sin ser editado a mano (G2-04)', async () => {
    const fila = () => prisma.modeloImpuesto.findUniqueOrThrow({ where: { id }, select: { origen: true, casillas: true } });
    const antes = await fila();
    expect(antes.origen).toBe('autorrelleno');
    const r = await pide('put', `/impuestos/modelos/${id}`, { casillas: { config_iban: TAPADO } });
    expect(r.status).toBe(200);
    expect(r.body.data.origen).toBe('autorrelleno');
    expect(await fila()).toEqual(antes);

    // Con una casilla de importe al lado, sí es una edición a mano; recalcular la deja como estaba.
    const conImporte = await pide('put', `/impuestos/modelos/${id}`, { casillas: { config_iban: TAPADO, '02_percepciones_trabajo': 10 } });
    expect(conImporte.body.data.origen).toBe('manual-mixto');
    expect((await pide('post', `/impuestos/modelos/${id}/recalcular`, {})).status).toBe(200);
    expect((await fila()).origen).toBe('autorrelleno');
  }, 60_000);

  it('guardar con el IBAN tapado que devolvió la pantalla: se conserva el guardado, entero', async () => {
    const r = await pide('put', `/impuestos/modelos/${id}`, { casillas: { config_iban: TAPADO, opc_forma_pago: 'U' } });
    expect(r.status).toBe(200);
    expect(r.body.data.casillas.config_iban).toBe(TAPADO);
    const g = await guardado();
    expect(g.config_iban).toBe(IBAN);
    expect(g.opc_forma_pago).toBe('U');
  }, 60_000);

  it('guardar con un IBAN tapado que no es el guardado: 400 y no se graba nada', async () => {
    const antes = await guardado();
    const r = await pide('put', `/impuestos/modelos/${id}`, { casillas: { config_iban: 'ES** **** **** 9999', opc_forma_pago: 'I' } });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/IBAN/);
    expect(await guardado()).toEqual(antes);
  }, 60_000);

  it('cambiar la cuenta por otra que acaba igual, y recalcular después: el rastro lo anota con los dos IBAN tapados', async () => {
    const OTRO = 'ES9121000418450200061332';
    const rastro = async (action: string) => {
      const filas = await prisma.auditLog.findMany({ where: { companyId: E, action }, orderBy: [{ timestamp: 'asc' }, { id: 'asc' }] });
      return (filas[filas.length - 1]?.meta ?? {}) as { casillas?: Record<string, unknown> };
    };

    expect((await pide('put', `/impuestos/modelos/${id}`, { casillas: { config_iban: OTRO } })).status).toBe(200);
    expect((await guardado()).config_iban).toBe(OTRO);
    const editar = await rastro('MODELO_EDITAR_CASILLAS');
    expect(editar.casillas).toEqual({ config_iban: { antes: TAPADO, despues: TAPADO } });

    // Guardar de ida y vuelta (el tapado de la pantalla) no cambia la cuenta: sin cambio, no hay fila (D37).
    const ediciones = () => prisma.auditLog.count({ where: { companyId: E, action: 'MODELO_EDITAR_CASILLAS' } });
    const habia = await ediciones();
    expect((await pide('put', `/impuestos/modelos/${id}`, { casillas: { config_iban: TAPADO } })).status).toBe(200);
    expect(await ediciones()).toBe(habia);

    // Recalcular vuelve a la cuenta de la empresa: también consta.
    expect((await pide('post', `/impuestos/modelos/${id}/recalcular`, {})).status).toBe(200);
    expect((await guardado()).config_iban).toBe(IBAN);
    expect((await rastro('MODELO_RECALCULAR')).casillas).toMatchObject({ config_iban: { antes: TAPADO, despues: TAPADO } });

    const todo = JSON.stringify(await prisma.auditLog.findMany({ where: { companyId: E } }));
    expect(todo).not.toContain(IBAN);
    expect(todo).not.toContain(OTRO);
  }, 60_000);

  it('las filas de /tax-models (una y la lista) salen sin el IBAN entero', async () => {
    const una = await pide('get', `/tax-models/111/${EJERCICIO}/1T`);
    expect(una.status).toBe(200);
    expect(JSON.stringify(una.body)).toContain(TAPADO);
    expect(JSON.stringify(una.body)).not.toContain(IBAN);

    const lista = await pide('get', `/tax-models?codigo=111`);
    expect(lista.status).toBe(200);
    expect(JSON.stringify(lista.body)).toContain(TAPADO);
    expect(JSON.stringify(lista.body)).not.toContain(IBAN);
  }, 60_000);

  it('la pantalla del 111 lleva el IBAN tapado y el fichero oficial para Hacienda, entero', async () => {
    // Algo que ingresar, para que la domiciliación (U) lleve cuenta.
    expect((await pide('put', `/impuestos/modelos/${id}`, { casillas: { '01_perceptores_trabajo': 1, '02_percepciones_trabajo': 1000, '03_retenciones_trabajo': 100, '28_total_retenciones': 100, '30_resultado': 100, opc_forma_pago: 'U' } })).status).toBe(200);
    expect((await guardado()).config_iban).toBe(IBAN);

    const pantalla = await pide('get', `/tax-models/111?ejercicio=${EJERCICIO}&periodo=1T`);
    expect(pantalla.status).toBe(200);
    expect(pantalla.body.data.formulario.liquidacion).toMatchObject({ tipoDeclaracion: 'U', iban: TAPADO });
    expect(JSON.stringify(pantalla.body)).not.toContain(IBAN);

    const fichero = await pide('get', `/tax-models/111/fichero?ejercicio=${EJERCICIO}&periodo=1T`).buffer(true).parse((res, fin) => {
      const trozos: Buffer[] = [];
      res.on('data', (c: Buffer) => trozos.push(c));
      res.on('end', () => fin(null, Buffer.concat(trozos)));
    });
    expect([fichero.status, fichero.status === 200 ? '' : (fichero.body as Buffer).toString('utf8')]).toEqual([200, '']);
    expect((fichero.body as Buffer).toString('latin1')).toContain(IBAN);
  }, 60_000);

  it('la copia PDF informativa del modelo lleva el IBAN tapado', async () => {
    // El texto del PDF va comprimido: se mira lo que se manda escribir.
    const escribe = jest.spyOn(pdfA, 'generarPdfA');
    try {
      expect((await pide('get', `/impuestos/modelos/${id}/pdf`)).status).toBe(200);
      const texto = JSON.stringify(escribe.mock.calls);
      expect(texto).toContain(TAPADO);
      expect(texto).not.toContain(IBAN);
    } finally {
      escribe.mockRestore();
    }
  }, 60_000);
});
