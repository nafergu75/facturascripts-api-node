/**
 * Bloque 7, tanda C (C4): /cuentas-linea por perfil, con la app REAL (token, sesion leida
 * de la BD, empresa de la ruta, authorize y el permiso fino por tipo). Necesita MySQL.
 *
 * «Las cuatro combinaciones» son tipo (gasto | venta-servicio) x accion (leer | crear):
 * filas 1, 2, 10 y 11. La tabla las cruza ademas con las cuatro rutas, con las cuentas de
 * uso contable y con ocho perfiles: los cuatro fijos y cuatro accesos a medida que separan
 * las combinaciones (Compras Ver, Compras Modificar, Ventas Ver y uno que no entra en nada).
 *
 * Cada celda es el estado exacto y, en los 403, la capa que lo da:
 *   A = authorize (la lista entera de la ruta)   F = permiso fino del tipo   U = cuenta de uso contable
 * Motivo: hasta la PR #22 el perfil Ventas tenia contabilidad:read y LEIA las cuentas de
 * gasto (la 640 de sueldos incluida); ningun test con el perfil real lo fijaba.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import { hashPassword } from '../utils/password';

function hostDeLaBd(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}
const BD_DE_PRUEBAS = process.env.CI === 'true' || ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostDeLaBd());
const describeBd = BD_DE_PRUEBAS ? describe : describe.skip;

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const CONTRASENA = randomBytes(18).toString('base64url');

type Perfil = 'admin' | 'contable' | 'ventas' | 'solo_lectura' | 'compras_ver' | 'compras_mod' | 'ventas_ver' | 'tesoreria';
const PERFILES: Perfil[] = ['admin', 'contable', 'ventas', 'solo_lectura', 'compras_ver', 'compras_mod', 'ventas_ver', 'tesoreria'];
/** Accesos a medida: perfil base «contable» y la lista que lo recorta. */
const A_MEDIDA: Partial<Record<Perfil, string[]>> = {
  compras_ver: ['compras:read'],
  compras_mod: ['compras:read', 'compras:write'],
  ventas_ver: ['ventas:read'],
  tesoreria: ['tesoreria:read'],
};

// Lo que el servidor dice en `details.permisos` de cada 403. Escrito aqui a mano (no importado)
// para que un cambio en las listas del servidor ponga la tabla en rojo.
const LEER = ['compras:read', 'compras:write', 'ventas:read', 'ventas:write', 'contabilidad:read', 'contabilidad:write'];
const CREAR = ['compras:write', 'ventas:write', 'contabilidad:write'];
type Tipo = 'gasto' | 'venta' | 'servicio';
const FINO: Record<Tipo, { GET: string[]; POST: string[] }> = {
  gasto: { GET: ['compras:read', 'compras:write', 'contabilidad:read', 'contabilidad:write'], POST: ['compras:write', 'contabilidad:write'] },
  venta: { GET: ['ventas:read', 'ventas:write', 'contabilidad:read', 'contabilidad:write'], POST: ['ventas:write', 'contabilidad:write'] },
  servicio: { GET: ['ventas:read', 'ventas:write', 'contabilidad:read', 'contabilidad:write'], POST: ['ventas:write', 'contabilidad:write'] },
};

let E: string; // empresa de los ocho perfiles
let B: string; // otra empresa, con su propio administrador
const token: Partial<Record<Perfil | 'adminB', string>> = {};
const userId: Partial<Record<Perfil | 'adminB', string>> = {};

type Quien = Perfil | 'adminB';
const get = (quien: Quien, ruta: string, empresa = E) => request(app).get(`/companies/${empresa}/cuentas-linea${ruta}`).set('Authorization', `Bearer ${token[quien]}`);
const post = (quien: Quien, cuerpo: Record<string, unknown>, empresa = E) =>
  request(app).post(`/companies/${empresa}/cuentas-linea`).set('Authorization', `Bearer ${token[quien]}`).send(cuerpo);

