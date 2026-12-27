/**
 * Trabajador del envio de registros de VERI*FACTU (services/verifactu/envio.service;
 * plan F3, B2) sobre BD real, contra un servidor HTTPS LOCAL que hace de AEAT
 * (nunca prewww1 ni www1), con una CA y certificados generados aqui:
 *  - envio correcto con su CSV, y la factura refleja el estado;
 *  - control de flujo (TiempoEsperaEnvio) y 1000 registros o mas sin esperar;
 *  - error de red: ERROR_TEMPORAL con espera creciente e incidencia, el lote
 *    siguiente con Incidencia=S y la incidencia cerrada al responder bien;
 *  - Fault Client: BLOQUEADO, la cadena se para y «Reintentar» la reanuda;
 *  - duplicados 3000, rechazos y registros sin linea;
 *  - orden estricto, corte del lote al repetir factura y recuperacion de ENVIANDO vencido;
 *  - dos trabajadores a la vez: un solo lote;
 *  - PRODUCCION con el candado cerrado y sin certificado: ni se envia ni se toca.
 *
 * Tambien se pasa con DATABASE_URL ...?connection_limit=1 (una sola conexion, como en Vercel).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import https from 'https';
import type { AddressInfo } from 'net';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { controlCif } from '../utils/nif';
import { hoyEspana } from '../utils/fechas';
import { listarSeries } from '../services/series.service';
import { incomeInvoicesService, type CrearFacturaIngresoDTO } from '../services/income-invoices.service';
import { fijarDestinoParaTests } from '../services/verifactu/cliente-aeat';
import { subirCertificado } from '../services/verifactu/certificado.service';
import { claveLinea, claveRegistro, elegirLote, enviarPendientes } from '../services/verifactu/envio.service';
import { TEXTO_ANULADO_EN_AEAT } from '../services/verifactu/estadosEnvio';
import { crearCa, crearCertificado, pkcs12, sujetoRepresentante, type CertificadoPrueba } from './ayuda-certificados';
import { marcarEmpresaPruebas } from './ayuda-empresa-pruebas';
import { validarXsd } from './ayuda-xsd';

jest.setTimeout(240_000);

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const HOY = hoyEspana();
const CLAVE = 'clave-de-prueba';
const NS = 'https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/';
const CSV = 'A-YDSW8NLFLANWPM';
const PRESUPUESTO = 25_000;
const MIN = 60_000;

const cif = () => {
  const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
  return `A${siete}${controlCif(siete).cifra}`;
};

// ---------- La AEAT de mentira ----------

interface RegistroPedido {
  idEmisor: string;
  numSerie: string;
  fecha: string;
  ref: string | null;
  tipo: 'Alta' | 'Anulacion';
}

/** Los registros de una peticion, en orden (el primer IDFactura de cada RegistroFactura). */
function registrosPedidos(peticion: string): RegistroPedido[] {
  return [...peticion.matchAll(/<sfLR:RegistroFactura>([\s\S]*?)<\/sfLR:RegistroFactura>/g)].map(([, b]) => ({
    idEmisor: /<sf:IDEmisorFactura(?:Anulada)?>([^<]*)</.exec(b)![1],
    numSerie: /<sf:NumSerieFactura(?:Anulada)?>([^<]*)</.exec(b)![1],
    fecha: /<sf:FechaExpedicionFactura(?:Anulada)?>([^<]*)</.exec(b)![1],
    ref: /<sf:RefExterna>([^<]*)</.exec(b)?.[1] ?? null,
    tipo: b.includes('<sf:RegistroAnulacion') ? 'Anulacion' : 'Alta',
  }));
}

interface Linea {
  estado: string;
  codigo?: number;
  descripcion?: string;
  duplicado?: { estado: string; codigo?: number; descripcion?: string };
  ref?: string | null;
}

const lineaXml = (r: RegistroPedido, l: Linea) =>
  '<tikR:RespuestaLinea>' +
  `<tikR:IDFactura><tik:IDEmisorFactura>${r.idEmisor}</tik:IDEmisorFactura><tik:NumSerieFactura>${r.numSerie}</tik:NumSerieFactura><tik:FechaExpedicionFactura>${r.fecha}</tik:FechaExpedicionFactura></tikR:IDFactura>` +
  `<tikR:Operacion><tik:TipoOperacion>${r.tipo}</tik:TipoOperacion></tikR:Operacion>` +
  ((l.ref === undefined ? r.ref : l.ref) ? `<tikR:RefExterna>${l.ref === undefined ? r.ref : l.ref}</tikR:RefExterna>` : '') +
  `<tikR:EstadoRegistro>${l.estado}</tikR:EstadoRegistro>` +
  (l.codigo !== undefined ? `<tikR:CodigoErrorRegistro>${l.codigo}</tikR:CodigoErrorRegistro>` : '') +
  (l.descripcion !== undefined ? `<tikR:DescripcionErrorRegistro>${l.descripcion}</tikR:DescripcionErrorRegistro>` : '') +
  (l.duplicado
    ? '<tikR:RegistroDuplicado><tik:IdPeticionRegistroDuplicado>202701041015070001</tik:IdPeticionRegistroDuplicado>' +
      `<tik:EstadoRegistroDuplicado>${l.duplicado.estado}</tik:EstadoRegistroDuplicado>` +
      (l.duplicado.codigo !== undefined ? `<tik:CodigoErrorRegistro>${l.duplicado.codigo}</tik:CodigoErrorRegistro>` : '') +
      (l.duplicado.descripcion !== undefined ? `<tik:DescripcionErrorRegistro>${l.duplicado.descripcion}</tik:DescripcionErrorRegistro>` : '') +
      '</tikR:RegistroDuplicado>'
    : '') +
  '</tikR:RespuestaLinea>';

const sobre = (cuerpo: string) => `<?xml version="1.0" encoding="UTF-8"?><env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Body>${cuerpo}</env:Body></env:Envelope>`;

/**
 * Respuesta de alta a una peticion: una linea por registro (o ninguna si `linea`
 * devuelve null). EstadoEnvio segun las lineas.
 */
