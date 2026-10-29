// Series que se crean solas (seriesSemilla.service), sin BD: una tabla
// InvoiceSeries en memoria con el unico (empresa, codigo), el upsert de Prisma
// y las transacciones (una detras de otra y deshaciendo lo hecho si fallan),
// y unas facturas (para las series historicas del lector y las proformas de la P).
// La prueba contra MySQL real esta en series-ceramica.db.test.ts y proformas-pabc.db.test.ts.
jest.mock('../config/database', () => {
  const { Prisma } = jest.requireActual('@prisma/client');
  type Fila = { companyId: string; codigo: string; descripcion: string; tipoDocumento: string; activa: boolean; porDefecto: boolean; plantilla: string | null };
  type Factura = { companyId: string; serie: string; origen: string | null; numero: number | null };
  const filas: Fila[] = [];
  const facturas: Factura[] = [];
  const clave = (w: { companyId_codigo: { companyId: string; codigo: string } }) => (f: Fila) =>
    f.companyId === w.companyId_codigo.companyId && f.codigo === w.companyId_codigo.codigo;
  // Filtro de Prisma sencillo: igualdad, { in: [...] } y NOT.
  const coincide = (f: Record<string, unknown>, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'NOT') return !coincide(f, v as Record<string, unknown>);
      if (v && typeof v === 'object' && 'in' in (v as object)) return (v as { in: unknown[] }).in.includes(f[k]);
      return f[k] === v;
    });
  const repetida = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the constraint: InvoiceSeries_companyId_codigo_key', { code: 'P2002', clientVersion: 'test' });
  let cola: Promise<unknown> = Promise.resolve();
  const prisma: Record<string, unknown> = {
    __filas: filas,
    __facturas: facturas,
    incomeInvoice: {
      // Con readerDocument en el filtro, solo las de la app (tieneFacturasDeLaApp); con numero, solo las numeradas.
      count: jest.fn(async ({ where }: { where: { companyId: string; serie: string; readerDocument?: unknown; numero?: unknown } }) =>
        facturas.filter(
          (f) =>
            f.companyId === where.companyId &&
            f.serie === where.serie &&
            (!where.readerDocument || f.origen !== 'lector') &&
            (!where.numero || f.numero !== null),
        ).length,
      ),
    },
    invoiceSeries: {
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => filas.filter((f) => coincide(f, where)).map((f) => ({ ...f }))),
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const f = filas.find((x) => coincide(x, where));
        return f ? { ...f } : null;
      }),
      findUnique: jest.fn(async ({ where }: { where: { companyId_codigo: { companyId: string; codigo: string } } }) => {
        const f = filas.find(clave(where));
        return f ? { ...f } : null;
      }),
      upsert: jest.fn(
        async ({ where, create }: { where: { companyId_codigo: { companyId: string; codigo: string } }; create: Omit<Fila, 'plantilla'> & { plantilla?: string | null } }) => {
          const ya = filas.find(clave(where));
          if (ya) return { ...ya };
          const nueva = { plantilla: null, ...create };
          filas.push(nueva);
          return { ...nueva };
        },
      ),
      create: jest.fn(async ({ data }: { data: Omit<Fila, 'plantilla'> & { plantilla?: string | null } }) => {
        if (filas.some((f) => f.companyId === data.companyId && f.codigo === data.codigo)) throw repetida();
        const nueva = { plantilla: null, ...data };
        filas.push(nueva);
        return { ...nueva };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Fila> }) => {
        const cambian = filas.filter((f) => coincide(f, where));
        for (const f of cambian) Object.assign(f, data);
        return { count: cambian.length };
      }),
    },
    // El SELECT ... FOR UPDATE: aqui las transacciones ya van una detras de otra.
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => {
      const turno = cola.then(async () => {
        const copia = filas.map((f) => ({ ...f }));
        try {
          return await fn(prisma);
        } catch (err) {
          filas.splice(0, filas.length, ...copia);
          throw err;
        }
      });
      cola = turno.catch(() => undefined);
      return turno;
    }),
  };
  return { prisma, connectDatabase: jest.fn(), disconnectDatabase: jest.fn() };
});

