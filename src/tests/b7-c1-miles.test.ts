// Bloque 7, C1 — formato de miles (PR 20, commit 3b3cc61): los importes de cuatro cifras
// salen con el punto de los miles («3.550,00», no «3550,00»). En español, sin
// `useGrouping: true`, Node solo separa a partir de cinco cifras: por eso todos los
// importes de aqui son de cuatro. Sin base de datos: los siete formateadores a los que
// se llega con funciones puras o con el servicio simulado. Los otros cuatro (303,
// nominas, apertura e inmovilizado) estan en b7-c1-miles.db.test.ts.
jest.mock('../config/database', () => ({ prisma: {} }));
jest.mock('../services/cuentasAnuales.service', () => ({
  generarLibroDiario: jest.fn(),
  generarLibroInventarios: jest.fn(),
  generarCuentasAnuales: jest.fn(),
  identificacionSociedad: jest.fn(),
}));

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { validarAsientoManual } from '../domain/asiento-manual.model';
import { notaLibroRecibidas } from '../domain/iva-deducible.model';
import { textoExceso } from '../services/aeatRetenciones/traspaso4709';
import { contenidoLibro } from '../services/booksService';
import { generarCuentasAnuales, generarLibroDiario, generarLibroInventarios, identificacionSociedad } from '../services/cuentasAnuales.service';
import { mapearFacturaAzure } from '../services/lectura/azure-factura.mapper';
import type { AnalyzeResult } from '../services/lectura/azure-di.client';
import { validarLectura } from '../services/lectura/validaciones';
import { compararQr } from '../services/lectura/verifactu-qr';
import { eur as eurLiquidaciones } from '../services/liquidaciones/comun';
import { fmtEuros } from '../services/nominas/calculo';
import { fixtureAzure, NIF_EMPRESA } from './fixtures/azure-di';

