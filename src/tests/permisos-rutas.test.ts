// Cada authorize('x') de las rutas debe pedir un permiso del catalogo RBAC.
//
// Regresion: 30 rutas pedian permisos inexistentes ('contable' y 'admin', que son
// nombres de ROL, y 'fiscal:*' / 'compras:*', que no estaban en el catalogo).
// Ningun rol los tiene, asi que solo el admin (comodin '*') pasaba: el rol
// contable recibia 403 en modelos fiscales, cierre contable y plan contable.
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { PERMISOS, PERMISOS_PERSONALIZABLES, areasDePerfil, cubrePermisos, permisosDeRoles, usuarioTienePermiso } from '../services/rbac.service';

const DIR_RUTAS = join(__dirname, '..', 'routes');

function permisosPedidosEnRutas(): Array<{ fichero: string; permiso: string }> {
  const pedidos: Array<{ fichero: string; permiso: string }> = [];
  for (const fichero of readdirSync(DIR_RUTAS).filter((f) => f.endsWith('.ts'))) {
    const codigo = readFileSync(join(DIR_RUTAS, fichero), 'utf-8');
    // authorize('a') o authorize('a', 'b'): se comprueba cada permiso.
    for (const m of codigo.matchAll(/authorize\(([^)]*)\)/g)) {
      for (const p of m[1].matchAll(/'([^']+)'/g)) pedidos.push({ fichero, permiso: p[1] });
    }
  }
  return pedidos;
}

/**
 * Rutas de escritura que pueden no llevar authorize(), con el motivo. Cualquier
 * otra ruta POST/PUT/PATCH/DELETE debe pedir un permiso.
 *
 * OJO (D31): el corte de «empresa desactivada: solo se puede consultar» lo hace
 * authorize(). Una excepcion nueva en esta lista, si la ruta cuelga de una
 * empresa, se queda SIN ese corte: tiene que llevar soloConsultaSiDesactivada
 * (como las tres de Carmen) y apuntarse en empresa-desactivada-rutas.test.ts.
 */
const ESCRITURA_SIN_PERMISO: Record<string, string> = {
  'auth.routes.ts POST /login': 'publica',
  'auth.routes.ts POST /dev-login': 'solo desarrollo local: NODE_ENV=development, ALLOW_INSECURE_DEV_AUTH=1 y fuera de Vercel',
  'auth.routes.ts POST /refresh': 'autenticada por el refresh token',
  'auth.routes.ts POST /logout': 'cerrar la propia sesion',
  'auth.routes.ts POST /cambiar-contrasena': 'cambia la contraseña propia; exige sesión y la contraseña actual',
  'chatAssistant.routes.ts POST /': 'consulta al asistente; el permiso se comprueba por intencion',
  'chatAssistant.routes.ts POST /mensajes/:id/valoracion': 'valora una respuesta propia (empresa + usuario)',
  'chatAssistant.routes.ts DELETE /:sessionId': 'borra una conversacion propia (empresa + usuario)',
};

