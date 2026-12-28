// D31: en una empresa desactivada solo se puede consultar, tambien el administrador global.
//
// El corte lo hace authorize() (middleware/authorize.middleware.ts): una ruta de empresa
// que no es GET responde 409 EMPRESA_DESACTIVADA, salvo que pida un permiso de lectura
// (':read') o vaya marcada con soloCalculo(). Esta prueba, sin base de datos, recorre
// TODAS las rutas POST/PUT/PATCH/DELETE que cuelgan de una empresa y obliga a que cada
// una este apuntada aqui como «escribe» (se corta) o como «solo calculo» (sigue
// funcionando), y a que el codigo de la ruta haga lo que dice la lista.
//
// Si esta prueba falla por una ruta nueva: lee su controlador y su servicio enteros.
//  - Guarda, borra o envia algo -> a ESCRIBE (no hay que tocar la ruta).
//  - Solo calcula y devuelve (vista previa, propuesta) -> a SOLO_CALCULO con el motivo, y en
//    la ruta un permiso ':read' o soloCalculo(authorize('...')).
// Ante la duda, ESCRIBE: es la opcion segura.
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const DIR_RUTAS = join(__dirname, '..', 'routes');
const leer = (fichero: string) => readFileSync(join(DIR_RUTAS, fichero), 'utf-8');

/** Ficheros de rutas que NO cuelgan de una empresa, con el motivo (alli no hay corte). */
const FUERA_DE_EMPRESA: Record<string, string> = {
  'auth.routes.ts': 'inicio de sesion y contraseña propia: sin empresa',
  'admin.routes.ts': 'plataforma (administrador global): desde aqui se reactiva la empresa y se dan o quitan accesos',
  'companies.routes.ts': 'lista de empresas del usuario: solo lecturas',
  'planContableBase.routes.ts': 'plan base comun a todas las empresas: solo lecturas',
};

/**
 * Solo calculan: siguen funcionando en una empresa desactivada. Clave: «fichero METODO ruta».
 * Cada una se ha leido entera (controlador y servicio) antes de apuntarla.
 */
const SOLO_CALCULO: Record<string, string> = {
  'ajustesFiscales.routes.ts POST /vista-previa': 'permiso de lectura: calcula el efecto de los ajustes sin guardarlos',
  'impuestosModulo.routes.ts POST /generate-pdf': 'permiso de lectura: devuelve el PDF del modelo',
  'income-invoices.routes.ts POST /sugerir-operacion': 'permiso de lectura: sugiere el tipo de operacion de una factura',
  'conciliacion.routes.ts POST /proponer': 'lee los asientos del ejercicio y puntua coincidencias; no guarda nada',
  'nominas.routes.ts POST /importar/vista-previa': 'lee el Excel y lo compara con lo que hay; solo borra subidas temporales caducadas (mas de 24 h)',
  'puestaEnMarcha.routes.ts POST /apertura/vista-previa': 'calcula el asiento de apertura sin grabarlo; como una consulta, rellena los 12 periodos del año si faltan',
  'puestaEnMarcha.routes.ts POST /diario/vista-previa': 'analiza el diario sin grabarlo; como una consulta, rellena los 12 periodos del año si faltan',
  'puestaEnMarcha.routes.ts POST /comparativo/vista-previa': 'resume los saldos del fichero; solo lee',
  'puestaEnMarcha.routes.ts POST /plan/vista-previa': 'analiza el plan sin trasladarlo; como GET /accounting/chart-of-accounts, copia el plan base si la empresa aun no lo tiene',
  'usuariosEmpresa.routes.ts POST /comprobar-correo': 'consulta si el correo ya tiene cuenta; solo cuenta el intento en el limite de peticiones',
};

