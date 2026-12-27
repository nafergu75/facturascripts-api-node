/**
 * B8-CIE-09: la vista previa del cierre avisa (sin bloquear) cuando el ejercicio
 * todavia no ha terminado: el cierre fecha sus asientos a 31-12 y bloquea los
 * meses, asi que lo que falte por apuntar ya no entra sin deshacerlo.
 * Sin base de datos: prisma y los servicios vecinos, simulados.
 */
jest.mock('../config/database', () => {
  const tabla = () => ({ findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null), count: jest.fn(async () => 0) });
  const prisma = { journalEntry: tabla(), fiscalYear: tabla(), legalConfig: tabla(), incomeInvoice: tabla() };
  return { prisma, default: prisma };
});
jest.mock('../services/periodos.service', () => ({
  listarPeriodos: jest.fn(async () => Array.from({ length: 12 }, (_, i) => ({ mes: i + 1, estado: 'bloqueado' }))),
  cambiarEstadoPeriodo: jest.fn(),
  llevanzaExterna: jest.fn(async () => false),
  ENLACE_ARRANQUE: '/x',
}));
jest.mock('../services/cierreConfig.service', () => ({ obtenerCierreConfig: jest.fn(async () => ({ exigirCuadreBancos: false, toleranciaCuadre: 0 })) }));
jest.mock('../services/cuadreBancos.service', () => ({ calcularCuadreBancos: jest.fn() }));
jest.mock('../services/legalConfig.service', () => ({ legalConfigService: {} }));
jest.mock('../services/contabilidadDatos.service', () => ({
  ...jest.requireActual('../services/contabilidadDatos.service'),
  obtenerAsientosHastaFinDe: jest.fn(async () => []),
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
import { previsualizarCierre } from '../services/cierreEjercicio.service';

const AVISO = /El ejercicio 2026 todavía no ha terminado/;
const fy = (prisma as unknown as { fiscalYear: { findFirst: jest.Mock } }).fiscalYear.findFirst;

describe('B8-CIE-09 aviso al cerrar un ejercicio que no ha terminado', () => {
  afterEach(() => {
    jest.useRealTimers();
    fy.mockResolvedValue(null);
  });
  const el = (iso: string) => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'], now: new Date(iso) });

  it('el 26-12-2026 avisa de que 2026 no ha terminado, sin bloquear por ello', async () => {
    el('2026-12-26T10:00:00Z');
    const v = await previsualizarCierre('c1', 2026);
    expect(v.avisos.filter((a) => AVISO.test(a))).toEqual([
      'El ejercicio 2026 todavía no ha terminado: si cierras ahora, lo que falte hasta el 31/12 no se podrá apuntar sin deshacer el cierre.',
    ]);
    expect(v.motivosBloqueo.some((m) => AVISO.test(m))).toBe(false);
  });

  it('el mismo 31-12 (hora de España) todavía avisa: el día no ha acabado', async () => {
    el('2026-12-31T22:30:00Z'); // 23:30 en Madrid
    const v = await previsualizarCierre('c1', 2026);
    expect(v.avisos.some((a) => AVISO.test(a))).toBe(true);
  });

  it('el 1-1-2027 (hora de España) ya no avisa', async () => {
    el('2026-12-31T23:30:00Z'); // 00:30 del 1 de enero en Madrid
    const v = await previsualizarCierre('c1', 2026);
    expect(v.avisos.some((a) => AVISO.test(a))).toBe(false);
  });

  it('un ejercicio ya cerrado no lleva el aviso', async () => {
    el('2026-12-26T10:00:00Z');
    fy.mockResolvedValue({ id: 'fy1', estado: 'CLOSED', fechaInicio: '2026-01-01' });
    const v = await previsualizarCierre('c1', 2026);
    expect(v.estado).toBe('CERRADO');
    expect(v.avisos.some((a) => AVISO.test(a))).toBe(false);
  });
});
