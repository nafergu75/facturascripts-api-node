/**
 * B8-X-01 (B7-E1-O1-R1): con el ejercicio cerrado, contabilizar o corregir una factura de gasto
 * seguia diciendo «el mes está bloqueado, desbloquéalo en Configuración > Ejercicios y periodos».
 * El cierre bloquea sus meses y con el ejercicio cerrado ese desbloqueo responde 409: lo que hay
 * que hacer es deshacer el cierre. El arreglo B7-E1-O1 solo cubrio los asientos; aqui se mira el
 * ejercicio antes que el mes tambien para las facturas recibidas. Necesita MySQL.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../config/database';
import { comprobarFechaAbierta, periodoNoAbierto } from '../services/periodos.service';
import { borrarEmpresas } from './b7-c1-limpieza';

const SUFIJO = Date.now();
const CERRADA = `b8x01-cerrada-${SUFIJO}`;
const ABIERTA = `b8x01-abierta-${SUFIJO}`;
const ACCION = 'contabilizar la factura de gasto';

async function empresa(id: string, estado: 'OPEN' | 'CLOSED') {
  await prisma.company.create({ data: { id, name: `B8 X01 ${estado} SL`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
  await prisma.fiscalYear.create({ data: { companyId: id, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado, ...(estado === 'CLOSED' ? { closingDate: '2024-12-31', asientosBloqueados: true } : {}) } });
  // El mes de mayo, bloqueado (lo deja asi el cierre; en la abierta, a mano).
  await prisma.periodo.create({ data: { companyId: id, ejercicio: 2024, mes: 5, estado: 'bloqueado' } });
}

describe('B8-X-01: factura de gasto con el ejercicio cerrado', () => {
  beforeAll(async () => {
    await empresa(CERRADA, 'CLOSED');
    let n = 0;
    for (const origen of ['REGULARIZACION', 'CIERRE']) {
      n += 1;
      await prisma.journalEntry.create({ data: { companyId: CERRADA, fecha: new Date('2024-12-31T00:00:00Z'), numeroAsiento: `X01-${SUFIJO}-${n}`, descripcion: `${origen} 2024`, origen, estado: 'POSTED' } });
    }
    await empresa(ABIERTA, 'OPEN');
  });
  afterAll(async () => borrarEmpresas([CERRADA, ABIERTA]));

  it('ejercicio cerrado y mes bloqueado: el motivo es el ejercicio y manda a deshacer el cierre, no a desbloquear el mes', async () => {
    const p = await periodoNoAbierto(CERRADA, '2024-05-10');
    expect(p).toMatchObject({ motivo: 'ejercicio_cerrado', situacion: 'el ejercicio 2024 está cerrado' });
    expect(p!.queHacer).toContain('deshacer antes el cierre en Contabilidad > Cierre y traspaso de saldos');
    expect(p!.queHacer).not.toMatch(/desbloqu/i);
    expect(p!.enlace).toContain('cierre-ejercicio');

    await expect(comprobarFechaAbierta(CERRADA, '2024-05-10', ACCION)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('con fecha 10/05/2024: el ejercicio 2024 está cerrado.'),
      details: { motivo: 'ejercicio_cerrado' },
    });
    await expect(comprobarFechaAbierta(CERRADA, '2024-05-10', ACCION)).rejects.toMatchObject({ message: expect.not.stringMatching(/desbloqu/i) });
  });

  it('ejercicio abierto y mes bloqueado a mano: sigue siendo el mensaje del mes', async () => {
    const p = await periodoNoAbierto(ABIERTA, '2024-05-10');
    expect(p).toMatchObject({ motivo: 'periodo_bloqueado', situacion: 'el mes 05/2024 está bloqueado' });
    expect(p!.queHacer).toContain('desbloquéalo antes en Configuración > Ejercicios y periodos');
    await expect(comprobarFechaAbierta(ABIERTA, '2024-05-10', ACCION)).rejects.toMatchObject({ statusCode: 400, details: { motivo: 'periodo_bloqueado' } });
    // Y un mes abierto del ejercicio abierto no devuelve nada.
    expect(await periodoNoAbierto(ABIERTA, '2024-06-10')).toBeNull();
  });
});
