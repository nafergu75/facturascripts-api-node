/**
 * Validacion del cuerpo de una factura de gasto: cada error es un 400 con el
 * mensaje en castellano y el campo que hay que marcar en la pantalla.
 */
import { describe, it, expect } from '@jest/globals';
import { totalesRectificativa, validarFacturaGasto } from '../schemas/factura-gasto.schemas';
import { HttpError } from '../utils/http-errors';

const valida = () => ({
  proveedor: { id: 'sup_1' },
  numeroFacturaProveedor: 'F2026/0012',
  fechaEmision: '2026-04-03',
  tipoGasto: 'SERVICIO_PROFESIONAL',
  lineas: [{ descripcion: 'Asesoría abril', cantidad: 1, precioUnitario: 1000, tipoIva: 21, tipoRetencion: 15 }],
});

function error(cuerpo: unknown, opciones?: Parameters<typeof validarFacturaGasto>[1]): { status: number; message: string; campo?: string } {
  try {
    validarFacturaGasto(cuerpo, opciones);
  } catch (e) {
    const h = e as HttpError;
    return { status: h.statusCode, message: h.message, campo: (h.details as { campo?: string } | undefined)?.campo };
  }
  throw new Error('No dio error');
}

describe('validarFacturaGasto', () => {
  it('una factura correcta pasa, con los valores por defecto', () => {
    const d = validarFacturaGasto(valida());
    expect(d.lineas[0]).toMatchObject({ descuentoPorcentaje: 0, tipoRetencion: 15 });
    expect(d.numeroFacturaProveedor).toBe('F2026/0012');
  });

  it('acepta el alias antiguo provider', () => {
    const { proveedor, ...resto } = valida();
    expect(validarFacturaGasto({ ...resto, provider: proveedor }).proveedor).toEqual({ id: 'sup_1' });
  });

  it('sin el numero del proveedor', () => {
    const { numeroFacturaProveedor: _n, ...sin } = valida();
    expect(error(sin)).toEqual({ status: 400, message: 'Escribe el número que puso el proveedor en su factura.', campo: 'numeroFacturaProveedor' });
    expect(error({ ...valida(), numeroFacturaProveedor: '   ' }).campo).toBe('numeroFacturaProveedor');
  });

  it('IVA del 7 %', () => {
    const c = valida();
    c.lineas[0].tipoIva = 7;
    expect(error(c)).toEqual({ status: 400, message: 'El IVA tiene que ser 0, 4, 5, 10 o 21 %.', campo: 'lineas.0.tipoIva' });
  });

  it('retencion en una compra de mercaderias', () => {
    expect(error({ ...valida(), tipoGasto: 'COMPRA' })).toMatchObject({ status: 400, campo: 'lineas.0.tipoRetencion' });
    expect(error({ ...valida(), tipoGasto: 'COMPRA' }).message).toMatch(/Solo las facturas de profesionales/);
  });

  it('profesionales al 1 % o al 2 %: no son de la clave G del 190', () => {
    for (const pct of [1, 2]) {
      const c = valida();
      c.lineas[0].tipoRetencion = pct;
      expect(error(c)).toEqual({
        status: 400,
        message: 'Las retenciones del 1 % y del 2 % (actividades agrícolas, ganaderas y forestales o en módulos) aún no están disponibles: consúltalo con tu asesor.',
        campo: 'lineas.0.tipoRetencion',
      });
    }
    const siete = valida();
    siete.lineas[0].tipoRetencion = 7;
    expect(() => validarFacturaGasto(siete)).not.toThrow();
  });

  it('alquiler al 15 %', () => {
    expect(error({ ...valida(), tipoGasto: 'ALQUILER' })).toMatchObject({ status: 400, campo: 'lineas.0.tipoRetencion' });
    const ok = valida();
    ok.lineas[0].tipoRetencion = 19;
    expect(() => validarFacturaGasto({ ...ok, tipoGasto: 'ALQUILER' })).not.toThrow();
  });

  it('proveedor de fuera de España con IVA', () => {
    const c = valida();
    c.lineas[0].tipoRetencion = 0;
    const e = error(c, { paisProveedor: 'FR' });
    expect(e).toMatchObject({ status: 400, campo: 'lineas.0.tipoIva' });
    expect(e.message).toMatch(/fuera de España no te cobra IVA español/);
    c.lineas[0].tipoIva = 0;
    expect(() => validarFacturaGasto(c, { paisProveedor: 'FR' })).not.toThrow();
  });

  it('inversión del sujeto pasivo (FIS-02): 4, 10 o 21 %, líneas al 0 % y empresa española', () => {
    const isp = (tipoIvaIsp: unknown, tipoIva = 0) => ({ ...valida(), lineas: [{ ...valida().lineas[0], tipoIva, tipoRetencion: 0 }], tipoIvaIsp });
    expect(validarFacturaGasto(isp(21)).tipoIvaIsp).toBe(21);
    expect(validarFacturaGasto(isp(null)).tipoIvaIsp).toBeNull();
    expect(error(isp(7))).toMatchObject({ status: 400, message: 'El IVA de la inversión del sujeto pasivo tiene que ser 4, 10 o 21 %.' });
    expect(error(isp(21, 21))).toMatchObject({ status: 400, campo: 'lineas.0.tipoIva' });
    expect(error(isp(21), { empresaEspanola: false })).toMatchObject({ status: 400, campo: 'tipoIvaIsp' });
    // Proveedor de EE. UU. con IVA y sin la marca: el mensaje dice cómo marcarla.
    expect(error(isp(undefined, 21), { paisProveedor: 'US' }).message).toMatch(/Si es un servicio con inversión del sujeto pasivo, márcalo en la factura/);
  });

  it('IVA de la adquisición intracomunitaria (FIS-06): 4, 10 o 21 %, de una empresa española', () => {
    const intra = (tipoIvaIntra: unknown, tipoIva = 0) => ({ ...valida(), tipoGasto: 'COMPRA', lineas: [{ ...valida().lineas[0], tipoIva, tipoRetencion: 0 }], tipoIvaIntra });
    // Hoy el campo no existe y se descarta (undefined).
    expect(validarFacturaGasto(intra(10), { paisProveedor: 'FR' }).tipoIvaIntra).toBe(10);
    expect(validarFacturaGasto(intra(null), { paisProveedor: 'FR' }).tipoIvaIntra).toBeNull();
    expect(error(intra(7), { paisProveedor: 'FR' })).toMatchObject({ status: 400, campo: 'tipoIvaIntra', message: expect.stringMatching(/4, 10 o 21 %/) });
    expect(error(intra(10), { paisProveedor: 'FR', empresaEspanola: false })).toMatchObject({ status: 400, campo: 'tipoIvaIntra' });
    // Las líneas siguen al 0 %: el tipo va en la factura, no en la línea.
    const e = error(intra(undefined, 10), { paisProveedor: 'FR' });
    expect(e).toMatchObject({ status: 400, campo: 'lineas.0.tipoIva' });
    expect(e.message).toMatch(/fuera de España no te cobra IVA español/);
  });

  it('fecha de registro anterior a la de la factura', () => {
    expect(error({ ...valida(), fechaRegistro: '2026-04-02' })).toEqual({
      status: 400,
      message: 'La fecha de registro no puede ser anterior a la fecha de la factura.',
      campo: 'fechaRegistro',
    });
  });

  it('fecha que no existe y vencimiento anterior', () => {
    expect(error({ ...valida(), fechaEmision: '2026-02-30' })).toMatchObject({ message: 'Esa fecha no existe.', campo: 'fechaEmision' });
    expect(error({ ...valida(), fechaVencimiento: '2026-01-01' }).campo).toBe('fechaVencimiento');
  });

  it('total de la factura que no cuadra', () => {
    const e = error({ ...valida(), totalDocumento: 1100 });
    expect(e).toMatchObject({ status: 400, campo: 'totalDocumento' });
    expect(e.message).toMatch(/^El total calculado \(1\.060,00 €\) no coincide con el de la factura \(1\.100,00 €\)/);
    expect(() => validarFacturaGasto({ ...valida(), totalDocumento: 1060.02 })).not.toThrow();
  });

  it('importe cero y tipo de gasto desconocido', () => {
    const c = valida();
    c.lineas[0].precioUnitario = 0;
    expect(error(c).message).toMatch(/El importe tiene que ser mayor que cero/);
    expect(error({ ...valida(), tipoGasto: 'OTRO' }).campo).toBe('tipoGasto');
  });

  it('sin proveedor, o con los dos a la vez', () => {
    const { proveedor: _p, ...sin } = valida();
    expect(error(sin)).toMatchObject({ message: 'Elige el proveedor de la factura.', campo: 'proveedor' });
    expect(error({ ...valida(), proveedor: { id: 'a', nuevo: {} } }).campo).toBe('proveedor');
  });
});

