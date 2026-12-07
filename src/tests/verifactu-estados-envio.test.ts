/**
 * Estados del envio a la AEAT (services/verifactu/estadosEnvio.ts; plan F3):
 * transiciones, espera entre reintentos, lo que dice cada linea de la
 * respuesta (con las respuestas leidas por respuestas.ts) y el estado que se
 * copia en la factura.
 */
import {
  CODIGO_DUPLICADO,
  ESPERAS_REINTENTO_MIN,
  ESTADO_ENVIO,
  ESTADO_FACTURA,
  ESTADOS_ENVIO,
  ESTADOS_POR_ENVIAR,
  ESTADOS_RESPONDIDOS,
  ESTADOS_SIN_RESPUESTA,
  esEstadoEnvio,
  esperaReintentoMs,
  estadoFactura,
  estadosOrigen,
  proximoIntentoTrasError,
  puedePasar,
  resultadoDeLinea,
  TEXTO_ANULADO_EN_AEAT,
  TEXTO_DUPLICADO_CON_ERRORES,
} from '../services/verifactu/estadosEnvio';
import { leerRespuestaRegFactu, type LineaRespuestaAlta } from '../services/verifactu/respuestas';

const NS = 'https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/';

const linea = (l: Partial<LineaRespuestaAlta>): LineaRespuestaAlta => ({
  idEmisor: '89890001K',
  numSerie: 'A-2027-1',
  fechaExpedicion: '04-01-2027',
  tipoOperacion: 'Alta',
  subsanacion: false,
  rechazoPrevio: null,
  sinRegistroPrevio: false,
  refExterna: null,
  estado: 'Correcto',
  codigo: null,
  descripcion: null,
  duplicado: null,
  ...l,
});

const MIN = 60_000;

describe('estados y transiciones', () => {
  it('los siete estados del plan, y los grupos no se solapan donde no deben', () => {
    expect([...ESTADOS_ENVIO].sort()).toEqual(['ACEPTADO', 'ACEPTADO_CON_ERRORES', 'BLOQUEADO', 'ENVIANDO', 'ERROR_TEMPORAL', 'PENDIENTE', 'RECHAZADO']);
    expect([...ESTADOS_RESPONDIDOS, ...ESTADOS_SIN_RESPUESTA].sort()).toEqual([...ESTADOS_ENVIO].sort());
    expect(ESTADOS_POR_ENVIAR).toEqual(['PENDIENTE', 'ERROR_TEMPORAL']);
    expect(esEstadoEnvio('ACEPTADO')).toBe(true);
    expect(esEstadoEnvio('SUBSANADO')).toBe(false);
    expect(esEstadoEnvio(null)).toBe(false);
  });

  it('PENDIENTE y ERROR_TEMPORAL solo pasan a ENVIANDO; ENVIANDO, a cualquier resultado o a otro lote (recuperacion)', () => {
    expect(puedePasar('PENDIENTE', 'ENVIANDO')).toBe(true);
    expect(puedePasar('ERROR_TEMPORAL', 'ENVIANDO')).toBe(true);
    expect(puedePasar('PENDIENTE', 'ACEPTADO')).toBe(false);
    for (const a of ['ACEPTADO', 'ACEPTADO_CON_ERRORES', 'RECHAZADO', 'ERROR_TEMPORAL', 'BLOQUEADO', 'ENVIANDO']) expect(puedePasar('ENVIANDO', a)).toBe(true);
    expect(puedePasar('ENVIANDO', 'PENDIENTE')).toBe(false);
  });

  it('BLOQUEADO solo vuelve a PENDIENTE («Reintentar»); los respondidos no cambian; lo desconocido nunca pasa', () => {
    expect(puedePasar('BLOQUEADO', 'PENDIENTE')).toBe(true);
    expect(puedePasar('BLOQUEADO', 'ENVIANDO')).toBe(false);
    for (const de of ESTADOS_RESPONDIDOS) for (const a of ESTADOS_ENVIO) expect(puedePasar(de, a)).toBe(false);
    expect(puedePasar('RARO', 'ENVIANDO')).toBe(false);
    expect(puedePasar('PENDIENTE', 'RARO')).toBe(false);
  });

  it('estadosOrigen: de donde se llega a cada estado', () => {
    expect(estadosOrigen(ESTADO_ENVIO.ENVIANDO).sort()).toEqual(['ENVIANDO', 'ERROR_TEMPORAL', 'PENDIENTE']);
    expect(estadosOrigen(ESTADO_ENVIO.PENDIENTE)).toEqual(['BLOQUEADO']);
    expect(estadosOrigen(ESTADO_ENVIO.ACEPTADO)).toEqual(['ENVIANDO']);
  });
});

