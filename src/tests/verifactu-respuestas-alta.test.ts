/**
 * Lectura de la respuesta de la AEAT al envio de registros
 * (RespuestaRegFactuSistemaFacturacion) y clasificacion del resultado del
 * envio (services/verifactu/respuestas.ts; plan F3, B1). Las respuestas de
 * ejemplo cumplen RespuestaSuministro.xsd: se comprueba con xmllint-wasm antes
 * de leerlas.
 */
import {
  clasificarEnvio,
  leerRespuestaRegFactu,
  MAX_DESCRIPCION_DUPLICADO,
  MAX_DESCRIPCION_LINEA,
  MENSAJES_CONEXION,
  type LineaRespuestaAlta,
  type RespuestaHttp,
} from '../services/verifactu/respuestas';
import { validarXsd } from './ayuda-xsd';

jest.setTimeout(120_000);

const NS = 'https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/';
const NIF = '89890001K';

const sobre = (cuerpo: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Header/><env:Body Id="Body">${cuerpo}</env:Body></env:Envelope>`;
const fault = (codigo: string, texto: string) =>
  sobre(`<env:Fault><faultcode>env:${codigo}</faultcode><faultstring>${texto}</faultstring><detail><callstack>x</callstack></detail></env:Fault>`);

interface Linea {
  num: string;
  estado: string;
  fecha?: string;
  tipo?: 'Alta' | 'Anulacion';
  subsanacion?: 'S' | 'N';
  rechazoPrevio?: 'N' | 'S' | 'X';
  sinRegistroPrevio?: 'S' | 'N';
  ref?: string;
  codigo?: number;
  descripcion?: string;
  duplicado?: { id: string; estado: string; codigo?: number; descripcion?: string };
}

const linea = (l: Linea) =>
  '<tikR:RespuestaLinea>' +
  `<tikR:IDFactura><tik:IDEmisorFactura>${NIF}</tik:IDEmisorFactura><tik:NumSerieFactura>${l.num}</tik:NumSerieFactura><tik:FechaExpedicionFactura>${l.fecha ?? '04-01-2027'}</tik:FechaExpedicionFactura></tikR:IDFactura>` +
  '<tikR:Operacion>' +
  `<tik:TipoOperacion>${l.tipo ?? 'Alta'}</tik:TipoOperacion>` +
  (l.subsanacion ? `<tik:Subsanacion>${l.subsanacion}</tik:Subsanacion>` : '') +
  (l.rechazoPrevio ? `<tik:RechazoPrevio>${l.rechazoPrevio}</tik:RechazoPrevio>` : '') +
  (l.sinRegistroPrevio ? `<tik:SinRegistroPrevio>${l.sinRegistroPrevio}</tik:SinRegistroPrevio>` : '') +
  '</tikR:Operacion>' +
  (l.ref ? `<tikR:RefExterna>${l.ref}</tikR:RefExterna>` : '') +
  `<tikR:EstadoRegistro>${l.estado}</tikR:EstadoRegistro>` +
  (l.codigo !== undefined ? `<tikR:CodigoErrorRegistro>${l.codigo}</tikR:CodigoErrorRegistro>` : '') +
  (l.descripcion !== undefined ? `<tikR:DescripcionErrorRegistro>${l.descripcion}</tikR:DescripcionErrorRegistro>` : '') +
  (l.duplicado
    ? '<tikR:RegistroDuplicado>' +
      `<tik:IdPeticionRegistroDuplicado>${l.duplicado.id}</tik:IdPeticionRegistroDuplicado>` +
      `<tik:EstadoRegistroDuplicado>${l.duplicado.estado}</tik:EstadoRegistroDuplicado>` +
      (l.duplicado.codigo !== undefined ? `<tik:CodigoErrorRegistro>${l.duplicado.codigo}</tik:CodigoErrorRegistro>` : '') +
      (l.duplicado.descripcion !== undefined ? `<tik:DescripcionErrorRegistro>${l.duplicado.descripcion}</tik:DescripcionErrorRegistro>` : '') +
      '</tikR:RegistroDuplicado>'
    : '') +
  '</tikR:RespuestaLinea>';

/** El cuerpo de la respuesta (lo que se valida contra el XSD). Sin CSV ni DatosPresentacion cuando se rechaza el envio. */
const respuesta = (o: { estado: string; lineas: Linea[]; csv?: string; espera?: string; presentacion?: boolean }) =>
  `<tikR:RespuestaRegFactuSistemaFacturacion xmlns:tikR="${NS}RespuestaSuministro.xsd" xmlns:tik="${NS}SuministroInformacion.xsd">` +
  (o.csv ? `<tikR:CSV>${o.csv}</tikR:CSV>` : '') +
  (o.presentacion === false
    ? ''
    : `<tikR:DatosPresentacion><tik:NIFPresentador>${NIF}</tik:NIFPresentador><tik:TimestampPresentacion>2027-01-04T10:15:07+01:00</tik:TimestampPresentacion></tikR:DatosPresentacion>`) +
  `<tikR:Cabecera><tik:ObligadoEmision><tik:NombreRazon>EMPRESA PRUEBA SA</tik:NombreRazon><tik:NIF>${NIF}</tik:NIF></tik:ObligadoEmision></tikR:Cabecera>` +
  `<tikR:TiempoEsperaEnvio>${o.espera ?? '60'}</tikR:TiempoEsperaEnvio>` +
  `<tikR:EstadoEnvio>${o.estado}</tikR:EstadoEnvio>` +
  o.lineas.map(linea).join('') +
  '</tikR:RespuestaRegFactuSistemaFacturacion>';

const CSV = 'A-YDSW8NLFLANWPM';

const EJEMPLOS = {
  correcto: respuesta({
    estado: 'Correcto',
    csv: CSV,
    lineas: [
      { num: 'A-2027-1', estado: 'Correcto', ref: 'clfactura00000000000000001' },
      { num: 'A-2027-2', estado: 'Correcto', ref: 'clfactura00000000000000002' },
    ],
  }),
  parcial: respuesta({
    estado: 'ParcialmenteCorrecto',
    csv: CSV,
    espera: '120',
    lineas: [
      { num: 'A-2027-3', estado: 'Correcto' },
      { num: 'A-2027-4', estado: 'AceptadoConErrores', codigo: 2000, descripcion: 'El cálculo de la huella suministrada es incorrecta.' },
      { num: 'A-2027-5', estado: 'Incorrecto', codigo: 1104, descripcion: 'Valor del campo NumSerieFactura incorrecto.' },
    ],
  }),
  conErrores: respuesta({
    estado: 'ParcialmenteCorrecto',
    csv: CSV,
    lineas: [{ num: 'A-2027-6', estado: 'AceptadoConErrores', codigo: 2000, descripcion: 'El cálculo de la huella suministrada es incorrecta.', subsanacion: 'N' }],
  }),
  incorrecto: respuesta({
    estado: 'Incorrecto',
    presentacion: false,
    lineas: [{ num: 'A-2027-7', estado: 'Incorrecto', codigo: 1104, descripcion: 'Valor del campo NumSerieFactura incorrecto.' }],
  }),
  duplicados: respuesta({
    estado: 'Incorrecto',
    presentacion: false,
    lineas: [
      { num: 'A-2027-8', estado: 'Incorrecto', codigo: 3000, descripcion: 'Registro de facturación duplicado.', duplicado: { id: '202701041015070001', estado: 'Correcta' } },
      {
        num: 'A-2027-9',
        estado: 'Incorrecto',
        codigo: 3000,
        descripcion: 'Registro de facturación duplicado.',
        duplicado: { id: '202701041015070002', estado: 'AceptadaConErrores', codigo: 2000, descripcion: 'El cálculo de la huella suministrada es incorrecta.' },
      },
      { num: 'A-2027-10', estado: 'Incorrecto', codigo: 3000, descripcion: 'Registro de facturación duplicado.', duplicado: { id: '202701041015070003', estado: 'Anulada' } },
    ],
  }),
  operaciones: respuesta({
    estado: 'Correcto',
    csv: CSV,
    lineas: [
      { num: 'A-2027-11', estado: 'Correcto', subsanacion: 'S', rechazoPrevio: 'S' },
      { num: 'A-2027-12', estado: 'Correcto', tipo: 'Anulacion', sinRegistroPrevio: 'S', rechazoPrevio: 'N' },
      { num: 'A&amp;B/13', estado: 'Correcto', subsanacion: 'S', rechazoPrevio: 'X' },
    ],
  }),
  sinEspera: respuesta({ estado: 'Correcto', csv: CSV, espera: '', lineas: [{ num: 'A-2027-14', estado: 'Correcto' }] }),
  largas: respuesta({
    estado: 'Incorrecto',
    presentacion: false,
    lineas: [
      { num: 'A-2027-15', estado: 'Incorrecto', codigo: 1100, descripcion: 'd'.repeat(1500) },
      { num: 'A-2027-16', estado: 'Incorrecto', codigo: 3000, descripcion: 'x', duplicado: { id: '1', estado: 'AceptadaConErrores', codigo: 2000, descripcion: 'e'.repeat(500) } },
    ],
  }),
};

const http = (status: number, cuerpo: string, tipoContenido: string | null = 'text/xml; charset=utf-8'): { respuesta: RespuestaHttp } => ({
  respuesta: { status, cuerpo, tipoContenido },
});
const errorNode = (code: string, message = 'fallo') => ({ error: Object.assign(new Error(message), { code }) });

const base = (l: Partial<LineaRespuestaAlta>): LineaRespuestaAlta => ({
  idEmisor: NIF,
  numSerie: '',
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

describe('las respuestas de ejemplo cumplen RespuestaSuministro.xsd', () => {
  it.each(Object.entries(EJEMPLOS))('%s', async (_, xml) => {
    const r = await validarXsd(xml, 'RespuestaSuministro.xsd');
    if (!r.valido) throw new Error(`No valida:\n${r.errores.slice(0, 5).join('\n')}\n\n${xml}`);
  });

  it('y el validador rechaza un EstadoEnvio que no existe (no da por buena cualquier cosa)', async () => {
    const malo = respuesta({ estado: 'Regular', csv: CSV, lineas: [{ num: 'A-1', estado: 'Correcto' }] });
    expect((await validarXsd(malo, 'RespuestaSuministro.xsd')).valido).toBe(false);
  });
});

describe('leerRespuestaRegFactu', () => {
  it('Correcto: CSV, TiempoEsperaEnvio, TimestampPresentacion y una linea por registro, con su RefExterna', () => {
    expect(leerRespuestaRegFactu(sobre(EJEMPLOS.correcto))).toEqual({
      csv: CSV,
      estadoEnvio: 'Correcto',
      tiempoEsperaSeg: 60,
      timestampPresentacion: '2027-01-04T10:15:07+01:00',
      lineas: [
        base({ numSerie: 'A-2027-1', refExterna: 'clfactura00000000000000001' }),
        base({ numSerie: 'A-2027-2', refExterna: 'clfactura00000000000000002' }),
      ],
      descartadas: 0,
    });
  });

  it('ParcialmenteCorrecto: cada linea con su estado, codigo y descripcion, y la espera nueva', () => {
    const r = leerRespuestaRegFactu(sobre(EJEMPLOS.parcial));
    expect(r).toMatchObject({ csv: CSV, estadoEnvio: 'ParcialmenteCorrecto', tiempoEsperaSeg: 120, descartadas: 0 });
    expect(r!.lineas).toEqual([
      base({ numSerie: 'A-2027-3' }),
      base({ numSerie: 'A-2027-4', estado: 'AceptadoConErrores', codigo: 2000, descripcion: 'El cálculo de la huella suministrada es incorrecta.' }),
      base({ numSerie: 'A-2027-5', estado: 'Incorrecto', codigo: 1104, descripcion: 'Valor del campo NumSerieFactura incorrecto.' }),
    ]);
  });

  it('AceptadoConErrores en una sola linea: tambien es una lista; Subsanacion=N es false', () => {
    const r = leerRespuestaRegFactu(sobre(EJEMPLOS.conErrores));
    expect(r!.lineas).toEqual([
      base({ numSerie: 'A-2027-6', estado: 'AceptadoConErrores', codigo: 2000, descripcion: 'El cálculo de la huella suministrada es incorrecta.' }),
    ]);
  });

  it('Incorrecto: sin CSV ni DatosPresentacion', () => {
    expect(leerRespuestaRegFactu(sobre(EJEMPLOS.incorrecto))).toEqual({
      csv: null,
      estadoEnvio: 'Incorrecto',
      tiempoEsperaSeg: 60,
      timestampPresentacion: null,
      lineas: [base({ numSerie: 'A-2027-7', estado: 'Incorrecto', codigo: 1104, descripcion: 'Valor del campo NumSerieFactura incorrecto.' })],
      descartadas: 0,
    });
  });

  it('duplicado 3000: lo que la AEAT ya tenia (Correcta, AceptadaConErrores con su error y Anulada)', () => {
    const r = leerRespuestaRegFactu(sobre(EJEMPLOS.duplicados));
    const dup = { estado: 'Incorrecto' as const, codigo: 3000, descripcion: 'Registro de facturación duplicado.' };
    expect(r!.lineas).toEqual([
      base({ numSerie: 'A-2027-8', ...dup, duplicado: { idPeticion: '202701041015070001', estado: 'Correcta', codigo: null, descripcion: null } }),
      base({
        numSerie: 'A-2027-9',
        ...dup,
        duplicado: { idPeticion: '202701041015070002', estado: 'AceptadaConErrores', codigo: 2000, descripcion: 'El cálculo de la huella suministrada es incorrecta.' },
      }),
      base({ numSerie: 'A-2027-10', ...dup, duplicado: { idPeticion: '202701041015070003', estado: 'Anulada', codigo: null, descripcion: null } }),
    ]);
  });

  it('Operacion: subsanacion, rechazo previo, anulacion sin registro previo, y el NumSerie sin entidades', () => {
    const r = leerRespuestaRegFactu(sobre(EJEMPLOS.operaciones));
    expect(r!.lineas).toEqual([
      base({ numSerie: 'A-2027-11', subsanacion: true, rechazoPrevio: 'S' }),
      base({ numSerie: 'A-2027-12', tipoOperacion: 'Anulacion', sinRegistroPrevio: true, rechazoPrevio: 'N' }),
      base({ numSerie: 'A&B/13', subsanacion: true, rechazoPrevio: 'X' }),
    ]);
  });

  it('TiempoEsperaEnvio vacio (el XSD lo admite): null, y la cadena se queda con el que tenia', () => {
    expect(leerRespuestaRegFactu(sobre(EJEMPLOS.sinEspera))?.tiempoEsperaSeg).toBeNull();
  });

  it('las descripciones se guardan enteras hasta el tope del XSD (1500 en la linea, 500 en el duplicado)', () => {
    const [a, b] = leerRespuestaRegFactu(sobre(EJEMPLOS.largas))!.lineas;
    expect(a.descripcion).toHaveLength(MAX_DESCRIPCION_LINEA);
    expect(b.duplicado?.descripcion).toHaveLength(MAX_DESCRIPCION_DUPLICADO);
    const larga = respuesta({ estado: 'Incorrecto', presentacion: false, lineas: [{ num: 'A-1', estado: 'Incorrecto', codigo: 1100, descripcion: 'd'.repeat(3000) }] });
    expect(leerRespuestaRegFactu(sobre(larga))!.lineas[0].descripcion).toHaveLength(MAX_DESCRIPCION_LINEA);
  });

  it('se lee igual sin sobre SOAP y con otros prefijos', () => {
    expect(leerRespuestaRegFactu(EJEMPLOS.correcto)?.lineas).toHaveLength(2);
    const otros = EJEMPLOS.correcto.replace(/tikR:/g, 'r:').replace('xmlns:tikR=', 'xmlns:r=').replace(/tik:/g, 's:').replace('xmlns:tik=', 'xmlns:s=');
    expect(leerRespuestaRegFactu(sobre(otros))?.lineas).toHaveLength(2);
  });

  it('las lineas que no se entienden se descartan una a una y se cuentan; el resto y el CSV se aprovechan', () => {
    const rara = EJEMPLOS.parcial
      .replace('<tikR:EstadoRegistro>Incorrecto</tikR:EstadoRegistro>', '<tikR:EstadoRegistro>Regular</tikR:EstadoRegistro>')
      .replace('<tik:TipoOperacion>Alta</tik:TipoOperacion>', '<tik:TipoOperacion>Otra</tik:TipoOperacion>');
    const r = leerRespuestaRegFactu(sobre(rara));
    expect(r).toMatchObject({ csv: CSV, estadoEnvio: 'ParcialmenteCorrecto', descartadas: 2 });
    expect(r!.lineas.map((l) => l.numSerie)).toEqual(['A-2027-4']);
    // Sin IDFactura, o con «Anulado» (no es un estado de linea), tambien fuera.
    const sinId = EJEMPLOS.conErrores.replace(/<tikR:IDFactura>.*<\/tikR:IDFactura>/, '');
    expect(leerRespuestaRegFactu(sobre(sinId))).toMatchObject({ lineas: [], descartadas: 1 });
    const anulado = EJEMPLOS.incorrecto.replace('<tikR:EstadoRegistro>Incorrecto<', '<tikR:EstadoRegistro>Anulado<');
    expect(leerRespuestaRegFactu(sobre(anulado))).toMatchObject({ lineas: [], descartadas: 1 });
  });

  it('un duplicado con un estado que no se conoce se lee sin RegistroDuplicado', () => {
    const raro = EJEMPLOS.duplicados.replace('<tik:EstadoRegistroDuplicado>Anulada<', '<tik:EstadoRegistroDuplicado>Rara<');
    expect(leerRespuestaRegFactu(sobre(raro))!.lineas[2]).toMatchObject({ numSerie: 'A-2027-10', codigo: 3000, duplicado: null });
  });

  it('no es una respuesta al alta: sin EstadoEnvio valido, otra respuesta, Fault, HTML, vacio o con DTD', () => {
    expect(leerRespuestaRegFactu(sobre(EJEMPLOS.correcto.replace('<tikR:EstadoEnvio>Correcto<', '<tikR:EstadoEnvio>Regular<')))).toBeNull();
    expect(leerRespuestaRegFactu(sobre(EJEMPLOS.correcto.replace(/<tikR:EstadoEnvio>Correcto<\/tikR:EstadoEnvio>/, '')))).toBeNull();
    expect(leerRespuestaRegFactu(sobre('<otra>cosa</otra>'))).toBeNull();
    expect(leerRespuestaRegFactu(fault('Client', 'Codigo[4102].El XML no cumple el esquema.'))).toBeNull();
    expect(leerRespuestaRegFactu('<!DOCTYPE html><html><body>Error</body></html>')).toBeNull();
    expect(leerRespuestaRegFactu('')).toBeNull();
    expect(leerRespuestaRegFactu(`<!DOCTYPE x [<!ENTITY e "boom">]>${sobre(EJEMPLOS.correcto).replace('<?xml version="1.0" encoding="UTF-8"?>', '')}`)).toBeNull();
  });
});

describe('clasificarEnvio', () => {
  it('respuesta al alta con HTTP 200: RESPUESTA, con la respuesta leida', () => {
    for (const xml of [EJEMPLOS.correcto, EJEMPLOS.parcial, EJEMPLOS.conErrores, EJEMPLOS.incorrecto, EJEMPLOS.duplicados]) {
      const r = clasificarEnvio(http(200, sobre(xml)));
      expect(r).toEqual({ tipo: 'RESPUESTA', respuesta: leerRespuestaRegFactu(sobre(xml)), httpStatus: 200 });
    }
  });

  it('una respuesta valida con un HTTP que no es 2xx no se da por buena: TEMPORAL (al reenviar, la AEAT contesta 3000)', () => {
    expect(clasificarEnvio(http(500, sobre(EJEMPLOS.correcto)))).toEqual({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA', httpStatus: 500 });
  });

  it('Fault Client 4102 (esquema): BLOQUEADO, y es un fallo de la app', () => {
    expect(clasificarEnvio(http(500, fault('Client', 'Codigo[4102].El XML no cumple el esquema. Falta informar campo obligatorio.: Huella')))).toEqual({
      tipo: 'BLOQUEADO',
      codigo: 4102,
      texto: 'Codigo[4102].El XML no cumple el esquema. Falta informar campo obligatorio.: Huella',
      faultCode: 'Client',
      falloApp: true,
      httpStatus: 500,
    });
  });

  it('Fault Client 4112 (titular del certificado): BLOQUEADO, y no es un fallo de la app', () => {
    expect(clasificarEnvio(http(500, fault('Client', 'Codigo[4112].El titular del certificado debe ser Obligado Emisión, un Colaborador Social, un Apoderado o un Sucesor.')))).toMatchObject({
      tipo: 'BLOQUEADO',
      codigo: 4112,
      faultCode: 'Client',
      falloApp: false,
      httpStatus: 500,
    });
  });

  it('cualquier Fault que no sea de servidor bloquea, tenga codigo o no', () => {
    expect(clasificarEnvio(http(500, fault('Client', 'Algo sin codigo')))).toMatchObject({ tipo: 'BLOQUEADO', codigo: null, texto: 'Algo sin codigo', falloApp: false });
    expect(clasificarEnvio(http(500, fault('VersionMismatch', 'Version')))).toMatchObject({ tipo: 'BLOQUEADO', faultCode: 'VersionMismatch' });
  });

  it('Fault Server (y Server.*): TEMPORAL, con el codigo y el texto para el lote', () => {
    expect(clasificarEnvio(http(500, fault('Server', 'Error interno del servidor')))).toEqual({
      tipo: 'TEMPORAL',
      motivo: 'ERROR_AEAT',
      httpStatus: 500,
      faultCode: 'Server',
      codigo: null,
      texto: 'Error interno del servidor',
    });
    expect(clasificarEnvio(http(500, fault('Server.userException', 'Codigo[4108].Error técnico')))).toMatchObject({ tipo: 'TEMPORAL', codigo: 4108, faultCode: 'Server.userException' });
  });

  it('HTML: 401 y 403 (certificado rechazado) BLOQUEADO; 5xx, TEMPORAL por error de la AEAT; otro, TEMPORAL inesperada', () => {
    const html = '<!DOCTYPE html><html><body>Error</body></html>';
    const rechazado = { tipo: 'BLOQUEADO', codigo: null, texto: MENSAJES_CONEXION.certificadoRechazado, faultCode: '', falloApp: false, motivo: 'CERTIFICADO_RECHAZADO' };
    expect(clasificarEnvio(http(403, html, 'text/html'))).toEqual({ ...rechazado, httpStatus: 403 });
    expect(clasificarEnvio(http(401, html, null))).toEqual({ ...rechazado, httpStatus: 401 });
    expect(clasificarEnvio(http(503, html, 'text/html'))).toEqual({ tipo: 'TEMPORAL', motivo: 'ERROR_AEAT', httpStatus: 503 });
    expect(clasificarEnvio(http(200, html, null))).toEqual({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA', httpStatus: 200 });
    // Una respuesta valida servida como HTML tampoco se lee.
    expect(clasificarEnvio(http(200, sobre(EJEMPLOS.correcto), 'text/html'))).toMatchObject({ tipo: 'TEMPORAL' });
  });

  it('vacio, otra cosa o con DTD: TEMPORAL', () => {
    expect(clasificarEnvio(http(200, ''))).toEqual({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA', httpStatus: 200 });
    expect(clasificarEnvio(http(204, '', null))).toEqual({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA', httpStatus: 204 });
    expect(clasificarEnvio(http(200, sobre('<otra>cosa</otra>')))).toMatchObject({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA' });
    const conDtd = `<!DOCTYPE x [<!ENTITY e "boom">]>${sobre(EJEMPLOS.correcto).replace('<?xml version="1.0" encoding="UTF-8"?>', '')}`;
    expect(clasificarEnvio(http(200, conDtd))).toEqual({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA', httpStatus: 200 });
    // Un Fault con DTD tampoco bloquea: no se lee.
    expect(clasificarEnvio(http(500, `<!DOCTYPE x>${fault('Client', 'Codigo[4112].x')}`))).toMatchObject({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA' });
  });

  it('HTTP 5xx sin XML valido: TEMPORAL, error de la AEAT', () => {
    expect(clasificarEnvio(http(502, 'Bad gateway', 'text/plain'))).toEqual({ tipo: 'TEMPORAL', motivo: 'ERROR_AEAT', httpStatus: 502 });
    expect(clasificarEnvio(http(500, '<a><b>', 'text/xml'))).toEqual({ tipo: 'TEMPORAL', motivo: 'ERROR_AEAT', httpStatus: 500 });
  });

  it.each([
    ['ENOTFOUND', 'RED'],
    ['ECONNREFUSED', 'RED'],
    ['ETIMEDOUT', 'TIEMPO_AGOTADO'],
    ['ECONNABORTED', 'TIEMPO_AGOTADO'],
    ['ECONNRESET', 'TLS_CORTADO'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SERVIDOR_NO_FIABLE'],
    ['ALGO_RARO', 'RESPUESTA_INESPERADA'],
  ])('error de red %s: TEMPORAL, %s', (code, motivo) => {
    expect(clasificarEnvio(errorNode(code))).toEqual({ tipo: 'TEMPORAL', motivo });
  });

  it.each(['EPROTO', 'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED'])('la AEAT no acepta el certificado (%s): BLOQUEADO, sin codigo y sin incidencia', (code) => {
    expect(clasificarEnvio(errorNode(code))).toEqual({
      tipo: 'BLOQUEADO',
      codigo: null,
      texto: MENSAJES_CONEXION.certificadoRechazado,
      faultCode: '',
      falloApp: false,
      motivo: 'CERTIFICADO_RECHAZADO',
    });
    const alerta = Object.assign(new Error('write EPROTO ... ssl3_read_bytes:sslv3 alert bad certificate'), { code: 'ALGO' });
    expect(clasificarEnvio({ error: alerta })).toMatchObject({ tipo: 'BLOQUEADO', motivo: 'CERTIFICADO_RECHAZADO' });
  });

  it('el tiempo agotado del AbortSignal y un error que no es de Node: TEMPORAL', () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    expect(clasificarEnvio({ error: timeout })).toEqual({ tipo: 'TEMPORAL', motivo: 'TIEMPO_AGOTADO' });
    expect(clasificarEnvio({ error: undefined })).toEqual({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA' });
    expect(clasificarEnvio({ error: 'texto' })).toEqual({ tipo: 'TEMPORAL', motivo: 'RESPUESTA_INESPERADA' });
  });
});
