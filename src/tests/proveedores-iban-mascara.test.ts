// A2 (bloque 7): el IBAN de los proveedores salia entero en la lista de cuentas, en el
// historial de cambios y en la exportacion para quien solo lee (Solo lectura, Compras en
// lectura). Entero solo lo recibe quien paga y da de alta cuentas: compras:write.
import { cuentasParaLector, historialParaLector } from '../services/suppliers/ibanProveedor';

const IBAN = 'ES9121000418450200051332';
const supplier = {
  id: 's1',
  companyId: 'E',
  nombreFiscal: 'Proveedor SL',
  nifCif: 'B12345674',
  contacts: [],
  bankAccounts: [{ id: 'b1', iban: IBAN, bic: 'CAIXESBB', banco: 'Banco', alias: 'Principal', formaPagoPorDefecto: 'TRANSFERENCIA', esPrincipal: true }],
};
jest.mock('../config/database', () => ({
  prisma: {
    supplier: { findFirst: jest.fn(async () => supplier) },
    expenseInvoice: { findMany: jest.fn(async () => []) },
  },
}));
import { exportSupplierData } from '../services/suppliers/supplierExport.service';

describe('cuentas bancarias del proveedor', () => {
  const cuentas = [{ id: 'b1', iban: IBAN, bic: 'CAIXESBB', banco: 'Banco', alias: 'Principal' }];
  it('sin compras:write: IBAN tapado, el resto igual', () => {
    expect(cuentasParaLector(cuentas, false)).toEqual([{ id: 'b1', iban: 'ES** **** **** 1332', bic: 'CAIXESBB', banco: 'Banco', alias: 'Principal' }]);
  });
  it('con compras:write: tal cual', () => {
    expect(cuentasParaLector(cuentas, true)).toBe(cuentas);
  });
});

describe('historial del proveedor', () => {
  const filas = [
    { id: 'a1', campo: 'cuenta_bancaria', valorAnterior: null, valorNuevo: IBAN, descripcion: `Cuenta bancaria ${IBAN} creada` },
    { id: 'a2', campo: 'nombreFiscal', valorAnterior: 'Antes', valorNuevo: 'Despues', descripcion: 'Nombre cambiado' },
  ];
  it('sin compras:write: lo ya grabado con el IBAN entero sale tapado', () => {
    const r = historialParaLector(filas, false);
    expect(JSON.stringify(r)).not.toContain(IBAN);
    expect(r[0]).toMatchObject({ valorNuevo: 'ES** **** **** 1332', descripcion: 'Cuenta bancaria ES** **** **** 1332 creada' });
    expect(r[1]).toEqual(filas[1]);
  });
  it('con compras:write: tal cual', () => {
    expect(historialParaLector(filas, true)).toBe(filas);
  });
});

describe('exportacion del proveedor con cuentas bancarias', () => {
  const opciones = { incluirFacturas: false, incluirContactos: false, incluirCuentasBancarias: true };
  it.each([['json'], ['csv']] as const)('%s sin compras:write: ni una copia del IBAN entero', async (formato) => {
    const salida = await exportSupplierData('E', 's1', { ...opciones, formato, ibanCompleto: false });
    expect(salida).not.toContain(IBAN);
    expect(salida).toContain('ES** **** **** 1332');
  });
  it.each([['json'], ['csv']] as const)('%s con compras:write: el IBAN entero, y en el JSON una sola vez', async (formato) => {
    const salida = await exportSupplierData('E', 's1', { ...opciones, formato, ibanCompleto: true });
    expect(salida.split(IBAN).length - 1).toBe(1);
  });
});
