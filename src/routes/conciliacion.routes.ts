import { Router } from 'express';
import { conciliacionController } from '../controllers/conciliacion.controller';
import { authorize, soloCalculo } from '../middleware/authorize.middleware';

const router = Router({ mergeParams: true });

// Solo propone (lee los asientos y puntúa): no guarda nada.
router.post('/proponer', soloCalculo(authorize('tesoreria:write')), conciliacionController.proponer);

export default router;