/** Escriben: en una empresa desactivada responden 409 EMPRESA_DESACTIVADA. Por fichero, «METODO ruta». */
const ESCRIBE: Record<string, string[]> = {
  'accounting-closure.routes.ts': [
    'POST /',
    'POST /prior-years',
    'POST /generar-asiento',
    'PATCH /:ejercicio/status',
    'POST /:ejercicio/upload',
  ],
  'accounting-engine.routes.ts': [
    'POST /contabilizar/:invoiceId',
    'POST /journal-entries',
    'PUT /journal-entries/:journalEntryId',
    'POST /journal-entries/:journalEntryId/anular',
    'POST /journal-entries/:journalEntryId/approve',
    'PATCH /journal-entries/:journalEntryId/lines/:lineId',
  ],
  'ajustesFacturacion.routes.ts': [
    'PUT /',
    'PUT /imagenes/:tipo',
    'DELETE /imagenes/:tipo',
  ],
  'ajustesFiscales.routes.ts': [
    'PUT /',
  ],
  'archivo.routes.ts': [
    'POST /',
    'POST /regenerar',
    'PATCH /:id/estado',
    'DELETE /:id',
  ],
  'arranque.routes.ts': [
    'POST /partidas/liquidaciones/:id/anular',
    'POST /partidas/:id/liquidar',
    'POST /:ejercicio/cargas',
    'POST /:ejercicio/cargas/:cargaId/analizar',
    'DELETE /:ejercicio/cargas/:cargaId/ficheros/:sha',
    'POST /:ejercicio/cargas/:cargaId/confirmar',
    'POST /:ejercicio/cargas/:cargaId/aplicar',
    'DELETE /:ejercicio/cargas/:cargaId',
    'POST /:ejercicio/avisos/:clave/aceptar',
    'PUT /:ejercicio/bancos',
    'PUT /:ejercicio/datos-fiscales',
    'POST /:ejercicio/series',
    'POST /:ejercicio/ejercicios/llevanza',
  ],
  'bancos.routes.ts': [
    'POST /cuentas',
    'POST /cuentas/:cuentaId/importar-csv',
    'POST /movimientos/:movId/conciliar-factura',
    'POST /movimientos/:movId/conciliar-cuenta',
    'POST /movimientos/:movId/desconciliar-cuenta',
    'POST /movimientos/:movId/conciliar-partida',
  ],
  'borradores-aeat.routes.ts': [
    'PUT /349/opciones',
    'PUT /349/compras/:invoiceId/clave',
    'POST /180/inmuebles',
    'PUT /180/inmuebles/:id',
    'PUT /180/facturas/:invoiceId/inmueble',
    'PUT /202/opciones',
    'PUT /:codigo(111|115)/opciones',
    'POST /:codigo(111|115)/traspaso-4709',
    'POST /:codigo(111|115)/traspaso-4709/anular',
    'POST /303/liquidacion-iva',
    'POST /303/liquidacion-iva/anular',
    'POST /200/asiento-impuesto',
    'POST /200/asiento-impuesto/anular',
  ],
  'chart-of-accounts.routes.ts': [
    'POST /init',
    'POST /',
    'PATCH /:id',
  ],
  'chatAssistant.routes.ts': [
    'POST /',
    'POST /mensajes/:id/valoracion',
    'PUT /ajustes',
    'DELETE /:sessionId',
  ],
  'clientes.routes.ts': [
    'POST /',
    'PUT /:id',
    'DELETE /:id',
  ],
  'cuadreBancos.routes.ts': [
    'PUT /config',
  ],
  'cuentasLinea.routes.ts': [
    'POST /',
  ],
  'declaraciones-aeat.routes.ts': [
    'POST /:codigo(347|349|180)/declaraciones/numero',
    'POST /:codigo(190)/declaraciones/numero',
    'POST /:codigo(303|111|115|202|390|200|347|349|180)/declaraciones/rectificacion',
    'POST /:codigo(190)/declaraciones/rectificacion',
    'PUT /:codigo(347|349|180)/declaraciones/rectificacion/registros',
    'PUT /:codigo(190)/declaraciones/rectificacion/registros',
    'DELETE /:codigo(303|111|115|202|390|200|347|349|180)/declaraciones/rectificacion',
    'DELETE /:codigo(190)/declaraciones/rectificacion',
    'POST /:codigo(303|111|115|202|390|200|347|349|180)/presentado',
    'POST /:codigo(190)/presentado',
  ],
  'empleados.routes.ts': [
    'POST /',
    'PUT /:id',
    'POST /:id/baja',
    'DELETE /:id',
  ],
  'expense-invoices.routes.ts': [
    'POST /',
    'PUT /:id',
    'POST /:id/anular',
    'PATCH /:id/estado',
    'POST /:id/pagos',
    'POST /:id/pagos/:cobroId/anular',
    'POST /:id/compensaciones',
    'POST /:id/compensaciones/:cid/anular',
  ],
  'fiscalYears.routes.ts': [
    'POST /',
    'POST /:fyId/reabrir',
  ],
  'gastos-extractor.routes.ts': [
    'POST /extraer-ia',
    'POST /confirmar',
    'POST /lecturas',
    'POST /lecturas/:id/descartar',
    'POST /lecturas/:id/origen-tercero',
    'POST /lecturas/:id/manual',
  ],
  'impuestosModulo.routes.ts': [
    'POST /modelos/:modeloId/recalcular',
    'PUT /modelos/:modeloId',
    'POST /modelos/:modeloId/omitir',
    'POST /modelos/:modeloId/recuperar',
    'POST /modelos/:modeloId/listo-para-presentar',
    'POST /modelos/:modeloId/no-presentado',
    'POST /modelos/:modeloId/presentado-fuera-app',
    'POST /ejercicios/:ejercicio/presentado-fuera-app',
  ],
  'income-invoices.routes.ts': [
    'POST /',
    'PUT /:id',
    'DELETE /:id',
    'POST /:id/finalizar',
    'POST /:id/duplicar',
    'POST /:id/pasar-a-factura',
    'POST /:id/rechazar',
    'PATCH /:id/status',
    'POST /:id/cobros',
    'POST /:id/cobros/:cobroId/anular',
    'POST /:id/credit-note',
  ],
  'income-reader.routes.ts': [
    'POST /mobile-upload',
    'POST /web-upload',
    'POST /email-hook',
    'POST /config',
    'PUT /:id',
    'POST /:id/verify',
    'POST /:id/reject',
    'POST /:id/reintent-ocr',
  ],
  'ingresos-extractor.routes.ts': [
    'POST /extraer-ia',
    'POST /confirmar',
    'POST /lecturas',
    'POST /lecturas/:id/descartar',
    'POST /lecturas/:id/origen-tercero',
    'POST /lecturas/:id/manual',
  ],
  'inmovilizado.routes.ts': [
    'POST /',
    'PUT /:id',
    'POST /:id/baja',
    'POST /dotaciones',
    'POST /dotaciones/:periodo/anular',
  ],
  'invoice-extractor.routes.ts': [
    'POST /extract',
    'PUT /:id',
    'POST /:id/confirm',
  ],
  'legalConfig.routes.ts': [
    'PUT /',
    'PUT /logo',
    'DELETE /logo',
  ],
  'movements.routes.ts': [
    'POST /',
    'PATCH /:id',
    'DELETE /:id',
  ],
  'nominas.routes.ts': [
    'POST /',
    'POST /resumen',
    'POST /importar/subidas',
    'DELETE /importar/subidas/:subidaId',
    'POST /importar',
    'POST /periodos/:ejercicio/:mes/contabilizar',
    'POST /periodos/:ejercicio/:mes/anular',
    'POST /periodos/:ejercicio/:mes/pago',
    'POST /periodos/:ejercicio/:mes/pago/anular',
    'POST /periodos/:ejercicio/:mes/documentos',
    'DELETE /documentos/:documentoId',
    'PUT /seguros-sociales/:ejercicio/:mes',
    'POST /seguros-sociales/:ejercicio/:mes/pago',
    'POST /seguros-sociales/:ejercicio/:mes/pago/anular',
    'POST /retenciones/:ejercicio/:periodo/pago',
    'POST /retenciones/:ejercicio/:periodo/pago/anular',
    'PUT /:id',
    'DELETE /:id',
  ],
  'periodos.routes.ts': [
    'PUT /:mes/estado',
    'POST /cierre',
    'DELETE /cierre',
    'POST /cierre/aplicacion-resultado',
    'DELETE /cierre/aplicacion-resultado',
  ],
  'planContable.routes.ts': [
    'POST /subcuentas',
    'POST /subcuentas/gasto-rapido',
    'PUT /subcuentas/:id',
    'DELETE /subcuentas/:id',
  ],
  'productos.routes.ts': [
    'POST /familias',
    'PATCH /familias/:familiaId',
    'DELETE /familias/:familiaId',
    'POST /importar',
    'POST /',
    'PUT /:id',
    'DELETE /:id',
  ],
  'proveedores.routes.ts': [
    'POST /',
    'PUT /:id',
    'PATCH /:id',
    'DELETE /:id',
    'POST /:supplierId/contacts',
    'PUT /:supplierId/contacts/:contactId',
    'DELETE /:supplierId/contacts/:contactId',
    'POST /:supplierId/bank-accounts',
    'PUT /:supplierId/bank-accounts/:accountId',
    'PUT /:supplierId/bank-accounts/:accountId/set-principal',
    'DELETE /:supplierId/bank-accounts/:accountId',
  ],
  'puestaEnMarcha.routes.ts': [
    'POST /subidas',
    'DELETE /subidas/:subidaId',
    'POST /apertura',
    'DELETE /apertura',
    'POST /diario',
    'DELETE /diario',
    'POST /comparativo',
    'DELETE /comparativo/:ejercicio',
    'POST /plan',
    'POST /plan/enlazar',
  ],
  'registroMercantil.routes.ts': [
    'POST /fiscal-years/:fyId/close',
    'PUT /fiscal-years/:fyId/fechas-cuentas',
    'POST /fiscal-years/:fyId/books/generate',
    'POST /fiscal-years/:fyId/legalization-package',
    'PATCH /legalization-packages/:packageId',
    'POST /legalization-packages/:packageId/diligence',
    'POST /fiscal-years/:fyId/annual-accounts/generate',
    'PUT /fiscal-years/:fyId/memoria',
    'POST /annual-accounts/:id/filing',
    'POST /annual-accounts/:id/forzar-lista',
    'POST /annual-accounts/:id/resolution',
  ],
  'reglasContables.routes.ts': [
    'PUT /longitud-subcuentas',
    'PUT /',
  ],
  'series.routes.ts': [
    'POST /',
    'PUT /:id',
  ],
  'treasury.routes.ts': [
    'POST /bank-accounts',
    'PUT /bank-accounts/:accountId/subcuenta',
    'POST /bank-accounts/:accountId/statements',
    'POST /bank-accounts/:accountId/statements/archivo',
    'POST /movements/:movementId/reconcile',
    'POST /movements/:movementId/unreconcile',
    'POST /categorias',
    'PATCH /categorias/:categoriaId',
    'DELETE /categorias/:categoriaId',
    'PUT /movimientos/:movementId/categoria',
    'POST /movimientos/:movementId/similares',
    'PUT /movimientos/:movementId/ignorado',
    'PUT /movimientos/:movementId/desglose',
    'DELETE /movimientos/:movementId/desglose',
  ],
  'usuariosEmpresa.routes.ts': [
    'POST /',
    'PUT /:userId',
    'POST /:userId/contrasena-provisional',
    'DELETE /:userId',
  ],
  'verifactu.routes.ts': [
    'POST /envios/reintentar',
    'POST /facturas/:facturaId/subsanar',
    'PUT /exclusion',
    'PUT /certificado',
    'DELETE /certificado',
    'POST /certificado/probar',
  ],
};

