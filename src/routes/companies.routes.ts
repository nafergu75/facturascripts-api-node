import { Router } from 'express';
import { companiesController } from '../controllers/companies.controller';

const router = Router();

router.get('/', companiesController.list);
router.get('/:id', companiesController.getById);
// Alta, edicion y baja de empresas: /admin/empresas.

export default router;
