// D22: todas las rutas de informes contables dicen al servicio si quien lee tiene el permiso de
// Nominas (json, pdf y Excel). El parametro es opcional en los servicios y sin el no se agrupa:
// una ruta que se lo deje enseñaria el sueldo de cada trabajador. Sin BD.
import request from 'supertest';

const mockVisto: Array<{ informe: string; verNominas: unknown }> = [];
const mockTabla = { titulo: 'T', periodo: 'P', empresa: { nombre: 'E', nif: '' }, columnas: [{ titulo: 'C', tipo: 'texto', ancho: 5 }], filas: [], notas: [], fichero: 'f' };
jest.mock('../services/informesContables.service', () => {
  const real = jest.requireActual('../services/informesContables.service');
  /** Informe simulado: anota el lector, que va en la posicion `n` (o dentro de las opciones). */
  const anota = (informe: string, n: number, enOpciones = false) => async (...args: unknown[]) => {
    const arg = args[n] as { verNominas?: boolean; lector?: { verNominas?: boolean } } | undefined;
    mockVisto.push({ informe, verNominas: enOpciones ? arg?.lector?.verNominas : arg?.verNominas });
    return { tabla: { ...mockTabla } };
  };
  return {
    ...real,
    informeBalance: anota('balance', 2),
    informePerdidasGanancias: anota('perdidas-ganancias', 2),
    informeSumasYSaldos: anota('sumas-saldos', 3, true),
    informeMayor: anota('mayor', 4),
    informeDiario: anota('diario', 3),
    informeMayorTerceros: anota('terceros', 4),
    informeDetalleTercero: anota('tercero', 4),
  };
});
jest.mock('../services/apuntesContables.service', () => {
  const real = jest.requireActual('../services/apuntesContables.service');
  const anota = (_c: string, f: { verNominas?: boolean }) => mockVisto.push({ informe: 'apuntes', verNominas: f.verNominas });
  return {
    ...real,
    listarApuntes: async (c: string, f: { verNominas?: boolean }) => (anota(c, f), {}),
    informeApuntes: async (c: string, f: { verNominas?: boolean }) => (anota(c, f), { tabla: { ...mockTabla } }),
  };
});
jest.mock('../services/arranque/seguimiento.service', () => ({
  ...jest.requireActual('../services/arranque/seguimiento.service'),
  avisosDeInforme: async () => ({ notas: [], llevanzaExterna: false, aperturaProvisional: false }),
}));
jest.mock('../services/auditoria.service', () => ({ ...jest.requireActual('../services/auditoria.service'), auditarDescarga: async () => undefined }));

import { informesContablesRoutes } from '../routes/informesContables.routes';
import { permisosDeRoles } from '../services/rbac.service';
import { conRouter } from './_b7_app';

const RUTAS: Array<[string, string]> = [
  ['balance', '/balance?ejercicio=2026'],
  ['perdidas-ganancias', '/perdidas-ganancias?ejercicio=2026'],
  ['sumas-saldos', '/sumas-saldos?ejercicio=2026'],
  ['mayor', '/mayor?ejercicio=2026&cuenta=640'],
  ['diario', '/diario?ejercicio=2026'],
  ['terceros', '/terceros/proveedores?ejercicio=2026'],
  ['tercero', '/terceros/proveedores/x?ejercicio=2026'],
  ['apuntes', '/apuntes?ejercicio=2026'],
];

describe.each(['json', 'pdf', 'xlsx'])('las rutas pasan el permiso de Nominas (%s)', (formato) => {
  it.each([
    ['a medida: solo Contabilidad', ['contabilidad:read'], false],
    ['solo_lectura', permisosDeRoles(['solo_lectura']), false],
    ['contable', permisosDeRoles(['contable']), true],
    ['admin', permisosDeRoles(['admin']), true],
    ['a medida: Contabilidad y Nominas', ['contabilidad:read', 'nominas:read'], true],
  ])('%s', async (_n, permisos, verNominas) => {
    mockVisto.length = 0;
    const a = conRouter(permisos, '/informes', informesContablesRoutes);
    for (const [, ruta] of RUTAS) expect([ruta, (await request(a).get(`/informes${ruta}&formato=${formato}`)).status]).toEqual([ruta, 200]);
    expect(mockVisto).toEqual(RUTAS.map(([informe]) => ({ informe, verNominas })));
  });
});