const igual = (a: unknown, b: string[]) => Array.isArray(a) && a.length === b.length && b.every((p, i) => a[i] === p);

/** Estado y, si es 403, la capa que lo ha dado segun `details` (A, F o U; «?» + lo recibido si no cuadra con ninguna). */
function celda(r: { status: number; body: { details?: { permisos?: unknown; campo?: unknown } } }, metodo: 'GET' | 'POST', tipo: Tipo | null): string {
  if (r.status !== 403) return String(r.status);
  const d = r.body?.details ?? {};
  if (d.campo === 'madre' && igual(d.permisos, ['contabilidad:write'])) return '403U';
  if (d.campo === undefined && igual(d.permisos, metodo === 'GET' ? LEER : CREAR)) return '403A';
  if (d.campo === undefined && tipo && igual(d.permisos, FINO[tipo][metodo])) return '403F';
  return `403?${JSON.stringify(d)}`;
}

const porPerfil = (valores: string[]) => Object.fromEntries(PERFILES.map((p, i) => [p, valores[i]]));
const fila = (texto: string) => {
  const v = texto.trim().split(/\s+/);
  if (v.length !== PERFILES.length) throw new Error(`fila mal escrita: ${texto}`);
  return porPerfil(v);
};

// ---------------------------------------------------------------------------
// LECTURAS (filas 1 a 9 del mapa). Van antes que las altas: la empresa nace sin plan.
// ---------------------------------------------------------------------------
//                                                             admin cont  ventas lect  c_ver c_mod v_ver tesor
const LECTURAS: Array<[string, string, Tipo | null, string]> = [
  ['1. GET ?tipo=gasto  (LEER GASTO)', '?tipo=gasto', 'gasto', '200 200 403F 200 200 200 403F 403A'],
  ['2. GET ?tipo=venta  (LEER VENTA)', '?tipo=venta', 'venta', '200 200 200 200 403F 403F 200 403A'],
  ['3. GET ?tipo=servicio', '?tipo=servicio', 'servicio', '200 200 200 200 403F 403F 200 403A'],
  ['2b. GET ?tipo=venta&rectificativa=1', '?tipo=venta&rectificativa=1', 'venta', '200 200 200 200 403F 403F 200 403A'],
  ['4. GET /nombres?tipo=gasto&codigos=640', '/nombres?tipo=gasto&codigos=640', 'gasto', '200 200 403F 200 200 200 403F 403A'],
  ['5. GET /nombres?tipo=venta&codigos=708', '/nombres?tipo=venta&codigos=708', 'venta', '200 200 200 200 403F 403F 200 403A'],
  ['6. GET /siguiente?tipo=gasto&madre=628', '/siguiente?tipo=gasto&madre=628', 'gasto', '200 200 403F 200 200 200 403F 403A'],
  ['7. GET /siguiente?tipo=venta&madre=700', '/siguiente?tipo=venta&madre=700', 'venta', '200 200 200 200 403F 403F 200 403A'],
  ['8. GET /siguiente?tipo=gasto&madre=640 (uso contable)', '/siguiente?tipo=gasto&madre=640', 'gasto', '200 200 403F 403U 403U 403U 403F 403A'],
  ['9. GET /siguiente?tipo=venta&madre=708 (uso contable)', '/siguiente?tipo=venta&madre=708', 'venta', '200 200 403U 403U 403F 403F 403U 403A'],
  ['GET sin tipo: 400 para quien pasa authorize, 403 para el resto', '', null, '400 400 400 400 400 400 400 403A'],
];

