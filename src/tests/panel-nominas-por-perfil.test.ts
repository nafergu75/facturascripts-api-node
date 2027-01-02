// A2 (bloque 7): el coste de las nominas del panel (total, mes a mes, «Personal» y la fila de
// nominas por proveedor) salia con solo Contabilidad en lectura, asi que lo veia el perfil
// Solo lectura. Es un dato de personal: ahora solo con el permiso de Nominas.
//
// D26: el propietario decide devolver el TOTAL (sin nombres) a quien tiene Contabilidad en
// lectura, para que el resultado del panel coincida con Perdidas y ganancias. D22
// (28-12-2026): tambien si en el mes solo hay un trabajador («enséñalo, y que el panel y
// Carmen hagan lo mismo»). Con solo Tesoreria sigue sin verlo.
import request from 'supertest';

const visto: Record<string, unknown> = {};
jest.mock('../services/panel.service', () => {
  const real = jest.requireActual('../services/panel.service');
  const anota = (nombre: string, valor: unknown) => async (_c: string, _p: unknown, op: unknown) => {
    visto[nombre] = op;
    return valor;
  };
  return {
    ...real,
    resumenPanel: anota('resumen', {}),
    porMesPanel: anota('meses', []),
    porCategoriaPanel: anota('categorias', []),
    gastosPorProveedorPanel: anota('proveedores', []),
  };
});

import movementsRoutes from '../routes/movements.routes';
import { permisosDeRoles } from '../services/rbac.service';
import { conRouter } from './_b7_app';

const RUTAS: Array<[string, string]> = [
  ['/stats/summary', 'resumen'],
  ['/stats/by-month', 'meses'],
  ['/stats/by-category', 'categorias'],
  ['/stats/gastos-por-proveedor', 'proveedores'],
];
async function nominasEnElPanel(permisos: string[]) {
  for (const k of Object.keys(visto)) delete visto[k];
  const a = conRouter(permisos, '/movements', movementsRoutes);
  const estados: number[] = [];
  for (const [ruta] of RUTAS) estados.push((await request(a).get(`/movements${ruta}?anio=2026`)).status);
  return { estados, incluye: RUTAS.map(([, k]) => (visto[k] as { incluirNominas?: boolean } | undefined)?.incluirNominas) };
}
/** Lo que las cuatro tarjetas le piden al servicio con esos permisos. */
async function opcionesDelPanel(permisos: string[]) {
  await nominasEnElPanel(permisos);
  return { ...visto };
}

describe('tarjetas del panel con coste de personal, por perfil', () => {
  it.each([
    ['admin', permisosDeRoles(['admin'])],
    ['contable', permisosDeRoles(['contable'])],
    ['a medida: Contabilidad y Nominas', ['contabilidad:read', 'nominas:read']],
    ['a medida: Tesoreria y Nominas', ['tesoreria:read', 'nominas:read']],
  ])('%s: con nominas', async (_n, permisos) => {
    expect(await nominasEnElPanel(permisos)).toEqual({ estados: [200, 200, 200, 200], incluye: [true, true, true, true] });
  });

  it.each([
    ['solo_lectura', permisosDeRoles(['solo_lectura'])],
    ['a medida: solo Contabilidad', ['contabilidad:read']],
    ['a medida: Contabilidad y Tesoreria', ['contabilidad:read', 'tesoreria:read']],
  ])('%s: con el total de las nominas, sin ninguna excepcion (D26 y D22)', async (_n, permisos) => {
    expect(await nominasEnElPanel(permisos)).toEqual({ estados: [200, 200, 200, 200], incluye: [true, true, true, true] });
    // El servicio recibe lo mismo que con el permiso de Nominas, salvo que las anuladas con un
    // contraasiento cuentan en los mismos meses que en los informes (R2-FUGA-2).
    const conNominas = await opcionesDelPanel(permisosDeRoles(['contable']));
    for (const [, k] of RUTAS) expect(conNominas[k]).toMatchObject({ nominasComoEnInformes: false });
    const esperado = Object.fromEntries(RUTAS.map(([, k]) => [k, { ...(conNominas[k] as object), nominasComoEnInformes: true }]));
    expect(await opcionesDelPanel(permisos)).toEqual(esperado);
  });

  it.each([
    ['a medida: solo Tesoreria', ['tesoreria:read']],
  ])('%s: las cuatro tarjetas salen SIN nominas', async (_n, permisos) => {
    expect(await nominasEnElPanel(permisos)).toEqual({ estados: [200, 200, 200, 200], incluye: [false, false, false, false] });
  });

  it.each([
    ['ventas', permisosDeRoles(['ventas'])],
    ['a medida: solo Nominas', ['nominas:read']],
    ['a medida: solo Compras', ['compras:read']],
  ])('%s: 403 en las cuatro (no hay resumen)', async (_n, permisos) => {
    expect((await nominasEnElPanel(permisos)).estados).toEqual([403, 403, 403, 403]);
  });
});
