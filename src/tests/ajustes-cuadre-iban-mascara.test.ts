// A2 (bloque 7): mas listados que devolvian el IBAN completo sin que la pantalla lo use:
// ajustes de facturacion (a quien solo lee), cuadre de bancos, extracto y la comprobacion
// de bancos de «Traer la contabilidad».
import request from 'supertest';

const IBAN = 'ES9121000418450200051332';
jest.mock('../services/ajustesFacturacion.service', () => ({
  obtenerAjustesFacturacion: jest.fn(async () => ({ textoPie: 'Pie', cuentaBancariaId: 'c1', cuentasBancarias: [{ id: 'c1', iban: IBAN, bancoNombre: 'Banco', moneda: 'EUR' }] })),
  guardarAjustesFacturacion: jest.fn(),
}));
jest.mock('../services/cuadreBancos.service', () => ({
  calcularCuadreBancos: jest.fn(async () => ({ ejercicio: 2026, todasCuadran: true, cuentas: [{ cuentaBancariaId: 'c1', iban: IBAN, subcuentaCodigo: '5720001', saldoContable: 1, saldoExtracto: 1, diferencia: 0, cuadra: true }] })),
}));
jest.mock('../services/cierreConfig.service', () => ({ obtenerCierreConfig: jest.fn(async () => ({ exigirCuadreBancos: true, toleranciaCuadre: 0.01 })), actualizarCierreConfig: jest.fn() }));
jest.mock('../services/extractos.service', () => ({
  generarExtractoBancario: jest.fn(async () => ({ cuentaBancariaId: 'c1', iban: IBAN, subcuentaCodigo: '5720001', saldoInicial: 0, saldoFinal: 1, movimientos: [] })),
  extractoACsv: jest.fn(),
  revisionExtracto: jest.fn(),
}));

import { ajustesController } from '../controllers/ajustes.controller';
import { cuadreBancosController } from '../controllers/cuadreBancos.controller';
import { extractosController } from '../controllers/extractos.controller';
import { bancosTapados } from '../services/arranque/vivas.service';
import { permisosDeRoles } from '../services/rbac.service';
import { appCon } from './_b7_app';

const pedir = async (ruta: string, h: Parameters<typeof appCon>[1], permisos: string[]) => {
  const r = await request(appCon(permisos, h)).get(ruta);
  expect(r.status).toBe(200);
  return { datos: r.body.data, texto: JSON.stringify(r.body) };
};

describe('ajustes de facturacion', () => {
  const montar = (a: import('express').Express) => a.get('/x', ajustesController.leerFacturacion);
  it.each([
    ['solo_lectura', permisosDeRoles(['solo_lectura'])],
    ['a medida: Ventas en lectura', ['ventas:read']],
    ['contable (sin Ventas)', permisosDeRoles(['contable'])],
  ])('%s: las cuentas con el IBAN tapado', async (_n, permisos) => {
    const { datos, texto } = await pedir('/x', montar, permisos);
    expect(texto).not.toContain(IBAN);
    expect(datos).toMatchObject({ textoPie: 'Pie', cuentaBancariaId: 'c1', cuentasBancarias: [{ id: 'c1', iban: 'ES** **** **** 1332', bancoNombre: 'Banco' }] });
  });
  it.each([
    ['ventas', permisosDeRoles(['ventas'])],
    ['admin', permisosDeRoles(['admin'])],
  ])('%s (elige la cuenta que se imprime en la factura): IBAN entero', async (_n, permisos) => {
    expect((await pedir('/x', montar, permisos)).datos.cuentasBancarias[0].iban).toBe(IBAN);
  });
});

describe('cuadre de bancos y extracto: nadie recibe el IBAN entero', () => {
  it.each([['admin'], ['contable'], ['solo_lectura']])('%s', async (rol) => {
    const permisos = permisosDeRoles([rol]);
    const cuadre = await pedir('/x?ejercicio=2026', (a) => a.get('/x', cuadreBancosController.cuadre), permisos);
    const cierre = await pedir('/x?ejercicio=2026', (a) => a.get('/x', cuadreBancosController.chequeoCierre), permisos);
    const extracto = await pedir('/cuentas/c1/extracto', (a) => a.get('/cuentas/:cuentaId/extracto', extractosController.extracto), permisos);
    for (const r of [cuadre, cierre, extracto]) expect(r.texto).not.toContain(IBAN);
    expect(cuadre.datos.cuentas[0]).toMatchObject({ iban: 'ES** **** **** 1332', subcuentaCodigo: '5720001', cuadra: true });
    expect(cierre.datos).toMatchObject({ puedeCerrar: true, cuadre: { cuentas: [{ iban: 'ES** **** **** 1332' }] } });
    expect(extracto.datos).toMatchObject({ iban: 'ES** **** **** 1332', saldoFinal: 1 });
  });
});

describe('«Traer la contabilidad»: bancos de la comprobacion', () => {
  it('la cuenta enlazada sale tapada; sin cuenta sigue en null', () => {
    const bancos = [
      { subcuenta: '5720001', nombre: 'Banco', saldoApertura: 1, saldoExtracto: 1, cuenta: IBAN, aceptada: false },
      { subcuenta: '5720002', nombre: 'Otro', saldoApertura: 0, saldoExtracto: null, cuenta: null, aceptada: false },
    ];
    expect(bancosTapados(bancos)).toEqual([{ ...bancos[0], cuenta: 'ES** **** **** 1332' }, bancos[1]]);
    expect(bancosTapados(null)).toBeNull();
  });
});
