jest.mock('../config/database', () => ({ prisma: {} }));
jest.mock('../services/cuentasAnuales.service', () => ({
  generarLibroDiario: jest.fn(),
  generarLibroInventarios: jest.fn(),
  generarCuentasAnuales: jest.fn(),
  identificacionSociedad: jest.fn(),
}));

import { contenidoLibro, LibroSinDatos } from '../services/booksService';
import { generarLibroDiario, generarLibroInventarios, generarCuentasAnuales, identificacionSociedad } from '../services/cuentasAnuales.service';

const fy = { companyId: '1', label: '2026', closingDate: '2026-12-31', fechaFin: '2026-12-31' };
const texto = (l: Array<string | { texto: string; columnas?: string[] }>) => l.map((x) => (typeof x === 'string' ? x : [x.texto, ...(x.columnas ?? [])].join('  '))).join('\n');

const LEGAL = {
  pais: 'ES',
  tipoSociedad: 'SL',
  registroMercantilProvincia: 'Valencia',
  registroTomo: '1234',
  registroFolio: '56',
  registroHoja: 'V-7890',
  registroInscripcion: '1ª',
};

describe('booksService.contenidoLibro (contenido real)', () => {
  beforeEach(() => {
    (identificacionSociedad as jest.Mock).mockResolvedValue({ legal: LEGAL, denominacion: 'ACME SL', nif: 'B12345678' });
  });
  afterEach(() => jest.clearAllMocks());

  it('DIARIO: vuelca asientos, apuntes y totales reales', async () => {
    (generarLibroDiario as jest.Mock).mockResolvedValue({
      ejercicio: 2026,
      asientos: [
        {
          numero: 1,
          fecha: '2026-03-01',
          concepto: 'Venta F2026A1',
          lineas: [
            { subcuenta: '4300000000', debe: 363, haber: 0 },
            { subcuenta: '7000000000', debe: 0, haber: 300 },
            { subcuenta: '4770000000', debe: 0, haber: 63 },
          ],
        },
      ],
      totalDebe: 363,
      totalHaber: 363,
    });

    const txt = texto(await contenidoLibro('DIARIO', fy));
    expect(txt).toContain('Ejercicio: 2026');
    expect(txt).toContain('Asiento nº 1');
    expect(txt).toContain('Venta F2026A1');
    expect(txt).toContain('4300000000');
    expect(txt).toContain('TOTALES');
    expect(txt).toContain('363,00');
    expect(generarLibroDiario).toHaveBeenCalledWith('1', 2026);
  });

  it('DIARIO sin asientos: nota explícita, no rompe', async () => {
    (generarLibroDiario as jest.Mock).mockResolvedValue({ ejercicio: 2026, asientos: [], totalDebe: 0, totalHaber: 0 });
    const txt = texto(await contenidoLibro('DIARIO', fy));
    expect(txt).toContain('Sin asientos contabilizados');
  });

  const cuentasAnuales = () =>
    (generarCuentasAnuales as jest.Mock).mockResolvedValue({
      sociedad: { denominacion: 'ACME SL', nif: 'B12345678' },
      aplicacionResultado: { resultadoEjercicio: 600, aReservas: 600, aDividendos: 0 },
    });

  it('INVENTARIOS_CUENTAS_ANUALES: balances en dos columnas con totales + cuentas anuales', async () => {
    (generarLibroInventarios as jest.Mock).mockResolvedValue({
      ejercicio: 2026,
      origenApertura: 'NINGUNA',
      balanceApertura: [],
      balanceCierre: [
        { codigo: '1000000000', descripcion: 'Capital social', importe: -1500 },
        { codigo: '5720000000', descripcion: 'Bancos', importe: 1500 },
      ],
    });
    cuentasAnuales();

    const txt = texto(await contenidoLibro('INVENTARIOS_CUENTAS_ANUALES', fy));
    expect(txt).toContain('BALANCE DE CIERRE');
    expect(txt).toContain('Saldo deudor');
    expect(txt).toContain('Saldo acreedor');
    expect(txt).toContain('5720000000');
    expect(txt).toContain('Capital social');
    expect(txt).toContain('TOTALES  1.500,00  1.500,00');
    expect(txt).not.toContain('-1.500,00');
    expect(txt).not.toContain('AVISO: el inventario no cuadra');
    expect(txt).toContain('primer ejercicio');
    expect(txt).toContain('ACME SL');
    expect(txt).toContain('Resultado del ejercicio: 600,00');
    // La simulacion de las cuentas anuales es parcial: el volcado completo no sale, y se dice.
    expect(txt).toContain('Estados completos no disponibles');
  });

  it('INVENTARIOS: avisa si el inventario no cuadra y dice de donde sale la apertura', async () => {
    (generarLibroInventarios as jest.Mock).mockResolvedValue({
      ejercicio: 2026,
      origenApertura: 'CIERRE_ANTERIOR',
      balanceApertura: [{ codigo: '5720000000', descripcion: 'Bancos', importe: 1500 }],
      balanceCierre: [{ codigo: '5720000000', descripcion: 'Bancos', importe: 1500 }],
    });
    cuentasAnuales();
    const txt = texto(await contenidoLibro('INVENTARIOS_CUENTAS_ANUALES', fy));
    expect(txt).toContain('AVISO: el inventario no cuadra (diferencia 1.500,00)');
    expect(txt).toContain('Sin asiento de apertura en 2026: saldos de cierre de 2025.');
  });

  // ARI-03 T1
  it('cabecera: denominacion, NIF y registro; nunca el companyId', async () => {
    (generarLibroDiario as jest.Mock).mockResolvedValue({ ejercicio: 2026, asientos: [], totalDebe: 0, totalHaber: 0 });
    const txt = texto(await contenidoLibro('DIARIO', { companyId: 'ckxyz123', label: '2026', closingDate: '2026-12-31' }));
    expect(txt).toContain('Denominación social: ACME SL');
    expect(txt).toContain('NIF: B12345678');
    expect(txt).toContain('Inscrita en el Registro Mercantil de Valencia, Tomo 1234, Folio 56, Hoja V-7890, Inscripción 1ª.');
    expect(txt).not.toContain('ckxyz123');
    expect(txt).not.toContain('companyId');
  });

  // ARI-03 T2
  it('cabecera sin datos legales: marca PENDIENTE', async () => {
    (identificacionSociedad as jest.Mock).mockResolvedValue({ legal: null, denominacion: '', nif: '' });
    (generarLibroDiario as jest.Mock).mockResolvedValue({ ejercicio: 2026, asientos: [], totalDebe: 0, totalHaber: 0 });
    const txt = texto(await contenidoLibro('DIARIO', fy));
    expect(txt).toContain('[PENDIENTE');
    expect(txt).not.toContain('Inscrita');
  });

  // ARI-03 T2b: la identificacion que ya trae generar() se usa tal cual (una llamada por expediente).
  it('cabecera: usa la identificacion recibida sin volver a pedirla', async () => {
    (generarLibroDiario as jest.Mock).mockResolvedValue({ ejercicio: 2026, asientos: [], totalDebe: 0, totalHaber: 0 });
    const txt = texto(await contenidoLibro('DIARIO', fy, { legal: null, denominacion: 'OTRA SA', nif: 'A11111111' }));
    expect(txt).toContain('Denominación social: OTRA SA');
    expect(identificacionSociedad).not.toHaveBeenCalled();
  });

  // ARI-03 T3
  it('DIARIO: numeracion correlativa, referencia interna, nombre de cuenta y columnas', async () => {
    (generarLibroDiario as jest.Mock).mockResolvedValue({
      ejercicio: 2026,
      asientos: [
        {
          numero: 'FAC-ING-F2026A1',
          fecha: '2026-03-01',
          concepto: 'Venta F2026A1',
          lineas: [
            { subcuenta: '4300000000', nombre: 'Clientes', debe: 363, haber: 0 },
            { subcuenta: '7000000000', nombre: 'Ventas de mercaderías', debe: 0, haber: 300 },
            { subcuenta: '4770000000', nombre: 'H.P. IVA repercutido', debe: 0, haber: 63 },
          ],
        },
        {
          numero: 'AS-0002',
          fecha: '2026-03-02',
          concepto: 'Cobro',
          lineas: [
            { subcuenta: '5720000000', nombre: 'Bancos', debe: 363, haber: 0 },
            { subcuenta: '4300000000', nombre: 'Clientes', debe: 0, haber: 363 },
          ],
        },
      ],
      totalDebe: 726,
      totalHaber: 726,
    });
    const filas = await contenidoLibro('DIARIO', fy);
    const txt = texto(filas);
    expect(txt).toContain('Asiento nº 1');
    expect(txt).toContain('Asiento nº 2');
    expect(txt).toContain('(ref. FAC-ING-F2026A1)');
    expect(txt).toContain('01/03/2026');
    expect(txt).toContain('4300000000  Clientes');
    expect(txt).toContain('Ventas de mercaderías');
    const fila430 = filas.find((f) => typeof f !== 'string' && f.texto === '4300000000  Clientes');
    expect(fila430).toMatchObject({ columnas: ['363,00', ''] });
    const totales = filas.find((f) => typeof f !== 'string' && f.texto === 'TOTALES');
    expect(totales).toMatchObject({ separador: true, columnas: ['726,00', '726,00'] });
  });

  // ARI-03 T4
  it('ACTAS: lanza LibroSinDatos (no devuelve libro vacio)', async () => {
    await expect(contenidoLibro('ACTAS', fy)).rejects.toBeInstanceOf(LibroSinDatos);
    expect(generarLibroDiario).not.toHaveBeenCalled();
    expect(identificacionSociedad).not.toHaveBeenCalled();
  });

  // ARI-03 T5
  it('fallo de carga: el error sube', async () => {
    (generarLibroDiario as jest.Mock).mockRejectedValue(new Error('BD no disponible'));
    await expect(contenidoLibro('DIARIO', fy)).rejects.toThrow('BD no disponible');
  });
});