describe('espera entre reintentos', () => {
  it('1, 2, 5, 10, 30 y 60 minutos; despues, siempre 60', () => {
    expect(ESPERAS_REINTENTO_MIN).toEqual([1, 2, 5, 10, 30, 60]);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 50].map((n) => esperaReintentoMs(n) / MIN)).toEqual([1, 2, 5, 10, 30, 60, 60, 60, 60]);
  });

  it('nunca mas de una hora (art. 16.4) y lo que no es un numero valido cuenta como el primer intento', () => {
    expect(Math.max(...[1, 6, 100, 1e9, Infinity].map(esperaReintentoMs))).toBe(60 * MIN);
    expect([0, -3, NaN, 1.9].map((n) => esperaReintentoMs(n) / MIN)).toEqual([1, 1, 1, 1]);
  });

  it('proximoIntentoTrasError suma la espera a ahora', () => {
    const ahora = new Date('2027-01-04T09:15:00.000Z');
    expect(proximoIntentoTrasError(3, ahora).toISOString()).toBe('2027-01-04T09:20:00.000Z');
    expect(proximoIntentoTrasError(9, ahora).toISOString()).toBe('2027-01-04T10:15:00.000Z');
  });
});

describe('resultadoDeLinea', () => {
  it('Correcto → ACEPTADO sin error', () => {
    expect(resultadoDeLinea(linea({}))).toEqual({ estadoEnvio: 'ACEPTADO', codigoError: null, descripcionError: null, duplicado: false, anuladoEnAeat: false });
  });

  it('AceptadoConErrores → ACEPTADO_CON_ERRORES e Incorrecto → RECHAZADO, con el codigo (texto) y la descripcion', () => {
    expect(resultadoDeLinea(linea({ estado: 'AceptadoConErrores', codigo: 2000, descripcion: 'Huella incorrecta.' }))).toEqual({
      estadoEnvio: 'ACEPTADO_CON_ERRORES',
      codigoError: '2000',
      descripcionError: 'Huella incorrecta.',
      duplicado: false,
      anuladoEnAeat: false,
    });
    expect(resultadoDeLinea(linea({ estado: 'Incorrecto', codigo: 1104, descripcion: 'NumSerieFactura incorrecto.' }))).toMatchObject({
      estadoEnvio: 'RECHAZADO',
      codigoError: '1104',
      descripcionError: 'NumSerieFactura incorrecto.',
    });
    expect(resultadoDeLinea(linea({ estado: 'Incorrecto' }))).toMatchObject({ estadoEnvio: 'RECHAZADO', codigoError: null, descripcionError: null });
  });

  it('duplicado 3000 Correcta → ACEPTADO', () => {
    const l = linea({ estado: 'Incorrecto', codigo: CODIGO_DUPLICADO, descripcion: 'Duplicado.', duplicado: { idPeticion: '1', estado: 'Correcta', codigo: null, descripcion: null } });
    expect(resultadoDeLinea(l)).toEqual({ estadoEnvio: 'ACEPTADO', codigoError: null, descripcionError: null, duplicado: true, anuladoEnAeat: false });
  });

  it('duplicado 3000 AceptadaConErrores → ACEPTADO_CON_ERRORES con el error que tiene en la AEAT (no el 3000)', () => {
    const d = { idPeticion: '1', estado: 'AceptadaConErrores' as const, codigo: 2000, descripcion: 'Huella incorrecta.' };
    expect(resultadoDeLinea(linea({ estado: 'Incorrecto', codigo: 3000, duplicado: d }))).toEqual({
      estadoEnvio: 'ACEPTADO_CON_ERRORES',
      codigoError: '2000',
      descripcionError: 'Huella incorrecta.',
      duplicado: true,
      anuladoEnAeat: false,
    });
    // Si la AEAT no dice cual, se explica igualmente.
    expect(resultadoDeLinea(linea({ estado: 'Incorrecto', codigo: 3000, duplicado: { ...d, codigo: null, descripcion: null } }))).toMatchObject({
      estadoEnvio: 'ACEPTADO_CON_ERRORES',
      codigoError: null,
      descripcionError: TEXTO_DUPLICADO_CON_ERRORES,
    });
  });

  it('duplicado 3000 Anulada → ACEPTADO, «anulado en la AEAT» y marcado para revisarlo', () => {
    const l = linea({ estado: 'Incorrecto', codigo: 3000, duplicado: { idPeticion: '1', estado: 'Anulada', codigo: null, descripcion: null } });
    expect(resultadoDeLinea(l)).toEqual({ estadoEnvio: 'ACEPTADO', codigoError: '3000', descripcionError: TEXTO_ANULADO_EN_AEAT, duplicado: true, anuladoEnAeat: true });
    expect(TEXTO_ANULADO_EN_AEAT).toContain('anulado');
  });

  it('un 3000 sin RegistroDuplicado legible → null (se trata como sin linea y se reenvia)', () => {
    expect(resultadoDeLinea(linea({ estado: 'Incorrecto', codigo: 3000, descripcion: 'Duplicado.' }))).toBeNull();
  });

  it('de punta a punta: la respuesta leida de un lote con duplicados', () => {
    const dup = (num: string, estado: string) =>
      `<r:RespuestaLinea><r:IDFactura><s:IDEmisorFactura>89890001K</s:IDEmisorFactura><s:NumSerieFactura>${num}</s:NumSerieFactura><s:FechaExpedicionFactura>04-01-2027</s:FechaExpedicionFactura></r:IDFactura>` +
      '<r:Operacion><s:TipoOperacion>Alta</s:TipoOperacion></r:Operacion><r:EstadoRegistro>Incorrecto</r:EstadoRegistro><r:CodigoErrorRegistro>3000</r:CodigoErrorRegistro>' +
      `<r:RegistroDuplicado><s:IdPeticionRegistroDuplicado>1</s:IdPeticionRegistroDuplicado><s:EstadoRegistroDuplicado>${estado}</s:EstadoRegistroDuplicado></r:RegistroDuplicado></r:RespuestaLinea>`;
    const xml =
      `<r:RespuestaRegFactuSistemaFacturacion xmlns:r="${NS}RespuestaSuministro.xsd" xmlns:s="${NS}SuministroInformacion.xsd">` +
      '<r:Cabecera><s:ObligadoEmision><s:NombreRazon>EMPRESA PRUEBA SA</s:NombreRazon><s:NIF>89890001K</s:NIF></s:ObligadoEmision></r:Cabecera>' +
      `<r:TiempoEsperaEnvio>60</r:TiempoEsperaEnvio><r:EstadoEnvio>Incorrecto</r:EstadoEnvio>${dup('A-1', 'Correcta')}${dup('A-2', 'Anulada')}</r:RespuestaRegFactuSistemaFacturacion>`;
    const estados = leerRespuestaRegFactu(xml)!.lineas.map((l) => resultadoDeLinea(l)?.estadoEnvio);
    expect(estados).toEqual(['ACEPTADO', 'ACEPTADO']);
  });
});