function respuestaA(peticion: string, o: { linea?: (r: RegistroPedido, i: number) => Linea | null; espera?: number } = {}): string {
  const pedidos = registrosPedidos(peticion);
  const lineas = pedidos.map((r, i) => [r, (o.linea ?? (() => ({ estado: 'Correcto' })))(r, i)] as const).filter((x): x is readonly [RegistroPedido, Linea] => x[1] !== null);
  const correctas = lineas.filter(([, l]) => l.estado !== 'Incorrecto').length;
  const estado = correctas === lineas.length && lineas.length === pedidos.length ? 'Correcto' : correctas === 0 ? 'Incorrecto' : 'ParcialmenteCorrecto';
  const nif = pedidos[0]?.idEmisor ?? '89890001K';
  return sobre(
    `<tikR:RespuestaRegFactuSistemaFacturacion xmlns:tikR="${NS}RespuestaSuministro.xsd" xmlns:tik="${NS}SuministroInformacion.xsd">` +
      (estado !== 'Incorrecto' ? `<tikR:CSV>${CSV}</tikR:CSV>` : '') +
      `<tikR:DatosPresentacion><tik:NIFPresentador>${nif}</tik:NIFPresentador><tik:TimestampPresentacion>2027-01-04T10:15:07+01:00</tik:TimestampPresentacion></tikR:DatosPresentacion>` +
      `<tikR:Cabecera><tik:ObligadoEmision><tik:NombreRazon>EMPRESA</tik:NombreRazon><tik:NIF>${nif}</tik:NIF></tik:ObligadoEmision></tikR:Cabecera>` +
      `<tikR:TiempoEsperaEnvio>${o.espera ?? 60}</tikR:TiempoEsperaEnvio>` +
      `<tikR:EstadoEnvio>${estado}</tikR:EstadoEnvio>` +
      lineas.map(([r, l]) => lineaXml(r, l)).join('') +
      '</tikR:RespuestaRegFactuSistemaFacturacion>',
  );
}

const faultCliente = (codigo: number, texto: string) =>
  sobre(`<env:Fault><faultcode>env:Client</faultcode><faultstring>Codigo[${codigo}].${texto}</faultstring><detail><callstack>x</callstack></detail></env:Fault>`);

type Respuesta = { status?: number; cuerpo: string } | 'CORTAR';
let peticiones: string[] = [];
let responder: (peticion: string) => Respuesta | Promise<Respuesta> = (p) => ({ cuerpo: respuestaA(p) });

let ca: CertificadoPrueba;
let servidor: https.Server;

// ---------- Empresas y facturas ----------

