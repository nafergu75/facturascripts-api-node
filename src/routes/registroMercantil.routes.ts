import { RequestHandler, RequestParamHandler, Router } from 'express';
import multer from 'multer';
import { fiscalYearsController } from '../controllers/fiscalYears.controller';
import { booksController } from '../controllers/books.controller';
import { legalizationPackagesController } from '../controllers/legalizationPackages.controller';
import { annualAccountsController } from '../controllers/annualAccounts.controller';
import { authorize } from '../middleware/authorize.middleware';
import { conflict, HttpError, notFound } from '../utils/http-errors';
import { assertAccesoEmpresa } from '../services/registroMercantil.helpers';
import { fiscalYearsService } from '../services/fiscalYears.service';
import { booksService } from '../services/booksService';
import { legalizationService } from '../services/legalizationService';
import { annualAccountsService } from '../services/annualAccountsService';
import { esEmpresaEspanola } from '../services/perfilEmpresa.service';
import { prisma } from '../config/database';

/**
 * Rutas de NIVEL SUPERIOR del Registro Mercantil (no llevan companyId en la URL;
 * el acceso se valida contra la empresa del recurso vía assertAccesoEmpresa).
 * Montadas en el router raíz tras authMiddleware.
 */
const router = Router();

// Antes de comprobar permisos, cada ruta averigua la empresa del recurso y la
// deja en req.companyId. Asi authorize() usa los roles del usuario EN ESA
// empresa: sin esto se usaban sus roles globales y alguien que es contable en
// una empresa y solo lectura en otra podia cerrar el ejercicio de la segunda.
function empresaDelRecurso(cargar: (id: string) => Promise<{ companyId: string } | null>): RequestParamHandler {
  return async (req, _res, next, id: string) => {
    try {
      // El cargador lanza su propio 404 («Cuentas anuales no encontradas.»): se responde con el
      // mismo texto que para un id de otra empresa, o el texto diria cual de los dos es (B7-E2-F3).
      const recurso = await cargar(id).catch((e: unknown) => {
        if (e instanceof HttpError && e.statusCode === 404) return null;
        throw e;
      });
      if (!recurso) throw notFound('Recurso no encontrado.');
      // Un recurso de otra empresa responde como uno inexistente (AUTZB-10):
      // un 403 confirmaria que el id existe.
      const u = req.user;
      if (u && !u.esAdminGlobal && !u.companies.includes(recurso.companyId)) {
        throw notFound('Recurso no encontrado.');
      }
      assertAccesoEmpresa(req.user, recurso.companyId);
      req.companyId = recurso.companyId;
      // Estas rutas no pasan por companyScope: la empresa desactivada se marca aqui
      // y authorize corta las escrituras (D31). Solo el administrador global llega
      // a una empresa que no esta entre las suyas (las de los demas son las activas).
      if (u?.esAdminGlobal && !u.companies.includes(recurso.companyId)) {
        const empresa = await prisma.company.findUnique({ where: { id: recurso.companyId }, select: { isActive: true } });
        if (empresa?.isActive === false) req.empresaDesactivada = true;
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}
router.param('fyId', empresaDelRecurso((id) => fiscalYearsService.obtener(id)));
router.param('bookId', empresaDelRecurso((id) => booksService.obtener(id)));
router.param('packageId', empresaDelRecurso((id) => legalizationService.obtener(id)));
router.param('id', empresaDelRecurso((id) => annualAccountsService.obtener(id)));

// Las escrituras (libros, expedientes, cuentas anuales) solo para sociedades
// espanolas (ARI-09). Las lecturas no: la misma pantalla muestra los datos de la
// sociedad y el logo de cualquier empresa. Va tras authorize, con req.companyId.
const soloSociedadEspanola: RequestHandler = (req, _res, next) => {
  esEmpresaEspanola(req.companyId as string)
    .then((es) => next(es ? undefined : conflict('El Registro Mercantil solo aplica a sociedades españolas.')))
    .catch(next);
};

// 4 MB: Vercel corta las peticiones de mas de ~4,5 MB (CFG-14).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024 } });

// --- Ejercicios contables ---
// Ya no cierra: responde 409 y remite a Contabilidad > Cierre y traspaso de saldos.
router.post('/fiscal-years/:fyId/close', authorize('contabilidad:write'), fiscalYearsController.cerrar);
router.get('/fiscal-years/:fyId/deadlines', authorize('contabilidad:read'), fiscalYearsController.deadlines);
// ARI-08: fecha de formulacion y de aprobacion por la junta (el deposito vence un mes despues).
router.put('/fiscal-years/:fyId/fechas-cuentas', authorize('contabilidad:write'), soloSociedadEspanola, fiscalYearsController.guardarFechasCuentas);

// --- Libros contables y societarios ---
router.post('/fiscal-years/:fyId/books/generate', authorize('contabilidad:write'), soloSociedadEspanola, booksController.generar);
router.get('/fiscal-years/:fyId/books', authorize('contabilidad:read'), booksController.listar);
router.get('/books/:bookId/download', authorize('contabilidad:read'), booksController.descargar);

// --- Expediente de legalización ---
router.get('/fiscal-years/:fyId/legalization-packages', authorize('contabilidad:read'), legalizationPackagesController.listar);
router.post('/fiscal-years/:fyId/legalization-package', authorize('contabilidad:write'), soloSociedadEspanola, legalizationPackagesController.crear);
router.get('/legalization-packages/:packageId/download', authorize('contabilidad:read'), legalizationPackagesController.descargar);
router.patch('/legalization-packages/:packageId', authorize('contabilidad:write'), soloSociedadEspanola, legalizationPackagesController.actualizar);
router.post('/legalization-packages/:packageId/diligence', authorize('contabilidad:write'), soloSociedadEspanola, upload.single('archivo'), legalizationPackagesController.diligencia);

// --- Depósito de cuentas anuales ---
router.post('/fiscal-years/:fyId/annual-accounts/generate', authorize('contabilidad:write'), soloSociedadEspanola, annualAccountsController.generar);
router.get('/fiscal-years/:fyId/annual-accounts', authorize('contabilidad:read'), annualAccountsController.listar);
router.get('/fiscal-years/:fyId/memoria', authorize('contabilidad:read'), annualAccountsController.memoria);
router.put('/fiscal-years/:fyId/memoria', authorize('contabilidad:write'), annualAccountsController.guardarMemoria);
router.get('/annual-accounts/:id/download', authorize('contabilidad:read'), annualAccountsController.descargar);
router.get('/annual-accounts/:id/xbrl', authorize('contabilidad:read'), annualAccountsController.descargarXbrl);
router.post('/annual-accounts/:id/filing', authorize('contabilidad:write'), soloSociedadEspanola, annualAccountsController.filing);
// El administrador de la empresa o el administrador global (authorize deja pasar al global en
// cualquier permiso): la marca como lista asumiendo la memoria (queda en la auditoria con su usuario).
router.post('/annual-accounts/:id/forzar-lista', authorize('admin:empresa'), soloSociedadEspanola, annualAccountsController.forzarLista);
router.post('/annual-accounts/:id/resolution', authorize('contabilidad:write'), soloSociedadEspanola, annualAccountsController.resolution);

export default router;