import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { logger } from '../config/logger';
import {
  estadoSerieCeramica,
  prepararSerieCeramica,
  prepararSeriesDeCasillas,
  sembrarSeries,
  SERIE_B,
  SERIE_PA,
  SERIE_PB,
  SERIE_PC,
  type CasillasSeries,
} from '../services/seriesSemilla.service';

type Fila = {
  companyId: string;
  codigo: string;
  descripcion: string;
  tipoDocumento: string;
  activa: boolean;
  porDefecto: boolean;
  plantilla: string | null;
  observacionesDefecto?: string | null;
};
const bd = prisma as unknown as {
  __filas: Fila[];
  __facturas: Array<{ companyId: string; serie: string; origen: string | null; numero: number | null }>;
  invoiceSeries: { upsert: jest.Mock; findMany: jest.Mock; create: jest.Mock };
  $transaction: jest.Mock;
};
const filas = bd.__filas;
const deEmpresa = (companyId: string) => filas.filter((f) => f.companyId === companyId);
const codigos = (companyId: string) => deEmpresa(companyId).map((f) => f.codigo);
const serie = (companyId: string, codigo: string) => filas.find((f) => f.companyId === companyId && f.codigo === codigo);
const predeterminadas = (companyId: string, tipo: string) => deEmpresa(companyId).filter((f) => f.tipoDocumento === tipo && f.porDefecto).map((f) => f.codigo);
const alta = (companyId: string, codigo: string, tipoDocumento: string, extra: Partial<Fila> = {}) =>
  filas.push({ companyId, codigo, descripcion: codigo, tipoDocumento, activa: true, porDefecto: false, plantilla: null, ...extra });
const proforma = (companyId: string, serieProforma: string, numero: number | null = 1) => bd.__facturas.push({ companyId, serie: serieProforma, origen: null, numero });

const casillas = (vendeCeramica: boolean, repercuteIeepnr: boolean) => async (): Promise<CasillasSeries> => ({ vendeCeramica, repercuteIeepnr });
const ninguna = casillas(false, false);
const ceramica = casillas(true, false);
const ieepnr = casillas(false, true);
const ambas = casillas(true, true);

