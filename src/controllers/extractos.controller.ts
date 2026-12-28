import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import {
  generarExtractoBancario,
  exportarExtractoCSV,
  revisarExtractoContraContabilidad,
} from '../services/extractos.service';
import { validarEjercicio } from '../utils/anios';
import { enmascararIban } from '../utils/iban';
import { autorizado } from '../services/rbac.service';
import type { Request } from 'express';

function rango(req: { query: Record<string, unknown> }) {
  const desde = req.query.desde ? String(req.query.desde) : undefined;
  const hasta = req.query.hasta ? String(req.query.hasta) : undefined;
  const saldoInicial = req.query.saldoInicial !== undefined ? Number(req.query.saldoInicial) : undefined;
  if (saldoInicial !== undefined && !Number.isFinite(saldoInicial)) throw badRequest('saldoInicial invalido.');
  return { desde, hasta, saldoInicial };
}

/** Ejercicio de la consulta: de 1990 al año que viene (hora de España). */
const parseEjercicio = (raw: unknown): number => validarEjercicio(raw);

/** D23: sin permiso de Nominas, el texto de los pagos de nomina sale tapado (tambien en la descarga). */
const opcionesDe = (req: Request) => ({ puedeNominas: !!req.user && autorizado(req.user, req.companyId, ['nominas:read']) });

export const extractosController = {
  extracto: asyncHandler(async (req, res) => {
    const ext = await generarExtractoBancario(req.companyId!, req.params.cuentaId, rango(req), opcionesDe(req));
    sendOk(res, { ...ext, iban: enmascararIban(ext.iban) });
  }),

  extractoCsv: asyncHandler(async (req, res) => {
    const ext = await generarExtractoBancario(req.companyId!, req.params.cuentaId, rango(req), opcionesDe(req));
    const csv = exportarExtractoCSV(ext);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="extracto_${req.params.cuentaId}.csv"`);
    res.status(200).send(csv);
  }),

  revision: asyncHandler(async (req, res) => {
    const ejercicio = parseEjercicio(req.query.ejercicio);
    sendOk(res, await revisarExtractoContraContabilidad(req.companyId!, req.params.cuentaId, ejercicio, rango(req)));
  }),
};
