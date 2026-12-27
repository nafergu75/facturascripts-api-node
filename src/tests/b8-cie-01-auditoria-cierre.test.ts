/**
 * B8-CIE-01: la auditoria CIERRE_EJERCICIO_BLOQUEADO no guarda el texto interno
 * de un error no tratado (invocacion de Prisma, rutas del codigo). Los mensajes
 * de un HttpError (400/409), que son para el usuario, se guardan tal cual.
 */
jest.mock('../services/cierreEjercicio.service', () => ({
  ejecutarCierreEjercicio: jest.fn(),
  deshacerCierreEjercicio: jest.fn(),
  previsualizarCierre: jest.fn(),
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
import { ejecutarCierreEjercicio } from '../services/cierreEjercicio.service';
import { registrarAuditoria } from '../services/auditoria.service';
import { conflict } from '../utils/http-errors';

const ejecutar = ejecutarCierreEjercicio as jest.Mock;
const auditar = registrarAuditoria as jest.Mock;

async function llamarCierre(): Promise<unknown> {
  const req = { query: { ejercicio: '2025' }, body: {}, params: {}, companyId: 'c1', user: { userId: 'u1' } } as unknown as Request;
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response;
  return new Promise((resolve) => {
    void periodosController.cierre(req, res, (err?: unknown) => resolve(err));
  });
}

describe('B8-CIE-01 auditoría del cierre bloqueado', () => {
  beforeEach(() => jest.clearAllMocks());

  it('un error no tratado no deja su texto interno en la auditoría', async () => {
    const crudo = Object.assign(new Error('Invalid `prisma.journalEntry.createMany()` invocation in D:\\x\\src\\a.ts:12 Transaction failed'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2034',
    });
    ejecutar.mockRejectedValue(crudo);
    const err = await llamarCierre();
    expect(err).toBe(crudo); // el error se relanza igual
    expect(auditar).toHaveBeenCalledTimes(1);
    const { action, meta } = auditar.mock.calls[0][0] as { action: string; meta: Record<string, unknown> };
    expect(action).toBe('CIERRE_EJERCICIO_BLOQUEADO');
    expect(JSON.stringify(meta)).not.toMatch(/prisma\.|invocation|\.ts|src|[A-Z]:\\/);
    expect(meta.motivo).toBe('Fallo técnico al cerrar: no es un bloqueo del cierre.');
    expect(meta.tipo).toBe('PrismaClientKnownRequestError');
    expect(meta.codigo).toBe('P2034');
  });

  it('el mensaje de un HttpError (409) se guarda tal cual', async () => {
    const bloqueo = conflict('El ejercicio 2025 ya está cerrado (A-1). Si tienes que rehacerlo, usa "Deshacer cierre".');
    ejecutar.mockRejectedValue(bloqueo);
    const err = await llamarCierre();
    expect(err).toBe(bloqueo);
    const { meta } = auditar.mock.calls[0][0] as { meta: Record<string, unknown> };
    expect(meta).toEqual({ motivo: bloqueo.message });
  });
});