// ---------------------------------------------------------------------------
// ALTAS (filas 10 a 14 del mapa)
// ---------------------------------------------------------------------------
//                                                             admin cont  ventas lect  c_ver c_mod v_ver tesor
const ALTAS: Array<[string, Record<string, unknown>, Tipo | null, string]> = [
  ['10. POST gasto bajo 628  (CREAR GASTO)', { tipo: 'gasto', madre: '628' }, 'gasto', '201 201 403F 403A 403A 201 403A 403A'],
  ['11. POST venta bajo 700  (CREAR VENTA)', { tipo: 'venta', madre: '700' }, 'venta', '201 201 201 403A 403A 403F 403A 403A'],
  ['11b. POST servicio bajo 705', { tipo: 'servicio', madre: '705' }, 'servicio', '201 201 201 403A 403A 403F 403A 403A'],
  ['12. POST gasto bajo 640 (uso contable)', { tipo: 'gasto', madre: '640' }, 'gasto', '201 201 403F 403A 403A 403U 403A 403A'],
  ['13. POST venta bajo 708 (uso contable)', { tipo: 'venta', madre: '708' }, 'venta', '201 201 403U 403A 403A 403F 403A 403A'],
  ['14. POST gasto bajo 628 con codigo 6300099 (uso contable por el codigo)', { tipo: 'gasto', madre: '628', codigo: '6300099' }, 'gasto', '400 400 403F 403A 403A 403U 403A 403A'],
  ['POST con tipo «nomina»: 400 para quien pasa authorize, 403 para el resto', { tipo: 'nomina', madre: '640' }, null, '400 400 400 403A 403A 400 403A 403A'],
];

/** Lo unico que lleva cada cuenta de la lista: ni saldos, ni importes, ni notas del plan. */
const CAMPOS_CUENTA = ['codigo', 'crearSubcuenta', 'madre', 'nombre', 'propia'];
type Cuenta = { codigo: string; crearSubcuenta?: false };
type Listado = { tipo: string; porDefecto: string; longitud: number; cuentas: Cuenta[]; otras: Cuenta[] };
const codigos = (l: Cuenta[]) => l.map((c) => c.codigo);
const camposDe = (l: Listado) => [...new Set([...l.cuentas, ...l.otras].flatMap((c) => Object.keys(c)))].filter((k) => !CAMPOS_CUENTA.includes(k));

