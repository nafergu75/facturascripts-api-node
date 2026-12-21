// AUTZA-03: GET /bancos/cuentas (IBAN de la empresa) no pedia ningun permiso.
// Ahora pide uno de lectura de las areas que usan las cuentas (tesoreria,
// ventas, compras, contabilidad o nominas). Los perfiles fijos siguen entrando;
// un perfil a medida sin ninguna de esas areas recibe 403.
import express from 'express';
import request from 'supertest';

jest.mock('../controllers/bancos.controller', () => ({
  bancosController: {
    listarCuentas: (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ ok: true }),
    crearCuenta: jest.fn(),
    listarMovs: jest.fn(),
    importarCsv: jest.fn(),
    conciliarConFactura: jest.fn(),
    conciliarConCuenta: jest.fn(),
    desconciliarConCuenta: (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ ok: true }),
  },
}));
jest.mock('../controllers/partidas.controller', () => ({ partidasController: { conciliar: jest.fn() } }));

import bancosRouter from '../routes/bancos.routes';

function app(user: Record<string, unknown>) {
  const a = express();
  a.use((req, _res, next) => {
    (req as unknown as { user: unknown; companyId: string }).user = user;
    (req as unknown as { companyId: string }).companyId = 'E';
    next();
  });
  a.use('/bancos', bancosRouter);
  a.use((err: { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.statusCode ?? 500).json({ error: true });
  });
  return a;
}

const aMedida = (permisos: string[]) => ({ userId: 'u', roles: ['contable'], companies: ['E'], permisosPorEmpresa: { E: permisos } });
const conRol = (rol: string) => ({ userId: 'u', roles: [rol], companies: ['E'], rolesPorEmpresa: { E: [rol] } });

describe('GET /bancos/cuentas pide un permiso de lectura', () => {
  it('perfil a medida sin tesoreria, ventas, compras, contabilidad ni nominas: 403', async () => {
    const r = await request(app(aMedida(['impuestos:read', 'aeat:read']))).get('/bancos/cuentas');
    expect(r.status).toBe(403);
  });

  it.each([['nominas:read'], ['ventas:read'], ['compras:read'], ['contabilidad:read'], ['tesoreria:read']])(
    'perfil a medida con %s: 200',
    async (permiso) => {
      const r = await request(app(aMedida([permiso]))).get('/bancos/cuentas');
      expect(r.status).toBe(200);
    },
  );

  it.each([['admin'], ['contable'], ['ventas'], ['solo_lectura']])('perfil fijo %s: 200', async (rol) => {
    const r = await request(app(conRol(rol))).get('/bancos/cuentas');
    expect(r.status).toBe(200);
  });
});

// VMC-N2: deshacer la conciliacion contra una cuenta cambia la contabilidad: tesoreria:write.
describe('POST /bancos/movimientos/:movId/desconciliar-cuenta pide tesoreria:write', () => {
  it('perfil a medida solo con tesoreria:read: 403', async () => {
    const r = await request(app(aMedida(['tesoreria:read']))).post('/bancos/movimientos/m1/desconciliar-cuenta');
    expect(r.status).toBe(403);
  });

  it('perfil a medida con tesoreria:write: 200', async () => {
    const r = await request(app(aMedida(['tesoreria:write']))).post('/bancos/movimientos/m1/desconciliar-cuenta');
    expect(r.status).toBe(200);
  });
});
