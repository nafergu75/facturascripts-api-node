import { Router } from 'express';
import { periodosController } from '../controllers/periodos.controller';
import { authorize } from '../middleware/authorize.middleware';

const router = Router({ mergeParams: true });

router.get('/', authorize('contabilidad:read'), periodosController.listar);
router.put('/:mes/estado', authorize('contabilidad:write'), periodosController.cambiarEstado);
// Cierre del ejercicio y traspaso de saldos: vista previa, cierre y deshacer.
router.get('/cierre', authorize('contabilidad:read'), periodosController.vistaCierre);
// Cerrar el ejercicio y deshacer el cierre: solo el administrador de la empresa.
router.post('/cierre', authorize('admin:empresa'), periodosController.cierre);
router.delete('/cierre', authorize('admin:empresa'), periodosController.deshacerCierre);
// Aplicación del resultado del ejercicio (MC-01): ?ejercicio= es el año del resultado; el asiento va en el siguiente.
router.get('/cierre/aplicacion-resultado', authorize('contabilidad:read'), periodosController.vistaAplicacion);
router.post('/cierre/aplicacion-resultado', authorize('contabilidad:write'), periodosController.aplicarResultado);
router.delete('/cierre/aplicacion-resultado', authorize('contabilidad:write'), periodosController.anularAplicacion);

export default router;