describe('semilla de series', () => {
  it('empresa nueva sin casillas: A (predeterminada), R, PC (predeterminada de proformas) y C; sin P, B, PB ni PA', async () => {
    const leer = jest.fn(ninguna);
    expect(await sembrarSeries('e-nueva', leer)).toEqual({ serieBCreada: false });
    expect(codigos('e-nueva')).toEqual(['A', 'R', 'PC', 'C']);
    expect(serie('e-nueva', 'A')).toMatchObject({ tipoDocumento: 'FACTURA', activa: true, porDefecto: true });
    expect(serie('e-nueva', 'PC')).toMatchObject({ descripcion: 'Proformas de servicios', tipoDocumento: 'PROFORMA', activa: true, porDefecto: true, plantilla: null });
    expect(SERIE_PC).toEqual({ codigo: 'PC', descripcion: 'Proformas de servicios', tipoDocumento: 'PROFORMA' });
    // Las casillas se leen una sola vez.
    expect(leer).toHaveBeenCalledTimes(1);
  });

  it('empresa nueva que marca «Vendo cerámica» antes de nada: primero la A y la PC (predeterminadas) y después la B y la PB, activas, no predeterminadas y sin plantilla elegida', async () => {
    const r = await prepararSerieCeramica('e-ceramica');
    expect(r).toEqual({ codigo: 'B', estado: 'creada', aviso: null });
    expect(codigos('e-ceramica')).toEqual(['A', 'R', 'PC', 'C', 'B', 'PB']);
    expect(serie('e-ceramica', 'A')).toMatchObject({ porDefecto: true, activa: true });
    expect(serie('e-ceramica', 'B')).toMatchObject({
      descripcion: 'Cerámica y materiales de construcción',
      tipoDocumento: 'FACTURA',
      activa: true,
      porDefecto: false,
      plantilla: null,
    });
    expect(serie('e-ceramica', 'PB')).toMatchObject({ descripcion: 'Proformas de cerámica', tipoDocumento: 'PROFORMA', activa: true, porDefecto: false, plantilla: null });
    expect(predeterminadas('e-ceramica', 'PROFORMA')).toEqual(['PC']);
    expect(SERIE_B.descripcion).toBe('Cerámica y materiales de construcción');
    expect(SERIE_PB).toEqual({ codigo: 'PB', descripcion: 'Proformas de cerámica', tipoDocumento: 'PROFORMA' });
  });

  it('con «Repercuto el IEEPNR»: la PA (proformas de envases), activa, no predeterminada y sin plantilla elegida; sin B ni PB', async () => {
    expect(await sembrarSeries('e-ieepnr', ieepnr)).toEqual({ serieBCreada: false });
    expect(codigos('e-ieepnr')).toEqual(['A', 'R', 'PC', 'C', 'PA']);
    expect(serie('e-ieepnr', 'PA')).toMatchObject({ descripcion: 'Proformas de envases', tipoDocumento: 'PROFORMA', activa: true, porDefecto: false, plantilla: null });
    expect(SERIE_PA).toEqual({ codigo: 'PA', descripcion: 'Proformas de envases', tipoDocumento: 'PROFORMA' });
  });

  it('con las dos casillas: A, R, PC, C, B, PB y PA, con la A y la PC predeterminadas', async () => {
    expect(await sembrarSeries('e-todo', ambas)).toEqual({ serieBCreada: true });
    expect(codigos('e-todo')).toEqual(['A', 'R', 'PC', 'C', 'B', 'PB', 'PA']);
    expect(predeterminadas('e-todo', 'FACTURA')).toEqual(['A']);
    expect(predeterminadas('e-todo', 'PROFORMA')).toEqual(['PC']);
  });

  it('idempotente: con la B, la PB y la PA ya creadas no crea nada ni vuelve a preguntar las casillas', async () => {
    const leer = jest.fn(ambas);
    const antes = deEmpresa('e-todo').length;
    expect(await sembrarSeries('e-todo', leer)).toEqual({ serieBCreada: false });
    expect(leer).not.toHaveBeenCalled();
    expect(deEmpresa('e-todo')).toHaveLength(antes);
    expect(bd.$transaction).not.toHaveBeenCalled();
  });

  it('idempotente con cerámica: otra vez no crea nada y la B queda «activa»; solo pregunta por la PA que falta', async () => {
    const leer = jest.fn(ceramica);
    const antes = deEmpresa('e-ceramica').length;
    expect(await sembrarSeries('e-ceramica', leer)).toEqual({ serieBCreada: false });
    expect(leer).toHaveBeenCalledTimes(1);
    expect(await prepararSerieCeramica('e-ceramica')).toEqual({ codigo: 'B', estado: 'activa', aviso: null });
    expect(deEmpresa('e-ceramica')).toHaveLength(antes);
    // Al marcar después el IEEPNR llega la PA, sin tocar la PC.
    await prepararSeriesDeCasillas('e-ceramica', { vendeCeramica: true, repercuteIeepnr: true });
    expect(codigos('e-ceramica')).toEqual(['A', 'R', 'PC', 'C', 'B', 'PB', 'PA']);
    expect(predeterminadas('e-ceramica', 'PROFORMA')).toEqual(['PC']);
  });

  it('empresa de antes con su A, R y P sin proformas: recibe la C, la B, la PB y la PC, y la PC pasa a ser la predeterminada; la P sigue activa', async () => {
    alta('e-vieja', 'A', 'FACTURA', { porDefecto: true });
    alta('e-vieja', 'R', 'RECTIFICATIVA', { porDefecto: true });
    // Con número inicial puesto pero sin ninguna proforma: cuenta como vacía.
    alta('e-vieja', 'P', 'PROFORMA', { porDefecto: true, descripcion: 'Facturas proforma' });
    expect(await sembrarSeries('e-vieja', ceramica)).toEqual({ serieBCreada: true });
    expect(codigos('e-vieja')).toEqual(['A', 'R', 'P', 'C', 'PC', 'B', 'PB']);
    expect(serie('e-vieja', 'A')).toMatchObject({ porDefecto: true });
    expect(serie('e-vieja', 'B')).toMatchObject({ porDefecto: false, activa: true });
    expect(serie('e-vieja', 'PC')).toMatchObject({ tipoDocumento: 'PROFORMA', descripcion: 'Proformas de servicios', activa: true, porDefecto: true });
    expect(serie('e-vieja', 'P')).toMatchObject({ tipoDocumento: 'PROFORMA', descripcion: 'Facturas proforma', activa: true, porDefecto: false });
    expect(predeterminadas('e-vieja', 'PROFORMA')).toEqual(['PC']);
    // Otra vez: nada cambia.
    await sembrarSeries('e-vieja', ceramica);
    expect(codigos('e-vieja')).toEqual(['A', 'R', 'P', 'C', 'PC', 'B', 'PB']);
    expect(predeterminadas('e-vieja', 'PROFORMA')).toEqual(['PC']);
  });

  it('empresa de antes con proformas en la P: recibe la PC, pero la P sigue siendo la predeterminada', async () => {
    alta('e-conp', 'A', 'FACTURA', { porDefecto: true });
    alta('e-conp', 'R', 'RECTIFICATIVA', { porDefecto: true });
    alta('e-conp', 'P', 'PROFORMA', { porDefecto: true, plantilla: 'A', observacionesDefecto: 'Datos del banco (ficticios)' });
    proforma('e-conp', 'P', 1);
    await sembrarSeries('e-conp', ninguna);
    // Se lleva las observaciones por defecto de la P, no su plantilla (la PC es la de servicios).
    expect(serie('e-conp', 'PC')).toMatchObject({ tipoDocumento: 'PROFORMA', activa: true, porDefecto: false, plantilla: null, observacionesDefecto: 'Datos del banco (ficticios)' });
    expect(predeterminadas('e-conp', 'PROFORMA')).toEqual(['P']);
    // Ya tiene la PC: no se vuelve a mirar aunque la P se quede sin proformas.
    bd.__facturas.splice(bd.__facturas.findIndex((f) => f.companyId === 'e-conp'), 1);
    await sembrarSeries('e-conp', ninguna);
    expect(predeterminadas('e-conp', 'PROFORMA')).toEqual(['P']);
  });

  it('empresa de antes con la PF (la P ya era otra serie) y una proforma sin número: la PC pasa a ser la predeterminada', async () => {
    alta('e-pf', 'P', 'FACTURA', { porDefecto: true });
    alta('e-pf', 'PF', 'PROFORMA', { porDefecto: true });
    proforma('e-pf', 'PF', null);
    await sembrarSeries('e-pf', ninguna);
    expect(predeterminadas('e-pf', 'PROFORMA')).toEqual(['PC']);
    expect(serie('e-pf', 'PF')).toMatchObject({ activa: true, porDefecto: false });
  });

  it('dos empresas de antes a la vez: una sola PC y una sola predeterminada de proformas', async () => {
    alta('e-dos', 'A', 'FACTURA', { porDefecto: true });
    alta('e-dos', 'P', 'PROFORMA', { porDefecto: true });
    await Promise.all([sembrarSeries('e-dos', ninguna), sembrarSeries('e-dos', ninguna), sembrarSeries('e-dos', ceramica)]);
    expect(codigos('e-dos').filter((c) => c === 'PC')).toHaveLength(1);
    expect(predeterminadas('e-dos', 'PROFORMA')).toEqual(['PC']);
  });

  it('si la PC la crea otra petición a la vez (P2002 dentro de la transacción), no se rompe ni cambia la predeterminada', async () => {
    alta('e-p2002', 'A', 'FACTURA', { porDefecto: true });
    alta('e-p2002', 'P', 'PROFORMA', { porDefecto: true });
    bd.invoiceSeries.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the constraint: InvoiceSeries_companyId_codigo_key', { code: 'P2002', clientVersion: 'test' }),
    );
    await expect(sembrarSeries('e-p2002', ninguna)).resolves.toEqual({ serieBCreada: false });
    // La transacción se deshace entera: la P sigue siendo la predeterminada.
    expect(predeterminadas('e-p2002', 'PROFORMA')).toEqual(['P']);
    // Cualquier otro error, no se esconde.
    bd.invoiceSeries.create.mockRejectedValueOnce(new Error('timeout'));
    await expect(sembrarSeries('e-p2002', ninguna)).rejects.toThrow('timeout');
    expect(predeterminadas('e-p2002', 'PROFORMA')).toEqual(['P']);
  });

  it('un interbloqueo de MySQL al crear la PC se repite (y a la tercera, sale el error)', async () => {
    alta('e-bloqueo', 'A', 'FACTURA', { porDefecto: true });
    alta('e-bloqueo', 'P', 'PROFORMA', { porDefecto: true });
    const interbloqueo = () => new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock', { code: 'P2034', clientVersion: 'test' });
    const directa = () =>
      new Prisma.PrismaClientKnownRequestError('Raw query failed', { code: 'P2010', clientVersion: 'test', meta: { code: '1213', message: 'Deadlock found when trying to get lock' } });
    bd.$transaction.mockRejectedValueOnce(interbloqueo()).mockRejectedValueOnce(directa());
    await sembrarSeries('e-bloqueo', ninguna);
    expect(serie('e-bloqueo', 'PC')).toMatchObject({ porDefecto: true });
    expect(predeterminadas('e-bloqueo', 'PROFORMA')).toEqual(['PC']);
    alta('e-bloqueo2', 'P', 'PROFORMA', { porDefecto: true });
    bd.$transaction.mockRejectedValueOnce(interbloqueo()).mockRejectedValueOnce(interbloqueo()).mockRejectedValueOnce(interbloqueo());
    await expect(sembrarSeries('e-bloqueo2', ninguna)).rejects.toMatchObject({ code: 'P2034' });
    expect(serie('e-bloqueo2', 'PC')).toBeUndefined();
  });

  it('empresa nueva con la PC y la P ya ocupadas por otras series: se crea la PF «Facturas proforma», como antes', async () => {
    alta('e-pcp', 'PC', 'FACTURA');
    alta('e-pcp', 'P', 'RECTIFICATIVA', { activa: false });
    await sembrarSeries('e-pcp', ninguna);
    expect(serie('e-pcp', 'PF')).toMatchObject({ tipoDocumento: 'PROFORMA', descripcion: 'Facturas proforma', activa: true, porDefecto: true });
    expect([serie('e-pcp', 'PC')?.tipoDocumento, serie('e-pcp', 'P')?.tipoDocumento]).toEqual(['FACTURA', 'RECTIFICATIVA']);
    expect(predeterminadas('e-pcp', 'PROFORMA')).toEqual(['PF']);
  });

  it('empresa nueva con el código PC ya ocupado por otra serie: se crea la P «Facturas proforma» de siempre, y la PC no se toca', async () => {
    alta('e-pcotro', 'PC', 'FACTURA');
    await sembrarSeries('e-pcotro', ninguna);
    expect(serie('e-pcotro', 'PC')).toMatchObject({ tipoDocumento: 'FACTURA', porDefecto: false });
    expect(serie('e-pcotro', 'P')).toMatchObject({ tipoDocumento: 'PROFORMA', descripcion: 'Facturas proforma', activa: true, porDefecto: true });
    await sembrarSeries('e-pcotro', ninguna);
    expect(predeterminadas('e-pcotro', 'PROFORMA')).toEqual(['P']);
  });

  it('PA y PB con el código ocupado por otra serie que no es de proformas: no se tocan, no rompe y queda en el log', async () => {
    const aviso = jest.spyOn(logger, 'warn');
    alta('e-ocupa', 'PB', 'FACTURA');
    alta('e-ocupa', 'PA', 'RECTIFICATIVA', { activa: false });
    expect(await prepararSeriesDeCasillas('e-ocupa', { vendeCeramica: true, repercuteIeepnr: true })).toEqual({ serieBCreada: true });
    expect(serie('e-ocupa', 'PB')).toMatchObject({ tipoDocumento: 'FACTURA', porDefecto: false });
    expect(serie('e-ocupa', 'PA')).toMatchObject({ tipoDocumento: 'RECTIFICATIVA', activa: false });
    expect(aviso.mock.calls.map((c) => (c[1] as { codigo: string }).codigo).sort()).toEqual(['PA', 'PB']);
    aviso.mockRestore();
  });

  it('una PB o una PA de proformas creada a mano se usa tal cual', async () => {
    alta('e-amano', 'PB', 'PROFORMA', { plantilla: 'default', descripcion: 'Mis proformas' });
    await sembrarSeries('e-amano', ambas);
    expect(serie('e-amano', 'PB')).toMatchObject({ plantilla: 'default', descripcion: 'Mis proformas' });
    expect(deEmpresa('e-amano').filter((f) => f.codigo === 'PB')).toHaveLength(1);
  });

  it('la B desactivada no se activa: aviso para activarla en Configuración > Series', async () => {
    alta('e-bdes', 'A', 'FACTURA', { porDefecto: true });
    alta('e-bdes', 'B', 'FACTURA', { activa: false });
    const r = await prepararSerieCeramica('e-bdes');
    expect(r).toMatchObject({ codigo: 'B', estado: 'desactivada' });
    expect(r.aviso).toMatch(/desactivada.*actívala en Configuración > Series/);
    expect(serie('e-bdes', 'B')).toMatchObject({ activa: false });
    expect(await estadoSerieCeramica('e-bdes')).toEqual(r);
  });

  it('la B histórica del lector (desactivada, con facturas de otro programa) no se activa: aviso para crear otra serie, no para activarla', async () => {
    alta('e-bhist', 'A', 'FACTURA', { porDefecto: true });
    alta('e-bhist', 'B', 'FACTURA', { activa: false, descripcion: 'Serie B (facturas de otro programa)' });
    bd.__facturas.push({ companyId: 'e-bhist', serie: 'B', origen: 'lector', numero: 500 });
    const r = await prepararSerieCeramica('e-bhist');
    expect(r).toMatchObject({ codigo: 'B', estado: 'historica' });
    expect(r.aviso).toMatch(/facturas de otro programa.*No la actives.*crea en Configuración > Series una serie de facturas con otro código/);
    expect(r.aviso).not.toMatch(/actívala/);
    expect(serie('e-bhist', 'B')).toMatchObject({ activa: false });
    expect(await estadoSerieCeramica('e-bhist')).toEqual(r);
    // Si la app ya emitió alguna en la B, no es histórica: es una serie de la empresa desactivada.
    bd.__facturas.push({ companyId: 'e-bhist', serie: 'B', origen: null, numero: 501 });
    expect(await estadoSerieCeramica('e-bhist')).toMatchObject({ estado: 'desactivada' });
  });

  it('el código B de otro tipo no se toca: aviso para crear otra serie de facturas con la plantilla B', async () => {
    alta('e-botro', 'B', 'PROFORMA');
    const r = await prepararSerieCeramica('e-botro');
    expect(r).toMatchObject({ codigo: 'B', estado: 'otroTipo' });
    expect(r.aviso).toMatch(/tu serie de proformas.*crea en Configuración > Series una serie de facturas/);
    expect(serie('e-botro', 'B')).toMatchObject({ tipoDocumento: 'PROFORMA' });
    // La A se crea igual (no habia ninguna serie de facturas).
    expect(serie('e-botro', 'A')).toMatchObject({ tipoDocumento: 'FACTURA', porDefecto: true });
  });

  it('la B con otra plantilla elegida no se cambia: aviso para ponerle la automática o la B', async () => {
    alta('e-botra', 'A', 'FACTURA', { porDefecto: true });
    alta('e-botra', 'B', 'FACTURA', { plantilla: 'default' });
    const r = await prepararSerieCeramica('e-botra');
    expect(r).toMatchObject({ codigo: 'B', estado: 'otraPlantilla' });
    expect(r.aviso).toMatch(/elegida la Estándar.*«Automática» o la «Plantilla B \(cerámica\)»/);
    expect(serie('e-botra', 'B')).toMatchObject({ plantilla: 'default' });
    // Con la B elegida a mano, todo bien.
    serie('e-botra', 'B')!.plantilla = 'B';
    expect(await estadoSerieCeramica('e-botra')).toEqual({ codigo: 'B', estado: 'activa', aviso: null });
  });

  it('sin la B y sin crearla (solo leer): «pendiente»', async () => {
    const upserts = bd.invoiceSeries.upsert.mock.calls.length;
    expect(await estadoSerieCeramica('e-sin-nada')).toEqual({ codigo: 'B', estado: 'pendiente', aviso: null });
    expect(bd.invoiceSeries.upsert.mock.calls.length).toBe(upserts);
    expect(codigos('e-sin-nada')).toEqual([]);
  });

  it('dos a la vez: una sola B, una sola PB, una sola PA y una sola PC (upsert por empresa y código)', async () => {
    await Promise.all([prepararSerieCeramica('e-carrera'), prepararSerieCeramica('e-carrera'), sembrarSeries('e-carrera', ambas), sembrarSeries('e-carrera', ambas)]);
    for (const c of ['A', 'B', 'PB', 'PA', 'PC']) expect([c, codigos('e-carrera').filter((x) => x === c)]).toEqual([c, [c]]);
    expect(predeterminadas('e-carrera', 'PROFORMA')).toEqual(['PC']);
  });

  it('carrera como en MySQL (el upsert lee y después inserta): si otra petición ya las creó, P2002 y se usa la suya', async () => {
    // La otra petición ya ha creado todas las series; esta leyó la lista antes (vacía) y su upsert choca con el único.
    alta('e-mysql', 'A', 'FACTURA', { porDefecto: true });
    alta('e-mysql', 'R', 'RECTIFICATIVA', { porDefecto: true });
    alta('e-mysql', 'PC', 'PROFORMA', { porDefecto: true });
    alta('e-mysql', 'C', 'FACTURA');
    alta('e-mysql', 'B', 'FACTURA', { descripcion: SERIE_B.descripcion });
    alta('e-mysql', 'PB', 'PROFORMA', { descripcion: SERIE_PB.descripcion });
    bd.invoiceSeries.findMany.mockResolvedValueOnce([]);
    const atomico = bd.invoiceSeries.upsert.getMockImplementation()!;
    bd.invoiceSeries.upsert.mockImplementation(async ({ where }: { where: { companyId_codigo: { companyId: string; codigo: string } } }) => {
      if (filas.some((f) => f.companyId === where.companyId_codigo.companyId && f.codigo === where.companyId_codigo.codigo)) {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the constraint: InvoiceSeries_companyId_codigo_key', {
          code: 'P2002',
          clientVersion: 'test',
        });
      }
      throw new Error('no debería crear nada');
    });
    try {
      const r = await prepararSerieCeramica('e-mysql');
      // La B la creó la otra a la vez: las dos lo dicen.
      expect(r).toEqual({ codigo: 'B', estado: 'creada', aviso: null });
      expect(codigos('e-mysql')).toEqual(['A', 'R', 'PC', 'C', 'B', 'PB']);
      expect(predeterminadas('e-mysql', 'PROFORMA')).toEqual(['PC']);
    } finally {
      bd.invoiceSeries.upsert.mockImplementation(atomico);
    }
  });

  it('cualquier otro error al crear una serie no se esconde', async () => {
    bd.invoiceSeries.upsert.mockRejectedValueOnce(new Error('timeout'));
    await expect(sembrarSeries('e-error', ninguna)).rejects.toThrow('timeout');
  });
});
