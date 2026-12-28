// A2 (bloque 7): el coste de las nominas del panel (total, mes a mes, «Personal» y la fila de
// nominas por proveedor) salia con solo Contabilidad en lectura, asi que lo veia el perfil
// Solo lectura. Es un dato de personal: ahora solo con el permiso de Nominas.
//
// D26: el propietario decide devolver el TOTAL (sin nombres) a quien tiene Contabilidad en
// lectura, para que el resultado del panel coincida con Perdidas y ganancias. Quien entra
// por Contabilidad sin Nominas lleva `nominasSoloTotal`: el servicio se lo oculta si en el
// periodo solo hay nominas de un trabajador (el total seria su sueldo). Con solo Tesoreria
// sigue sin verlo.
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
/** Como nominasEnElPanel, y si las cuatro tarjetas llevan la marca de «solo el total» (D26). */
async function nominasYSoloTotal(permisos: string[]) {
  const r = await nominasEnElPanel(permisos);
  return { ...r, soloTotal: RUTAS.map(([, k]) => (visto[k] as { nominasSoloTotal?: boolean } | undefined)?.nominasSoloTotal === true) };
}

describe('tarjetas del panel con coste de personal, por perfil', () => {
  it.each([
    ['admin', permisosDeRoles(['admin'])],
    ['contable', permisosDeRoles(['contable'])],
    ['a medida: Contabilidad y Nominas', ['contabilidad:read', 'nominas:read']],
    ['a medida: Tesoreria y Nominas', ['tesoreria:read', 'nominas:read']],
  ])('%s: con nominas', async (_n, permisos) => {
    expect(await nominasYSoloTotal(permisos)).toEqual({ estados: [200, 200, 200, 200], incluye: [true, true, true, true], soloTotal: [false, false, false, false] });
  });

  it.each([
    ['solo_lectura', permisosDeRoles(['solo_lectura'])],
    ['a medida: solo Contabilidad', ['contabilidad:read']],
    ['a medida: Contabilidad y Tesoreria', ['contabilidad:read', 'tesoreria:read']],
  ])('%s: con el total de las nominas, marcado como «solo el total» (D26)', async (_n, permisos) => {
    expect(await nominasYSoloTotal(permisos)).toEqual({ estados: [200, 200, 200, 200], incluye: [true, true, true, true], soloTotal: [true, true, true, true] });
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
