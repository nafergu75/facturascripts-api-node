// A1 (bloque 7): GET /reglas-contables (el mapa de cuentas de la empresa, con las de nominas)
// no pedia ningun permiso: lo leia cualquier miembro, Ventas incluida.
import request from 'supertest';

jest.mock('../controllers/reglasContables.controller', () => {
  const ok = (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ ok: true });
  return { reglasContablesController: { get: ok, put: ok, getLongitudSubcuentas: ok, putLongitudSubcuentas: ok } };
});

import reglasRouter from '../routes/reglasContables.routes';
import { permisosDeRoles } from '../services/rbac.service';
import { conRouter } from './_b7_app';

describe('GET /reglas-contables pide Contabilidad', () => {
  it.each([
    ['admin', 200],
    ['contable', 200],
    ['solo_lectura', 200],
    ['ventas', 403],
  ])('perfil %s -> %i', async (rol, estado) => {
    expect((await request(conRouter(permisosDeRoles([rol]), '/reglas', reglasRouter)).get('/reglas')).status).toBe(estado);
  });
  it.each([[['tesoreria:read']], [['compras:read']], [['nominas:read']], [['impuestos:read']]])('a medida con %j -> 403', async (permisos) => {
    expect((await request(conRouter(permisos, '/reglas', reglasRouter)).get('/reglas')).status).toBe(403);
  });
});
