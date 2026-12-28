import { asyncHandler } from '../utils/async-handler';
import { sendOk } from '../utils/response';
import { badRequest } from '../utils/http-errors';
import { calcularCuadreBancos } from '../services/cuadreBancos.service';
import { enmascararIban } from '../utils/iban';
import { obtenerCierreConfig, actualizarCierreConfig } from '../services/cierreConfig.service';
import { validarEjercicio } from '../utils/anios';
import { MENSAJE_TOLERANCIA_CUADRE, toleranciaCuadreValida } from '../domain/cuadreBancos.model';

/** Ejercicio de la consulta: de 1990 al año que viene (hora de España). */
const parseEjercicio = (raw: unknown): number => validarEjercicio(raw);
/** El cuadre para la pantalla: el IBAN de cada cuenta, tapado (ninguna pantalla lo usa entero). */
const tapado = <T extends { cuentas: Array<{ iban: string }> }>(cuadre: T): T => ({ ...cuadre, cuentas: cuadre.cuentas.map((c) => ({ ...c, iban: enmascararIban(c.iban) })) });

export const cuadreBancosController = {
  cuadre: asyncHandler(async (req, res) => {
    sendOk(res, tapado(await calcularCuadreBancos(req.companyId!, parseEjercicio(req.query.ejercicio))));
  }),

  /** Chequeo previo al cierre: indica si se puede cerrar segun el cuadre y la config. */
  chequeoCierre: asyncHandler(async (req, res) => {
    const ejercicio = parseEjercicio(req.query.ejercicio);
    const config = await obtenerCierreConfig(req.companyId!);
    const cuadre = await calcularCuadreBancos(req.companyId!, ejercicio, config.toleranciaCuadre);
    const puedeCerrar = !config.exigirCuadreBancos || cuadre.todasCuadran;
    sendOk(res, {
      puedeCerrar,
      motivo: puedeCerrar ? null : 'Hay cuentas bancarias descuadradas con la contabilidad.',
      config,
      cuadre: tapado(cuadre),
    });
  }),

  getConfig: asyncHandler(async (req, res) => {
    sendOk(res, await obtenerCierreConfig(req.companyId!));
  }),

  putConfig: asyncHandler(async (req, res) => {
    const body = req.body ?? {};
    if (body.exigirCuadreBancos !== undefined && typeof body.exigirCuadreBancos !== 'boolean') {
      throw badRequest('exigirCuadreBancos debe ser booleano.');
    }
    // D14: el margen nuevo, solo un número entre 0 y 5 euros (ni texto, ni nulo).
    if (body.toleranciaCuadre !== undefined && !toleranciaCuadreValida(body.toleranciaCuadre)) {
      throw badRequest(MENSAJE_TOLERANCIA_CUADRE, { campo: 'toleranciaCuadre' });
    }
    // B9-5-11: lo que habia, solo para el rastro (una lectura de la fila; si falla, el cambio sigue).
    const antes = await obtenerCierreConfig(req.companyId!).catch(() => undefined);
    // D37: el rastro lo graba el servicio, en la misma transacción que el cambio.
    const despues = await actualizarCierreConfig(
      req.companyId!,
      {
        exigirCuadreBancos: body.exigirCuadreBancos,
        toleranciaCuadre: body.toleranciaCuadre,
      },
      { userId: req.user!.userId, antes },
    );
    sendOk(res, despues);
  }),
};
