/**
 * CAL-05: un fallo al leer la BD en un calculo fiscal no se traga con un valor
 * por defecto (regimen trimestral, sociedad, empresa espanola, [110] a 0, 390
 * sin presentar...): sube al middleware, que responde 503/500 en castellano.
 * Solo se tolera el esquema sin aplicar (P2021/P2022) donde el valor de antes
 * es correcto: la tabla de vigencias y la de nominas en el inicio deducido.
 * Sin BD: Prisma simulado.
 */
const mockPrisma: Record<string, Record<string, jest.Mock>> = {
  ajustesFiscales: { findUnique: jest.fn() },
  legalConfig: { findUnique: jest.fn() },
  // findUnique tambien: la guarda tablaLista de impuestosModulo mira ese metodo.
  ajustesFiscalesVigencia: { findUnique: jest.fn(), findMany: jest.fn() },
  modeloImpuesto: { findUnique: jest.fn(), findMany: jest.fn() },
  fiscalYear: { aggregate: jest.fn(), findFirst: jest.fn() },
  company: { findUnique: jest.fn() },
  incomeInvoice: { aggregate: jest.fn() },
  expenseInvoice: { aggregate: jest.fn() },
  journalEntry: { aggregate: jest.fn() },
  bankMovement: { aggregate: jest.fn() },
  nomina: { findFirst: jest.fn() },
};
jest.mock('../config/database', () => ({ prisma: mockPrisma }));
jest.mock('../services/facturascripts-client', () => ({ getFsClientForCompany: jest.fn(async () => { throw new Error('sin FS'); }) }));
const mockListarCuentas = jest.fn();
jest.mock('../services/bancos.service', () => ({ listarCuentasBancarias: (...a: unknown[]) => mockListarCuentas(...a) }));
jest.mock('../services/impuestosCalculo.service', () => ({
  ...jest.requireActual('../services/impuestosCalculo.service'),
  exigirModelosAeat: jest.fn(async () => undefined),
  obtenerFacturasFiscales: jest.fn(async () => []),
}));
jest.mock('../services/impuestoSociedadesCalculo.service', () => {
  const real = jest.requireActual('../services/impuestoSociedadesCalculo.service');
  // Estados de una empresa sin asientos (sin leer la BD).
  const vacios = () => ({ balance: new Map<string, number>(), pyg: new Map<string, number>(), resultadoAnteriores: 0 });
  return {
    ...real,
    calcularEstadosFinancieros: jest.fn(async () => {
      const actual = real.calcularEstadosDesdeSaldos(vacios(), vacios());
      const anterior = real.calcularEstadosDesdeSaldos(vacios(), vacios());
      return { saldos: vacios(), saldosAnterior: vacios(), reservaLegal: 0, ...actual, asientos: [], anterior: { balance: anterior.balance, pyg: anterior.pyg }, efectivoInicial: 0 };
    }),
  };
});

import { logger } from '../config/logger';
import {
  configuracionEmpresa,
  cuotasACompensar303,
  datosCalendarioEmpresa,
  inicioImplicito,
  opcionesCalendarioEmpresa,
} from '../services/impuestosModulo.service';
import { esEmpresaEspanolaFiscal } from '../services/impuestosCalculo.service';
import { presenta111Mensual } from '../services/nominas/fiscal';
import { borrador200, borrador390, resultados303DelAno } from '../services/borradoresAeat.service';
import { contactoEmpresa } from '../services/borradoresAeat/comun';
import { datosEmpresa } from '../services/informesContables.service';

const CAIDA = /reach database/;
const caida = () => Promise.reject(Object.assign(new Error("Can't reach database server at `127.0.0.1:3306`"), { code: 'P1001' }));
/** Esquema sin aplicar, con la meta que da Prisma 5.22 (comprobada contra MariaDB). */
const sinTabla = (modelName: string, code: 'P2021' | 'P2022' = 'P2021') => {
  const { Prisma } = jest.requireActual('@prisma/client');
  const meta = code === 'P2021' ? { modelName, table: modelName.toLowerCase() } : { modelName, column: `conta.${modelName}.x` };
  return Promise.reject(new Prisma.PrismaClientKnownRequestError(`The table \`${modelName}\` does not exist in the current database.`, { code, clientVersion: '5.22.0', meta }));
};

