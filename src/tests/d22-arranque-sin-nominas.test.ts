// D22: «Traer la contabilidad de 2026» no enseña el saldo de cada trabajador (sus 465 y 460) a quien
// tiene Contabilidad y NO Nominas: ni al ver la carga, ni al subir ficheros, ni al repetir el
// analisis. Con las rutas y los permisos de verdad y el servicio simulado. Sin BD, datos inventados.
import request from 'supertest';

const mockVista = {
  ejercicio: 2027,
  hojas: [],
  bancos: null,
  repeticion: {
    modo: 'REEMPLAZAR',
    textoModo: '',
    diferencias: [
      { subcuenta: '4300001', nombre: 'Cliente Uno', anterior: 100, nuevo: 90, diferencia: -10, movimientos2027: 0 },
      { subcuenta: '4600007', nombre: 'Anticipo Fulano', anterior: 0, nuevo: 50, diferencia: 50, movimientos2027: 0 },
      { subcuenta: '4650001', nombre: 'Fulano Uno', anterior: -1500.11, nuevo: -1600.22, diferencia: -100.11, movimientos2027: 1 },
      { subcuenta: '4650002', nombre: 'Fulano Dos', anterior: -1400.22, nuevo: 0, diferencia: 1400.22, movimientos2027: 2 },
    ],
    totalDiferencias: 4,
    partidasQueSiguen: 0,
    activosQueSiguen: 0,
  },
  comprobaciones: { nivel: 'CORRECTO', mensaje: '', puntos: [], excluidos: [] },
};
const mockCarga = { id: 'c1', version: 2, tipo: 'PROVISIONAL', estado: 'BORRADOR', ficheros: [] };
jest.mock('../services/arranque/cargas.service', () => ({
  ...jest.requireActual('../services/arranque/cargas.service'),
  estadoArranque: async () => ({ ejercicio: 2027, llevanzaAnterior: 'APP', vigente: null, aplicando: null, borrador: { ...mockCarga, vista: mockVista }, versiones: [] }),
  subirYAnalizar: async () => ({ carga: mockCarga, vista: mockVista, avisos: [] }),
  reanalizar: async () => ({ carga: mockCarga, vista: mockVista, avisos: [] }),
}));

import arranqueRoutes from '../routes/arranque.routes';
import { conRouter } from './_b7_app';

const SIN = ['contabilidad:read', 'contabilidad:write'];
const CON = [...SIN, 'nominas:read'];
const app = (permisos: string[]) => conRouter(permisos, '/arranque', arranqueRoutes);

type Vista = typeof mockVista;
const VISTAS: Array<[string, (permisos: string[]) => Promise<Vista>]> = [
  ['ver la carga', async (p) => (await request(app(p)).get('/arranque/2027').expect(200)).body.data.borrador.vista],
  ['subir ficheros', async (p) => (await request(app(p)).post('/arranque/2027/cargas').send({}).expect(201)).body.data.vista],
  ['repetir el analisis', async (p) => (await request(app(p)).post('/arranque/2027/cargas/c1/analizar').send({}).expect(200)).body.data.vista],
];

describe.each(VISTAS)('D22: %s sin el permiso de Nominas', (_n, vista) => {
  it('las diferencias con la carga vigente llevan una sola 465 y una sola 460', async () => {
    const v = await vista(SIN);
    expect(JSON.stringify(v)).not.toMatch(/Fulano|46[05]0\d/);
    expect(v.repeticion.diferencias).toEqual([
      mockVista.repeticion.diferencias[0],
      { subcuenta: '460', nombre: 'Anticipos de remuneraciones', anterior: 0, nuevo: 50, diferencia: 50, movimientos2027: 0 },
      { subcuenta: '465', nombre: 'Remuneraciones pendientes de pago', anterior: -2900.33, nuevo: -1600.22, diferencia: 1300.11, movimientos2027: 3 },
    ]);
    expect(v.repeticion.totalDiferencias).toBe(3);
  });

  it('con Nominas sale todo igual', async () => {
    expect(await vista(CON)).toEqual(mockVista);
  });
});
