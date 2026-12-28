/**
 * B8-CIE-04-R1: al deshacer el cierre, rehacer los PDF de las cuentas retiradas (un PDF/A y una
 * subida por version) iba antes de anotar la auditoria y de responder. Ahora el deshacer queda
 * anotado (DESHACER_CIERRE_EJERCICIO), se responde y los PDF se rehacen despues, en segundo plano:
 * ni un PDF lento ni uno que falle retrasan o rompen la respuesta ni dejan el deshacer sin registro.
 *
 * D37: el rastro ya no lo escribe el controlador: lo graba deshacerCierreEjercicio dentro de su
 * transaccion, con el usuario que le pasa el controlador. Aqui el servicio esta simulado, asi que
 * se comprueba que recibe el usuario y que el controlador no anota por su cuenta (habria dos filas).
 */
jest.mock('../services/cierreEjercicio.service', () => ({
  ejecutarCierreEjercicio: jest.fn(),
  deshacerCierreEjercicio: jest.fn(),
  previsualizarCierre: jest.fn(),
  ponerPortadaBorrador: jest.fn(),
}));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn(async () => undefined) }));
jest.mock('../services/periodos.service', () => ({ cambiarBloqueoMes: jest.fn(), listarPeriodos: jest.fn(), modelosPresentadosDelMes: jest.fn() }));
jest.mock('../services/arranque/inmovilizado.service', () => ({ avisoAmortizacionPendiente: jest.fn() }));
jest.mock('../services/liquidaciones/aplicacionResultado', () => ({
  anularAplicacionResultado: jest.fn(),
  aplicarResultado: jest.fn(),
  previsualizarAplicacionResultado: jest.fn(),
}));

import type { Request, Response } from 'express';
import { periodosController } from '../controllers/periodos.controller';
import { registrarAuditoria } from '../services/auditoria.service';
import { esperarSegundoPlano } from '../config/segundoPlano';

const servicio = jest.requireMock('../services/cierreEjercicio.service') as { deshacerCierreEjercicio: jest.Mock; ponerPortadaBorrador: jest.Mock };
const auditar = registrarAuditoria as jest.Mock;

const RETIRADAS = [{ id: 'aa1', version: 1, estadoAnterior: 'READY', forzada: true }];
const HECHO = { anulados: 3, cuentasAnualesRetiradas: RETIRADAS };

async function llamarDeshacer() {
  const req = { query: { ejercicio: '2025' }, body: {}, params: {}, companyId: 'c1', user: { userId: 'u1' } } as unknown as Request;
  const json = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json } as unknown as Response;
  const next = jest.fn();
  await periodosController.deshacerCierre(req, res, next);
  return { json, next };
}

describe('B8-CIE-04-R1 deshacer el cierre: auditoría y respuesta antes de rehacer los PDF', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    servicio.deshacerCierreEjercicio.mockResolvedValue(HECHO);
  });

  it('pasa el usuario al servicio (que anota la auditoría) y responde sin esperar a los PDF, que se rehacen después', async () => {
    let acabar: () => void = () => undefined;
    servicio.ponerPortadaBorrador.mockImplementation(() => new Promise<void>((resolve) => { acabar = resolve; }));

    const { json, next } = await llamarDeshacer();
    expect(next).not.toHaveBeenCalled();
    expect(servicio.deshacerCierreEjercicio).toHaveBeenCalledWith('c1', 2025, { userId: 'u1' });
    expect(auditar).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledTimes(1);
    // Todavía no ha empezado: va detrás de la respuesta.
    expect(servicio.ponerPortadaBorrador).not.toHaveBeenCalled();

    await new Promise((r) => setImmediate(r));
    expect(servicio.ponerPortadaBorrador).toHaveBeenCalledWith(RETIRADAS);
    acabar();
    await esperarSegundoPlano();
  });

  it('si rehacer los PDF falla, la respuesta ya está dada y el deshacer, hecho con su usuario', async () => {
    servicio.ponerPortadaBorrador.mockRejectedValue(new Error('almacén caído'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { json, next } = await llamarDeshacer();
      await esperarSegundoPlano();
      expect(servicio.ponerPortadaBorrador).toHaveBeenCalledTimes(1);
      expect(next).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledTimes(1);
      expect(servicio.deshacerCierreEjercicio).toHaveBeenCalledWith('c1', 2025, { userId: 'u1' });
      expect(auditar).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('sin cuentas retiradas no lanza nada', async () => {
    servicio.deshacerCierreEjercicio.mockResolvedValue({ anulados: 3, cuentasAnualesRetiradas: [] });
    await llamarDeshacer();
    await esperarSegundoPlano();
    expect(servicio.ponerPortadaBorrador).not.toHaveBeenCalled();
  });
});
