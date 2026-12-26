// Ayuda de las pruebas del bloque 7: una app minima con el usuario ya puesto (sin BD).
import express, { RequestHandler, Router } from 'express';
import { errorMiddleware } from '../middleware/error.middleware';

export function appCon(permisos: string[], montar: (a: express.Express) => void, extra: Record<string, unknown> = {}) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { user: unknown }).user = { userId: 'u', email: 'u@test.local', roles: ['x'], companies: ['E'], permisosPorEmpresa: { E: permisos }, ...extra };
    (req as unknown as { companyId: string }).companyId = 'E';
    next();
  });
  montar(a);
  a.use(errorMiddleware);
  return a;
}
export const conRouter = (permisos: string[], ruta: string, router: Router) => appCon(permisos, (a) => a.use(ruta, router));
export const conHandler = (permisos: string[], h: RequestHandler) => appCon(permisos, (a) => a.get('/x', h));