describe('abonos y rectificativas de proveedor (bloque rectificativa)', () => {
  const abono = (rect: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
    proveedor: { id: 'sup_1' },
    numeroFacturaProveedor: 'R-2027/004',
    fechaEmision: '2027-02-10',
    fechaRegistro: '2027-02-12',
    tipoGasto: 'COMPRA',
    lineas: [{ descripcion: 'Devolución 3 cajas', cantidad: 3, precioUnitario: -40, tipoIva: 21, cuenta: '608' }],
    totalDocumento: -145.2,
    rectificativa: { tipo: 'I', causa: 'DEVOLUCION', motivo: 'Mercancía dañada', originales: [{ id: 'ckx1' }], ...rect },
    ...extra,
  });

  it('un abono por diferencias con su original pasa, con los importes en negativo', () => {
    const d = validarFacturaGasto(abono());
    expect(d.rectificativa).toMatchObject({ tipo: 'I', causa: 'DEVOLUCION', originales: [{ id: 'ckx1' }] });
    expect(d.lineas[0].precioUnitario).toBe(-40);
  });

  it('sin el bloque, una factura normal sigue sin admitir precios negativos ni base cero, y explica cómo registrar un abono', () => {
    const c = valida();
    c.lineas[0].precioUnitario = -10;
    expect(error(c)).toMatchObject({ status: 400, message: 'El precio no puede ser negativo. Si es un abono o una rectificativa del proveedor, regístrala como abono: Compras › Nueva factura de gasto › Abono o rectificativa.', campo: 'lineas.0.precioUnitario' });
    c.lineas[0].precioUnitario = 0;
    expect(error(c).message).toBe(
      'El importe tiene que ser mayor que cero. Si es un abono o una rectificativa del proveedor, regístrala como abono: Compras › Nueva factura de gasto › Abono o rectificativa.',
    );
  });

  it('causa: de la lista; impago y concurso no se admiten', () => {
    expect(error(abono({ causa: 'OTRA' }))).toMatchObject({ status: 400, campo: 'rectificativa.causa' });
    expect(error(abono({ causa: 'IMPAGO' })).message).toMatch(/^Las rectificativas por impago o concurso no se registran como un abono/);
    expect(error(abono({ causa: 'CONCURSO' })).campo).toBe('rectificativa.causa');
  });

  it('tipo I o S', () => {
    expect(error(abono({ tipo: 'X' }))).toMatchObject({ status: 400, message: 'Elige si la rectificativa es por diferencias o por sustitución.', campo: 'rectificativa.tipo' });
  });

  it('hace falta una original o un periodo, y el periodo solo en rappels y descuentos', () => {
    expect(error(abono({ originales: [] }))).toMatchObject({
      message: 'Indica qué factura rectifica, o el periodo si es un descuento por volumen.',
      campo: 'rectificativa.originales',
    });
    expect(error(abono({ originales: [], periodo: { desde: '2027-01-01', hasta: '2027-03-31' } })).campo).toBe('rectificativa.periodo');
    const rappel = abono({ causa: 'RAPPEL', originales: [], periodo: { desde: '2027-01-01', hasta: '2027-03-31' } });
    expect(() => validarFacturaGasto(rappel)).not.toThrow();
    expect(error(abono({ causa: 'RAPPEL', originales: [], periodo: { desde: '2027-03-31', hasta: '2027-01-01' } })).campo).toBe('rectificativa.periodo.hasta');
  });

  it('rappel de varios periodos: el reparto por periodo va dentro del periodo y suma la base', () => {
    const periodo = (reparto: unknown[]) => ({ causa: 'RAPPEL', originales: [], periodo: { desde: '2027-01-01', hasta: '2027-06-30', reparto } });
    const bien = [
      { desde: '2027-01-01', hasta: '2027-03-31', base: -20 },
      { desde: '2027-04-01', hasta: '2027-06-30', base: -100 },
    ];
    expect(validarFacturaGasto(abono(periodo(bien))).rectificativa?.periodo?.reparto).toHaveLength(2);
    expect(error(abono(periodo([bien[0], { ...bien[1], base: -90 }])))).toMatchObject({
      message: 'El reparto por periodos (-110,00 €) no suma la base de la rectificativa (-120,00 €).',
      campo: 'rectificativa.periodo.reparto',
    });
    expect(error(abono(periodo([bien[0], { ...bien[1], hasta: '2027-07-31' }])))).toMatchObject({
      message: 'Cada tramo del reparto tiene que estar dentro del periodo del rappel.',
      campo: 'rectificativa.periodo.reparto.1',
    });
    expect(error(abono(periodo([bien[0], { ...bien[1], desde: '2027-03-01' }])))).toMatchObject({
      message: 'Los tramos del reparto no pueden solaparse.',
      campo: 'rectificativa.periodo.reparto.1',
    });
  });

  it('cada original de fuera lleva número y fecha, y no puede ser posterior a la rectificativa', () => {
    expect(error(abono({ originales: [{ numero: 'F-2026/118' }] }))).toMatchObject({ campo: 'rectificativa.originales.0.fecha' });
    expect(error(abono({ originales: [{ fecha: '2026-11-30' }] }))).toMatchObject({ campo: 'rectificativa.originales.0.numero' });
    expect(error(abono({ originales: [{ numero: 'F-2026/118', fecha: '2027-03-01' }] }))).toMatchObject({
      message: 'La rectificativa no puede tener fecha anterior a la de la factura que rectifica (01/03/2027).',
      campo: 'fechaEmision',
    });
    expect(() => validarFacturaGasto(abono({ originales: [{ numero: 'F-2026/118', fecha: '2026-11-30' }] }))).not.toThrow();
  });

  it('una rectificativa que no cambia ningún importe no se registra como abono', () => {
    const c = abono({ causa: 'ERROR_IVA' }, { lineas: [{ descripcion: 'x', cantidad: 1, precioUnitario: 0, tipoIva: 21 }], totalDocumento: undefined });
    expect(error(c).message).toMatch(/^Esta rectificativa no cambia ningún importe/);
  });

  it('un descuento o una devolución resta: el signo tiene que bajar el total', () => {
    const c = abono({}, { lineas: [{ descripcion: 'x', cantidad: 1, precioUnitario: 40, tipoIva: 21 }], totalDocumento: undefined });
    expect(error(c)).toMatchObject({ message: 'Un descuento o una devolución resta: revisa el signo.', campo: 'lineas' });
    // Un error en el IVA puede subir o bajar, y mezclar tipos.
    const mixta = abono(
      { causa: 'ERROR_IVA' },
      {
        lineas: [
          { descripcion: 'Al 21 %', cantidad: 1, precioUnitario: -100, tipoIva: 21 },
          { descripcion: 'Al 10 %', cantidad: 1, precioUnitario: 100, tipoIva: 10 },
        ],
        totalDocumento: -11,
      },
    );
    expect(() => validarFacturaGasto(mixta)).not.toThrow();
  });

  it('un error en el IVA no cambia la base: la factura entera en negativo no vale', () => {
    const entera = abono(
      { causa: 'ERROR_IVA' },
      { lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: -100, tipoIva: 21 }], totalDocumento: undefined },
    );
    expect(error(entera)).toMatchObject({ message: expect.stringMatching(/^Una rectificativa por un error en el IVA no cambia la base\./), campo: 'lineas' });
  });

  it('el total de la factura se cruza con signo', () => {
    expect(error(abono({}, { totalDocumento: 145.2 })).campo).toBe('totalDocumento');
  });

  it('el reparto entre varias originales tiene que sumar la rectificación', () => {
    const dos = (a: number, b: number) => abono({ originales: [{ id: 'a', base: a, cuota: -10.5 }, { id: 'b', base: b, cuota: -14.7 }] });
    expect(() => validarFacturaGasto(dos(-50, -70))).not.toThrow();
    expect(error(dos(-50, -60))).toMatchObject({
      message: 'El reparto entre las facturas que rectifica (-110,00 €) no suma la base de la rectificativa (-120,00 €).',
      campo: 'rectificativa.originales',
    });
    expect(error(abono({ originales: [{ id: 'a', base: -120 }, { id: 'b' }] })).campo).toBe('rectificativa.originales.1.base');
  });

  it('por sustitución: una sola original, y las líneas corregidas', () => {
    const s = (rect: Record<string, unknown>) => abono({ tipo: 'S', ...rect }, { lineas: undefined, totalDocumento: undefined });
    expect(error(s({}))).toMatchObject({ message: 'Por sustitución hacen falta las líneas de la factura corregida.', campo: 'rectificativa.corregida' });
    const corregida = { lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: 800, tipoIva: 21 }] };
    expect(error(s({ corregida, originales: [{ id: 'a' }, { id: 'b' }] }))).toMatchObject({ campo: 'rectificativa.originales' });
    expect(error(s({ corregida, originales: [{ numero: 'F-1', fecha: '2027-01-10' }] }))).toMatchObject({ campo: 'rectificativa.importesOriginales' });
    const d = validarFacturaGasto(s({ corregida }));
    expect(d.rectificativa?.corregida?.lineas).toHaveLength(1);
  });

  it('por sustitución con una original de fuera: las líneas son la diferencia, con la cuota por tipo de los totales', () => {
    const d = validarFacturaGasto({
      ...abono(),
      lineas: undefined,
      totalDocumento: undefined,
      rectificativa: {
        tipo: 'S',
        causa: 'ERROR_IVA',
        originales: [{ numero: 'F-1', fecha: '2027-01-10' }],
        importesOriginales: {
          lineas: [
            { descripcion: 'a', cantidad: 1, precioUnitario: 0.07, tipoIva: 21 },
            { descripcion: 'b', cantidad: 1, precioUnitario: 0.07, tipoIva: 21 },
          ],
        },
        corregida: { lineas: [{ descripcion: 'c', cantidad: 1, precioUnitario: 0.14, tipoIva: 21 }] },
      },
    });
    // Base 0,14 en las dos; cuota 0,01 + 0,01 frente a 0,03: la diferencia es base 0 y cuota +0,01.
    expect(d.lineas).toEqual([expect.objectContaining({ cantidad: 1, precioUnitario: 0, tipoIva: 21, ivaFijado: 0.01 })]);
  });
});