const clientes: Record<string, string> = {};
let n = 0;
async function empresa(o: { certificado?: boolean; produccion?: boolean } = {}): Promise<string> {
  const id = `vfenv-${SUFIJO}-${++n}`;
  const nif = cif();
  await prisma.company.create({ data: { id, name: `Envío ${n}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
  await prisma.legalConfig.create({ data: { companyId: id, tipoSociedad: 'SA', denominacion: `EMPRESA ENVIO ${n} SA`, nif } });
  await listarSeries(id);
  if (o.produccion) {
    await prisma.verifactuConfig.create({ data: { companyId: id, estado: 'ACTIVO', entorno: 'PRODUCCION', activaDesde: new Date(Date.now() - 3_600_000) } });
  } else {
    await prisma.verifactuConfig.create({ data: { companyId: id, estado: 'PRUEBAS', entorno: 'PRUEBAS' } });
    await marcarEmpresaPruebas(prisma, id);
  }
  clientes[id] = (await prisma.customer.create({ data: { companyId: id, nombreFiscal: 'Cliente SL', nifCif: 'B12345674', pais: 'ES' } })).id;
  if (o.certificado !== false) {
    const cert = crearCertificado({ sujeto: sujetoRepresentante(nif, `EMPRESA ENVIO ${n} SA`), firmante: ca });
    const admin = await prisma.user.create({ data: { email: `vfenv-${SUFIJO}-${n}@test.local`, passwordHash: 'x' }, select: { id: true } });
    await subirCertificado(id, admin.id, { pfx: pkcs12({ cert, contrasena: CLAVE }), contrasena: CLAVE });
  }
  return id;
}

const emitir = (companyId: string) =>
  incomeInvoicesService.crearIngreso({
    companyId,
    customer: { id: clientes[companyId] },
    fechaEmision: HOY,
    lineas: [{ descripcion: 'Servicio', cantidad: 1, precioUnitario: 100, tipoIva: 21 }],
  } as CrearFacturaIngresoDTO);

const registros = (companyId: string) => prisma.verifactuRegistro.findMany({ where: { companyId }, orderBy: { numeroEnCadena: 'asc' } });
const cadenaDe = (companyId: string, entorno = 'PRUEBAS') => prisma.verifactuCadena.findUniqueOrThrow({ where: { companyId_entorno: { companyId, entorno } } });
const factura = (id: string) => prisma.incomeInvoice.findUniqueOrThrow({ where: { id }, select: { verifactuEstado: true } });
const enviar = (companyId: string, ahora?: Date) => enviarPendientes({ companyId, presupuestoMs: PRESUPUESTO, ...(ahora ? { ahora } : {}) });
const bitacora = (companyId: string, tipo: string) => prisma.verifactuBitacora.findMany({ where: { companyId, tipo }, orderBy: { createdAt: 'asc' } });
const enMs = (ms: number) => new Date(Date.now() + ms);
const UNA_CONEXION = /connection_limit=1(\D|$)/.test(process.env.DATABASE_URL ?? '');

beforeAll(async () => {
  ca = crearCa();
  const srv = crearCertificado({ sujeto: [{ name: 'commonName', value: 'localhost' }], firmante: ca, dns: ['localhost'], ips: ['127.0.0.1'] });
  servidor = https.createServer({ key: srv.clavePem, cert: srv.certPem, ca: ca.certPem, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    let cuerpo = '';
    req.on('data', (c) => (cuerpo += c));
    req.on('end', async () => {
      peticiones.push(cuerpo);
      const r = await responder(cuerpo);
      if (r === 'CORTAR') {
        req.socket.destroy();
        return;
      }
      res.statusCode = r.status ?? 200;
      res.setHeader('Content-Type', 'text/xml; charset=utf-8');
      res.end(r.cuerpo);
    });
  });
  await new Promise<void>((ok) => servidor.listen(0, '127.0.0.1', () => ok()));
  fijarDestinoParaTests({ url: `https://localhost:${(servidor.address() as AddressInfo).port}/`, ca: ca.certPem });
});

afterAll(async () => {
  fijarDestinoParaTests(null);
  await new Promise<void>((ok) => servidor.close(() => ok()));
});

const normal = (p: string): Respuesta => ({ cuerpo: respuestaA(p) });
const reiniciar = (r: typeof responder = normal) => {
  peticiones = [];
  responder = r;
};

// ---------- Puras ----------

describe('lote y casado de lineas (puras)', () => {
  const ahora = new Date('2027-01-04T10:00:00Z');
  const antes = new Date('2027-01-04T09:00:00Z');
  const despues = new Date('2027-01-04T11:00:00Z');
  const r = (num: string, extra: Partial<{ estadoEnvio: string; proximoIntento: Date; bloqueadoHasta: Date | null; fechaExpedicion: string }> = {}) => ({
    estadoEnvio: 'PENDIENTE',
    proximoIntento: antes,
    bloqueadoHasta: null,
    idEmisor: '89890001K',
    numSerie: num,
    fechaExpedicion: '04-01-2027',
    ...extra,
  });

  it('corta antes de repetir una factura (mismo IDFactura) y antes del primero que tiene que esperar', () => {
    expect(elegirLote([r('A1'), r('A2'), r('A1'), r('A3')], ahora).map((x) => x.numSerie)).toEqual(['A1', 'A2']);
    // La misma serie y numero con otra fecha es otra factura.
    expect(elegirLote([r('A1'), r('A1', { fechaExpedicion: '05-01-2027' })], ahora)).toHaveLength(2);
    expect(elegirLote([r('A1'), r('A2', { estadoEnvio: 'ERROR_TEMPORAL', proximoIntento: despues }), r('A3')], ahora).map((x) => x.numSerie)).toEqual(['A1']);
    expect(elegirLote([r('A1', { estadoEnvio: 'ERROR_TEMPORAL', proximoIntento: despues }), r('A2')], ahora)).toEqual([]);
  });

  it('un BLOQUEADO corta el lote: no sale nada detras (orden estricto)', () => {
    expect(elegirLote([r('A1', { estadoEnvio: 'BLOQUEADO' }), r('A2'), r('A3')], ahora)).toEqual([]);
    expect(elegirLote([r('A1'), r('A2', { estadoEnvio: 'BLOQUEADO' }), r('A3')], ahora).map((x) => x.numSerie)).toEqual(['A1']);
  });

  it('un PENDIENTE sale aunque su proximoIntento vaya por delante (reloj de la base de datos)', () => {
    expect(elegirLote([r('A1', { proximoIntento: despues }), r('A2', { proximoIntento: despues })], ahora)).toHaveLength(2);
  });

  it('ENVIANDO entra solo con el bloqueo vencido; como mucho 1000', () => {
    expect(elegirLote([r('A1', { estadoEnvio: 'ENVIANDO', bloqueadoHasta: antes }), r('A2')], ahora)).toHaveLength(2);
    expect(elegirLote([r('A1', { estadoEnvio: 'ENVIANDO', bloqueadoHasta: despues }), r('A2')], ahora)).toEqual([]);
    expect(elegirLote(Array.from({ length: 1001 }, (_, i) => r(`A${i}`)), ahora)).toHaveLength(1000);
  });

  it('sin Subsanacion ni RechazoPrevio vale lo mismo que N en los dos lados', () => {
    const reg = { idEmisor: '89890001K', numSerie: 'A1', fechaExpedicion: '04-01-2027', tipo: 'ALTA', subsanacion: false, rechazoPrevio: null };
    const lin = { idEmisor: '89890001K', numSerie: 'A1', fechaExpedicion: '04-01-2027', tipoOperacion: 'Alta' as const, subsanacion: false, rechazoPrevio: null };
    expect(claveRegistro(reg)).toBe(claveLinea(lin));
    expect(claveRegistro({ ...reg, rechazoPrevio: 'N' })).toBe(claveLinea(lin));
    expect(claveRegistro({ ...reg, subsanacion: true, rechazoPrevio: 'X' })).toBe(claveLinea({ ...lin, subsanacion: true, rechazoPrevio: 'X' }));
    expect(claveRegistro({ ...reg, subsanacion: true })).not.toBe(claveLinea(lin));
    expect(claveRegistro({ ...reg, tipo: 'ANULACION' })).not.toBe(claveLinea(lin));
  });
});

// ---------- Con BD y servidor local ----------

describe('enviarPendientes (BD real, servidor local)', () => {
  it('envio correcto: un lote, CSV en el lote y en los registros, la factura ACEPTADO y el control de flujo puesto', async () => {
    const E = await empresa();
    const f1 = await emitir(E);
    const f2 = await emitir(E);
    expect((await factura(f1.id)).verifactuEstado).toBe('PENDIENTE');
    reiniciar();
    const ahora = new Date();
    const r = await enviar(E, ahora);
    expect(r).toMatchObject({ cadenas: 1, lotes: 1, registros: 2, aceptados: 2, conErrores: 0, rechazados: 0, temporales: 0, bloqueados: 0, omitidas: [] });
    expect(peticiones).toHaveLength(1);
    expect(registrosPedidos(peticiones[0])).toHaveLength(2);
    expect(peticiones[0]).not.toContain('Incidencia');
    // La peticion cumple el XSD.
    const cuerpo = /<soapenv:Body>([\s\S]*)<\/soapenv:Body>/.exec(peticiones[0])![1];
    expect(await validarXsd(cuerpo, 'SuministroLR.xsd')).toEqual({ valido: true, errores: [] });
    const rs = await registros(E);
    expect(rs.map((x) => [x.estadoEnvio, x.csv, x.intentos, x.bloqueadoHasta])).toEqual([
      ['ACEPTADO', CSV, 0, null],
      ['ACEPTADO', CSV, 0, null],
    ]);
    expect(rs.every((x) => x.enviadoEn && x.respondidoEn && x.loteId === rs[0].loteId)).toBe(true);
    const lote = await prisma.verifactuLote.findUniqueOrThrow({ where: { id: rs[0].loteId! } });
    expect(lote).toMatchObject({ numRegistros: 2, incidencia: false, estadoEnvio: 'Correcto', csv: CSV, httpStatus: 200, tiempoEsperaSeg: 60, timestampPresentacion: '2027-01-04T10:15:07+01:00' });
    expect(lote.terminadoEn).not.toBeNull();
    expect(lote.respuestaXml).toContain('RespuestaRegFactuSistemaFacturacion');
    expect((await factura(f1.id)).verifactuEstado).toBe('ACEPTADO');
    expect((await factura(f2.id)).verifactuEstado).toBe('ACEPTADO');
    const c = await cadenaDe(E);
    expect(c).toMatchObject({ enviandoHasta: null, incidenciaDesde: null, tiempoEsperaSeg: 60 });
    expect(c.proximoEnvioDesde!.getTime()).toBe(ahora.getTime() + 60_000);
    expect(c.ultimoEnvioEn!.getTime()).toBe(ahora.getTime());
    // La numeracion y la cadena de huellas no cambian.
    expect(c.numRegistros).toBe(2);
    // Sin nada mas por enviar, otra llamada no hace nada.
    reiniciar();
    expect(await enviar(E, enMs(2 * MIN))).toMatchObject({ lotes: 0, registros: 0 });
    expect(peticiones).toHaveLength(0);
  });

  it('B8-TIDB-05: guardar la respuesta y poner el estado a las facturas se hace en READ COMMITTED', async () => {
    // actualizarFacturas bloquea las facturas y despues lee sus altas con una lectura normal: en
    // TiDB solo ve una subsanacion recien confirmada si la transaccion se abre en READ COMMITTED.
    const E = await empresa();
    const f1 = await emitir(E);
    reiniciar();
    const espia = jest.spyOn(prisma, '$transaction');
    try {
      expect(await enviar(E)).toMatchObject({ lotes: 1, registros: 1, aceptados: 1 });
      const vistos = espia.mock.calls.filter((c) => typeof c[0] === 'function').map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel);
      // Dos transacciones cortas: el resultado del lote y el estado de las facturas.
      expect(vistos).toEqual(['ReadCommitted', 'ReadCommitted']);
    } finally {
      espia.mockRestore();
    }
    expect((await factura(f1.id)).verifactuEstado).toBe('ACEPTADO');
  });

  it('control de flujo: el siguiente envio espera el TiempoEsperaEnvio, y la AEAT lo puede cambiar', async () => {
    const E = await empresa();
    await emitir(E);
    reiniciar((p) => ({ cuerpo: respuestaA(p, { espera: 120 }) }));
    const t0 = new Date();
    expect(await enviar(E, t0)).toMatchObject({ lotes: 1, aceptados: 1 });
    const c = await cadenaDe(E);
    expect(c.tiempoEsperaSeg).toBe(120);
    expect(c.proximoEnvioDesde!.getTime()).toBe(t0.getTime() + 120_000);
    await emitir(E);
    reiniciar();
    // A los 61 s todavia no (la AEAT ha pedido 120).
    expect(await enviar(E, new Date(t0.getTime() + 61_000))).toMatchObject({ lotes: 0 });
    expect(peticiones).toHaveLength(0);
    expect((await registros(E))[1].estadoEnvio).toBe('PENDIENTE');
    const r = await enviar(E, new Date(t0.getTime() + 121_000));
    expect(r).toMatchObject({ lotes: 1, aceptados: 1 });
    expect(peticiones).toHaveLength(1);
    // Sin TiempoEsperaEnvio valido se mantiene el que habia (la respuesta trae 60).
    expect((await cadenaDe(E)).tiempoEsperaSeg).toBe(60);
  });

  it('con 1000 registros o mas no se espera: sale un lote de 1000 y el resto espera su turno', async () => {
    const E = await empresa();
    const f = await emitir(E);
    const [r1] = await registros(E);
    // 1000 registros mas (copias con otro numero) para no emitir 1000 facturas.
    await prisma.verifactuRegistro.createMany({
      data: Array.from({ length: 1000 }, (_, i) => {
        const numSerie = `${r1.numSerie}-${i + 2}`;
        return {
          companyId: E,
          entorno: 'PRUEBAS',
          incomeInvoiceId: f.id,
          numeroEnCadena: i + 2,
          tipo: 'ALTA',
          idEmisor: r1.idEmisor,
          numSerie,
          fechaExpedicion: r1.fechaExpedicion,
          tipoFactura: r1.tipoFactura,
          cuotaTotal: r1.cuotaTotal,
          importeTotal: r1.importeTotal,
          fechaHoraHuso: r1.fechaHoraHuso,
          huella: r1.huella,
          contenido: r1.contenido as object,
          xml: r1.xml!.replace(`<sf:NumSerieFactura>${r1.numSerie}</sf:NumSerieFactura>`, `<sf:NumSerieFactura>${numSerie}</sf:NumSerieFactura>`),
        };
      }),
    });
    // La AEAT ha pedido esperar: con 1001 por enviar, no se espera.
    const ahora = new Date();
    await prisma.verifactuCadena.update({ where: { companyId_entorno: { companyId: E, entorno: 'PRUEBAS' } }, data: { proximoEnvioDesde: new Date(ahora.getTime() + 10 * MIN) } });
    reiniciar();
    const r = await enviar(E, ahora);
    expect(r).toMatchObject({ lotes: 1, registros: 1000, aceptados: 1000 });
    expect(peticiones).toHaveLength(1);
    expect(registrosPedidos(peticiones[0])).toHaveLength(1000);
    const rs = await registros(E);
    expect(rs.filter((x) => x.estadoEnvio === 'ACEPTADO')).toHaveLength(1000);
    // El 1001 queda para despues del tiempo de espera (con 1 por enviar, se espera).
    expect(rs[1000]).toMatchObject({ numeroEnCadena: 1001, estadoEnvio: 'PENDIENTE' });
    // La factura sigue PENDIENTE: su registro de alta mas reciente (el 1001) no tiene respuesta.
    expect((await factura(f.id)).verifactuEstado).toBe('PENDIENTE');
  });

  it('error de red: ERROR_TEMPORAL con espera creciente e incidencia; el siguiente lote lleva Incidencia=S y al responder bien se cierra', async () => {
    const E = await empresa();
    const f = await emitir(E);
    reiniciar(() => 'CORTAR');
    const t0 = new Date();
    expect(await enviar(E, t0)).toMatchObject({ lotes: 1, temporales: 1, aceptados: 0 });
    let [r] = await registros(E);
    expect(r).toMatchObject({ estadoEnvio: 'ERROR_TEMPORAL', intentos: 1, bloqueadoHasta: null, respondidoEn: null });
    expect(r.proximoIntento.getTime()).toBe(t0.getTime() + 1 * MIN);
    expect((await cadenaDe(E)).incidenciaDesde!.getTime()).toBe(t0.getTime());
    expect(await bitacora(E, 'INCIDENCIA_INICIO')).toHaveLength(1);
    expect((await factura(f.id)).verifactuEstado).toBe('PENDIENTE');
    const lote1 = await prisma.verifactuLote.findUniqueOrThrow({ where: { id: r.loteId! } });
    expect(lote1).toMatchObject({ incidencia: false, estadoEnvio: null, csv: null });
    expect(lote1.faultString).toBeTruthy();

    // Antes de la espera, nada.
    reiniciar(() => 'CORTAR');
    expect(await enviar(E, new Date(t0.getTime() + 30_000))).toMatchObject({ lotes: 0 });
    expect(peticiones).toHaveLength(0);

    // Segundo fallo: 2 minutos de espera, y la incidencia sigue (no se anota otra vez).
    const t1 = new Date(t0.getTime() + 61_000);
    expect(await enviar(E, t1)).toMatchObject({ lotes: 1, temporales: 1 });
    [r] = await registros(E);
    expect(r).toMatchObject({ estadoEnvio: 'ERROR_TEMPORAL', intentos: 2 });
    expect(r.proximoIntento.getTime()).toBe(t1.getTime() + 2 * MIN);
    expect(peticiones[0]).toContain('<sf:RemisionVoluntaria><sf:Incidencia>S</sf:Incidencia></sf:RemisionVoluntaria>');
    expect((await cadenaDe(E)).incidenciaDesde!.getTime()).toBe(t0.getTime());
    expect(await bitacora(E, 'INCIDENCIA_INICIO')).toHaveLength(1);

    // La AEAT vuelve: Incidencia=S, aceptado y la incidencia cerrada.
    reiniciar();
    const t2 = new Date(t1.getTime() + 2 * MIN + 1000);
    expect(await enviar(E, t2)).toMatchObject({ lotes: 1, aceptados: 1 });
    expect(peticiones[0]).toContain('<sf:Incidencia>S</sf:Incidencia>');
    [r] = await registros(E);
    expect(r).toMatchObject({ estadoEnvio: 'ACEPTADO', csv: CSV, intentos: 2 });
    expect(await prisma.verifactuLote.findUniqueOrThrow({ where: { id: r.loteId! } })).toMatchObject({ incidencia: true, estadoEnvio: 'Correcto' });
    expect((await cadenaDe(E)).incidenciaDesde).toBeNull();
    expect(await bitacora(E, 'INCIDENCIA_FIN')).toHaveLength(1);
    expect((await factura(f.id)).verifactuEstado).toBe('ACEPTADO');
  });

  it('la incidencia sigue abierta mientras quede sin enviar algo generado antes de que la AEAT volviera', async () => {
    const E = await empresa();
    await emitir(E);
    const f2 = await emitir(E);
    reiniciar(() => 'CORTAR');
    const t0 = new Date();
    expect(await enviar(E, t0)).toMatchObject({ temporales: 2 });
    expect((await cadenaDe(E)).incidenciaDesde!.getTime()).toBe(t0.getTime());

    // La AEAT vuelve, pero el segundo registro se queda sin linea: sigue atrasado por la incidencia.
    reiniciar((p) => ({ cuerpo: respuestaA(p, { linea: (_r, i) => (i === 0 ? { estado: 'Correcto' } : null) }) }));
    const t1 = new Date(t0.getTime() + 61_000);
    expect(await enviar(E, t1)).toMatchObject({ lotes: 1, aceptados: 1, temporales: 1 });
    expect((await cadenaDe(E)).incidenciaDesde!.getTime()).toBe(t0.getTime());
    expect(await bitacora(E, 'INCIDENCIA_FIN')).toHaveLength(0);

    // Una factura emitida despues de que la AEAT volviera no la mantiene abierta.
    const f3 = await emitir(E);
    // (con SQL directo: la guarda de inmutabilidad no deja tocar el registro desde Prisma)
    await prisma.$executeRaw`UPDATE VerifactuRegistro SET createdAt = ${new Date(t1.getTime() + 10_000)} WHERE incomeInvoiceId = ${f3.id}`;

    // El atrasado sale con Incidencia=S y, aunque el nuevo se quede sin linea, la incidencia se cierra.
    reiniciar((p) => ({ cuerpo: respuestaA(p, { linea: (r) => (r.ref === f2.id ? { estado: 'Correcto' } : null) }) }));
    const t2 = new Date(t1.getTime() + 2 * MIN + 1000);
    expect(await enviar(E, t2)).toMatchObject({ lotes: 1, registros: 2, aceptados: 1, temporales: 1 });
    expect(peticiones[0]).toContain('<sf:Incidencia>S</sf:Incidencia>');
    expect((await cadenaDe(E)).incidenciaDesde).toBeNull();
    expect(await bitacora(E, 'INCIDENCIA_FIN')).toHaveLength(1);
    expect((await registros(E)).map((x) => x.estadoEnvio)).toEqual(['ACEPTADO', 'ACEPTADO', 'ERROR_TEMPORAL']);
  });

  it('Fault de servidor o HTML de error: ERROR_TEMPORAL, nunca BLOQUEADO', async () => {
    const E = await empresa();
    await emitir(E);
    reiniciar(() => ({ status: 500, cuerpo: sobre('<env:Fault><faultcode>env:Server</faultcode><faultstring>Codigo[-1].Error interno</faultstring></env:Fault>') }));
    const t0 = new Date();
    expect(await enviar(E, t0)).toMatchObject({ temporales: 1, bloqueados: 0 });
    const [r] = await registros(E);
    expect(r.estadoEnvio).toBe('ERROR_TEMPORAL');
    expect(await prisma.verifactuLote.findUniqueOrThrow({ where: { id: r.loteId! } })).toMatchObject({ httpStatus: 500, faultCode: 'Server' });
    reiniciar(() => ({ status: 503, cuerpo: '<html><body>Servicio no disponible</body></html>' }));
    expect(await enviar(E, new Date(t0.getTime() + 61_000))).toMatchObject({ temporales: 1, bloqueados: 0 });
    expect((await registros(E))[0]).toMatchObject({ estadoEnvio: 'ERROR_TEMPORAL', intentos: 2 });
  });

  it('Fault Client: BLOQUEADO con su codigo, la cadena se para (tambien lo nuevo) y «Reintentar» la reanuda', async () => {
    const E = await empresa();
    const f = await emitir(E);
    reiniciar(() => ({ status: 500, cuerpo: faultCliente(4102, 'El XML no cumple el esquema.') }));
    const t0 = new Date();
    expect(await enviar(E, t0)).toMatchObject({ lotes: 1, bloqueados: 1 });
    let [r] = await registros(E);
    expect(r).toMatchObject({ estadoEnvio: 'BLOQUEADO', codigoError: '4102', bloqueadoHasta: null });
    expect(r.descripcionError).toContain('El XML no cumple el esquema.');
    expect(r.respondidoEn).not.toBeNull();
    const b = await bitacora(E, 'LOTE_BLOQUEADO');
    expect(b).toHaveLength(1);
    expect(b[0].detalle).toMatchObject({ codigo: 4102, faultCode: 'Client', falloApp: true, registros: 1 });
    expect((await factura(f.id)).verifactuEstado).toBe('PENDIENTE');
    // Una incidencia no: la AEAT ha contestado.
    expect((await cadenaDe(E)).incidenciaDesde).toBeNull();

    // Lo emitido despues tampoco sale: orden estricto.
    await emitir(E);
    reiniciar();
    const parada = await enviar(E, new Date(t0.getTime() + 10 * MIN));
    expect(parada).toMatchObject({ lotes: 0, omitidas: [{ companyId: E, entorno: 'PRUEBAS', motivo: 'BLOQUEADO' }] });
    expect(peticiones).toHaveLength(0);

    // «Reintentar» (B3): BLOQUEADO -> PENDIENTE con proximoIntento ahora, y se envian los dos en orden.
    const t1 = new Date(t0.getTime() + 11 * MIN);
    await prisma.verifactuRegistro.updateMany({ where: { companyId: E, estadoEnvio: 'BLOQUEADO' }, data: { estadoEnvio: 'PENDIENTE', proximoIntento: t1 } });
    expect(await enviar(E, t1)).toMatchObject({ lotes: 1, registros: 2, aceptados: 2 });
    expect(registrosPedidos(peticiones[0]).map((x) => x.ref)).toEqual([f.id, expect.any(String)]);
    [r] = await registros(E);
    expect(r).toMatchObject({ estadoEnvio: 'ACEPTADO', codigoError: null, descripcionError: null, csv: CSV });
    expect((await factura(f.id)).verifactuEstado).toBe('ACEPTADO');
  });

  it('la AEAT no acepta el certificado (HTML 403): BLOQUEADO sin codigo y sin incidencia, hasta «Reintentar»', async () => {
    const E = await empresa();
    await emitir(E);
    reiniciar(() => ({ status: 403, cuerpo: '<html><body>Forbidden</body></html>' }));
    expect(await enviar(E)).toMatchObject({ lotes: 1, bloqueados: 1, temporales: 0 });
    const [r] = await registros(E);
    expect(r).toMatchObject({ estadoEnvio: 'BLOQUEADO', codigoError: null, intentos: 0 });
    expect(r.descripcionError).toContain('certificado');
    expect((await cadenaDe(E)).incidenciaDesde).toBeNull();
    expect(await bitacora(E, 'INCIDENCIA_INICIO')).toHaveLength(0);
    const b = await bitacora(E, 'LOTE_BLOQUEADO');
    expect(b).toHaveLength(1);
    expect(b[0].detalle).toMatchObject({ codigo: null, faultCode: null, falloApp: false, motivo: 'CERTIFICADO_RECHAZADO', registros: 1 });
    expect(await prisma.verifactuLote.findUniqueOrThrow({ where: { id: r.loteId! } })).toMatchObject({ httpStatus: 403, faultCode: null, incidencia: false });
  });

  it('duplicados 3000, rechazo y registro sin linea, en un mismo envio', async () => {
    const E = await empresa();
    const fs = [];
    for (let i = 0; i < 5; i++) fs.push(await emitir(E));
    reiniciar((p) => ({
      cuerpo: respuestaA(p, {
        linea: (_r, i) =>
          [
            { estado: 'Incorrecto', codigo: 3000, descripcion: 'Registro duplicado.', duplicado: { estado: 'Correcta' } },
            { estado: 'Incorrecto', codigo: 3000, descripcion: 'Registro duplicado.', duplicado: { estado: 'AceptadaConErrores', codigo: 1100, descripcion: 'Valor del campo no válido.' } },
            { estado: 'Incorrecto', codigo: 3000, descripcion: 'Registro duplicado.', duplicado: { estado: 'Anulada' } },
            { estado: 'Incorrecto', codigo: 1104, descripcion: 'Valor del campo ImporteTotal incorrecto.' },
            null,
          ][i],
      }),
    }));
    const t0 = new Date();
    const r = await enviar(E, t0);
    expect(r).toMatchObject({ lotes: 1, registros: 5, aceptados: 2, conErrores: 1, rechazados: 1, temporales: 1 });
    const rs = await registros(E);
    expect(rs.map((x) => [x.estadoEnvio, x.codigoError, x.descripcionError, x.csv])).toEqual([
      ['ACEPTADO', null, null, null],
      ['ACEPTADO_CON_ERRORES', '1100', 'Valor del campo no válido.', null],
      ['ACEPTADO', '3000', TEXTO_ANULADO_EN_AEAT, null],
      ['RECHAZADO', '1104', 'Valor del campo ImporteTotal incorrecto.', null],
      ['ERROR_TEMPORAL', null, null, null],
    ]);
    expect(rs[4]).toMatchObject({ intentos: 1 });
    expect(rs[4].proximoIntento.getTime()).toBe(t0.getTime() + MIN);
    expect(await Promise.all(fs.map((f) => factura(f.id).then((x) => x.verifactuEstado)))).toEqual(['ACEPTADO', 'ACEPTADO_CON_ERRORES', 'ACEPTADO', 'RECHAZADO', 'PENDIENTE']);
    const anulado = await bitacora(E, 'REGISTRO_ANULADO_EN_AEAT');
    expect(anulado).toHaveLength(1);
    expect(anulado[0].detalle).toMatchObject({ registroId: rs[2].id, numeroEnCadena: 3 });
    // Una respuesta valida no abre incidencia aunque falte una linea.
    expect((await cadenaDe(E)).incidenciaDesde).toBeNull();
    // Todas las lineas son Incorrecto (los duplicados tambien): envio Incorrecto, sin CSV.
    expect(await prisma.verifactuLote.findUniqueOrThrow({ where: { id: rs[0].loteId! } })).toMatchObject({ estadoEnvio: 'Incorrecto', csv: null });

    // El que no tenia linea se reenvia solo; la AEAT ya lo tenia: duplicado Correcta.
    reiniciar((p) => ({ cuerpo: respuestaA(p, { linea: () => ({ estado: 'Incorrecto', codigo: 3000, descripcion: 'Registro duplicado.', duplicado: { estado: 'Correcta' } }) }) }));
    expect(await enviar(E, new Date(t0.getTime() + 2 * MIN))).toMatchObject({ lotes: 1, registros: 1, aceptados: 1 });
    expect((await factura(fs[4].id)).verifactuEstado).toBe('ACEPTADO');
  });

  it('una linea cuya RefExterna no es la factura del registro no se le aplica: se reenvia', async () => {
    const E = await empresa();
    const f = await emitir(E);
    reiniciar((p) => ({ cuerpo: respuestaA(p, { linea: () => ({ estado: 'Correcto', ref: 'otra-factura' }) }) }));
    expect(await enviar(E)).toMatchObject({ lotes: 1, temporales: 1, aceptados: 0 });
    expect((await registros(E))[0].estadoEnvio).toBe('ERROR_TEMPORAL');
    expect((await factura(f.id)).verifactuEstado).toBe('PENDIENTE');
  });

  it('orden estricto: un BLOQUEADO que aparece entre la cuenta y el reclamo tambien para la cadena', async () => {
    const E = await empresa();
    for (let i = 0; i < 2; i++) await emitir(E);
    const [r1] = await registros(E);
    // Como si otro trabajador guardara un Fault entre la cuenta de BLOQUEADO y el reclamo.
    const contar = prisma.verifactuRegistro.count.bind(prisma.verifactuRegistro);
    let primeraCuenta = true;
    const espia = jest.spyOn(prisma.verifactuRegistro, 'count').mockImplementation(((args: Parameters<typeof contar>[0]) => {
      if (primeraCuenta && (args?.where as { estadoEnvio?: string } | undefined)?.estadoEnvio === 'BLOQUEADO') {
        primeraCuenta = false;
        return contar(args).then(async (n: number) => {
          await prisma.verifactuRegistro.update({ where: { id: r1.id }, data: { estadoEnvio: 'BLOQUEADO', codigoError: '4102' } });
          return n;
        });
      }
      return contar(args);
    }) as typeof contar);
    try {
      reiniciar();
      expect(await enviar(E)).toMatchObject({ lotes: 0 });
    } finally {
      espia.mockRestore();
    }
    expect(peticiones).toHaveLength(0);
    expect((await registros(E)).map((x) => x.estadoEnvio)).toEqual(['BLOQUEADO', 'PENDIENTE']);
    expect((await cadenaDe(E)).enviandoHasta).toBeNull();
  });

  it('orden estricto: si el primero tiene que esperar, no sale ninguno de los siguientes', async () => {
    const E = await empresa();
    for (let i = 0; i < 3; i++) await emitir(E);
    const [r1] = await registros(E);
    const ahora = new Date();
    await prisma.verifactuRegistro.update({ where: { id: r1.id }, data: { estadoEnvio: 'ERROR_TEMPORAL', intentos: 1, proximoIntento: new Date(ahora.getTime() + MIN) } });
    reiniciar();
    expect(await enviar(E, ahora)).toMatchObject({ lotes: 0 });
    expect(peticiones).toHaveLength(0);
    expect((await registros(E)).map((x) => x.estadoEnvio)).toEqual(['ERROR_TEMPORAL', 'PENDIENTE', 'PENDIENTE']);
    expect(await enviar(E, new Date(ahora.getTime() + MIN))).toMatchObject({ lotes: 1, registros: 3, aceptados: 3 });
    expect(registrosPedidos(peticiones[0]).map((x) => x.numSerie)).toEqual((await registros(E)).map((x) => x.numSerie));
  });

  it('recuperacion: un ENVIANDO con el bloqueo vencido se vuelve a enviar; con el bloqueo en vigor, no', async () => {
    const E = await empresa();
    const f = await emitir(E);
    const [r1] = await registros(E);
    const ahora = new Date();
    const lote = await prisma.verifactuLote.create({ data: { companyId: E, entorno: 'PRUEBAS', numRegistros: 1, peticionXml: '<x/>' } });
    await prisma.verifactuRegistro.update({ where: { id: r1.id }, data: { estadoEnvio: 'ENVIANDO', loteId: lote.id, bloqueadoHasta: new Date(ahora.getTime() + 30_000) } });
    await prisma.verifactuCadena.update({ where: { companyId_entorno: { companyId: E, entorno: 'PRUEBAS' } }, data: { enviandoHasta: new Date(ahora.getTime() + 30_000) } });
    reiniciar();
    expect(await enviar(E, ahora)).toMatchObject({ lotes: 0 });
    expect(peticiones).toHaveLength(0);
    // Vencido (el proceso murio a mitad): se reenvia con un lote nuevo.
    const despues = new Date(ahora.getTime() + 31_000);
    expect(await enviar(E, despues)).toMatchObject({ lotes: 1, aceptados: 1 });
    const [r] = await registros(E);
    expect(r).toMatchObject({ estadoEnvio: 'ACEPTADO', csv: CSV });
    expect(r.loteId).not.toBe(lote.id);
    expect((await factura(f.id)).verifactuEstado).toBe('ACEPTADO');
    expect((await cadenaDe(E)).enviandoHasta).toBeNull();
  });

  it('dos enviarPendientes a la vez: un solo lote', async () => {
    const E = await empresa();
    await emitir(E);
    await emitir(E);
    reiniciar(async (p) => {
      await new Promise((ok) => setTimeout(ok, 300));
      return normal(p);
    });
    const ahora = new Date();
    const [a, b] = await Promise.all([enviar(E, ahora), enviar(E, ahora)]);
    expect(a.lotes + b.lotes).toBe(1);
    expect(a.aceptados + b.aceptados).toBe(2);
    expect(peticiones).toHaveLength(1);
    expect(await prisma.verifactuLote.count({ where: { companyId: E } })).toBe(1);
    expect((await registros(E)).map((x) => x.estadoEnvio)).toEqual(['ACEPTADO', 'ACEPTADO']);
  });

  it('un resultado viejo, cuyos registros ya recupero otro trabajador, no abre incidencia ni cambia la espera de la cadena', async () => {
    const E = await empresa();
    await emitir(E);
    const ahora = new Date();
    const antes = await cadenaDe(E);
    // Mientras este envio esta en vuelo, otro trabajador recupera el registro (bloqueo vencido) y la AEAT se lo acepta.
    reiniciar(async (): Promise<Respuesta> => {
      const otro = await prisma.verifactuLote.create({ data: { companyId: E, entorno: 'PRUEBAS', numRegistros: 1, peticionXml: '<x/>' } });
      await prisma.verifactuRegistro.updateMany({ where: { companyId: E }, data: { estadoEnvio: 'ACEPTADO', loteId: otro.id, bloqueadoHasta: null, csv: CSV } });
      return 'CORTAR';
    });
    expect(await enviar(E, ahora)).toMatchObject({ lotes: 1, temporales: 0, aceptados: 0 });
    const [r] = await registros(E);
    expect(r).toMatchObject({ estadoEnvio: 'ACEPTADO', intentos: 0 });
    const c = await cadenaDe(E);
    expect(c).toMatchObject({ incidenciaDesde: null, enviandoHasta: null, tiempoEsperaSeg: antes.tiempoEsperaSeg, proximoEnvioDesde: antes.proximoEnvioDesde, ultimoEnvioEn: antes.ultimoEnvioEn });
    expect(await bitacora(E, 'INCIDENCIA_INICIO')).toHaveLength(0);
    // El lote viejo queda cerrado.
    const viejo = await prisma.verifactuLote.findFirstOrThrow({ where: { companyId: E, peticionXml: { not: '<x/>' } } });
    expect(viejo.terminadoEn).not.toBeNull();
  });

  it('PRODUCCION con el candado cerrado: ni se envia ni se toca nada', async () => {
    const E = await empresa({ produccion: true });
    const f = await emitir(E);
    const [antes] = await registros(E);
    expect(antes.entorno).toBe('PRODUCCION');
    reiniciar();
    const r = await enviar(E);
    expect(r).toMatchObject({ lotes: 0, omitidas: [{ companyId: E, entorno: 'PRODUCCION', motivo: 'PRODUCCION_BLOQUEADA' }] });
    expect(peticiones).toHaveLength(0);
    const [despues] = await registros(E);
    expect(despues).toEqual(antes);
    expect(await prisma.verifactuLote.count({ where: { companyId: E } })).toBe(0);
    expect(await cadenaDe(E, 'PRODUCCION')).toMatchObject({ enviandoHasta: null, incidenciaDesde: null, ultimoEnvioEn: null });
    expect((await factura(f.id)).verifactuEstado).toBe('PENDIENTE');
  });

  it('sin certificado o con el certificado caducado: ni se envia ni se toca nada', async () => {
    const E = await empresa({ certificado: false });
    await emitir(E);
    const [antes] = await registros(E);
    reiniciar();
    expect(await enviar(E)).toMatchObject({ lotes: 0, omitidas: [{ companyId: E, entorno: 'PRUEBAS', motivo: 'SIN_CERTIFICADO' }] });
    expect(await registros(E)).toEqual([antes]);

    const C = await empresa();
    await emitir(C);
    await prisma.verifactuCertificado.update({ where: { companyId: C }, data: { caducaEn: new Date(Date.now() - 1000) } });
    const [antesC] = await registros(C);
    expect(await enviar(C)).toMatchObject({ lotes: 0, omitidas: [{ companyId: C, entorno: 'PRUEBAS', motivo: 'CERTIFICADO_CADUCADO' }] });
    expect(await registros(C)).toEqual([antesC]);
    expect(peticiones).toHaveLength(0);
    expect(await prisma.verifactuLote.count({ where: { companyId: { in: [E, C] } } })).toBe(0);
  });

  // Necesita dos conexiones: una retiene la factura mientras el trabajador guarda con la otra.
  (UNA_CONEXION ? it.skip : it)('la respuesta no espera a una factura bloqueada por una emision (rectificativa): sin interbloqueo', async () => {
    const E = await empresa();
    const f = await emitir(E);
    reiniciar();
    let soltar!: () => void;
    const suelta = new Promise<void>((ok) => (soltar = ok));
    let avisar!: () => void;
    const bloqueada = new Promise<void>((ok) => (avisar = ok));
    // Como la emision de una rectificativa: la factura original primero (FOR UPDATE) y despues la cadena.
    const emision = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM IncomeInvoice WHERE id = ${f.id} FOR UPDATE`;
        avisar();
        await suelta;
        await tx.$queryRaw`SELECT id FROM VerifactuCadena WHERE companyId = ${E} AND entorno = 'PRUEBAS' FOR UPDATE`;
      },
      { timeout: 60_000 },
    );
    await bloqueada;
    const envio = enviar(E);
    // La respuesta se guarda (y la cadena se suelta) sin esperar a la factura.
    let estado = '';
    for (let i = 0; i < 100 && estado !== 'ACEPTADO'; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      estado = (await registros(E))[0].estadoEnvio;
    }
    expect(estado).toBe('ACEPTADO');
    expect((await cadenaDe(E)).enviandoHasta).toBeNull();
    // La emision sigue con la cadena y termina; despues el trabajador pone el estado de la factura.
    soltar();
    await emision;
    expect(await envio).toMatchObject({ lotes: 1, aceptados: 1, omitidas: [] });
    expect((await factura(f.id)).verifactuEstado).toBe('ACEPTADO');
  });

  it('con representante en la configuracion, la cabecera lo lleva', async () => {
    const E = await empresa();
    await prisma.verifactuConfig.update({ where: { companyId: E }, data: { representanteNif: 'B12345674', representanteNombre: 'ASESORIA PRUEBA SL' } });
    await emitir(E);
    reiniciar();
    expect(await enviar(E)).toMatchObject({ lotes: 1, aceptados: 1 });
    expect(peticiones[0]).toContain('<sf:Representante><sf:NombreRazon>ASESORIA PRUEBA SL</sf:NombreRazon><sf:NIF>B12345674</sf:NIF></sf:Representante>');
  });
});
