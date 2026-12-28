// D22: «Traer la contabilidad de 2026» no enseña el saldo de cada trabajador (sus 465 y 460) a quien
// tiene Contabilidad y NO Nominas: ni al ver la carga, ni al subir ficheros, ni al repetir el
// analisis. Con las rutas y los permisos de verdad y el servicio simulado. Sin BD, datos inventados.
import request from 'supertest';

const mockVista = {
  ejercicio: 2027,
  hojas: [
    {
      id: 'h1',
      columnas: [{ indice: 0, letra: 'A', titulo: 'Concepto', ejemplo: 'Nómina Fulano', ejemplos: ['Nómina Fulano'] }],
      error: null,
    },
  ],
  plan: {
    nuevasMuestra: [{ codigo: '4650001', nombre: 'Fulano Uno' }],
    fueraDelPlan: ['4650001'],
    nombresCambian: [{ codigo: '4650002', actual: 'Trabajador 2', nuevo: 'Fulano Dos' }],
    nombresSeQuedan: [],
    omitidas: [],
  },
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
  comprobaciones: { nivel: 'CORRECTO', mensaje: '', puntos: [] as unknown[], excluidos: [] },
};
const mockCarga = { id: 'c1', version: 2, tipo: 'PROVISIONAL', estado: 'BORRADOR', ficheros: [] };
jest.mock('../services/arranque/cargas.service', () => ({
  ...jest.requireActual('../services/arranque/cargas.service'),
  estadoArranque: async () => ({ ejercicio: 2027, llevanzaAnterior: 'APP', vigente: null, aplicando: null, borrador: { ...mockCarga, vista: mockVista }, versiones: [] }),
  subirYAnalizar: async () => ({ carga: mockCarga, vista: mockVista, avisos: [] }),
  reanalizar: async () => ({ carga: mockCarga, vista: mockVista, avisos: [] }),
}));

// Los puntos salen del analisis de verdad; aqui, los dos que llevan una linea por subcuenta.
const mockPuntos = [
  {
    clave: 'sys:heredados',
    nivel: 'INFO',
    texto: '4 cuentas se pagan o se cobran en los primeros meses de 2027 (impuestos, sueldos...).',
    detalle: [
      '4650001 Fulano Uno (-1.500,11 €): Sueldos de diciembre pendientes de pagar.',
      '4650002 Fulano Dos (-1.400,22 €): Sueldos de diciembre pendientes de pagar.',
      '4750000 HP acreedora por IVA (-300,00 €): IVA del 4T a ingresar.',
    ],
  },
  { clave: 'diario:sumas-saldos', nivel: 'FALTA', texto: 'El diario no coincide.', detalle: ['4600007: diario 10,00 €, sumas y saldos 20,00 €'] },
  { clave: 'x', nivel: 'AVISO', texto: 'Sin detalle.' },
];
const mockComprobaciones = { nivel: 'FALTAN_DATOS', mensaje: '', puntos: mockPuntos, excluidos: [], carga: mockCarga, aceptados: [], completado: false, deBorrador: false };
const mockNada = { si: false };
jest.mock('../services/arranque/seguimiento.service', () => ({
  ...jest.requireActual('../services/arranque/seguimiento.service'),
  comprobacionesArranque: async () => (mockNada.si ? null : mockComprobaciones),
  aceptarAviso: async () => mockComprobaciones,
  guardarBancos: async () => mockComprobaciones,
  guardarDatosFiscales: async () => mockComprobaciones,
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

type Comprobaciones = Pick<typeof mockComprobaciones, 'puntos'>;
const COMPROBACIONES: Array<[string, (permisos: string[]) => Promise<Comprobaciones>]> = [
  ['GET comprobaciones', async (p) => (await request(app(p)).get('/arranque/2027/comprobaciones').expect(200)).body.data],
  ['aceptar un aviso', async (p) => (await request(app([...p, 'admin:empresa'])).post('/arranque/2027/avisos/x/aceptar').send({ motivo: 'm' }).expect(200)).body.data],
  ['guardar los bancos', async (p) => (await request(app(p)).put('/arranque/2027/bancos').send({}).expect(200)).body.data],
  ['guardar los datos fiscales', async (p) => (await request(app(p)).put('/arranque/2027/datos-fiscales').send({}).expect(200)).body.data],
  ...VISTAS.map(([n, vista]): [string, (permisos: string[]) => Promise<Comprobaciones>] => [
    `${n} (sus comprobaciones)`,
    async (p) => {
      mockVista.comprobaciones.puntos = mockPuntos;
      try {
        return (await vista(p)).comprobaciones as Comprobaciones;
      } finally {
        mockVista.comprobaciones.puntos = [];
      }
    },
  ]),
];

describe.each(COMPROBACIONES)('D22: %s sin el permiso de Nominas', (_n, pedir) => {
  it('el detalle no lleva el saldo de ningun trabajador', async () => {
    const { puntos } = await pedir(SIN);
    expect(puntos).toEqual([
      {
        ...mockPuntos[0],
        detalle: ['465 Remuneraciones pendientes de pago: el detalle por trabajador está en Nóminas.', mockPuntos[0].detalle![2]],
      },
      { ...mockPuntos[1], detalle: ['460 Anticipos de remuneraciones: el detalle por trabajador está en Nóminas.'] },
      mockPuntos[2],
    ]);
  });

  it('con Nominas sale todo igual', async () => {
    expect((await pedir(CON)).puntos).toEqual(mockPuntos);
  });
});

it('D22: sin nada que comprobar, las comprobaciones siguen siendo null', async () => {
  mockNada.si = true;
  expect((await request(app(SIN)).get('/arranque/2027/comprobaciones').expect(200)).body.data).toBeNull();
});
