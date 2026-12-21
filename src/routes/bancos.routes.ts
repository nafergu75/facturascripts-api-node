import { Router } from 'express';
import express from 'express';
import { bancosController } from '../controllers/bancos.controller';
import { partidasController } from '../controllers/partidas.controller';
import { authorize } from '../middleware/authorize.middleware';

const router = Router({ mergeParams: true });

// Lista los IBAN de la empresa: la usan nominas (pago de nominas) y cobros de factura.
router.get('/cuentas', authorize('tesoreria:read', 'ventas:read', 'compras:read', 'contabilidad:read', 'nominas:read'), bancosController.listarCuentas);
// Dar de alta una cuenta bancaria: solo el administrador de la empresa.
router.post('/cuentas', authorize('admin:empresa'), bancosController.crearCuenta);
router.get('/movimientos', authorize('tesoreria:read', 'contabilidad:read'), bancosController.listarMovs);
// Importacion CSV: acepta text/plain (cuerpo crudo) o JSON { csv }
router.post(
  '/cuentas/:cuentaId/importar-csv',
  authorize('tesoreria:write'),
  express.text({ type: ['text/plain', 'text/csv'], limit: '5mb' }),
  bancosController.importarCsv,
);

// Conciliacion estilo Quipu: movimiento -> factura (cobro contabilizado) o
// movimiento -> cuenta contable (555 partidas pendientes, 526 dividendos...).
router.post('/movimientos/:movId/conciliar-factura', authorize('tesoreria:write'), bancosController.conciliarConFactura);
router.post('/movimientos/:movId/conciliar-cuenta', authorize('tesoreria:write'), bancosController.conciliarConCuenta);
router.post('/movimientos/:movId/desconciliar-cuenta', authorize('tesoreria:write'), bancosController.desconciliarConCuenta);
// Casar con una factura de 2026 pendiente (partida de «Traer la contabilidad de 2026»): { partidaId }.
router.post('/movimientos/:movId/conciliar-partida', authorize('tesoreria:write'), partidasController.conciliar);

export default router;
