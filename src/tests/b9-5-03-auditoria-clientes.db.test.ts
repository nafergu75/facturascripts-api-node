/**
 * B9-5-03: dar de alta, cambiar (NIF, nombre fiscal, país) o borrar un cliente no dejaba
 * ningún rastro: ni AuditLog ni tabla de historial. Tiene que quedar quién lo hizo, en qué
 * empresa, sobre qué cliente y lo esencial (en el cambio, el antes y el después).
 * App REAL (token con su sesión, empresa de la ruta y authorize). Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

let e: EmpresaDePrueba;
let idUsuario = '';

const rastro = (id: string, action: string) => prisma.auditLog.findMany({ where: { companyId: e.id, resourceType: 'CLIENTE', resourceId: id, action } });

describeBd('B9-5-03: alta, cambio y borrado de un cliente dejan rastro en la auditoría', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-5-03');
    idUsuario = (await prisma.membership.findFirstOrThrow({ where: { companyId: e.id }, select: { userId: true } })).userId;
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('el alta, el cambio y el borrado quedan en AuditLog con empresa, usuario, cliente y lo esencial', async () => {
    const alta = await e.pide('post', '/clientes', { nombreFiscal: 'Talleres Imaginarios SL', nifCif: 'B30000004' });
    expect(alta.status).toBe(201);
    const id = String(alta.body.data.id);

    const filasAlta = await rastro(id, 'CREAR_CLIENTE');
    expect(filasAlta).toHaveLength(1);
    expect(filasAlta[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasAlta[0].meta).toMatchObject({ nifCif: 'B30000004', nombreFiscal: 'Talleres Imaginarios SL', pais: 'ES' });

    const cambio = await e.pide('put', `/clientes/${id}`, { nombreFiscal: 'Otro Nombre Inventado SL', nifCif: 'B40000002' });
    expect(cambio.status).toBe(200);
    const filasCambio = await rastro(id, 'EDITAR_CLIENTE');
    expect(filasCambio).toHaveLength(1);
    expect(filasCambio[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasCambio[0].meta).toEqual({
      cambios: {
        nifCif: { antes: 'B30000004', despues: 'B40000002' },
        nombreFiscal: { antes: 'Talleres Imaginarios SL', despues: 'Otro Nombre Inventado SL' },
      },
    });

    const borrado = await e.pide('delete', `/clientes/${id}`);
    expect(borrado.status).toBe(200);
    const filasBorrado = await rastro(id, 'BORRAR_CLIENTE');
    expect(filasBorrado).toHaveLength(1);
    expect(filasBorrado[0]).toMatchObject({ companyId: e.id, userId: idUsuario });
    expect(filasBorrado[0].meta).toMatchObject({ nifCif: 'B40000002', nombreFiscal: 'Otro Nombre Inventado SL' });
  }, 60_000);

  // D41: con antes y despues solo nombre, NIF, pais, moneda y activo. El contacto y la direccion (datos
  // personales si es un autonomo o un particular) quedan solo por nombre de campo.
  it('D41: el contacto y la dirección quedan solo como «se cambió este campo», sin su valor', async () => {
    const viejo = { email: 'antes@cliente.test', telefono: '600111222', web: 'https://vieja.test', direccion: 'Calle Vieja 1', cp: '46001', municipio: 'Valencia', provincia: 'Valencia' };
    const nuevo = { email: 'despues@cliente.test', telefono: '600333444', web: 'https://nueva.test', direccion: 'Calle Nueva 2', cp: '28001', municipio: 'Madrid', provincia: 'Madrid' };
    const alta = await e.pide('post', '/clientes', { nombreFiscal: 'Persona Inventada', nifCif: 'B50000009', ...viejo });
    expect(alta.status).toBe(201);
    const id = String(alta.body.data.id);

    expect((await e.pide('put', `/clientes/${id}`, { nombreFiscal: 'Persona Inventada Dos', activo: false, ...nuevo })).status).toBe(200);
    const [fila, ...otras] = await rastro(id, 'EDITAR_CLIENTE');
    expect(otras).toHaveLength(0);
    expect(fila.meta).toEqual({
      cambios: {
        activo: { antes: true, despues: false },
        nombreFiscal: { antes: 'Persona Inventada', despues: 'Persona Inventada Dos' },
      },
      camposSinDetalle: ['cp', 'direccion', 'email', 'municipio', 'provincia', 'telefono', 'web'],
    });
    const guardado = JSON.stringify(fila.meta);
    for (const valor of [...Object.values(viejo), ...Object.values(nuevo)]) expect(guardado).not.toContain(valor);

    // País y moneda, con su antes y después; solo el teléfono, sin ningún valor.
    expect((await e.pide('put', `/clientes/${id}`, { pais: 'FR', nifCif: 'FR40303265045', monedaPreferida: 'USD', cp: '75001', provincia: '' })).status).toBe(200);
    expect((await e.pide('put', `/clientes/${id}`, { telefono: '600555666' })).status).toBe(200);
    const metas = (await prisma.auditLog.findMany({ where: { companyId: e.id, resourceId: id, action: 'EDITAR_CLIENTE' }, orderBy: { timestamp: 'asc' } })).map((f) => f.meta);
    expect(metas).toHaveLength(3);
    expect(metas).toContainEqual({
      cambios: { nifCif: { antes: 'B50000009', despues: 'FR40303265045' }, pais: { antes: 'ES', despues: 'FR' }, monedaPreferida: { antes: null, despues: 'USD' } },
      camposSinDetalle: ['cp', 'provincia'],
    });
    expect(metas).toContainEqual({ cambios: {}, camposSinDetalle: ['telefono'] });
  }, 60_000);

  it('lo que no se hace no deja fila: un alta repetida (409) y un borrado de un cliente que no existe (404)', async () => {
    const antes = await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'CLIENTE' } });
    expect((await e.pide('post', '/clientes', { nombreFiscal: 'Cliente de Mentira SL', nifCif: 'B20000006' })).status).toBe(409);
    expect((await e.pide('delete', '/clientes/no-existe')).status).toBe(404);
    expect((await e.pide('put', '/clientes/no-existe', { nombreFiscal: 'Nadie SL' })).status).toBe(404);
    expect(await prisma.auditLog.count({ where: { companyId: e.id, resourceType: 'CLIENTE' } })).toBe(antes);
  }, 60_000);
});