describe('IVA deducible por línea (FIS-04, T12)', () => {
  const conPct = (pct: unknown) => {
    const c = valida() as ReturnType<typeof valida> & { lineas: Array<Record<string, unknown>> };
    c.lineas[0].porcentajeDeducible = pct;
    return c;
  };

  it('50 se acepta; sin el campo, válido y sin valor (undefined)', () => {
    expect(validarFacturaGasto(conPct(50)).lineas[0].porcentajeDeducible).toBe(50);
    expect(validarFacturaGasto(valida()).lineas[0].porcentajeDeducible).toBeUndefined();
  });

  it('101 y 12,5: 400 en lineas.0.porcentajeDeducible', () => {
    expect(error(conPct(101))).toEqual({ status: 400, message: 'El IVA deducible va de 0 a 100 %.', campo: 'lineas.0.porcentajeDeducible' });
    expect(error(conPct(-1))).toMatchObject({ message: 'El IVA deducible va de 0 a 100 %.' });
    expect(error(conPct(12.5))).toEqual({ status: 400, message: 'El IVA deducible tiene que ser un porcentaje entero.', campo: 'lineas.0.porcentajeDeducible' });
  });

  it('empresa no establecida en España: se guarda el 100 % y se avisa (C7)', () => {
    const c = conPct(50);
    c.tipoGasto = 'COMPRA';
    c.lineas[0].tipoIva = 0;
    c.lineas[0].tipoRetencion = 0;
    const d = validarFacturaGasto(c, { empresaEspanola: false });
    expect(d.lineas[0].porcentajeDeducible).toBe(100);
    expect(d.avisos).toEqual(['La empresa no está establecida en España: el IVA deducible no se aplica.']);
  });

  it('sustitución con la original de fuera: la diferencia hereda el % común; con % distintos, 400', () => {
    const sust = (orig: Record<string, unknown>[], corr: Record<string, unknown>[]) => ({
      proveedor: { id: 'sup_1' },
      numeroFacturaProveedor: 'R-2027/004',
      fechaEmision: '2027-02-10',
      tipoGasto: 'COMPRA',
      rectificativa: {
        tipo: 'S',
        causa: 'ANULACION_PRECIO',
        originales: [{ numero: 'F-1', fecha: '2027-01-10' }],
        importesOriginales: { lineas: orig },
        corregida: { lineas: corr },
      },
    });
    const l = (precio: number, pct?: number) => ({ descripcion: 'x', cantidad: 1, precioUnitario: precio, tipoIva: 21, ...(pct !== undefined ? { porcentajeDeducible: pct } : {}) });
    expect(validarFacturaGasto(sust([l(100, 50)], [l(80, 50)])).lineas.map((x) => x.porcentajeDeducible)).toEqual([50]);
    expect(validarFacturaGasto(sust([l(100, 50)], [l(80)])).lineas.map((x) => x.porcentajeDeducible)).toEqual([50]);
    expect(validarFacturaGasto(sust([l(100)], [l(80)])).lineas.map((x) => x.porcentajeDeducible)).toEqual([100]);
    const mezcla = { status: 400, message: 'Por sustitución, todas las líneas tienen que tener el mismo IVA deducible que la original.', campo: 'lineas' };
    expect(error(sust([l(100, 50), l(10, 100)], [l(80, 50)]))).toEqual(mezcla);
    expect(error(sust([l(100, 50)], [l(80, 100)]))).toEqual(mezcla);
  });
});