interface Ruta {
  clave: string;
  /** Lleva authorize() en la propia ruta. */
  conPermiso: boolean;
  /** Sin authorize, pero con el corte propio (Carmen). */
  conCortePropio: boolean;
  /** No se corta: pide un permiso de lectura o va marcada con soloCalculo(). */
  pasa: boolean;
}

/** Ficheros de rutas montados bajo /companies/:companyId, mas el Registro Mercantil (empresa del recurso). */
function ficherosDeEmpresa(): string[] {
  const indice = leer('index.ts');
  const importados = new Map<string, string>();
  for (const m of indice.matchAll(/import\s+(?:\{\s*(\w+)\s*\}|(\w+))\s+from\s+'\.\/([\w.-]+)'/g)) importados.set(m[1] ?? m[2], `${m[3]}.ts`);
  const ficheros = new Set<string>(['registroMercantil.routes.ts']);
  for (const m of indice.matchAll(/scoped\.use\(\s*'[^']*',\s*(\w+)\s*\)/g)) {
    const fichero = importados.get(m[1]);
    if (fichero) ficheros.add(fichero);
  }
  return [...ficheros].sort();
}

/** Permisos de authorize(...) en el trozo de una ruta; resuelve authorize(...LISTA) con la constante del fichero. */
function permisosDe(trozo: string, codigo: string): string[] {
  const a = /authorize\(([^)]*)\)/.exec(trozo);
  if (!a) return [];
  const lista = /\.\.\.(\w+)/.exec(a[1]);
  const origen = lista ? (new RegExp(`const ${lista[1]}\\s*=\\s*\\[([^\\]]*)\\]`).exec(codigo)?.[1] ?? '') : a[1];
  return [...origen.matchAll(/'([^']+)'/g)].map((p) => p[1]);
}