describeBd('cuentas-linea por perfil con la app real (bloque 7, C4)', () => {
  beforeAll(async () => {
    // Sin plan contable y sin clientes ni proveedores: la longitud de subcuentas es la de defecto (8).
    E = (await prisma.company.create({ data: { name: `C4 cuentas ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    B = (await prisma.company.create({ data: { name: `C4 otra ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    const hash = await hashPassword(CONTRASENA);
    const altas: Array<[Quien, string, 'admin' | 'contable' | 'ventas' | 'solo_lectura', string[] | undefined]> = [
      ...PERFILES.map((p): [Quien, string, 'admin', string[] | undefined] => [p, E, (A_MEDIDA[p] ? 'contable' : p) as 'admin', A_MEDIDA[p]]),
      ['adminB', B, 'admin', undefined],
    ];
    for (const [quien, empresa, role, medida] of altas) {
      const email = `c4-${quien.replace(/_/g, '')}-${SUFIJO}@test.local`;
      userId[quien] = (
        await prisma.user.create({
          data: { email, passwordHash: hash, memberships: { create: { companyId: empresa, role, ...(medida ? { permisosPersonalizados: medida } : {}) } } },
          select: { id: true },
        })
      ).id;
      token[quien] = (await authService.login({ email, password: CONTRASENA })).token;
    }
  }, 120_000);

  afterAll(async () => {
    const ids = Object.values(userId) as string[];
    const empresas = [E, B].filter(Boolean);
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: { in: ids } }, { companyId: { in: empresas } }] } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    // El plan no cuelga de Company (companyId suelto): sin esto quedarian cientos de filas huerfanas.
    await prisma.chartOfAccounts.deleteMany({ where: { companyId: { in: empresas } } });
    await prisma.company.deleteMany({ where: { id: { in: empresas } } });
  }, 120_000);

  describe('quien lee (antes de crear nada)', () => {
    it.each(LECTURAS)('%s', async (_nombre, ruta, tipo, esperado) => {
      const visto: string[] = [];
      for (const perfil of PERFILES) visto.push(celda(await get(perfil, ruta), 'GET', tipo));
      expect(porPerfil(visto)).toEqual(fila(esperado));
    });

    it('los 403 llevan el texto del tipo pedido («de gastos» / «de ventas») o el generico de authorize, y nunca datos', async () => {
      const ventasEnGasto = await get('ventas', '?tipo=gasto');
      expect(ventasEnGasto.body.message).toContain('ver cuentas de gastos');
      expect(ventasEnGasto.body.data).toBeUndefined();
      const comprasEnVenta = await get('compras_mod', '?tipo=venta');
      expect(comprasEnVenta.body.message).toContain('ver cuentas de ventas');
      expect(comprasEnVenta.body.data).toBeUndefined();
      const nada = await get('tesoreria', '?tipo=gasto');
      expect(nada.body.message).toContain('No tienes permiso para esto en esta empresa');
      expect(nada.body.data).toBeUndefined();
      const usoContable = await get('solo_lectura', '/siguiente?tipo=gasto&madre=640');
      expect(usoContable.body.message).toContain('uso contable');
      expect(usoContable.body.data).toBeUndefined();
    });
  });

  describe('que recibe cada uno al leer', () => {
    it('fila 1, gasto: la lista de gastos sin las de uso contable; la 608 y la 640, solo aparte y solo con Contabilidad «Modificar»', async () => {
      const otras: Record<string, unknown> = {};
      for (const perfil of ['admin', 'contable', 'solo_lectura', 'compras_ver', 'compras_mod'] as Perfil[]) {
        const l = (await get(perfil, '?tipo=gasto')).body.data as Listado;
        expect({ perfil, tipo: l.tipo, porDefecto: l.porDefecto, longitud: l.longitud }).toEqual({ perfil, tipo: 'gasto', porDefecto: '600', longitud: 8 });
        expect(codigos(l.cuentas)).toEqual(expect.arrayContaining(['600', '621', '628']));
        // Ni sueldos, ni Seguridad Social, ni amortizaciones, ni devoluciones en la lista principal de nadie.
        expect(codigos(l.cuentas).filter((c) => /^(606|608|609|61|630|64[0-5]|68|69)/.test(c))).toEqual([]);
        // Solo cuentas de gasto o de inmovilizado: ninguna de ventas, de bancos ni de terceros.
        expect([...codigos(l.cuentas), ...codigos(l.otras)].filter((c) => !/^(6|2[0-3])/.test(c))).toEqual([]);
        expect(camposDe(l)).toEqual([]);
        otras[perfil] = ['608', '640'].filter((c) => codigos(l.otras).includes(c)).join('+') || (l.otras.length === 0 ? 'vacia' : 'otra cosa');
      }
      expect(otras).toEqual({ admin: '608+640', contable: '608+640', solo_lectura: 'vacia', compras_ver: 'vacia', compras_mod: 'vacia' });
    });

    it('fila 2, venta: quien vende recibe solo cuentas 70x, sin saldos; la 706, la 708 y la 709, aparte y solo con Contabilidad «Modificar»', async () => {
      const otras: Record<string, unknown> = {};
      for (const perfil of ['admin', 'contable', 'ventas', 'solo_lectura', 'ventas_ver'] as Perfil[]) {
        const l = (await get(perfil, '?tipo=venta')).body.data as Listado;
        expect({ perfil, tipo: l.tipo, porDefecto: l.porDefecto, longitud: l.longitud }).toEqual({ perfil, tipo: 'venta', porDefecto: '700', longitud: 8 });
        expect(codigos(l.cuentas)).toEqual(expect.arrayContaining(['700', '705']));
        expect(codigos(l.cuentas).filter((c) => /^(706|708|709)/.test(c))).toEqual([]);
        // Un perfil de Ventas no recibe por aqui ninguna cuenta de gasto (grupo 6) ni nada que no sea 70x.
        expect([...codigos(l.cuentas), ...codigos(l.otras)].filter((c) => !c.startsWith('70'))).toEqual([]);
        expect(camposDe(l)).toEqual([]);
        otras[perfil] = ['706', '708', '709'].filter((c) => codigos(l.otras).includes(c)).join('+') || (l.otras.length === 0 ? 'vacia' : 'otra cosa');
      }
      expect(otras).toEqual({ admin: '706+708+709', contable: '706+708+709', ventas: 'vacia', solo_lectura: 'vacia', ventas_ver: 'vacia' });
    });

    it('fila 3, servicio: solo la 705 y las suyas, sin lista aparte para nadie', async () => {
      for (const perfil of ['admin', 'contable', 'ventas', 'solo_lectura', 'ventas_ver'] as Perfil[]) {
        const l = (await get(perfil, '?tipo=servicio')).body.data as Listado;
        expect({ perfil, tipo: l.tipo, porDefecto: l.porDefecto, otras: l.otras }).toEqual({ perfil, tipo: 'servicio', porDefecto: '705', otras: [] });
        expect(codigos(l.cuentas)).toContain('705');
        expect(codigos(l.cuentas).filter((c) => !c.startsWith('705'))).toEqual([]);
      }
    });

    it('fila 2b, rectificativa de venta: la 708 entra en la lista de quien puede hacerla; sin Contabilidad «Modificar», marcada para no colgarle subcuentas', async () => {
      const visto: Record<string, unknown> = {};
      for (const perfil of ['admin', 'contable', 'ventas', 'solo_lectura', 'ventas_ver'] as Perfil[]) {
        const l = (await get(perfil, '?tipo=venta&rectificativa=1')).body.data as Listado;
        const c708 = l.cuentas.find((c) => c.codigo === '708');
        const c700 = l.cuentas.find((c) => c.codigo === '700');
        expect(c700).toBeDefined();
        expect(c700!.crearSubcuenta).toBeUndefined();
        visto[perfil] = {
          en708: !c708 ? 'no esta' : c708.crearSubcuenta === false ? 'sin subcuentas' : 'entera',
          aparte: codigos(l.otras).filter((c) => /^(706|708|709)$/.test(c)).length,
          otras: l.otras.length,
        };
      }
      expect(visto).toEqual({
        admin: { en708: 'entera', aparte: 0, otras: 0 },
        contable: { en708: 'entera', aparte: 0, otras: 0 },
        ventas: { en708: 'sin subcuentas', aparte: 0, otras: 0 },
        // Ver ventas no es hacer rectificativas: ni en la lista ni aparte.
        solo_lectura: { en708: 'no esta', aparte: 0, otras: 0 },
        ventas_ver: { en708: 'no esta', aparte: 0, otras: 0 },
      });
    });

    it('filas 4 y 5, /nombres: el nombre suelto de la 640 (gasto) o la 708 (venta), y solo de las cuentas del tipo pedido', async () => {
      for (const perfil of ['admin', 'contable', 'solo_lectura', 'compras_ver', 'compras_mod'] as Perfil[]) {
        // La 700 es de ventas: pedida como gasto no se devuelve.
        const r = await get(perfil, '/nombres?tipo=gasto&codigos=640,700');
        expect(r.body.data).toEqual([{ codigo: '640', nombre: expect.stringMatching(/Sueldos/) }]);
      }
      for (const perfil of ['admin', 'contable', 'ventas', 'solo_lectura', 'ventas_ver'] as Perfil[]) {
        // Quien vende no saca por aqui el nombre de una cuenta de gasto: la 640 se descarta.
        const r = await get(perfil, '/nombres?tipo=venta&codigos=708,640');
        expect(r.body.data).toEqual([{ codigo: '708', nombre: expect.any(String) }]);
      }
    });

    it('filas 6 y 7, /siguiente: el primer codigo libre de 8 digitos bajo la madre', async () => {
      for (const perfil of ['admin', 'contable', 'solo_lectura', 'compras_ver', 'compras_mod'] as Perfil[]) {
        const d = (await get(perfil, '/siguiente?tipo=gasto&madre=628')).body.data;
        expect(d).toEqual({ tipo: 'gasto', madre: '628', nombreMadre: expect.any(String), longitud: 8, codigo: '62800001' });
      }
      for (const perfil of ['admin', 'contable', 'ventas', 'solo_lectura', 'ventas_ver'] as Perfil[]) {
        const d = (await get(perfil, '/siguiente?tipo=venta&madre=700')).body.data;
        expect(d).toEqual({ tipo: 'venta', madre: '700', nombreMadre: expect.any(String), longitud: 8, codigo: '70000001' });
      }
    });

    it('leer no escribe: tras todas las lecturas la empresa sigue sin plan contable', async () => {
      expect(await prisma.chartOfAccounts.count({ where: { companyId: E } })).toBe(0);
    });
  });

  describe('otra empresa: un usuario de A nunca obtiene 2xx en las cuentas de B', () => {
    it('control: el administrador de B si lee las suyas (la ruta de B funciona)', async () => {
      const r = await get('adminB', '?tipo=gasto', B);
      expect(r.status).toBe(200);
      expect(r.body.data.porDefecto).toBe('600');
    });

    it('los ocho perfiles de A, en las cuatro rutas de B: 403 y sin datos', async () => {
      const visto: Record<string, number[]> = {};
      for (const perfil of PERFILES) {
        const rs = [
          await get(perfil, '?tipo=gasto', B),
          await get(perfil, '?tipo=venta', B),
          await get(perfil, '/nombres?tipo=gasto&codigos=640', B),
          await get(perfil, '/siguiente?tipo=gasto&madre=628', B),
          await post(perfil, { tipo: 'gasto', madre: '628', nombre: `C4 intruso ${perfil}` }, B),
          await post(perfil, { tipo: 'venta', madre: '700', nombre: `C4 intruso venta ${perfil}` }, B),
        ];
        for (const r of rs) expect(r.body.data).toBeUndefined();
        visto[perfil] = rs.map((r) => r.status);
      }
      expect(visto).toEqual(Object.fromEntries(PERFILES.map((p) => [p, [403, 403, 403, 403, 403, 403]])));
      // Ni una fila en el plan de B ni una auditoria de alta: los POST no llegaron al servicio.
      expect(await prisma.chartOfAccounts.count({ where: { companyId: B } })).toBe(0);
      expect(await prisma.auditLog.count({ where: { companyId: B, action: 'CREATE_SUBCUENTA' } })).toBe(0);
    });

    it('y al reves: el administrador de B no lee ni crea en A', async () => {
      const lee = await get('adminB', '?tipo=venta', E);
      const crea = await post('adminB', { tipo: 'venta', madre: '700', nombre: 'C4 intruso de B' }, E);
      expect([lee.status, crea.status]).toEqual([403, 403]);
      expect(lee.body.data).toBeUndefined();
      expect(await prisma.chartOfAccounts.count({ where: { companyId: E, nombre: 'C4 intruso de B' } })).toBe(0);
    });
  });

  describe('quien crea', () => {
    it.each(ALTAS)('%s', async (nombreFila, cuerpo, tipo, esperado) => {
      const esperadoPorPerfil = fila(esperado);
      const marca = `C4 ${nombreFila.split(/[.\s]/)[0]} ${SUFIJO}`;
      const visto: string[] = [];
      for (const perfil of PERFILES) {
        const nombre = `${marca} ${perfil}`;
        const r = await post(perfil, { ...cuerpo, nombre });
        visto.push(celda(r, 'POST', tipo));
        if (r.status === 201) {
          const madre = String(cuerpo.madre);
          expect(r.body.data).toEqual({ id: expect.any(String), codigo: expect.stringMatching(new RegExp(`^${madre}\\d{5}$`)), nombre, madre, tipo: cuerpo.tipo });
          // El alta queda en la auditoria a nombre de quien la hizo y en su empresa.
          const rastro = await prisma.auditLog.findMany({ where: { resourceId: r.body.data.id, action: 'CREATE_SUBCUENTA' }, select: { userId: true, companyId: true, resourceType: true, meta: true } });
          expect(rastro).toEqual([{ userId: userId[perfil], companyId: E, resourceType: 'SUBCUENTA', meta: r.body.data }]);
        } else {
          expect(r.body.data).toBeUndefined();
        }
      }
      expect(porPerfil(visto)).toEqual(esperadoPorPerfil);
      // En la BD solo hay subcuenta de quien recibio 201: un 403 o un 400 no dejan nada escrito.
      const creadas = await prisma.chartOfAccounts.findMany({ where: { companyId: E, nombre: { startsWith: marca } }, select: { nombre: true, esPersonalizadaEmpresa: true } });
      expect(creadas.map((c) => c.nombre.slice(marca.length + 1)).sort()).toEqual(PERFILES.filter((p) => esperadoPorPerfil[p] === '201').sort());
      expect(creadas.every((c) => c.esPersonalizadaEmpresa)).toBe(true);
    });

    it('los 403 de crear dicen el tipo («crear cuentas de gastos» / «de ventas»)', async () => {
      const ventas = await post('ventas', { tipo: 'gasto', madre: '628', nombre: 'C4 no' });
      expect(ventas.body.message).toContain('crear cuentas de gastos');
      const compras = await post('compras_mod', { tipo: 'venta', madre: '700', nombre: 'C4 no' });
      expect(compras.body.message).toContain('crear cuentas de ventas');
    });
  });

  describe('despues de crear: cada uno ve en su lista solo las subcuentas de su tipo', () => {
    it('Ventas ve las subcuentas de venta creadas (700x, 705x) y ninguna de gasto; Compras, las de gasto y ninguna de venta', async () => {
      const ventas = (await get('ventas', '?tipo=venta')).body.data as Listado;
      const propiasVenta = (ventas.cuentas as Array<Cuenta & { propia: boolean }>).filter((c) => c.propia).map((c) => c.codigo);
      expect(propiasVenta.filter((c) => c.startsWith('700')).length).toBe(3); // admin, contable y ventas (fila 11)
      expect(propiasVenta.filter((c) => c.startsWith('705')).length).toBe(3); // fila 11b
      expect([...codigos(ventas.cuentas), ...codigos(ventas.otras)].filter((c) => !c.startsWith('70'))).toEqual([]);
      // Las subcuentas bajo la 708 (fila 13) no le llegan: son de uso contable.
      expect(codigos(ventas.cuentas).filter((c) => c.startsWith('708'))).toEqual([]);
      expect(ventas.otras).toEqual([]);

      const compras = (await get('compras_ver', '?tipo=gasto')).body.data as Listado;
      const propiasGasto = (compras.cuentas as Array<Cuenta & { propia: boolean }>).filter((c) => c.propia).map((c) => c.codigo);
      expect(propiasGasto.filter((c) => c.startsWith('628')).length).toBe(3); // admin, contable y compras_mod (fila 10)
      // Las subcuentas de sueldos (fila 12) no le llegan ni en la lista ni aparte.
      expect([...codigos(compras.cuentas), ...codigos(compras.otras)].filter((c) => c.startsWith('640'))).toEqual([]);
      expect([...codigos(compras.cuentas), ...codigos(compras.otras)].filter((c) => c.startsWith('70'))).toEqual([]);

      // Y el contable, que lleva la contabilidad, si ve aparte las subcuentas de sueldos creadas.
      const contable = (await get('contable', '?tipo=gasto')).body.data as Listado;
      expect(codigos(contable.otras).filter((c) => /^640\d{5}$/.test(c)).length).toBe(2);
      // Ventas sigue sin entrar en gastos despues de existir el plan.
      expect((await get('ventas', '?tipo=gasto')).status).toBe(403);
      expect((await get('ventas', '/nombres?tipo=gasto&codigos=64000001')).status).toBe(403);
    });
  });
});