describe('DUA de importación (VFIS-N1)', () => {
  const dua = (extra: Record<string, unknown> = {}, linea: Record<string, unknown> = {}) => ({
    importacionDua: true,
    proveedor: { id: 'sup_1' },
    numeroFacturaProveedor: '27ES00281110012345',
    fechaEmision: '2027-02-10',
    tipoGasto: 'COMPRA',
    lineas: [{ baseImportacion: 1250, tipoIva: 21, ...linea }],
    ...extra,
  });

  it('con proveedor de EE. UU. pasa y la línea queda con la base del DUA y la cuota fijada', () => {
    const d = validarFacturaGasto(dua(), { paisProveedor: 'US', empresaEspanola: true });
    expect(d.importacionDua).toBe(true);
    expect(d.lineas).toHaveLength(1);
    expect(d.lineas[0]).toMatchObject({ cantidad: 1, precioUnitario: 0, tipoIva: 21, tipoRetencion: 0, ivaFijado: 262.5, baseImportacion: 1250 });
    expect(d.lineas[0].descripcion).toBe('IVA de importación (DUA)');
  });

  it('con el transitario español también pasa', () => {
    const d = validarFacturaGasto(dua(), { paisProveedor: 'ES' });
    expect(d.lineas[0]).toMatchObject({ ivaFijado: 262.5, baseImportacion: 1250 });
  });

  it('la cuota del DUA se acepta con 2 céntimos de margen', () => {
    expect(validarFacturaGasto(dua({}, { cuota: 262.52 })).lineas[0].ivaFijado).toBe(262.52);
    expect(error(dua({}, { cuota: 262.6 }))).toMatchObject({ status: 400, campo: 'lineas.0.cuota', message: 'La cuota no cuadra con la base y el tipo: revisa el DUA.' });
  });

  it('el tipo tiene que ser 4, 5, 10 o 21 %', () => {
    expect(error(dua({}, { tipoIva: 0 }))).toMatchObject({ status: 400, campo: 'lineas.0.tipoIva', message: 'En un DUA el IVA tiene que ser 4, 5, 10 o 21 %.' });
  });

  it('la base tiene que ser mayor que cero', () => {
    expect(error(dua({}, { baseImportacion: 0 }))).toMatchObject({ status: 400, campo: 'lineas.0.baseImportacion' });
    expect(error(dua({}, { baseImportacion: -100 }))).toMatchObject({ status: 400, campo: 'lineas.0.baseImportacion' });
  });

  it('no admite inversión del sujeto pasivo ni abonos', () => {
    expect(error(dua({ tipoIvaIsp: 21 }))).toMatchObject({ status: 400, campo: 'tipoIvaIsp' });
    const rect = { tipo: 'I', causa: 'DESCUENTO', originales: [{ numero: '27ES0001', fecha: '2027-01-10' }] };
    expect(error(dua({ rectificativa: rect }))).toMatchObject({ status: 400, campo: 'importacionDua' });
  });

  it('una empresa no establecida en España no registra DUA', () => {
    expect(error(dua(), { empresaEspanola: false })).toMatchObject({ status: 400, campo: 'importacionDua' });
  });

  it('el total del documento se cruza con la cuota', () => {
    expect(() => validarFacturaGasto(dua({ totalDocumento: 262.5 }))).not.toThrow();
    expect(error(dua({ totalDocumento: 1512.5 }))).toMatchObject({ status: 400, campo: 'totalDocumento' });
  });

  it('una factura normal no puede colar la base del DUA ni la cuota fijada', () => {
    const d = validarFacturaGasto({ ...valida(), lineas: [{ ...valida().lineas[0], baseImportacion: 999, ivaFijado: 1 }] });
    expect(d.lineas[0]).not.toHaveProperty('baseImportacion');
    expect(d.lineas[0]).not.toHaveProperty('ivaFijado');
    expect(d.importacionDua).toBeUndefined();
  });
});