function rutasDeEscritura(): Ruta[] {
  const rutas: Ruta[] = [];
  for (const fichero of ficherosDeEmpresa()) {
    const codigo = leer(fichero);
    for (const m of codigo.matchAll(/\b\w+\.(post|put|patch|delete)\(\s*'([^']*)'([\s\S]*?)\);/g)) {
      const permisos = permisosDe(m[3], codigo);
      rutas.push({
        clave: `${fichero} ${m[1].toUpperCase()} ${m[2]}`,
        conPermiso: m[3].includes('authorize('),
        conCortePropio: m[3].includes('soloConsultaSiDesactivada'),
        pasa: m[3].includes('soloCalculo(') || permisos.some((p) => p.endsWith(':read')),
      });
    }
  }
  return rutas;
}

const clavesEscribe = Object.entries(ESCRIBE).flatMap(([fichero, rutas]) => rutas.map((r) => `${fichero} ${r}`));

describe('empresa desactivada: clasificacion de las rutas de escritura', () => {
  const rutas = rutasDeEscritura();

  it('la lectura de las rutas funciona (no se queda en cero ni repite claves)', () => {
    expect(rutas.length).toBeGreaterThan(200);
    const claves = rutas.map((r) => r.clave);
    expect(claves.filter((c, i) => claves.indexOf(c) !== i)).toEqual([]);
  });

  it('todo fichero de rutas esta bajo empresa o apuntado como de fuera, con su motivo', () => {
    const deEmpresa = new Set(ficherosDeEmpresa());
    const todos = readdirSync(DIR_RUTAS).filter((f) => f.endsWith('.ts') && f !== 'index.ts');
    expect(todos.filter((f) => !deEmpresa.has(f) && !(f in FUERA_DE_EMPRESA))).toEqual([]);
    expect(Object.keys(FUERA_DE_EMPRESA).filter((f) => deEmpresa.has(f) || !todos.includes(f))).toEqual([]);
  });

  it('cada ruta POST/PUT/PATCH/DELETE bajo empresa esta clasificada: escribe o solo calcula', () => {
    const clasificadas = new Set([...clavesEscribe, ...Object.keys(SOLO_CALCULO)]);
    expect(rutas.map((r) => r.clave).filter((c) => !clasificadas.has(c))).toEqual([]);
  });

  it('ninguna ruta esta en las dos listas, y las listas no nombran rutas que ya no existen', () => {
    const existentes = new Set(rutas.map((r) => r.clave));
    expect(clavesEscribe.filter((c) => c in SOLO_CALCULO)).toEqual([]);
    expect([...clavesEscribe, ...Object.keys(SOLO_CALCULO)].filter((c) => !existentes.has(c))).toEqual([]);
  });

  it('las que escriben se cortan: llevan authorize sin permiso de lectura ni soloCalculo, o el corte propio', () => {
    const escribe = new Set(clavesEscribe);
    const sinCorte = rutas.filter((r) => escribe.has(r.clave) && (r.pasa || !(r.conPermiso || r.conCortePropio))).map((r) => r.clave);
    expect(sinCorte).toEqual([]);
  });

  it('las de solo calculo no se cortan: piden un permiso de lectura o van con soloCalculo(authorize(...))', () => {
    const cortadas = rutas.filter((r) => r.clave in SOLO_CALCULO && !(r.pasa && r.conPermiso)).map((r) => r.clave);
    expect(cortadas).toEqual([]);
  });

  it('soloCalculo solo se usa en rutas apuntadas como de solo calculo', () => {
    const marcadas = ficherosDeEmpresa().flatMap((fichero) =>
      [...leer(fichero).matchAll(/\b\w+\.(get|post|put|patch|delete)\(\s*'([^']*)'([\s\S]*?)\);/g)]
        .filter((m) => m[3].includes('soloCalculo('))
        .map((m) => `${fichero} ${m[1].toUpperCase()} ${m[2]}`),
    );
    expect(marcadas.filter((c) => !(c in SOLO_CALCULO))).toEqual([]);
  });
});
