import type { Request } from 'express';
import { autorizado } from '../rbac.service';
import type { LectorContable } from './lecturaAgrupada';

/** Quien hace la petición, para los servicios de Contabilidad (D22): sin nominas:read no ve nada por trabajador. */
export const lectorDe = (req: Request): LectorContable => ({ verNominas: !!req.user && autorizado(req.user, req.companyId, ['nominas:read']) });
