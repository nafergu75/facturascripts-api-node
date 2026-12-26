// A2 (bloque 7): el 190 por las rutas de Impuestos, con y sin permiso de Nominas. Lo que se
// prueba es el cableado: que las rutas usan sinErroresDePlantilla y quitan las claves de los
// registros elegidos (llevan el id del trabajador) de las respuestas de escritura.
import request from 'supertest';
import { badRequest } from '../utils/http-errors';

const ERRORES = ['Ana Pérez García: el NIF del trabajador (12345678Z) no es válido.', 'Luis Ruiz: falta el NIF del cónyuge (87654321X).'];
const HISTORIAL = { presentadas: [], enCurso: { tipo: 'C', registros: ['emp_ana', 'emp_luis'] } };
const mockPresentar = jest.fn(async (..._a: unknown[]): Promise<unknown> => HISTORIAL);

jest.mock('../services/impuestosCalculo.service', () => ({ esEmpresaEspanolaFiscal: jest.fn(async () => true), MENSAJE_SIN_MODELOS: 'x' }));
jest.mock('../services/declaracionesAeat/presentar', () => ({
  presentarDeclaracion: (...a: unknown[]) => mockPresentar(...a),
  prepararRectificacionModelo: jest.fn(async () => HISTORIAL),
  guardarRegistrosModelo: jest.fn(),
  historialConRegistros: jest.fn(async () => ({ ...HISTORIAL, registros: [{ clave: 'emp_ana', nombre: 'Ana Pérez García' }] })),
}));
jest.mock('../services/declaracionesAeat/declaraciones.service', () => ({
  ...jest.requireActual('../services/declaracionesAeat/declaraciones.service'),
  asignarNumero: jest.fn(),
  cancelarRectificacion: jest.fn(),
  historialDeclaraciones: jest.fn(async () => HISTORIAL),
}));
jest.mock('../services/impuestosModulo.service', () => ({
  ...jest.requireActual('../services/impuestosModulo.service'),
  filaPorId: jest.fn(async () => ({ id: 'm1', codigo: '190', ejercicio: 2025, periodo: '0A' })),
  hayHistorialDeclaraciones: () => true,
}));

import declaracionesRoutes from '../routes/declaraciones-aeat.routes';
import impuestosRoutes from '../routes/impuestosModulo.routes';
import { conRouter } from './_b7_app';

const IMPUESTOS = ['impuestos:read', 'impuestos:write'];
const CON_NOMINAS = [...IMPUESTOS, 'nominas:read'];
const JUSTIFICANTE = { numero: '1234567890123', fecha: '2026-12-20' };
const CUERPO = { ejercicio: 2025, periodo: '0A', justificante: JUSTIFICANTE };
const rechazo = () => badRequest(`Corrige esto: ${ERRORES.join(' ')}`, { errores: ERRORES });
const sinNombres = (texto: string) => {
  for (const dato of ['Ana', 'Pérez', '12345678Z', 'Luis', '87654321X', 'emp_ana', 'emp_luis']) expect(texto).not.toContain(dato);
};

describe('190 desde Impuestos, sin permiso de Nominas', () => {
  beforeEach(() => mockPresentar.mockReset().mockResolvedValue(HISTORIAL));

  it.each([
    ['POST /tax-models/190/presentado', () => conRouter(IMPUESTOS, '/tax-models', declaracionesRoutes), '/tax-models/190/presentado', CUERPO],
    ['POST /impuestos/modelos/:id/listo-para-presentar', () => conRouter(IMPUESTOS, '/impuestos', impuestosRoutes), '/impuestos/modelos/m1/listo-para-presentar', { justificante: JUSTIFICANTE, ...JUSTIFICANTE }],
  ])('%s: los errores van sin nombres ni NIF', async (_n, app, ruta, cuerpo) => {
    mockPresentar.mockRejectedValue(rechazo());
    const r = await request(app()).post(ruta).send(cuerpo);
    expect(r.status).toBe(400);
    expect(mockPresentar).toHaveBeenCalled();
    sinNombres(JSON.stringify(r.body));
    expect(JSON.stringify(r.body)).toMatch(/2 datos/);
  });

  it('con Nominas, el detalle de siempre', async () => {
    mockPresentar.mockRejectedValue(rechazo());
    const r = await request(conRouter(CON_NOMINAS, '/tax-models', declaracionesRoutes)).post('/tax-models/190/presentado').send(CUERPO);
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('Ana Pérez García');
  });

  it.each([
    ['post', '/tax-models/190/presentado', CUERPO],
    ['post', '/tax-models/190/declaraciones/numero', CUERPO],
    ['post', '/tax-models/190/declaraciones/rectificacion', { ...CUERPO, tipo: 'C' }],
    ['delete', '/tax-models/190/declaraciones/rectificacion?ejercicio=2025&periodo=0A', {}],
  ] as const)('%s %s: la respuesta no lleva las claves de los trabajadores elegidos', async (metodo, ruta, cuerpo) => {
    const sin = await request(conRouter(IMPUESTOS, '/tax-models', declaracionesRoutes))[metodo](ruta).send(cuerpo);
    expect(sin.status).toBeLessThan(300);
    sinNombres(JSON.stringify(sin.body));
    expect(sin.body.data.enCurso).toMatchObject({ tipo: 'C', registros: null });
    const con = await request(conRouter(CON_NOMINAS, '/tax-models', declaracionesRoutes))[metodo](ruta).send(cuerpo);
    expect(con.body.data.enCurso.registros).toEqual(['emp_ana', 'emp_luis']);
  });

  it('listo-para-presentar: tampoco', async () => {
    const r = await request(conRouter(IMPUESTOS, '/impuestos', impuestosRoutes)).post('/impuestos/modelos/m1/listo-para-presentar').send({ justificante: JUSTIFICANTE, ...JUSTIFICANTE });
    expect(r.status).toBe(200);
    sinNombres(JSON.stringify(r.body));
  });
});
