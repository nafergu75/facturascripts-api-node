/**
 * B9-2-11: dos anulaciones a la vez de la aplicación del resultado (o del asiento del
 * Impuesto sobre Sociedades). Las dos leían el asiento como vivo y las dos lo marcaban
 * REVERSED con un update sin condición: la segunda contestaba 200 y dejaba una segunda
 * anulación en la auditoría de algo que ya estaba anulado.
 *
 * La carrera se fuerza sin reloj: cuando la primera petición ya ha leído el asiento y
 * está comprobando el mes (fechaAbierta, entre su lectura y su escritura), se cuela
 * ENTERA la otra petición por su ruta. En ese momento la primera no retiene ninguna
 * conexión, así que vale con connection_limit=1.
 *
 * Necesita MySQL. Sin fechas fijas: el asiento se apunta hoy.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { prisma } from '../config/database';
import * as periodos from '../services/periodos.service';
import { grabarAsientoFiscal, TIPO_APLICACION_RESULTADO, TIPO_IMPUESTO_SOCIEDADES } from '../services/liquidaciones/comun';
import { BD_DE_PRUEBAS, empresaDePrueba, type EmpresaDePrueba, type Respuesta } from './b9-ayuda-ventas';

const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const HOY = new Date().toISOString().slice(0, 10);
const ANIO = Number(HOY.slice(0, 4));
let e: EmpresaDePrueba;

/** Un asiento fiscal vivo de ese tipo, como el que dejan aplicarResultado o contabilizarImpuestoSociedades. */
async function asientoFiscal(invoiceType: string, invoiceId: string): Promise<string> {
  const r = await prisma.$transaction((tx) =>
    grabarAsientoFiscal(tx as never, e.id, {
      fecha: HOY,
      concepto: `Asiento de prueba ${invoiceId}`,
      lineas: [
        { cuenta: '1290000000', nombre: 'Resultado del ejercicio', debe: 10000, haber: 0 },
        { cuenta: '1130000000', nombre: 'Reservas voluntarias', debe: 0, haber: 10000 },
      ],
      invoiceType,
      invoiceId,
      referencia: invoiceId,
    }),
  );
  return r.asientoId;
}

/** Lanza `anular` y, cuando ya ha leído el asiento y comprueba su mes, ejecuta otra `anular` entera. */
async function anularConOtraEnMedio(anular: () => Promise<Respuesta>): Promise<{ primera: Respuesta; enMedio: Respuesta | null }> {
  let enMedio: Respuesta | null = null;
  let armado = true;
  const real = periodos.fechaAbierta;
  jest.spyOn(periodos, 'fechaAbierta').mockImplementation(async (...args) => {
    const abierta = await real(...args);
    if (armado) {
      armado = false;
      enMedio = await anular();
    }
    return abierta;
  });
  const primera = await anular();
  return { primera, enMedio };
}

const anulaciones = (action: string, asientoId: string) => prisma.auditLog.count({ where: { companyId: e.id, action, resourceId: asientoId } });
const estado = async (id: string) => (await prisma.journalEntry.findUniqueOrThrow({ where: { id } })).estado;

describeBd('B9-2-11: anular dos veces a la vez un asiento fiscal', () => {
  beforeAll(async () => {
    e = await empresaDePrueba('b9-2-11', { planContable: true });
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await e.limpiar();
  }, 120_000);

  const anularAplicacion = () => e.pide('delete', `/periodos/cierre/aplicacion-resultado?ejercicio=${ANIO - 1}`);
  const anularImpuesto = () => e.pide('post', '/tax-models/200/asiento-impuesto/anular', { ejercicio: ANIO });

  it('control: una sola anulación de la aplicación del resultado da 200 y deja una auditoría', async () => {
    const id = await asientoFiscal(TIPO_APLICACION_RESULTADO, `RESULTADO-${ANIO - 1}`);
    const r = await anularAplicacion();
    expect(r.status).toBe(200);
    expect(await estado(id)).toBe('REVERSED');
    expect(await anulaciones('ANULAR_APLICACION_RESULTADO', id)).toBe(1);
    // Y otra después, ya sin carrera, no encuentra nada que anular.
    expect((await anularAplicacion()).status).toBe(409);
  });

  it('aplicación del resultado: si otra anulación entra en medio, la segunda recibe 409 y solo queda una auditoría', async () => {
    const id = await asientoFiscal(TIPO_APLICACION_RESULTADO, `RESULTADO-${ANIO - 1}`);

    const { primera, enMedio } = await anularConOtraEnMedio(anularAplicacion);

    expect(enMedio?.status).toBe(200);
    expect(await estado(id)).toBe('REVERSED');
    expect(primera.status).toBe(409);
    expect(await anulaciones('ANULAR_APLICACION_RESULTADO', id)).toBe(1);
  });

  it('impuesto sobre sociedades: si otra anulación entra en medio, la segunda recibe 409 y solo queda una auditoría', async () => {
    const id = await asientoFiscal(TIPO_IMPUESTO_SOCIEDADES, `200-${ANIO}-0A`);

    const { primera, enMedio } = await anularConOtraEnMedio(anularImpuesto);

    expect(enMedio?.status).toBe(200);
    expect(await estado(id)).toBe('REVERSED');
    expect(primera.status).toBe(409);
    expect(await anulaciones('ANULAR_ASIENTO_IMPUESTO_SOCIEDADES', id)).toBe(1);
  });
});