beforeEach(() => {
  for (const modelo of Object.values(mockPrisma)) {
    for (const [metodo, fn] of Object.entries(modelo)) {
      fn.mockReset();
      fn.mockResolvedValue(metodo === 'findMany' ? [] : metodo === 'aggregate' ? { _min: {} } : null);
    }
  }
  mockListarCuentas.mockReset();
  mockListarCuentas.mockResolvedValue([]);
});

describe('CAL-05 · calendario fiscal de la empresa', () => {
  it('C1 · si falla la lectura de los ajustes fiscales, no pasa al regimen por defecto', async () => {
    mockPrisma.ajustesFiscales.findUnique.mockImplementation(caida);
    await expect(datosCalendarioEmpresa('e1', { sinInicio: true })).rejects.toThrow(CAIDA);
  });

  it('C2 · si falla la lectura de la forma juridica, no se trata como sociedad', async () => {
    mockPrisma.legalConfig.findUnique.mockImplementation(caida);
    await expect(datosCalendarioEmpresa('e1', { sinInicio: true })).rejects.toThrow(CAIDA);
  });

  it('C3 · si falla la lectura de las vigencias, no se inventa una vigencia implicita', async () => {
    mockPrisma.ajustesFiscalesVigencia.findMany.mockImplementation(caida);
    await expect(datosCalendarioEmpresa('e1', { sinInicio: true })).rejects.toThrow(CAIDA);
    expect(mockPrisma.ajustesFiscalesVigencia.findMany).toHaveBeenCalled();
  });

  it('C4 · (vecino) sin la tabla de vigencias (P2021): vigencia implicita, como antes, y aviso en el log', async () => {
    const aviso = jest.spyOn(logger, 'warn');
    mockPrisma.ajustesFiscalesVigencia.findMany.mockImplementation(() => sinTabla('AjustesFiscalesVigencia'));
    mockPrisma.ajustesFiscales.findUnique.mockResolvedValue({
      companyId: 'e1',
      periodicidadIva: 'MENSUAL',
      redeme: false,
      sii: false,
      granEmpresa: false,
      inicioEnApp: null,
      updatedAt: new Date('2026-03-01T10:00:00Z'),
    });
    const d = await datosCalendarioEmpresa('e1', { sinInicio: true });
    expect(mockPrisma.ajustesFiscalesVigencia.findMany).toHaveBeenCalled();
    expect(d.vigencias).toHaveLength(1);
    expect(d.vigencias[0].desde).toBe('2026-01-01');
    expect(aviso).toHaveBeenCalledWith(expect.stringMatching(/Esquema sin aplicar/), expect.objectContaining({ companyId: 'e1', codigo: 'P2021' }));
    aviso.mockRestore();
  });

  it('C5 · opcionesCalendarioEmpresa tambien propaga el fallo', async () => {
    mockPrisma.ajustesFiscales.findUnique.mockImplementation(caida);
    await expect(opcionesCalendarioEmpresa('e1', 2027)).rejects.toThrow(CAIDA);
  });
});

describe('CAL-05 · inicio deducido en la app', () => {
  it('C6 · si falla una lectura, no se toma como «sin limite de inicio»', async () => {
    mockPrisma.fiscalYear.aggregate.mockImplementation(caida);
    await expect(inicioImplicito('e1')).rejects.toThrow(CAIDA);
  });

  it('C7 · (vecino) sin la tabla de nominas (P2021): sin limite, como antes, y aviso en el log', async () => {
    const aviso = jest.spyOn(logger, 'warn');
    mockPrisma.nomina.findFirst.mockImplementation(() => sinTabla('Nomina'));
    await expect(inicioImplicito('e1')).resolves.toBeNull();
    expect(aviso).toHaveBeenCalledWith(expect.stringMatching(/Esquema sin aplicar/), expect.objectContaining({ companyId: 'e1', codigo: 'P2021' }));
    aviso.mockRestore();
  });

  it('C7b · el esquema sin aplicar de otra tabla (p. ej. FiscalYear.llevanza, P2022) no se tolera', async () => {
    mockPrisma.fiscalYear.findFirst.mockImplementation(() => sinTabla('FiscalYear', 'P2022'));
    await expect(inicioImplicito('e1')).rejects.toMatchObject({ code: 'P2022' });
  });
});