describe('importes de cuatro cifras con el punto de los miles', () => {
  it('nominas (fmtEuros): 3550 es «3.550,00 €»', () => {
    expect(fmtEuros(3550)).toBe('3.550,00 €');
    expect(fmtEuros(-1234.5)).toBe('-1.234,50 €');
  });

  it('liquidaciones (eur, que recibe centimos): 355000 es «3.550,00 €»', () => {
    expect(eurLiquidaciones(355000)).toBe('3.550,00 €');
  });

  it('asiento manual que no cuadra: el mensaje dice el Debe, el Haber y la diferencia con su punto', () => {
    const descuadrado = {
      fecha: '2027-03-31',
      descripcion: 'Ajuste',
      lineas: [
        { cuenta: '600', debe: 3550, haber: 0 },
        { cuenta: '572', debe: 0, haber: 1250 },
      ],
    };
    expect(() => validarAsientoManual(descuadrado)).toThrow('El asiento no cuadra: Debe 3.550,00 y Haber 1.250,00 (diferencia 2.300,00).');
  });

  it('nota del libro de facturas recibidas: el IVA no deducible', () => {
    expect(notaLibroRecibidas({ autoliquidado: 0, noDeducible: 1234.5, noDeducibleAutoliquidado: 0 })).toBe(
      'Las cuotas incluyen 1.234,50 € de IVA no deducible: no está en la 472 ni en el 303.',
    );
  });

  it('retención de abonos que no cabe en el 111 (traspaso a la 4709)', () => {
    expect(textoExceso('111', 1500, null)).toMatch(/^Hay 1\.500,00 € de retención de abonos que no caben en este 111\./);
  });

  it('lector de facturas: el descuadre dice los importes con su punto', async () => {
    const r = mapearFacturaAzure(fixtureAzure<{ analyzeResult: AnalyzeResult }>('resultado-simple').analyzeResult);
    if (r.tipo !== 'hecho') throw new Error('La factura de ejemplo no se ha leído');
    const lectura = compararQr(r.qr ?? null, r.lectura);
    lectura.totales.totalAPagar.valor = 3550;
    const { validaciones } = await validarLectura(lectura, {
      lector: 'GASTO',
      nifEmpresa: NIF_EMPRESA,
      empresaEspanola: true,
      monedaCuenta: 'EUR',
      hoy: '2026-10-11',
      periodoAbierto: async () => true,
      duplicado: { factura: null, archivo: null },
    });
    const cuadre = validaciones.find((v) => v.codigo === 'CUADRE');
    expect(cuadre?.mensaje).toBe('Los importes no cuadran: base 200,00 € + IVA 42,00 € + recargo 0,00 € − retención 0,00 € = 242,00 €, y la factura dice 3.550,00 €.');
  });

  it('libros oficiales: los apuntes del diario, sus totales y el resultado del ejercicio', async () => {
    const fy = { companyId: '1', label: '2026', closingDate: '2026-12-31', fechaFin: '2026-12-31' };
    const texto = (l: Array<string | { texto: string; columnas?: string[] }>) => l.map((x) => (typeof x === 'string' ? x : [x.texto, ...(x.columnas ?? [])].join('  '))).join('\n');
    (identificacionSociedad as jest.Mock).mockResolvedValue({ legal: { pais: 'ES', tipoSociedad: 'SL' }, denominacion: 'ACME SL', nif: 'B12345678' });
    (generarLibroDiario as jest.Mock).mockResolvedValue({
      ejercicio: 2026,
      asientos: [
        {
          numero: 1,
          fecha: '2026-03-01',
          concepto: 'Venta',
          lineas: [
            { subcuenta: '4300000000', debe: 3630, haber: 0 },
            { subcuenta: '7000000000', debe: 0, haber: 3000 },
            { subcuenta: '4770000000', debe: 0, haber: 630 },
          ],
        },
      ],
      totalDebe: 3630,
      totalHaber: 3630,
    });
    const diario = texto(await contenidoLibro('DIARIO', fy as never));
    expect(diario).toContain('TOTALES  3.630,00  3.630,00');
    expect(diario).not.toContain('3630,00');

    (generarLibroInventarios as jest.Mock).mockResolvedValue({ ejercicio: 2026, origenApertura: 'NINGUNA', balanceApertura: [], balanceCierre: [] });
    (generarCuentasAnuales as jest.Mock).mockResolvedValue({
      sociedad: { denominacion: 'ACME SL', nif: 'B12345678' },
      aplicacionResultado: { resultadoEjercicio: 6000, aReservas: 4500, aDividendos: 1500 },
    });
    const cuentas = texto(await contenidoLibro('INVENTARIOS_CUENTAS_ANUALES', fy as never));
    expect(cuentas).toContain('Resultado del ejercicio: 6.000,00');
    expect(cuentas).toContain('a reservas 4.500,00 / a dividendos 1.500,00');
  });
});

describe('ningún importe en español con dos decimales se queda sin separar los miles', () => {
  const RAIZ = join(__dirname, '..');
  const fuentes = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.isDirectory()) return e.name === 'tests' ? [] : fuentes(join(dir, e.name));
      return e.name.endsWith('.ts') ? [join(dir, e.name)] : [];
    });

  it('todo toLocaleString(es-ES) con minimumFractionDigits: 2 lleva useGrouping: true', () => {
    const sin: string[] = [];
    let vistos = 0;
    for (const f of fuentes(RAIZ)) {
      const lineas = readFileSync(f, 'utf8').split('\n');
      lineas.forEach((linea, i) => {
        for (const m of linea.matchAll(/toLocaleString\('es-ES',\s*\{([^}]*)\}/g)) {
          if (!/minimumFractionDigits: 2\b/.test(m[1])) continue;
          vistos += 1;
          if (!/useGrouping: true/.test(m[1])) sin.push(`${f.slice(RAIZ.length + 1).replace(/\\/g, '/')}:${i + 1}`);
        }
      });
    }
    expect(sin).toEqual([]);
    // Los once del arreglo (si la busqueda dejara de encontrarlos, este test no valdria nada).
    expect(vistos).toBeGreaterThanOrEqual(11);
  });
});
