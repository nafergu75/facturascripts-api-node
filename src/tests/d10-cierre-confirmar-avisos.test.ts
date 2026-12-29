/**
 * D10: cuando la vista del cierre trae alguno de estos avisos —año sin terminar, Impuesto sobre
 * Sociedades sin apuntar, IVA sin liquidar o la 129 con el resultado del año anterior—, cerrar
 * exige la confirmación expresa «lo sé, cierro igualmente» de esos avisos (avisosConfirmados).
 *  - La vista dice cuáles son en `avisosAConfirmar` (los demás avisos, como «meses abiertos»,
 *    no piden casilla).
 *  - Sin la confirmación: 400 con código CIERRE_AVISOS_SIN_CONFIRMAR y la lista, ANTES de
 *    bloquear ningún mes y sin abrir la transacción.
 *  - Sin avisos de esos no se pide nada.
 * Antes los tres casos solo avisaban y el cierre no pedía ninguna casilla.
 *
 * Sin base de datos: prisma y los servicios vecinos, simulados (como b8-cie-09). El reloj va
 * fijado: el aviso del año sin terminar depende de la fecha. El rastro del cierre confirmado se
 * prueba con base en d37b-rastro-en-transaccion-cierre.db.test.ts.
 */
jest.mock('../config/database', () => {
  const tabla = () => ({ findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null), count: jest.fn(async () => 0) });
  const prisma = { journalEntry: tabla(), fiscalYear: tabla(), legalConfig: tabla(), incomeInvoice: tabla(), $transaction: jest.fn() };
  return { prisma, default: prisma };
});
jest.mock('../services/periodos.service', () => ({
  listarPeriodos: jest.fn(async () => Array.from({ length: 12 }, (_, i) => ({ mes: i + 1, estado: i === 11 ? 'abierto' : 'bloqueado' }))),
  cambiarEstadoPeriodo: jest.fn(),
  llevanzaExterna: jest.fn(async () => false),
  ENLACE_ARRANQUE: '/x',
}));
jest.mock('../services/cierreConfig.service', () => ({ obtenerCierreConfig: jest.fn(async () => ({ exigirCuadreBancos: false, toleranciaCuadre: 0 })) }));
jest.mock('../services/cuadreBancos.service', () => ({ calcularCuadreBancos: jest.fn() }));
jest.mock('../services/legalConfig.service', () => ({ legalConfigService: {} }));
jest.mock('../services/contabilidadDatos.service', () => ({
  ...jest.requireActual('../services/contabilidadDatos.service'),
  obtenerAsientosHastaFinDe: jest.fn(),
}));
jest.mock('../services/puestaEnMarcha/asientosEnBloque', () => ({
  anularAsientos: jest.fn(),
  grabarAsientos: jest.fn(),
  OPCIONES_TX: {},
  rangoEjercicio: jest.fn(() => ({})),
}));
jest.mock('../services/puestaEnMarcha/planCuentas', () => ({ analizarCuentas: jest.fn(async () => ({ nombres: new Map() })) }));
jest.mock('../services/puestaEnMarcha/puestaEnMarcha.service', () => ({ asegurarEjercicio: jest.fn(), cuentaResultado: jest.fn(() => '129') }));
jest.mock('../services/fiscalYears.service', () => ({ ENLACE_CONFIG_EJERCICIOS: '/y', mensajeCerradoSinAsientos: jest.fn(() => 'x'), reaperturaDelAnio: jest.fn(async () => ({ puedeReabrir: false, motivo: null })) }));
jest.mock('../services/impuestosModulo.service', () => ({ opcionesCalendarioEmpresa: jest.fn(async () => ({ autonomo: false })) }));
jest.mock('../services/liquidaciones/liquidacionIva', () => ({ periodos303SinLiquidar: jest.fn(async () => []) }));
jest.mock('../services/liquidaciones/impuestoSociedades', () => ({ hayAsientoImpuestoSociedades: jest.fn(async () => true) }));
jest.mock('../services/ventasSinAsiento.service', () => ({ listaNumeros: jest.fn(() => ''), ventasEmitidasSinAsiento: jest.fn(async () => ({ total: 0, importe: 0 })) }));

import { prisma } from '../config/database';
import { ejecutarCierreEjercicio, previsualizarCierre } from '../services/cierreEjercicio.service';
import { obtenerAsientosHastaFinDe } from '../services/contabilidadDatos.service';
import { cambiarEstadoPeriodo } from '../services/periodos.service';
import { periodos303SinLiquidar } from '../services/liquidaciones/liquidacionIva';
import { hayAsientoImpuestoSociedades } from '../services/liquidaciones/impuestoSociedades';

const transaccion = (prisma as unknown as { $transaction: jest.Mock }).$transaction;
const asientos = obtenerAsientosHastaFinDe as jest.Mock;
const sinLiquidar = periodos303SinLiquidar as jest.Mock;
const hayImpuesto = hayAsientoImpuestoSociedades as jest.Mock;
const bloquearMes = cambiarEstadoPeriodo as jest.Mock;

const linea = (subcuenta: string, debe: number, haber: number) => ({ subcuenta, debe, haber });
/** Una venta de 100 € ya cobrada y sin IVA pendiente: resultado 100, nada en 472/477 ni en la 129. */
const VENTA = { fecha: '2026-03-01', numero: 1, concepto: 'Venta', lineas: [linea('572', 100, 0), linea('700', 0, 100)] };
/** IVA repercutido sin liquidar: saldo en la 477. */
const IVA = { fecha: '2026-04-01', numero: 2, concepto: 'IVA', lineas: [linea('572', 21, 0), linea('477', 0, 21)] };
/** Resultado de 2025 sin aplicar: saldo en la 129 arrastrado en la apertura. */
const RESULTADO_ANTERIOR = { fecha: '2026-01-01', numero: 3, concepto: 'Apertura', origen: 'APERTURA', lineas: [linea('572', 50, 0), linea('129', 0, 50)] };

