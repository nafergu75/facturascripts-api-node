/**
 * SEG-07 (2) y (3): las rutas de escritura de proveedores, clientes,
 * productos, archivo, cobros y pagos, asientos manuales y datos de la empresa
 * validan el cuerpo con un esquema estricto antes de llegar al servicio:
 *  - un campo que no esta en la lista da 400 con details.campo;
 *  - un texto mas largo que su tope da 400 con details.campo;
 *  - los cuerpos que manda la app (copiados de las pantallas) siguen pasando.
 * Ajustes fiscales y de facturacion ya tenian su esquema estricto (se comprueba).
 */
import express, { Express, NextFunction, Request, Response, Router } from 'express';
import request from 'supertest';
import { errorMiddleware } from '../middleware/error.middleware';
import type { AuthUser } from '../types/express';
import {
  asientoManualSchema,
  clienteSchema,
  cobroPagoSchema,
  contactoProveedorSchema,
  cuentaProveedorSchema,
  familiaProductoSchema,
  legalConfigSchema,
  productoSchema,
  proveedorSchema,
} from '../schemas/entradas.schemas';

jest.mock('../config/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
// Sin base de datos: el aviso del plan anterior solo quita su marca, y la sesion la pone el montaje.
jest.mock('../middleware/planAnterior.middleware', () => ({
  exigirPlanAnterior: (req: Request, _res: Response, next: NextFunction) => {
    if (req.body && typeof req.body === 'object') delete (req.body as Record<string, unknown>).confirmarSinPlanAnterior;
    next();
  },
}));
jest.mock('../middleware/auth.middleware', () => ({ authMiddleware: (_req: Request, _res: Response, next: NextFunction) => next() }));
jest.mock('../services/auditoria.service', () => ({ registrarAuditoria: jest.fn(async () => undefined) }));
jest.mock('../services/proveedores.service', () => ({
  ...jest.requireActual('../services/proveedores.service'),
  proveedoresService: { create: jest.fn(async () => ({ id: 'p1' })), update: jest.fn(async () => ({ id: 'p1' })) },
}));
jest.mock('../services/clientes.service', () => ({
  ...jest.requireActual('../services/clientes.service'),
  clientesService: { create: jest.fn(async () => ({ id: 'c1' })), update: jest.fn(async () => ({ id: 'c1' })), getById: jest.fn(async () => ({ id: 'c1' })) },
}));
jest.mock('../services/productos.service', () => ({
  ...jest.requireActual('../services/productos.service'),
  productosService: { create: jest.fn(async () => ({ id: 'pr1' })), update: jest.fn(async () => ({ id: 'pr1' })) },
  crearFamilia: jest.fn(async () => ({ id: 'f1' })),
  actualizarFamilia: jest.fn(async () => ({ id: 'f1' })),
}));
jest.mock('../services/cobrosPagos.service', () => ({
  ...jest.requireActual('../services/cobrosPagos.service'),
  registrarCobroFactura: jest.fn(async () => ({ cobro: { id: 'co1' }, resumen: {} })),
  anularCobroFactura: jest.fn(async () => ({ contraasiento: false })),
}));
jest.mock('../services/asientosManuales.service', () => ({
  crearAsientoManual: jest.fn(async () => ({ journalEntryId: 'a1', numeroAsiento: 'AJUSTE-1', estado: 'DRAFT', avisos: [] })),
  editarAsientoManual: jest.fn(async () => ({ journalEntryId: 'a1', numeroAsiento: 'AJUSTE-1', estado: 'DRAFT', avisos: [] })),
  anularAsientoManual: jest.fn(async () => ({ revertido: true, contraasiento: null })),
}));
jest.mock('../services/legalConfig.service', () => ({
  ...jest.requireActual('../services/legalConfig.service'),
  legalConfigService: { actualizar: jest.fn(async () => ({ id: 'lc1' })) },
}));
jest.mock('../services/documentoArchivo.service', () => ({
  ...jest.requireActual('../services/documentoArchivo.service'),
  crearDocumentoArchivo: jest.fn(async () => ({ id: 'd1' })),
  actualizarEstadoDocumento: jest.fn(async () => ({ id: 'd1' })),
}));
jest.mock('../services/archivoFacturas.service', () => ({
  ...jest.requireActual('../services/archivoFacturas.service'),
  regenerarArchivo: jest.fn(async () => ({ ventas: 0, gastos: 0, errores: 0, pendientes: 0 })),
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const EMPRESA = 'emp-seg07';
const LARGO = 'x'.repeat(5000);

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/companies/:companyId', (req, _res, next) => {
    req.user = { userId: 'u1', email: 'u1@x.es', roles: ['admin'], rolesPorEmpresa: { [EMPRESA]: ['admin'] }, companies: [EMPRESA] } as AuthUser;
    req.companyId = EMPRESA;
    next();
  });
  const montar = (ruta: string, mod: string, exportado = 'default') =>
    a.use(`/companies/:companyId${ruta}`, (require(`../routes/${mod}`) as Record<string, Router>)[exportado]);
  montar('/proveedores', 'proveedores.routes');
  montar('/clientes', 'clientes.routes');
  montar('/productos', 'productos.routes');
  montar('/archivo', 'archivo.routes');
  montar('/income-invoices', 'income-invoices.routes');
  montar('/expense-invoices', 'expense-invoices.routes');
  montar('/accounting', 'accounting-engine.routes', 'accountingEngineRoutes');
  montar('/legal-config', 'legalConfig.routes');
  montar('/ajustes-facturacion', 'ajustesFacturacion.routes');
  montar('/ajustes-fiscales', 'ajustesFiscales.routes');
  a.use(errorMiddleware);
  return a;
}

const B = `/companies/${EMPRESA}`;
type Caso = [metodo: 'post' | 'put' | 'patch', ruta: string, valido: Record<string, unknown>, campoLargo: string];

const CASOS: Caso[] = [
  ['post', '/proveedores', { nombreFiscal: 'Acme SL', nifCif: 'B12345678', pais: 'ES' }, 'nombreFiscal'],
  ['put', '/proveedores/p1', { nombreFiscal: 'Acme SL' }, 'direccion'],
  ['patch', '/proveedores/p1', { activo: false }, 'telefono'],
  ['post', '/proveedores/p1/contacts', { nombre: 'Ana' }, 'observaciones'],
  ['put', '/proveedores/p1/contacts/k1', { nombre: 'Ana' }, 'nombre'],
  ['post', '/proveedores/p1/bank-accounts', { iban: 'ES9121000418450200051332' }, 'iban'],
  ['put', '/proveedores/p1/bank-accounts/b1', { alias: 'Principal' }, 'banco'],
  ['post', '/clientes', { nombreFiscal: 'Cliente SL', nifCif: 'B12345678' }, 'nombreFiscal'],
  ['put', '/clientes/c1', { email: 'a@b.es' }, 'municipio'],
  ['post', '/productos', { referencia: 'P1', descripcion: 'Uno', precio: 10 }, 'descripcion'],
  ['put', '/productos/pr1', { bloqueado: false }, 'notas'],
  ['post', '/productos/familias', { codigo: 'F1', nombre: 'Familia' }, 'nombre'],
  ['patch', '/productos/familias/f1', { activa: true }, 'codigo'],
  ['patch', '/archivo/d1/estado', { estado: 'anulado' }, 'observaciones'],
  ['post', '/archivo/regenerar', {}, 'anio'],
  ['post', '/income-invoices/i1/cobros', { fecha: '2026-03-01', importe: 100, caja: true }, 'nota'],
  ['post', '/income-invoices/i1/cobros/co1/anular', {}, 'fecha'],
  ['post', '/expense-invoices/g1/pagos', { fecha: '2026-03-01', importe: 100, cuentaBancariaId: 'cta1' }, 'cuentaBancariaId'],
  ['post', '/expense-invoices/g1/pagos/co1/anular', {}, 'fecha'],
  ['post', '/accounting/journal-entries', { fecha: '2026-03-01', descripcion: 'Ajuste', lineas: [] }, 'descripcion'],
  ['put', '/accounting/journal-entries/a1', { fecha: '2026-03-01', descripcion: 'Ajuste', lineas: [] }, 'descripcion'],
  ['post', '/accounting/journal-entries/a1/anular', { motivo: 'Error' }, 'motivo'],
  ['put', '/legal-config', { denominacion: 'Mi Empresa SL' }, 'denominacion'],
];

describe('SEG-07 esquemas de entrada en las rutas', () => {
  it.each(CASOS)('%s %s: un campo de mas da 400 con su nombre', async (metodo, ruta, valido) => {
    const r = await request(app())[metodo](`${B}${ruta}`).send({ ...valido, campoInventado: 1 });
    expect(r.status).toBe(400);
    expect(r.body.details?.campo).toBe('campoInventado');
    expect(r.body.message).toMatch(/campoInventado/);
  });

  it.each(CASOS)('%s %s: un texto demasiado largo da 400 con su campo', async (metodo, ruta, valido, campo) => {
    const r = await request(app())[metodo](`${B}${ruta}`).send({ ...valido, [campo]: LARGO });
    expect(r.status).toBe(400);
    expect(r.body.details?.campo).toBe(campo);
    expect(r.body.message).toMatch(/como mucho|valor válido/);
  });

  it.each(CASOS)('%s %s: el cuerpo correcto sigue llegando al servicio', async (metodo, ruta, valido) => {
    // Las fichas de proveedor miran antes en la base que el proveedor es de la empresa: aqui basta con no dar 400.
    const r = await request(app())[metodo](`${B}${ruta}`).send(valido);
    expect(r.status).not.toBe(400);
  });

  // B9-5-03-R2: la ficha del cliente lee el «antes» (getById) para el rastro; sin él en el simulacro
  // la ruta daba 500 y la prueba de arriba (solo «no es 400») lo dejaba pasar sin llegar al servicio.
  it('put /clientes/c1: el cuerpo correcto llega de verdad a clientesService.update', async () => {
    const { clientesService } = require('../services/clientes.service') as { clientesService: { update: jest.Mock } };
    clientesService.update.mockClear();
    const r = await request(app()).put(`${B}/clientes/c1`).send({ email: 'a@b.es' });
    expect(r.status).toBe(200);
    expect(clientesService.update).toHaveBeenCalledWith(EMPRESA, 'c1', { email: 'a@b.es' });
  });

  it('una linea de asiento con un campo de mas da 400 con la ruta de la linea', async () => {
    const r = await request(app())
      .post(`${B}/accounting/journal-entries`)
      .send({ fecha: '2026-03-01', descripcion: 'Ajuste', lineas: [{ cuenta: '572', debe: 10, haber: 0, extra: 'x' }] });
    expect(r.status).toBe(400);
    expect(r.body.details?.campo).toBe('lineas.0.extra');
  });

  it('el alta de un proveedor con la marca del plan anterior sigue pasando (se quita antes de validar)', async () => {
    const r = await request(app()).post(`${B}/proveedores`).send({ nombreFiscal: 'Acme SL', nifCif: 'B12345678', confirmarSinPlanAnterior: true });
    expect(r.status).toBe(201);
  });

  it('archivo (multipart): un campo de mas da 400 y un texto largo tambien', async () => {
    const pdf = Buffer.from('%PDF-1.4\n%%EOF');
    const extra = await request(app()).post(`${B}/archivo`).field('tipo', 'gasto').field('fecha', '2026-03-01').field('colado', 'x').attach('archivo', pdf, 'f.pdf');
    expect(extra.status).toBe(400);
    expect(extra.body.details?.campo).toBe('colado');
    const largo = await request(app()).post(`${B}/archivo`).field('tipo', 'gasto').field('fecha', '2026-03-01').field('emisor', LARGO).attach('archivo', pdf, 'f.pdf');
    expect(largo.status).toBe(400);
    expect(largo.body.details?.campo).toBe('emisor');
    const bien = await request(app())
      .post(`${B}/archivo`)
      .field('tipo', 'gasto')
      .field('fecha', '2026-03-01')
      .field('numeroFactura', 'F-1')
      .field('emisor', 'Acme')
      .field('nifCif', 'B12345678')
      .field('total', '121')
      .field('facturaId', 'g1')
      .attach('archivo', pdf, 'f.pdf');
    expect(bien.status).toBe(201);
  });

  it('ajustes de facturación y fiscales ya rechazaban campos de mas (esquema estricto del servicio)', async () => {
    const fac = await request(app()).put(`${B}/ajustes-facturacion`).send({ campoInventado: 1 });
    expect(fac.status).toBe(400);
    const fis = await request(app()).post(`${B}/ajustes-fiscales/vista-previa`).send({ campoInventado: 1 });
    expect([400, 409]).toContain(fis.status);
  });

  it('ajustes de facturación: el id de la cuenta bancaria tiene tope (antes no lo tenia)', async () => {
    const r = await request(app()).put(`${B}/ajustes-facturacion`).send({ cuentaBancariaId: LARGO });
    expect(r.status).toBe(400);
    expect(r.body.details?.campo).toBe('cuentaBancariaId');
    // Lo corta el esquema, sin ir a buscar la cuenta a la base.
    expect(r.body.message).toMatch(/Elige una cuenta bancaria de la lista/);
  });
});

describe('SEG-07 los cuerpos que manda la app pasan los esquemas', () => {
  it('Proveedores: alta, ficha (PATCH), desactivar, contacto y cuenta', () => {
    expect(proveedorSchema.safeParse({ nombreFiscal: 'Acme', nifCif: 'B1', pais: 'ES', direccion: 'C/ Mayor 1', cp: '46001', municipio: 'Valencia', provincia: 'Valencia', email: 'a@b.es', telefono: '960000000', web: 'acme.es' }).success).toBe(true);
    expect(proveedorSchema.safeParse({ nombreFiscal: 'Acme', nifCif: 'B1', email: '', telefono: '', web: '', direccion: '', provincia: '', municipio: '', cp: '', pais: 'ES' }).success).toBe(true);
    expect(proveedorSchema.safeParse({ activo: false }).success).toBe(true);
    expect(contactoProveedorSchema.safeParse({ nombre: 'Ana', apellido: '', email: '', telefono: '', rol: 'general', esPrincipal: false, observaciones: '' }).success).toBe(true);
    expect(cuentaProveedorSchema.safeParse({ iban: 'ES91 2100 0418 4502 0005 1332', bic: '', banco: '', alias: 'Cuenta principal', formaPagoPorDefecto: 'transferencia', esPrincipal: false }).success).toBe(true);
  });

  it('Clientes: alta y datos fiscales (PUT con monedaPreferida null)', () => {
    expect(clienteSchema.safeParse({ nombreFiscal: 'C', nifCif: 'B1', email: undefined, pais: 'ES', monedaPreferida: undefined }).success).toBe(true);
    expect(clienteSchema.safeParse({ pais: 'FR', nifCif: 'FR1', direccion: '', cp: '', municipio: '', provincia: '', email: '', telefono: '', web: '', monedaPreferida: null }).success).toBe(true);
  });

  it('Productos: modal completo, desbloquear y familias', () => {
    expect(
      productoSchema.safeParse({
        referencia: 'P1', descripcion: 'Uno', familiaId: null, tipo: 'PRODUCTO', unidad: 'ud', precio: 10, ivaPorcentaje: 21, precioCompra: null,
        cuentaVentas: null, notas: null, unidadesPorPack: null, kgPlasticoUnidad: 0.03, llevaIeepnr: false, textoFactura: null,
        formato: '23,3x120', metros2PorCaja: 1.68, piezasPorCaja: 6, unidadPrecio: 'M2', pesoKgPorUnidad: null,
      }).success,
    ).toBe(true);
    expect(productoSchema.safeParse({ bloqueado: false }).success).toBe(true);
    expect(familiaProductoSchema.safeParse({ codigo: 'F1', nombre: 'Familia', ivaPorcentaje: null, cuentaVentas: null }).success).toBe(true);
    expect(familiaProductoSchema.safeParse({ ivaPorcentaje: 10 }).success).toBe(true);
  });

  it('Cobros y pagos: banco, caja y divisa', () => {
    expect(cobroPagoSchema.safeParse({ fecha: '2026-03-01', importe: 121, cuentaBancariaId: 'cta1', nota: 'transferencia' }).success).toBe(true);
    expect(cobroPagoSchema.safeParse({ fecha: '2026-03-01', importeDoc: 100, tipoCambio: 1.08, caja: true }).success).toBe(true);
    expect(cobroPagoSchema.safeParse({ fecha: '2026-03-01', importeDoc: 100, importeRecibido: 92.5, comisionBancaria: 1.2, cuentaBancariaId: 'c' }).success).toBe(true);
  });

  it('Cobros y pagos: la clave de idempotencia es opcional, de 8 a 64 letras, cifras, guion o guion bajo (D18)', () => {
    const base = { fecha: '2026-03-01', importe: 121, cuentaBancariaId: 'c' };
    expect(cobroPagoSchema.safeParse({ ...base, claveIdempotencia: '3f2b8c1e-5a7d-4e0b-9c6f-1d2a3b4c5d6e' }).success).toBe(true);
    expect(cobroPagoSchema.safeParse({ ...base, claveIdempotencia: 'abcd_123' }).success).toBe(true);
    for (const mala of ['corta', 'x'.repeat(65), 'con espacios dentro', 'con/barra-y-punto.', '', null, 12345678]) {
      expect(cobroPagoSchema.safeParse({ ...base, claveIdempotencia: mala }).success).toBe(false);
    }
  });

  it('Asiento manual: alta y edicion con conceptos de linea', () => {
    expect(
      asientoManualSchema.safeParse({ fecha: '2026-03-01', descripcion: 'Ajuste', lineas: [{ cuenta: '572', debe: 10, haber: 0 }, { cuenta: '700', debe: 0, haber: 10, concepto: 'x' }] })
        .success,
    ).toBe(true);
  });

  it('Datos de la empresa: pantalla de empresa (con moneda y difiere IVA) y memoria del Registro', () => {
    const empresa = {
      denominacion: 'Mi SL', tipoSociedad: 'SL', nif: 'B1', domicilioSocial: 'C/ 1', codigoPostal: '46001', municipio: 'Valencia', provincia: 'Valencia',
      telefono: '', email: '', web: '', personaContacto: '', claveActividad: 'A03', epigrafeIae: '6151', registroMercantilProvincia: 'Valencia',
      registroTomo: '', registroFolio: '', registroHoja: '', registroInscripcion: '', pais: 'ES', datosRegistrales: '', monedaCuenta: 'EUR',
      difiereIvaImportacion: false,
    };
    expect(legalConfigSchema.safeParse(empresa).success).toBe(true);
    expect(legalConfigSchema.safeParse({ ...empresa, confirmarCambioNif: true }).success).toBe(true);
    expect(
      legalConfigSchema.safeParse({ denominacion: 'Mi SL', nif: 'B1', tipoSociedad: 'SL', domicilioSocial: '', codigoPostal: '', municipio: '', provincia: '', actividad: 'Venta', cnae: '4711', registroMercantilProvincia: '', datosRegistrales: '', fechaConstitucion: '' }).success,
    ).toBe(true);
  });
});
