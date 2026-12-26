// A2 (bloque 7): Tesoreria devolvia el IBAN completo en sus listados (cuentas, resumen y
// cada fila de «Cobros y pagos») a quien solo tiene tesoreria:read. Ahora va tapado; el
// IBAN entero de la tarjeta de la cuenta solo lo recibe el administrador de la empresa.
import request from 'supertest';

const IBAN = 'ES9121000418450200051332';
jest.mock('../services/treasury.service', () => ({
  treasuryService: {
    listarCuentasBancarias: jest.fn(async () => [{ id: 'c1', iban: IBAN, bic: 'CAIXESBB', bancoNombre: 'Banco', subcuentaCodigo: '5720001', saldoInicial: 0, estado: 'activa', moneda: 'EUR' }]),
    obtenerResumen: jest.fn(async () => ({ cuentasActivas: 1, saldoTotal: 10, conciliados: 0, pendientes: 0, cuentas: [{ id: 'c1', nombre: 'Banco', iban: IBAN, saldoInicial: 0, saldoActual: 10 }] })),
  },
}));
jest.mock('../services/tesoreriaCategorias.service', () => ({
  listarMovimientosTesoreria: jest.fn(async () => ({ items: [{ id: 'm1', importe: 5, concepto: 'Cobro', cuentaBancaria: { bancoNombre: 'Banco', iban: IBAN } }, { id: 'm2', importe: -1, cuentaBancaria: null }], total: 2 })),
}));

import { treasuryController } from '../controllers/treasury.controller';
import { tesoreriaCategoriasController } from '../controllers/tesoreriaCategorias.controller';
import { permisosDeRoles } from '../services/rbac.service';
import { conHandler } from './_b7_app';

const pedir = async (h: Parameters<typeof conHandler>[1], permisos: string[]) => {
  const r = await request(conHandler(permisos, h)).get('/x');
  expect(r.status).toBe(200);
  return { datos: r.body.data, texto: JSON.stringify(r.body) };
};
const LECTORES: Array<[string, string[]]> = [
  ['contable', permisosDeRoles(['contable'])],
  ['solo_lectura', permisosDeRoles(['solo_lectura'])],
  ['a medida: solo Tesoreria', ['tesoreria:read']],
];

describe('Tesoreria: IBAN tapado en los listados', () => {
  it.each(LECTORES)('%s: cuentas bancarias sin el IBAN completo', async (_n, permisos) => {
    const { datos, texto } = await pedir(treasuryController.listarCuentas, permisos);
    expect(texto).not.toContain(IBAN);
    expect(datos[0]).toMatchObject({ id: 'c1', iban: 'ES** **** **** 1332', subcuentaCodigo: '5720001', bancoNombre: 'Banco' });
  });

  it('el administrador de la empresa si recibe el IBAN entero de sus cuentas (comprueba lo que tecleo)', async () => {
    const { datos } = await pedir(treasuryController.listarCuentas, permisosDeRoles(['admin']));
    expect(datos[0].iban).toBe(IBAN);
  });

  it.each([...LECTORES, ['admin', permisosDeRoles(['admin'])] as [string, string[]]])('%s: el resumen nunca lleva el IBAN completo', async (_n, permisos) => {
    const { datos, texto } = await pedir(treasuryController.resumen, permisos);
    expect(texto).not.toContain(IBAN);
    expect(datos.cuentas[0]).toMatchObject({ iban: 'ES** **** **** 1332', saldoActual: 10 });
  });

  it.each([...LECTORES, ['admin', permisosDeRoles(['admin'])] as [string, string[]]])('%s: cobros y pagos, cada fila con el IBAN tapado', async (_n, permisos) => {
    const { datos, texto } = await pedir(tesoreriaCategoriasController.listarMovimientos, permisos);
    expect(texto).not.toContain(IBAN);
    expect(datos.items[0].cuentaBancaria).toEqual({ bancoNombre: 'Banco', iban: 'ES** **** **** 1332' });
    expect(datos.items[1].cuentaBancaria).toBeNull();
    expect(datos.total).toBe(2);
  });
});