describe('FIS-07: compra de inmovilizado (cuentas 20 a 23)', () => {
  const compra = (linea: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    ...valida(),
    tipoGasto: 'COMPRA',
    lineas: [{ descripcion: 'Torno', cantidad: 1, precioUnitario: 5000, tipoIva: 21, ...linea }],
    ...extra,
  });
  const MENSAJE_CUENTA = 'La cuenta tiene que ser de gastos (grupo 6) o de inmovilizado (20, 21, 22 o 23).';

  it('una compra admite una linea a una subcuenta de inmovilizado', () => {
    expect(validarFacturaGasto(compra({ cuenta: '2130001' })).lineas[0].cuenta).toBe('2130001');
  });
  it('una compra admite la cuenta de inmovilizado de la factura (lineas sin cuenta)', () => {
    expect(validarFacturaGasto(compra({}, { cuentaGasto: '217' })).cuentaGasto).toBe('217');
  });
  it('solo en las facturas de tipo Compras', () => {
    const e1 = error(compra({ cuenta: '213' }, { tipoGasto: 'SUMINISTROS' }));
    expect(e1.status).toBe(400);
    expect(e1.campo).toBe('lineas.0.cuenta');
    expect(e1.message).toMatch(/inmovilizado/);
    const e2 = error({ ...valida(), cuentaGasto: '217' });
    expect(e2.status).toBe(400);
    expect(e2.campo).toBe('cuentaGasto');
  });
  it('ni financiero, ni amortizaciones, ni subgrupos sueltos', () => {
    for (const cuenta of ['250', '281', '21', '2']) {
      expect(error(compra({ cuenta }))).toEqual({ status: 400, message: MENSAJE_CUENTA, campo: 'lineas.0.cuenta' });
    }
  });
  it('la 628 sigue valiendo', () => {
    expect(validarFacturaGasto(compra({ cuenta: '628' })).lineas[0].cuenta).toBe('628');
  });
});