describe('CAL-05 · empresa espanola y 111 mensual', () => {
  it('C8 · si falla la lectura del pais, la empresa no pasa a «espanola»', async () => {
    mockPrisma.legalConfig.findUnique.mockImplementation(caida);
    await expect(esEmpresaEspanolaFiscal('e1')).rejects.toThrow(CAIDA);
  });

  it('C9 · (vecino) FR no es espanola; sin configuracion legal, si', async () => {
    mockPrisma.legalConfig.findUnique.mockResolvedValue({ pais: 'FR' });
    await expect(esEmpresaEspanolaFiscal('e1')).resolves.toBe(false);
    mockPrisma.legalConfig.findUnique.mockResolvedValue(null);
    await expect(esEmpresaEspanolaFiscal('e1')).resolves.toBe(true);
  });

  it('C10 · si falla la lectura de los ajustes, una gran empresa no pasa al 111 trimestral', async () => {
    mockPrisma.ajustesFiscales.findUnique.mockImplementation(caida);
    await expect(presenta111Mensual('e1')).rejects.toThrow(CAIDA);
  });

  it('C11 · (vecino) gran empresa: 111 mensual', async () => {
    mockPrisma.ajustesFiscales.findUnique.mockResolvedValue({ granEmpresa: true });
    await expect(presenta111Mensual('e1')).resolves.toBe(true);
  });
});

describe('CAL-05 · 303 y 390', () => {
  it('C12 · si falla la lectura del 303 anterior, la [110] no sale a 0', async () => {
    mockPrisma.modeloImpuesto.findUnique.mockImplementation(caida);
    await expect(cuotasACompensar303('e1', { ejercicio: 2026, periodo: '2T' })).rejects.toThrow(CAIDA);
  });

  it('C13 · si falla la lectura de los 303 del año, el 390 no los da por no presentados', async () => {
    mockPrisma.modeloImpuesto.findMany.mockImplementation(caida);
    await expect(resultados303DelAno('e1', 2026, [], false)).rejects.toThrow(CAIDA);
  });

  it('C14 · si falla la lectura de lo presentado de un periodo, tampoco', async () => {
    mockPrisma.modeloImpuesto.findUnique.mockImplementation(caida);
    await expect(resultados303DelAno('e1', 2026, [], false)).rejects.toThrow(CAIDA);
  });

  it('C18 · borrador390: si fallan los ajustes, no usa periodos trimestrales en una empresa mensual', async () => {
    mockPrisma.ajustesFiscales.findUnique.mockImplementation(caida);
    await expect(borrador390('e1', 2026)).rejects.toThrow(CAIDA);
  });
});

describe('CAL-05 · datos de la empresa para borradores e informes', () => {
  it('C15 · configuracionEmpresa: el borrador no sale con NIF y razon social vacios', async () => {
    mockPrisma.legalConfig.findUnique.mockImplementation(caida);
    await expect(configuracionEmpresa('e1')).rejects.toThrow(CAIDA);
  });

  it('C16 · contactoEmpresa: no pide un contacto que si existe', async () => {
    mockPrisma.legalConfig.findUnique.mockImplementation(caida);
    await expect(contactoEmpresa('e1')).rejects.toThrow(CAIDA);
  });

  it('C17 · datosEmpresa: la cabecera de los informes no sale sin denominacion ni NIF', async () => {
    mockPrisma.legalConfig.findUnique.mockImplementation(caida);
    await expect(datosEmpresa('e1')).rejects.toThrow(CAIDA);
  });

  it('C19a · borrador200: si fallan las cuentas bancarias, no sale sin IBAN', async () => {
    mockListarCuentas.mockImplementation(caida);
    await expect(borrador200('e1', 2026)).rejects.toThrow(CAIDA);
  });

  it('C19b · borrador200: si falla la lectura del ejercicio, no pierde sus fechas reales', async () => {
    mockPrisma.fiscalYear.findFirst.mockImplementation(caida);
    await expect(borrador200('e1', 2026)).rejects.toThrow(CAIDA);
  });
});
