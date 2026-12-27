/**
 * B9-3-05: alta de un bien con «vidaUtil» en años. El coeficiente se guarda con tres
 * decimales (Decimal(6,3)); cuando 100/años redondeaba a la baja (3 años = 33,333 %;
 * 12 años = 8,333 %) la suma de las cuotas de toda la vida útil se quedaba unos céntimos
 * corta y ese resto se dotaba en el primer mes DESPUÉS de la vida útil, cuando el bien
 * ya debería estar amortizado.
 *
 * Por el camino real: POST /inmovilizado y el cuadro que devuelve GET /inmovilizado/pendiente.
 * Necesita MySQL. Sin fechas fijas: el bien se da de alta el 1 de enero del año que viene.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const INICIO = new Date().getUTCFullYear() + 1;
let e: EmpresaDePrueba;

type Mes = { periodo: string; importe: number };

/** Da de alta un bien con esa vida útil y devuelve el cuadro hasta un mes después de acabarla. */
async function cuadro(vidaUtil: number, coste: number): Promise<{ coeficiente: number; meses: Mes[] }> {
  const alta = await e.pide('post', '/inmovilizado', {
    descripcion: `Torno de prueba a ${vidaUtil} años`,
    subcuentaBien: '2130000000',
    fechaAlta: `${INICIO}-01-01`,
    coste,
    valorResidual: 0,
    vidaUtil,
  });
  expect(alta.status).toBe(201);
  const r = await e.pide('get', `/inmovilizado/pendiente?hasta=${INICIO + vidaUtil}-01`);
  expect(r.status).toBe(200);
  return { coeficiente: Number(alta.body.data.coeficiente), meses: r.body.data as Mes[] };
}

const suma = (ms: Mes[]) => Math.round(ms.reduce((s, m) => s + m.importe, 0) * 100) / 100;

describeBd('B9-3-05: vida útil que no divide a 100', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-3-05', { planContable: true });
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('control: con 4 años (25 %) los 48 meses suman el coste y el mes 49 no dota nada', async () => {
    const { coeficiente, meses } = await cuadro(4, 10000);
    expect(coeficiente).toBe(25);
    expect(meses.filter((m) => m.periodo >= `${INICIO + 4}-01`)).toEqual([]);
    expect(suma(meses)).toBe(10000);
  });
});

describeBd('B9-3-05: vida útil de 3 años', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-3-05b', { planContable: true });
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('los 36 meses suman el coste entero y el mes 37 no dota nada', async () => {
    const { meses } = await cuadro(3, 10000);
    const fuera = meses.filter((m) => m.periodo >= `${INICIO + 3}-01`);
    const dentro = meses.filter((m) => m.periodo < `${INICIO + 3}-01`);
    expect(fuera).toEqual([]);
    expect(dentro).toHaveLength(36);
    expect(suma(dentro)).toBe(10000);
  });
});

describeBd('B9-3-05: vida útil de 12 años', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-3-05c', { planContable: true });
  }, 120_000);

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  it('los 144 meses suman el coste entero y el mes 145 no dota nada', async () => {
    const { meses } = await cuadro(12, 50000);
    expect(meses.filter((m) => m.periodo >= `${INICIO + 12}-01`)).toEqual([]);
    expect(suma(meses)).toBe(50000);
  });
});