describe('FIS-14: profesional al 19 % (aviso, no error)', () => {
  const profesional = (tipoRetencion: number) => ({ ...valida(), fechaEmision: '2027-02-01', lineas: [{ ...valida().lineas[0], tipoRetencion }] });

  it('al dar de alta una factura de profesional al 19 % avisa y se guarda', () => {
    const d = validarFacturaGasto(profesional(19), { altaNueva: true });
    expect(d.lineas[0].tipoRetencion).toBe(19);
    expect(d.avisos).toEqual([expect.stringContaining('El 19 % no es el tipo de un profesional')]);
  });

  it('al 15 % o al 7 % no avisa; un alquiler al 19 % tampoco', () => {
    expect(validarFacturaGasto(profesional(15), { altaNueva: true }).avisos).toBeUndefined();
    expect(validarFacturaGasto(profesional(7), { altaNueva: true }).avisos).toBeUndefined();
    expect(validarFacturaGasto({ ...profesional(19), tipoGasto: 'ALQUILER' }, { altaNueva: true }).avisos).toBeUndefined();
  });
});

describe('D6 (B9-3-02): cuota de IVA de la línea, la que pone el proveedor', () => {
  const compra = (linea: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
    ...valida(),
    tipoGasto: 'COMPRA',
    lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: 21.5, tipoIva: 21, ...linea }],
    ...extra,
  });
  const abono = (linea: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    compra({ precioUnitario: -21.5, ...linea }, { rectificativa: { tipo: 'I', causa: 'DEVOLUCION', originales: [{ numero: 'F1', fecha: '2026-04-01' }] }, ...extra });

  it('sin la cuota, todo como siempre: 21,50 al 21 % son 4,51 y 26,01', () => {
    const d = validarFacturaGasto(compra());
    expect(d.lineas[0]).not.toHaveProperty('ivaFijado');
    expect(totalesRectificativa(d.lineas)).toMatchObject({ iva: 4.51, total: 26.01 });
  });

  it('la cuota del proveedor (4,52) manda en la línea y en el total (26,02)', () => {
    const d = validarFacturaGasto(compra({ cuotaIva: 4.52 }));
    expect(d.lineas[0].ivaFijado).toBe(4.52);
    expect(d.lineas[0]).not.toHaveProperty('cuotaIva');
    expect(totalesRectificativa(d.lineas)).toMatchObject({ base: 21.5, iva: 4.52, total: 26.02 });
  });

  it('el total del documento se cruza con la cuota escrita', () => {
    expect(() => validarFacturaGasto(compra({ cuotaIva: 4.53 }, { totalDocumento: 26.03 }))).not.toThrow();
    // 4,49 escrita y 26,03 en el papel: 4 céntimos de diferencia en el total.
    expect(error(compra({ cuotaIva: 4.49 }, { totalDocumento: 26.03 }))).toMatchObject({ status: 400, campo: 'totalDocumento' });
  });

  it('la cuota igual a la calculada pasa y no cambia nada', () => {
    const d = validarFacturaGasto(compra({ cuotaIva: 4.51 }));
    expect(d.lineas[0]).not.toHaveProperty('ivaFijado');
    expect(totalesRectificativa(d.lineas).total).toBe(26.01);
  });

  it('2 céntimos de margen, por arriba y por abajo; con 3, 400 con el campo, la cuota calculada y el margen', () => {
    expect(validarFacturaGasto(compra({ cuotaIva: 4.53 })).lineas[0].ivaFijado).toBe(4.53);
    expect(validarFacturaGasto(compra({ cuotaIva: 4.49 })).lineas[0].ivaFijado).toBe(4.49);
    for (const cuotaIva of [4.54, 4.48, 45.1]) {
      const e = error(compra({ cuotaIva }));
      expect(e).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
      expect(e.message).toMatch(/cuota de IVA/i);
      expect(e.message).toContain('4,51 €');
      expect(e.message).toContain('2 céntimos');
    }
  });

  it('cada línea con su cuota: el campo del error es el de la línea que falla', () => {
    const dos = (cuotaPortes: number) => ({
      ...compra(),
      lineas: [compra({ cuotaIva: 4.52 }).lineas[0], { descripcion: 'Portes', cantidad: 1, precioUnitario: 10, tipoIva: 21, cuotaIva: cuotaPortes }],
    });
    expect(error(dos(2.2))).toMatchObject({ status: 400, campo: 'lineas.1.cuotaIva' });
    const d = validarFacturaGasto(dos(2.11));
    expect(d.lineas.map((l) => l.ivaFijado)).toEqual([4.52, 2.11]);
    expect(totalesRectificativa(d.lineas)).toMatchObject({ base: 31.5, iva: 6.63, total: 38.13 });
  });

  it('con descuento, el margen se mide contra la cuota de la base ya descontada', () => {
    // 100 con el 10 % de descuento: base 90, cuota 18,90.
    expect(validarFacturaGasto(compra({ precioUnitario: 100, descuentoPorcentaje: 10, cuotaIva: 18.92 })).lineas[0].ivaFijado).toBe(18.92);
    expect(error(compra({ precioUnitario: 100, descuentoPorcentaje: 10, cuotaIva: 21 }))).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
  });

  it('una línea sin IVA (0 %, exenta) no admite cuota escrita distinta de 0', () => {
    expect(error(compra({ tipoIva: 0, cuotaIva: 0.01 }))).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(error(compra({ tipoIva: 0, cuotaIva: 0.01 })).message).toContain('0,00 €');
    const d = validarFacturaGasto(compra({ tipoIva: 0, cuotaIva: 0 }));
    expect(d.lineas[0]).not.toHaveProperty('ivaFijado');
  });

  it('inversión del sujeto pasivo, intracomunitaria y proveedor extranjero: líneas al 0 %, sin cuota escrita', () => {
    expect(error(compra({ tipoIva: 0, cuotaIva: 0.02 }, { tipoIvaIsp: 21 }))).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(error(compra({ tipoIva: 0, cuotaIva: 0.02 }, { tipoIvaIntra: 10 }), { paisProveedor: 'FR' })).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(error(compra({ tipoIva: 0, cuotaIva: 0.01 }), { paisProveedor: 'US' })).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(error(compra({ tipoIva: 0, cuotaIva: 0.01 }), { empresaEspanola: false })).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
  });

  it('C-D6-3: con tipo de IVA mayor que 0 y cuota calculada 0,00 €, el mensaje no dice que la línea no lleva IVA', () => {
    // 0,02 al 21 % da 0,0042: la cuota calculada redondea a 0,00. La regla no cambia (no admite cuota escrita).
    const pequena = error(compra({ precioUnitario: 0.02, cuotaIva: 0.01 }));
    expect(pequena).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(pequena.message).not.toMatch(/no lleva IVA/);
    expect(pequena.message).toContain('La cuota de IVA calculada de esta línea es 0,00 €');
    expect(pequena.message).toContain('no admite una cuota escrita');
    // Lo mismo con un descuento del 100 %.
    const regalada = error(compra({ descuentoPorcentaje: 100, cuotaIva: 0.01 }));
    expect(regalada).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(regalada.message).not.toMatch(/no lleva IVA/);
    expect(regalada.message).toContain('La cuota de IVA calculada de esta línea es 0,00 €');
    // Con cuota 0 o sin ella, la línea pasa, como antes.
    expect(validarFacturaGasto(compra({ precioUnitario: 0.02, cuotaIva: 0 })).lineas[0]).not.toHaveProperty('ivaFijado');
    // Y una línea al 0 % conserva su mensaje.
    expect(error(compra({ tipoIva: 0, cuotaIva: 0.01 })).message).toMatch(/no lleva IVA/);
  });

  it('la cuota escrita no puede ser 0 ni de signo contrario si la línea lleva IVA', () => {
    // 0,05 al 21 % da 0,01: un 0,00 o un -0,01 caben en los 2 céntimos, pero cambian lo que es la línea.
    expect(error(compra({ precioUnitario: 0.05, cuotaIva: 0 }))).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(error(compra({ precioUnitario: 0.05, cuotaIva: -0.01 }))).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(validarFacturaGasto(compra({ precioUnitario: 0.05, cuotaIva: 0.02 })).lineas[0].ivaFijado).toBe(0.02);
  });

  it('con deducción parcial y con retención, la regla es la misma', () => {
    const parcial = validarFacturaGasto(compra({ cuotaIva: 4.52, porcentajeDeducible: 50 }));
    expect(parcial.lineas[0]).toMatchObject({ ivaFijado: 4.52, porcentajeDeducible: 50 });
    const prof = validarFacturaGasto({ ...valida(), lineas: [{ descripcion: 'Minuta', cantidad: 1, precioUnitario: 21.5, tipoIva: 21, tipoRetencion: 15, cuotaIva: 4.52 }] });
    // Retención 3,23 (15 % de 21,50, redondeo de siempre): 21,50 + 4,52 - 3,23.
    expect(totalesRectificativa(prof.lineas)).toMatchObject({ iva: 4.52, retencion: 3.23, total: 22.79 });
  });

  it('la cuota tiene que ser un número', () => {
    expect(error(compra({ cuotaIva: '4,52' }))).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
  });

  it('abono por diferencias: la cuota va con el signo de la línea y deja la original a cero', () => {
    const d = validarFacturaGasto(abono({ cuotaIva: -4.52 }, { totalDocumento: -26.02 }));
    expect(d.lineas[0].ivaFijado).toBe(-4.52);
    expect(totalesRectificativa(d.lineas)).toMatchObject({ iva: -4.52, total: -26.02 });
    expect(error(abono({ cuotaIva: 4.52 }))).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
    expect(error(abono({ cuotaIva: -4.54 }))).toMatchObject({ status: 400, campo: 'lineas.0.cuotaIva' });
  });

  it('por sustitución con la original de fuera: la diferencia sale de las cuotas escritas de las dos facturas', () => {
    const cuerpo = (corregida: Record<string, unknown>, original: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      ...valida(),
      tipoGasto: 'COMPRA',
      ...extra,
      rectificativa: {
        tipo: 'S',
        causa: 'ERROR_DERECHO',
        originales: [{ numero: 'F1', fecha: '2026-04-01' }],
        importesOriginales: { lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: 21.5, tipoIva: 21, ...original }] },
        corregida: { lineas: [{ descripcion: 'Género', cantidad: 1, precioUnitario: 30, tipoIva: 21, ...corregida }] },
      },
    });
    // Original 21,50 + 4,52 (escrita); corregida 30 + 6,30: la diferencia son 8,50 + 1,78.
    const d = validarFacturaGasto(cuerpo({}, { cuotaIva: 4.52 }, { totalDocumento: 36.3 }));
    expect(d.lineas).toHaveLength(1);
    expect(d.lineas[0]).toMatchObject({ precioUnitario: 8.5, ivaFijado: 1.78 });
    // Corregida con cuota escrita 6,31: el total del documento es el de la corregida con esa cuota.
    const d2 = validarFacturaGasto(cuerpo({ cuotaIva: 6.31 }, {}, { totalDocumento: 36.31 }));
    expect(d2.lineas[0]).toMatchObject({ precioUnitario: 8.5, ivaFijado: 1.8 });
    expect(d2.rectificativa?.corregida?.lineas[0]).toMatchObject({ ivaFijado: 6.31 });
    expect(error(cuerpo({ cuotaIva: 7 }, {}))).toMatchObject({ status: 400, campo: 'rectificativa.corregida.lineas.0.cuotaIva' });
    expect(error(cuerpo({}, { cuotaIva: 5 }))).toMatchObject({ status: 400, campo: 'rectificativa.importesOriginales.lineas.0.cuotaIva' });
  });
});