function rutasEscrituraSinAuthorize(): string[] {
  const sin: string[] = [];
  for (const fichero of readdirSync(DIR_RUTAS).filter((f) => f.endsWith('.ts'))) {
    const codigo = readFileSync(join(DIR_RUTAS, fichero), 'utf-8');
    // router.<metodo>('<ruta>', ...middlewares...): basta con mirar hasta el cierre de la llamada.
    for (const m of codigo.matchAll(/\b\w+\.(post|put|patch|delete)\(\s*'([^']*)'([\s\S]*?)\);/g)) {
      const protegidoPorFichero = /\.use\(\s*authorize\(/.test(codigo);
      if (!m[3].includes('authorize(') && !protegidoPorFichero) sin.push(`${fichero} ${m[1].toUpperCase()} ${m[2]}`);
    }
  }
  return sin;
}

describe('permisos que exigen las rutas', () => {
  it('toda ruta de escritura pide un permiso (salvo excepciones justificadas)', () => {
    const sinPermiso = rutasEscrituraSinAuthorize().filter((r) => !(r in ESCRITURA_SIN_PERMISO));
    expect(sinPermiso).toEqual([]);
  });

  it('todos existen en el catalogo RBAC', () => {
    const catalogo = new Set(PERMISOS.map((p) => p.code));
    const inexistentes = permisosPedidosEnRutas().filter((p) => !catalogo.has(p.permiso));
    expect(inexistentes).toEqual([]);
  });

  it('el rol contable puede trabajar con impuestos, compras y contabilidad', () => {
    const contable = permisosDeRoles(['contable']);
    for (const p of ['impuestos:read', 'impuestos:write', 'compras:read', 'compras:write', 'contabilidad:write']) {
      expect(usuarioTienePermiso(contable, p)).toBe(true);
    }
  });

  it('authorize con varios permisos deja pasar a quien tenga uno de ellos', () => {
    const { authorize } = jest.requireActual('../middleware/authorize.middleware') as typeof import('../middleware/authorize.middleware');
    const pasa = (roles: string[]) => {
      const next = jest.fn();
      authorize('compras:write', 'ventas:write')({ user: { roles } } as never, {} as never, next);
      return next.mock.calls[0][0] === undefined;
    };
    expect(pasa(['ventas'])).toBe(true);
    expect(pasa(['contable'])).toBe(true);
    expect(pasa(['solo-lectura'])).toBe(false);
  });

  it('el rol solo_lectura de la BD tiene los mismos permisos que solo-lectura', () => {
    expect(permisosDeRoles(['solo_lectura']).sort()).toEqual(permisosDeRoles(['solo-lectura']).sort());
    expect(permisosDeRoles(['solo_lectura'])).toContain('tesoreria:read');
  });

  it('nominas: solo admin y contable (datos salariales y personales)', () => {
    for (const p of ['nominas:read', 'nominas:write']) {
      expect(usuarioTienePermiso(permisosDeRoles(['admin']), p)).toBe(true);
      expect(usuarioTienePermiso(permisosDeRoles(['contable']), p)).toBe(true);
      for (const rol of ['ventas', 'tesoreria', 'solo-lectura', 'solo_lectura']) expect(usuarioTienePermiso(permisosDeRoles([rol]), p)).toBe(false);
    }
  });

  it('ventas: solo lo suyo (sin sueldos, compras, informes ni tesoreria)', () => {
    expect(permisosDeRoles(['ventas']).sort()).toEqual(['ventas:read', 'ventas:write']);
    // Las rutas por las que se veian el coste de personal o los datos de otras areas.
    const abiertas = ['accounting-closure', 'accounting-engine', 'archivo', 'chart-of-accounts', 'compras', 'cuadreBancos', 'expense-invoices', 'fiscalYears', 'informesContables', 'inmovilizado', 'nominas', 'periodos', 'planContable', 'proveedores', 'puestaEnMarcha', 'registroMercantil'].flatMap((f) => {
      const codigo = readFileSync(join(DIR_RUTAS, `${f}.routes.ts`), 'utf-8');
      const pedidos = [...codigo.matchAll(/authorize\(([^)]*)\)/g)].map((m) => [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]));
      expect(`${f}: ${pedidos.length > 0}`).toBe(`${f}: true`);
      return pedidos.filter((lista) => lista.some((p) => usuarioTienePermiso(permisosDeRoles(['ventas']), p))).map((lista) => `${f}: ${lista.join(', ')}`);
    });
    expect(abiertas).toEqual([]);
  });

  it('toda ruta de nominas y trabajadores pide un permiso de nominas', () => {
    for (const fichero of ['nominas.routes.ts', 'empleados.routes.ts']) {
      const codigo = readFileSync(join(DIR_RUTAS, fichero), 'utf-8');
      const rutas = [...codigo.matchAll(/\brouter\.(get|post|put|patch|delete)\(\s*'([^']*)'([\s\S]*?)\);/g)];
      expect(rutas.length).toBeGreaterThan(0);
      for (const m of rutas) expect(`${m[1]} ${m[2]}: ${/authorize\('nominas:(read|write)'\)/.test(m[3])}`).toBe(`${m[1]} ${m[2]}: true`);
    }
  });

  it('lecturas de compras: basta con compras:read o contabilidad:read', () => {
    const { authorize } = jest.requireActual('../middleware/authorize.middleware') as typeof import('../middleware/authorize.middleware');
    const error = (roles: string[]) => {
      const next = jest.fn();
      authorize('compras:read', 'contabilidad:read')({ user: { roles } } as never, {} as never, next);
      return next.mock.calls[0][0] as { statusCode?: number } | undefined;
    };
    expect(error(['ventas'])?.statusCode).toBe(403); // ventas solo ve lo suyo
    expect(error(['solo-lectura'])).toBeUndefined();
    expect(error(['contable'])).toBeUndefined();
    expect(error(['admin'])).toBeUndefined();
    expect(error([])?.statusCode).toBe(403);
  });

  it('las lecturas de compras, gastos y proveedores piden compras:read o contabilidad:read', () => {
    for (const fichero of ['expense-invoices.routes.ts', 'compras.routes.ts', 'proveedores.routes.ts']) {
      const codigo = readFileSync(join(DIR_RUTAS, fichero), 'utf-8');
      for (const m of codigo.matchAll(/\brouter\.get\(\s*'([^']*)'([\s\S]*?)\);/g)) {
        expect(`${fichero} GET ${m[1]}: ${m[2].includes("authorize('compras:read', 'contabilidad:read')")}`).toBe(`${fichero} GET ${m[1]}: true`);
      }
    }
  });

  it('solo-lectura lee compras pero no escribe', () => {
    const lectura = permisosDeRoles(['solo-lectura']);
    expect(usuarioTienePermiso(lectura, 'compras:read')).toBe(true);
    expect(usuarioTienePermiso(lectura, 'compras:write')).toBe(false);
  });
});

// --- Decisiones del propietario sobre quien hace que (bloque 5) ---

/** Permisos que pide authorize() en la ruta `METODO /ruta` del fichero (null si la ruta no existe). */
function permisosDeRuta(fichero: string, metodo: string, ruta: string): string[] | null {
  const codigo = readFileSync(join(DIR_RUTAS, fichero), 'utf-8');
  for (const m of codigo.matchAll(/\brouter\.(get|post|put|patch|delete)\(\s*'([^']*)'([\s\S]*?)\);/g)) {
    if (m[1] !== metodo.toLowerCase() || m[2] !== ruta) continue;
    const a = /authorize\(([^)]*)\)/.exec(m[3]);
    return a ? [...a[1].matchAll(/'([^']+)'/g)].map((p) => p[1]) : [];
  }
  return null;
}

