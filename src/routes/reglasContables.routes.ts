import { Router } from 'express';
import { reglasContablesController } from '../controllers/reglasContables.controller';
import { authorize } from '../middleware/authorize.middleware';

const router = Router({ mergeParams: true });

// El mapa de cuentas de la empresa (ventas, compras, IVA, tesoreria y nominas) es de Contabilidad.
router.get('/', authorize('contabilidad:read'), reglasContablesController.get);
// Digitos de las subcuentas de clientes y proveedores (7-10); 409 si ya hay alguna asignada.
router.get('/longitud-subcuentas', authorize('contabilidad:read'), reglasContablesController.getLongitudSubcuentas);
router.put('/longitud-subcuentas', authorize('contabilidad:write'), reglasContablesController.putLongitudSubcuentas);
router.put('/', authorize('contabilidad:write'), reglasContablesController.put);

export default router;