describe('estado de la factura (IncomeInvoice.verifactuEstado)', () => {
  it('PENDIENTE hasta que hay respuesta definitiva; despues, el del registro', () => {
    expect(Object.values(ESTADO_FACTURA).sort()).toEqual(['ACEPTADO', 'ACEPTADO_CON_ERRORES', 'PENDIENTE', 'RECHAZADO']);
    expect(ESTADOS_ENVIO.map((e) => [e, estadoFactura(e)])).toEqual([
      ['PENDIENTE', 'PENDIENTE'],
      ['ENVIANDO', 'PENDIENTE'],
      ['ACEPTADO', 'ACEPTADO'],
      ['ACEPTADO_CON_ERRORES', 'ACEPTADO_CON_ERRORES'],
      ['RECHAZADO', 'RECHAZADO'],
      ['ERROR_TEMPORAL', 'PENDIENTE'],
      ['BLOQUEADO', 'PENDIENTE'],
    ]);
  });

  it('un estado desconocido nunca se da por aceptado', () => {
    expect(estadoFactura('SUBSANADO')).toBe('PENDIENTE');
    expect(estadoFactura('')).toBe('PENDIENTE');
  });

  it('cabe en la columna (VarChar 24)', () => {
    for (const e of [...ESTADOS_ENVIO, ...Object.values(ESTADO_FACTURA)]) expect(e.length).toBeLessThanOrEqual(24);
  });
});
