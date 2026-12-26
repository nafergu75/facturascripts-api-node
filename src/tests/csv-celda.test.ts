/**
 * SEG-08: las exportaciones CSV neutralizan las fórmulas (un texto que empieza
 * por =, +, -, @, tabulador o retorno sale con un apóstrofo delante) y escapan
 * las comillas, también en la exportación de proveedor. Los importes no se tocan.
 */
const supplier = {
  id: 's1',
  nombreFiscal: 'ACME, =HYPERLINK("http://x")',
  nifCif: 'B12345678',
  email: null,
  telefono: null,
  web: null,
  direccion: null,
  provincia: null,
  pais: 'ES',
  activo: true,
  contacts: [{ nombre: 'Ana "la jefa"', apellido: '=1+1', email: 'a@b.es', telefono: '', rol: 'Compras', esPrincipal: true }],
  bankAccounts: [{ iban: 'ES0000000000000000000000', bic: null, banco: '@Banco', alias: 'Principal, la buena', formaPagoPorDefecto: 'TRANSFERENCIA', esPrincipal: true }],
};

jest.mock('../config/database', () => ({
  prisma: {
    supplier: { findFirst: jest.fn(async () => supplier) },
    expenseInvoice: {
      findMany: jest.fn(async () => [
        { numeroCompleto: '-F-1', fechaEmision: '2026-01-15', baseTotal: -12.5, ivaTotal: -2.63, totalFactura: -15.13, tipoGasto: '+OTROS', estado: 'PENDING' },
      ]),
    },
  },
}));

import { celdaCsv } from '../utils/csv';
import { exportarExtractoCSV } from '../services/extractos.service';
import { resumenCsv } from '../services/archivoFacturas.service';
import { exportarReporteMargenCSV } from '../services/export.service';
import { exportSupplierData } from '../services/suppliers/supplierExport.service';

/** Celdas de una línea CSV (comillas dobles, separador dado). */
function celdas(linea: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < linea.length; i++) {
    const c = linea[i];
    if (q) {
      if (c === '"' && linea[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === sep) { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

describe('celdaCsv', () => {
  it('antepone un apóstrofo a los textos que empiezan por =, +, -, @, tabulador o retorno', () => {
    expect(celdaCsv('=HYPERLINK("x")', ';')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(celdaCsv('+34 600', ';')).toBe("'+34 600");
    expect(celdaCsv('-algo', ';')).toBe("'-algo");
    expect(celdaCsv('@SUM(A1)', ';')).toBe("'@SUM(A1)");
    expect(celdaCsv('\tx', ';')).toBe("'\tx");
    expect(celdaCsv('\rx', ';')).toBe(`"'\rx"`);
    expect(celdaCsv('Normal', ';')).toBe('Normal');
  });

  it('entrecomilla según el separador y duplica las comillas', () => {
    expect(celdaCsv('a,b', ',')).toBe('"a,b"');
    expect(celdaCsv('a,b', ';')).toBe('a,b');
    expect(celdaCsv('a;b', ';')).toBe('"a;b"');
    expect(celdaCsv('di "hola"', ',')).toBe('"di ""hola"""');
    expect(celdaCsv(null, ';')).toBe('');
  });

  it('los números no se tocan, aunque sean negativos', () => {
    expect(celdaCsv(-12.5, ';')).toBe('-12.5');
  });
});

describe('exportadores', () => {
  it('extracto: el concepto con fórmula se neutraliza y el saldo negativo sigue siendo número', () => {
    const csv = exportarExtractoCSV({
      cuentaBancariaId: 'c1', iban: 'ES00', subcuentaCodigo: '572000', desde: null, hasta: null,
      saldoInicial: 0, saldoFinal: -12.5, totalCargos: 12.5, totalAbonos: 0, numMovimientos: 1,
      lineas: [{ fecha: '2026-01-05', concepto: '=HYPERLINK("x")', referencia: '@ref', cargo: 12.5, abono: 0, importe: -12.5, saldoAcumulado: -12.5, conciliado: false }],
    } as never);
    const fila = celdas(csv.replace(/^\uFEFF/, '').split('\r\n')[1], ';');
    expect(fila).toEqual(['2026-01-05', `'=HYPERLINK("x")`, "'@ref", '12,50', '0,00', '-12,50']);
  });

  it('resumen.csv del archivo: tercero neutralizado, importes negativos intactos', () => {
    const csv = resumenCsv([
      {
        tipo: 'Gasto', facturaId: 'g1', numero: 'F-1', fecha: '2026-01-15', tercero: '=cmd|"/c calc"!A1', nif: null,
        base: -12.5, iva: -2.63, total: -15.13, documentoId: null, archivoNombre: null, tieneArchivo: false, descargable: true,
        origen: 'recibida', archivo: 'gastos/g1.pdf',
      } as never,
    ]).toString('utf8').replace(/^\uFEFF/, '');
    const fila = celdas(csv.split('\r\n')[1], ';');
    expect(fila[3]).toBe(`'=cmd|"/c calc"!A1`);
    expect(fila.slice(5, 8)).toEqual(['-12,50', '-2,63', '-15,13']);
  });

  it('reporte de margen: nombre neutralizado, margen negativo numérico', () => {
    const csv = exportarReporteMargenCSV({ filas: [{ clave: 'p1', nombre: '+Producto', ventas: 10, coste: 15, margen: -5, margenPorcentaje: -50 }] } as never);
    expect(csv.split('\r\n')[1]).toBe("p1;'+Producto;10;15;-5;-50");
  });

  it('proveedor: comillas y comas no rompen columnas y las fórmulas se neutralizan', async () => {
    const csv = await exportSupplierData('e1', 's1', { formato: 'csv', incluirContactos: true, incluirCuentasBancarias: true, ibanCompleto: true });
    const lineas = csv.split('\n');
    expect(celdas(lineas.find((l) => l.includes('Nombre:'))!, ',')).toEqual(['Nombre: ACME, =HYPERLINK("http://x")']);
    const contacto = celdas(lineas[lineas.indexOf('Nombre,Apellido,Email,Teléfono,Rol,Principal') + 1], ',');
    expect(contacto).toEqual(['Ana "la jefa"', "'=1+1", 'a@b.es', '', 'Compras', 'Sí']);
    const cuenta = celdas(lineas[lineas.indexOf('IBAN,BIC,Banco,Alias,Forma de Pago,Principal') + 1], ',');
    expect(cuenta).toEqual(['ES0000000000000000000000', '', "'@Banco", 'Principal, la buena', 'TRANSFERENCIA', 'Sí']);
    const factura = celdas(lineas[lineas.indexOf('Nº Factura,Fecha,Base,IVA,Total,Tipo,Estado') + 1], ',');
    expect(factura).toEqual(["'-F-1", '2026-01-15', '€-12.50', '€-2.63', '€-15.13', "'+OTROS", 'PENDING']);
  });
});
