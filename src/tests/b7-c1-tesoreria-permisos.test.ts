// Bloque 7, C1 — conciliacion (PR 19): las dos rutas nuevas de Tesoreria, las propuestas
// de un movimiento (que enseñan facturas y asientos) y deshacer la conciliacion, piden
// poder conciliar (tesoreria:write). Con solo lectura, 403 y el servicio ni se toca.
// Por la ruta real y el middleware real; el servicio, simulado (sin BD).
jest.mock('../config/database', () => ({ prisma: {} }));
jest.mock('../services/treasury.service', () => ({
  treasuryService: {
    propuestasDeMovimiento: jest.fn(async () => ({ asientos: [], facturas: [], hayMasFacturas: false, otraMoneda: null })),
    deshacerConciliacion: jest.fn(async () => ({ movimientoConciliado: false })),
  },
}));

import request from 'supertest';
import treasuryRoutes from '../routes/treasury.routes';
import { permisosDeRoles } from '../services/rbac.service';
import { treasuryService } from '../services/treasury.service';
import { conRouter } from './_b7_app';

const servicio = treasuryService as unknown as { propuestasDeMovimiento: jest.Mock; deshacerConciliacion: jest.Mock };
const app = (permisos: string[]) => conRouter(permisos, '/t', treasuryRoutes);
const propuestas = (permisos: string[]) => request(app(permisos)).get('/t/movements/m1/propuestas?buscar=pena');
const deshacer = (permisos: string[]) => request(app(permisos)).post('/t/movements/m1/unreconcile').send({ fecha: '2027-03-01' });

describe('rutas nuevas de la conciliación: solo quien puede conciliar', () => {
  it.each([
    ['solo ver Tesorería', ['tesoreria:read']],
    ['el perfil Solo lectura', permisosDeRoles(['solo-lectura'])],
    ['el perfil Ventas', permisosDeRoles(['ventas'])],
    ['modificar otra área (contabilidad)', ['contabilidad:read', 'contabilidad:write', 'tesoreria:read']],
  ])('%s: 403 en las propuestas y al deshacer, sin llegar al servicio', async (_nombre, permisos) => {
    const p = await propuestas(permisos);
    expect(p.status).toBe(403);
    expect(p.body.details).toMatchObject({ permisos: ['tesoreria:write'] });
    const d = await deshacer(permisos);
    expect(d.status).toBe(403);
    expect(d.body.details).toMatchObject({ permisos: ['tesoreria:write'] });
    expect(servicio.propuestasDeMovimiento).not.toHaveBeenCalled();
    expect(servicio.deshacerConciliacion).not.toHaveBeenCalled();
  });

  it.each([
    ['modificar Tesorería', ['tesoreria:read', 'tesoreria:write']],
    ['el perfil Contable', permisosDeRoles(['contable'])],
  ])('%s: pasa, con la empresa de la ruta, el movimiento, la búsqueda, el usuario y la fecha', async (_nombre, permisos) => {
    const p = await propuestas(permisos);
    expect(p.status).toBe(200);
    expect(servicio.propuestasDeMovimiento).toHaveBeenCalledWith('E', 'm1', 'pena');
    const d = await deshacer(permisos);
    expect(d.status).toBe(200);
    expect(servicio.deshacerConciliacion).toHaveBeenCalledWith('E', 'm1', 'u', '2027-03-01');
  });
});