/** ¿Pasa authorize() con estos permisos un usuario con ese rol fijo de empresa? */
const rolPasa = (rol: string, necesarios: string[]) => cubrePermisos(permisosDeRoles([rol]), necesarios);

describe('reglas de permisos del propietario', () => {
  // Dar de alta o cambiar una cuenta bancaria (y la subcuenta 572 a la que va) es del administrador.
  const CUENTAS_BANCARIAS: Array<[string, string, string]> = [
    ['treasury.routes.ts', 'POST', '/bank-accounts'],
    ['treasury.routes.ts', 'PUT', '/bank-accounts/:accountId/subcuenta'],
    ['bancos.routes.ts', 'POST', '/cuentas'],
  ];

  it.each(CUENTAS_BANCARIAS)('%s %s %s: solo el administrador de la empresa', (fichero, metodo, ruta) => {
    const permisos = permisosDeRuta(fichero, metodo, ruta);
    expect(permisos).toEqual(['admin:empresa']);
    expect(rolPasa('admin', permisos!)).toBe(true);
    for (const rol of ['contable', 'ventas', 'solo-lectura']) expect(rolPasa(rol, permisos!)).toBe(false);
  });

  // El contable importa extractos y concilia (tesoreria:write), pero no da de alta cuentas.
  const EXTRACTOS_Y_CONCILIACION: Array<[string, string, string]> = [
    ['treasury.routes.ts', 'POST', '/bank-accounts/:accountId/statements'],
    ['treasury.routes.ts', 'POST', '/bank-accounts/:accountId/statements/archivo'],
    ['treasury.routes.ts', 'POST', '/movements/:movementId/reconcile'],
    ['bancos.routes.ts', 'POST', '/cuentas/:cuentaId/importar-csv'],
    ['bancos.routes.ts', 'POST', '/movimientos/:movId/conciliar-factura'],
    ['bancos.routes.ts', 'POST', '/movimientos/:movId/conciliar-cuenta'],
    ['bancos.routes.ts', 'POST', '/movimientos/:movId/desconciliar-cuenta'],
    ['conciliacion.routes.ts', 'POST', '/proponer'],
  ];

  it.each(EXTRACTOS_Y_CONCILIACION)('%s %s %s: el contable puede (tesoreria:write)', (fichero, metodo, ruta) => {
    const permisos = permisosDeRuta(fichero, metodo, ruta);
    expect(permisos).toEqual(['tesoreria:write']);
    expect(rolPasa('contable', permisos!)).toBe(true);
    for (const rol of ['ventas', 'solo-lectura']) expect(rolPasa(rol, permisos!)).toBe(false);
  });

  it('el perfil contable sale con Tesorería en «Modificar»', () => {
    expect(areasDePerfil('contable')?.tesoreria).toBe('modificar');
  });

  // Cerrar el ejercicio (traspaso de saldos) y deshacer el cierre: solo el administrador.
  it.each([['POST'], ['DELETE']])('periodos.routes.ts %s /cierre: solo el administrador de la empresa', (metodo) => {
    const permisos = permisosDeRuta('periodos.routes.ts', metodo, '/cierre');
    expect(permisos).toEqual(['admin:empresa']);
    expect(rolPasa('admin', permisos!)).toBe(true);
    for (const rol of ['contable', 'ventas', 'solo-lectura']) expect(rolPasa(rol, permisos!)).toBe(false);
  });

  it('la vista previa del cierre la sigue viendo quien lee la contabilidad', () => {
    expect(permisosDeRuta('periodos.routes.ts', 'GET', '/cierre')).toEqual(['contabilidad:read']);
  });

  // Datos de la empresa (legal-config): los cambia solo el administrador; leerlos, cualquiera con acceso.
  it('legalConfig.routes.ts PUT /: solo el administrador de la empresa', () => {
    const permisos = permisosDeRuta('legalConfig.routes.ts', 'PUT', '/');
    expect(permisos).toEqual(['admin:empresa']);
    expect(rolPasa('admin', permisos!)).toBe(true);
    for (const rol of ['contable', 'ventas', 'solo-lectura']) expect(rolPasa(rol, permisos!)).toBe(false);
    expect(permisosDeRuta('legalConfig.routes.ts', 'GET', '/')).toEqual([]);
  });

  // authorize() con varios permisos deja pasar a quien tenga UNO. Mezclar 'admin:global'
  // con otro haria que el comodin '*' del perfil Administrador de empresa lo cubriera
  // (la exclusividad solo se aplica con 'admin:global' pedido solo); mezclar
  // 'admin:empresa' con un permiso de area dejaria entrar a quien tenga esa area.
  it('ningun authorize() mezcla admin:global ni admin:empresa con otros permisos', () => {
    const porRuta = new Map<string, Set<string>>();
    for (const fichero of readdirSync(DIR_RUTAS).filter((f) => f.endsWith('.ts'))) {
      const codigo = readFileSync(join(DIR_RUTAS, fichero), 'utf-8');
      for (const m of codigo.matchAll(/authorize\(([^)]*)\)/g)) {
        const permisos = [...m[1].matchAll(/'([^']+)'/g)].map((p) => p[1]);
        if (permisos.length > 1) porRuta.set(`${fichero}: ${permisos.join(', ')}`, new Set(permisos));
      }
    }
    const mezclas = [...porRuta].filter(([, p]) => p.has('admin:global') || p.has('admin:empresa')).map(([k]) => k);
    expect(mezclas).toEqual([]);
    // Por que importa: el Administrador de empresa ('*') no pasa 'admin:global' solo, pero si mezclado.
    expect(cubrePermisos(['*'], ['admin:global'])).toBe(false);
    expect(cubrePermisos(['*'], ['admin:global', 'contabilidad:read'])).toBe(true);
  });

  it('el alta de cuentas bancarias no se puede dar en un acceso a medida', () => {
    expect(PERMISOS_PERSONALIZABLES.has('admin:empresa')).toBe(false);
  });
});