const ANIO_SIN_TERMINAR = 'El ejercicio 2026 todavía no ha terminado: si cierras ahora, lo que falte hasta el 31/12 no se podrá apuntar sin deshacer el cierre.';
const LLEGA = new Error('llega a la transacción');

describe('D10: cerrar con avisos pide la confirmación expresa', () => {
  beforeEach(() => {
    asientos.mockResolvedValue([VENTA]);
    sinLiquidar.mockResolvedValue([]);
    hayImpuesto.mockResolvedValue(true);
    transaccion.mockReset().mockRejectedValue(LLEGA);
    bloquearMes.mockClear();
  });
  afterEach(() => jest.useRealTimers());
  const el = (iso: string) => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'], now: new Date(iso) });

  describe('la vista dice qué avisos hay que confirmar', () => {
    it('el año sin terminar', async () => {
      el('2026-12-26T10:00:00Z');
      const v = await previsualizarCierre('c1', 2026);
      expect(v.puedeCerrar).toBe(true);
      expect(v.avisosAConfirmar).toEqual([ANIO_SIN_TERMINAR]);
    });

    it('el Impuesto sobre Sociedades sin apuntar y el IVA sin liquidar (por periodos)', async () => {
      el('2027-01-02T10:00:00Z');
      hayImpuesto.mockResolvedValue(false);
      sinLiquidar.mockResolvedValue(['1T']);
      const v = await previsualizarCierre('c1', 2026);
      expect(v.avisosAConfirmar).toEqual([
        'No está apuntado el Impuesto sobre Sociedades de 2026: el resultado se cerraría antes de impuestos. Apúntalo en Fiscalidad > Modelo 200.',
        'IVA sin liquidar: 1T. Apunta la liquidación desde la pantalla del modelo 303.',
      ]);
    });

    it('el IVA con saldo en la 477 y la 129 con el resultado del año anterior', async () => {
      el('2027-01-02T10:00:00Z');
      asientos.mockResolvedValue([VENTA, IVA, RESULTADO_ANTERIOR]);
      const v = await previsualizarCierre('c1', 2026);
      expect(v.avisosAConfirmar).toHaveLength(2);
      expect(v.avisosAConfirmar[0]).toMatch(/^La 472 o la 477 tienen saldo/);
      expect(v.avisosAConfirmar[1]).toMatch(/^La 129 tiene el resultado de 2025 sin aplicar/);
    });

    it('los que hay que confirmar salen también en los avisos de siempre; «meses abiertos» no pide casilla', async () => {
      el('2026-12-26T10:00:00Z');
      const v = await previsualizarCierre('c1', 2026);
      expect(v.avisos).toEqual(expect.arrayContaining(v.avisosAConfirmar));
      const meses = v.avisos.find((a) => /siguen abiertos/.test(a));
      expect(meses).toBeDefined();
      expect(v.avisosAConfirmar).not.toContain(meses);
    });

    it('sin ninguno de esos avisos, la lista va vacía', async () => {
      el('2027-01-02T10:00:00Z');
      const v = await previsualizarCierre('c1', 2026);
      expect(v.avisos.some((a) => /siguen abiertos/.test(a))).toBe(true);
      expect(v.avisosAConfirmar).toEqual([]);
    });
  });

  describe('cerrar', () => {
    it('con un aviso y sin confirmarlo: 400 con su código y la lista, sin bloquear meses ni abrir la transacción', async () => {
      el('2026-12-26T10:00:00Z');
      await expect(ejecutarCierreEjercicio('c1', 2026, { avisosConfirmados: [] })).rejects.toMatchObject({
        statusCode: 400,
        details: { codigo: 'CIERRE_AVISOS_SIN_CONFIRMAR', campo: 'confirmoAvisos', avisos: [ANIO_SIN_TERMINAR] },
      });
      expect(bloquearMes).not.toHaveBeenCalled();
      expect(transaccion).not.toHaveBeenCalled();
    });

    it('el mensaje del 400 dice qué hay que confirmar', async () => {
      el('2027-01-02T10:00:00Z');
      sinLiquidar.mockResolvedValue(['1T', '2T']);
      const error = await ejecutarCierreEjercicio('c1', 2026, { avisosConfirmados: [] }).catch((e: Error) => e);
      expect((error as Error).message).toBe(
        'Antes de cerrar, confirma que has visto este aviso y que cierras igualmente: IVA sin liquidar: 1T, 2T. Apunta la liquidación desde la pantalla del modelo 303.',
      );
    });

    it('con el aviso confirmado, el cierre sigue adelante (bloquea el mes abierto y llega a la transacción)', async () => {
      el('2026-12-26T10:00:00Z');
      await expect(ejecutarCierreEjercicio('c1', 2026, { avisosConfirmados: [ANIO_SIN_TERMINAR] })).rejects.toBe(LLEGA);
      expect(bloquearMes).toHaveBeenCalledWith('c1', 2026, 12, 'bloqueado');
      expect(transaccion).toHaveBeenCalledTimes(1);
    });

    it('sin avisos de esos no se pide confirmación', async () => {
      el('2027-01-02T10:00:00Z');
      await expect(ejecutarCierreEjercicio('c1', 2026, { avisosConfirmados: [] })).rejects.toBe(LLEGA);
      expect(transaccion).toHaveBeenCalledTimes(1);
    });
  });
});
