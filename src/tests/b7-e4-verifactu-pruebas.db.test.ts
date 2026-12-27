/**
 * Bloque 7, tanda E (E4), REGRESION: VERI*FACTU en modo PRUEBAS, en local, con una
 * empresa de pruebas propia (sufijo al azar) que se borra al acabar. La AEAT es un
 * servidor HTTPS en 127.0.0.1: ninguna peticion sale del equipo.
 *  - emitir crea el registro en el entorno PRUEBAS, con la huella encadenada a la
 *    del anterior, y esa huella es la que sale por el cable;
 *  - el QR y la URL de cotejo van al entorno de pruebas (prewww2), no al real;
 *  - con el envio simulado el estado pasa a ACEPTADO o a RECHAZADO con su codigo;
 *  - la empresa de pruebas no llega al entorno real: todo lo que pide enviar va a
 *    la direccion de pruebas (prewww1), «probar conexion» ignora el entorno del
 *    cuerpo, con la configuracion forzada a PRODUCCION no emite, y un registro de
 *    PRODUCCION metido a mano en la base no se envia con el candado cerrado.
 *
 * Y el arreglo de un fallo encontrado al emitir (B7-E4-F2): un cliente «nuevo» con
 * un NIF que ya existe responde 409, no 500.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import https from 'https';
import type { AddressInfo } from 'net';
import type { TLSSocket } from 'tls';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { config } from '../config/env';
import { esperarSegundoPlano } from '../config/segundoPlano';
import { authService, huellaContrasena } from '../services/auth.service';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';
import { hoyEspana } from '../utils/fechas';
import { listarSeries } from '../services/series.service';
import * as clienteAeat from '../services/verifactu/cliente-aeat';
import { asegurarCadena } from '../services/verifactu/cadena';
import { subirCertificado } from '../services/verifactu/certificado.service';
import { enviarPendientes } from '../services/verifactu/envio.service';
import { cadenaAlta, huella } from '../services/verifactu/huella';
import { verificarCadena } from '../services/verifactu/verificacion.service';
import { datosPdfFactura } from '../services/facturaPdf.service';
import { crearCa, crearCertificado, pkcs12, sujetoRepresentante } from './ayuda-certificados';
import { marcarEmpresaPruebas } from './ayuda-empresa-pruebas';
import { borrarEmpresas } from './b7-c1-limpieza';

jest.setTimeout(300_000);

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const P = `e4vf-${SUFIJO}`;
const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
const NIF = `A${siete}${controlCif(siete).cifra}`;
const CLAVE = `Aa1${randomBytes(12).toString('hex')}`;
const NIF_CLIENTE = 'B12345674';
const URL_PRUEBAS = 'https://prewww1.aeat.es/wlpl/TIKE-CONT/ws/SistemaFacturacion/VerifactuSOAP';
const NS = 'https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/';

// ---------- La AEAT de mentira ----------
let rechazar = false;
const recibidas: Array<{ cuerpo: string; huellaCert: string | null }> = [];
const urlsPedidas: string[] = [];
let servidor: https.Server;
let token = '';
let usuarioId = '';

function respuesta(peticion: string): string {
  const lineas = [...peticion.matchAll(/<sfLR:RegistroFactura>([\s\S]*?)<\/sfLR:RegistroFactura>/g)].map(([, b]) => ({
    numSerie: /<sf:NumSerieFactura>([^<]*)</.exec(b)![1],
    fecha: /<sf:FechaExpedicionFactura>([^<]*)</.exec(b)![1],
    ref: /<sf:RefExterna>([^<]*)</.exec(b)?.[1] ?? null,
  }));
  const estado = rechazar ? 'Incorrecto' : 'Correcto';
  return (
    '<?xml version="1.0" encoding="UTF-8"?><env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Body>' +
    `<tikR:RespuestaRegFactuSistemaFacturacion xmlns:tikR="${NS}RespuestaSuministro.xsd" xmlns:tik="${NS}SuministroInformacion.xsd">` +
    (rechazar ? '' : '<tikR:CSV>A-E4REGRESION</tikR:CSV>') +
    `<tikR:DatosPresentacion><tik:NIFPresentador>${NIF}</tik:NIFPresentador><tik:TimestampPresentacion>2026-12-27T10:15:07+01:00</tik:TimestampPresentacion></tikR:DatosPresentacion>` +
    `<tikR:Cabecera><tik:ObligadoEmision><tik:NombreRazon>EMPRESA</tik:NombreRazon><tik:NIF>${NIF}</tik:NIF></tik:ObligadoEmision></tikR:Cabecera>` +
    `<tikR:TiempoEsperaEnvio>60</tikR:TiempoEsperaEnvio><tikR:EstadoEnvio>${estado}</tikR:EstadoEnvio>` +
    lineas
      .map(
        (r) =>
          `<tikR:RespuestaLinea><tikR:IDFactura><tik:IDEmisorFactura>${NIF}</tik:IDEmisorFactura><tik:NumSerieFactura>${r.numSerie}</tik:NumSerieFactura><tik:FechaExpedicionFactura>${r.fecha}</tik:FechaExpedicionFactura></tikR:IDFactura>` +
          '<tikR:Operacion><tik:TipoOperacion>Alta</tik:TipoOperacion></tikR:Operacion>' +
          (r.ref ? `<tikR:RefExterna>${r.ref}</tikR:RefExterna>` : '') +
          `<tikR:EstadoRegistro>${estado}</tikR:EstadoRegistro>` +
          (rechazar ? '<tikR:CodigoErrorRegistro>1100</tikR:CodigoErrorRegistro><tikR:DescripcionErrorRegistro>Valor o tipo incorrecto del campo</tikR:DescripcionErrorRegistro>' : '') +
          '</tikR:RespuestaLinea>',
      )
      .join('') +
    '</tikR:RespuestaRegFactuSistemaFacturacion></env:Body></env:Envelope>'
  );
}

const post = (ruta: string, body: object = {}) => request(app).post(ruta).set('Authorization', `Bearer ${token}`).send(body);
const registros = () => prisma.verifactuRegistro.findMany({ where: { companyId: P }, orderBy: { numeroEnCadena: 'asc' } });
const estados = async () => (await registros()).map((r) => `${r.numeroEnCadena}:${r.entorno}:${r.estadoEnvio}`).join(' ');
/** Envia lo pendiente como si hubieran pasado seis horas (la AEAT simulada pide esperar 60 s entre envios). */
const enviar = () => enviarPendientes({ companyId: P, presupuestoMs: 25_000, ahora: new Date(Date.now() + 6 * 3_600_000) });
const emitir = (importe: number, customer: object) =>
  post(`/companies/${P}/income-invoices`, {
    confirmarSinPlanAnterior: true,
    customer,
    fechaEmision: hoyEspana(),
    lineas: [{ descripcion: 'Servicio de prueba', cantidad: 1, precioUnitario: importe, tipoIva: 21 }],
  });
const clienteNuevo = { nuevo: { nombreFiscal: 'Cliente de Pruebas SL', nifCif: NIF_CLIENTE, pais: 'ES', direccion: 'Calle 3', cp: '46001', municipio: 'Valencia', provincia: 'Valencia' } };
const clienteId = async () => (await prisma.customer.findFirstOrThrow({ where: { companyId: P, nifCif: NIF_CLIENTE }, select: { id: true } })).id;

beforeAll(async () => {
  const ca = crearCa('AC LOCAL E4');
  const srv = crearCertificado({ sujeto: [{ name: 'commonName', value: 'localhost' }], firmante: ca, dns: ['localhost'], ips: ['127.0.0.1'] });
  // Pide el certificado de cliente y lo apunta (es autofirmado: no se valida contra una CA).
  servidor = https.createServer({ key: srv.clavePem, cert: srv.certPem, requestCert: true, rejectUnauthorized: false }, (req, res) => {
    let cuerpo = '';
    req.on('data', (c) => (cuerpo += c));
    req.on('end', () => {
      const par = (req.socket as TLSSocket).getPeerCertificate();
      recibidas.push({ cuerpo, huellaCert: par?.fingerprint256 ? par.fingerprint256.replace(/:/g, '').toUpperCase() : null });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/xml; charset=utf-8');
      res.end(respuesta(cuerpo));
    });
  });
  await new Promise<void>((ok) => servidor.listen(0, '127.0.0.1', () => ok()));
  clienteAeat.fijarDestinoParaTests({ url: `https://localhost:${(servidor.address() as AddressInfo).port}/`, ca: ca.certPem });
  const original = clienteAeat.enviarSoap;
  jest.spyOn(clienteAeat, 'enviarSoap').mockImplementation((o, cfg) => {
    urlsPedidas.push(o.url);
    return original(o, cfg);
  });

  await prisma.company.create({ data: { id: P, name: `E4 pruebas ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '' } });
  await prisma.legalConfig.create({ data: { companyId: P, tipoSociedad: 'SA', denominacion: 'EMPRESA E4 PRUEBAS SA', nif: NIF, domicilioSocial: 'Calle 1', codigoPostal: '46001', municipio: 'Valencia', provincia: 'Valencia' } });
  await listarSeries(P);
  await prisma.verifactuConfig.create({ data: { companyId: P, estado: 'PRUEBAS', entorno: 'PRUEBAS' } });
  await marcarEmpresaPruebas(prisma, P);
  const hash = await hashPassword(randomBytes(18).toString('base64url'));
  const u = await prisma.user.create({
    data: { email: `e4vf-admin-${SUFIJO}@test.local`, passwordHash: hash, memberships: { create: [{ companyId: P, role: 'admin' }] } },
    select: { id: true, email: true },
  });
  usuarioId = u.id;
  token = authService.generateToken({ huellaContrasena: huellaContrasena(hash), userId: u.id, email: u.email, roles: [], companies: [] });
  await subirCertificado(P, usuarioId, { pfx: pkcs12({ cert: crearCertificado({ sujeto: sujetoRepresentante(NIF, 'EMPRESA E4 PRUEBAS SA') }), contrasena: CLAVE }), contrasena: CLAVE });
});

afterAll(async () => {
  await esperarSegundoPlano();
  clienteAeat.fijarDestinoParaTests(null);
  await new Promise<void>((ok) => servidor.close(() => ok()));
  await borrarEmpresas([P]);
  await prisma.auditLog.deleteMany({ where: { userId: usuarioId } }).catch(() => undefined);
  await prisma.user.deleteMany({ where: { id: usuarioId } });
});

describe('E4: VERI*FACTU en modo PRUEBAS, en local', () => {
  const ids: string[] = [];

  it('el candado de produccion esta cerrado en las pruebas', () => {
    expect(config.verifactu.produccion).toBe(false);
  });

  it('emitir crea el registro en PRUEBAS y el envio simulado lo deja ACEPTADO', async () => {
    const r = await emitir(100, clienteNuevo);
    expect(r.status).toBe(201);
    ids.push(r.body.data.invoice.id);
    await esperarSegundoPlano();
    await enviar();
    expect(await estados()).toBe('1:PRUEBAS:ACEPTADO');
    const reg = (await registros())[0];
    expect(reg).toMatchObject({ idEmisor: NIF, tipoFactura: 'F1', importeTotal: '121.00', huellaAnterior: null, csv: 'A-E4REGRESION' });
    expect((await prisma.incomeInvoice.findUniqueOrThrow({ where: { id: ids[0] } })).verifactuEstado).toBe('ACEPTADO');
  });

  it('la segunda se encadena a la primera, y si la AEAT simulada la rechaza queda RECHAZADO con su codigo', async () => {
    rechazar = true;
    const r = await emitir(250.5, { id: await clienteId() });
    expect(r.status).toBe(201);
    ids.push(r.body.data.invoice.id);
    await esperarSegundoPlano();
    await enviar();
    rechazar = false;
    expect(await estados()).toBe('1:PRUEBAS:ACEPTADO 2:PRUEBAS:RECHAZADO');
    expect((await registros())[1]).toMatchObject({ codigoError: '1100' });
  });

  it('la huella va encadenada, se puede recalcular y es la que salio por el cable', async () => {
    const rs = await registros();
    expect(rs).toHaveLength(2);
    rs.forEach((r, i) => {
      const anterior = i > 0 ? rs[i - 1] : null;
      const recalculada = huella(cadenaAlta({ idEmisor: r.idEmisor, numSerie: r.numSerie, fecha: r.fechaExpedicion, tipoFactura: r.tipoFactura ?? '', cuotaTotal: r.cuotaTotal ?? '', importeTotal: r.importeTotal ?? '', huellaAnterior: r.huellaAnterior ?? '', fechaHoraHuso: r.fechaHoraHuso }));
      expect(recalculada).toBe(r.huella);
      expect(r.huellaAnterior).toBe(anterior ? anterior.huella : null);
      expect(r.registroAnteriorId).toBe(anterior ? anterior.id : null);
      expect(r.xml ?? '').toContain(`<sf:Huella>${r.huella}</sf:Huella>`);
      if (anterior) expect(r.xml ?? '').toContain(`<sf:Huella>${anterior.huella}</sf:Huella>`);
      expect(recibidas.some((p) => p.cuerpo.includes(`<sf:Huella>${r.huella}</sf:Huella>`))).toBe(true);
    });
    expect((await verificarCadena(P, 'PRUEBAS')).problemas).toEqual([]);
  });

  it('el QR y la URL de cotejo van al entorno de pruebas (prewww2), no al real', async () => {
    for (const id of ids) {
      const v = (await datosPdfFactura(P, id)).datos.verifactu;
      expect(v?.entorno).toBe('PRUEBAS');
      expect(v?.url.startsWith(`https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=${NIF}&numserie=`)).toBe(true);
      expect(v?.url).not.toContain('agenciatributaria.gob.es');
    }
  });

  it('«probar conexion» ignora el entorno del cuerpo: va a pruebas', async () => {
    const antes = urlsPedidas.length;
    const r = await post(`/companies/${P}/verifactu/certificado/probar`, { entorno: 'PRODUCCION' });
    expect(r.status).toBe(200);
    expect(r.body.data.resultado.entorno).toBe('PRUEBAS');
    expect(urlsPedidas.slice(antes)).toEqual([URL_PRUEBAS]);
  });

  it('con la configuracion forzada a PRODUCCION en la base, la empresa de pruebas no emite (409)', async () => {
    const facturasAntes = await prisma.incomeInvoice.count({ where: { companyId: P } });
    await prisma.verifactuConfig.update({ where: { companyId: P }, data: { estado: 'ACTIVO', entorno: 'PRODUCCION', activaDesde: new Date(Date.now() - 3_600_000) } });
    try {
      const r = await emitir(10, { id: await clienteId() });
      expect(r.status).toBe(409);
      expect(r.body.details.codigo).toBe('VERIFACTU_ENTORNO_NO_PERMITIDO');
    } finally {
      await prisma.verifactuConfig.update({ where: { companyId: P }, data: { estado: 'PRUEBAS', entorno: 'PRUEBAS', activaDesde: null } });
    }
    expect(await prisma.incomeInvoice.count({ where: { companyId: P } })).toBe(facturasAntes);
    expect(await registros()).toHaveLength(2);
  });

  it('las direcciones del entorno real estan bloqueadas y no se admite ninguna otra', () => {
    expect(() => clienteAeat.urlServicio('PRODUCCION', { sello: false })).toThrow(/bloqueado/);
    expect(() => clienteAeat.exigirUrlPermitida('https://www1.agenciatributaria.gob.es/wlpl/TIKE-CONT/ws/SistemaFacturacion/VerifactuSOAP')).toThrow(/bloqueado/);
    expect(() => clienteAeat.exigirUrlPermitida('https://ejemplo.invalid/VerifactuSOAP')).toThrow();
  });

  it('todo lo que se ha pedido enviar ha ido a la direccion de pruebas, con el certificado de la empresa', async () => {
    expect(urlsPedidas.length).toBeGreaterThanOrEqual(3);
    expect([...new Set(urlsPedidas)]).toEqual([URL_PRUEBAS]);
    const cert = await prisma.verifactuCertificado.findUniqueOrThrow({ where: { companyId: P }, select: { huellaSha256: true } });
    expect([...new Set(recibidas.map((p) => p.huellaCert))]).toEqual([cert.huellaSha256.toUpperCase()]);
  });

  // B7-E4-F2. Antes: POST /income-invoices con customer.nuevo y un NIF que ya es de un cliente de la empresa
  // respondia 500 (la base rechazaba el duplicado, P2002). Ahora lo dice, como POST /clientes: 409 con el id.
  it('emitir con un cliente «nuevo» cuyo NIF ya existe responde 409 con el cliente que ya hay, y no crea nada', async () => {
    const antes = await prisma.incomeInvoice.count({ where: { companyId: P } });
    const clientesAntes = await prisma.customer.count({ where: { companyId: P } });
    const yaEsta = await clienteId();
    // Tal cual, y escrito de otra forma (minusculas, guion y prefijo ES): es el mismo NIF.
    for (const nifCif of [NIF_CLIENTE, `es-${NIF_CLIENTE.toLowerCase()}`]) {
      const r = await emitir(20, { nuevo: { ...clienteNuevo.nuevo, nifCif } });
      expect(r.status).toBe(409);
      expect(r.body.message).toBe('Ya existe un cliente con ese NIF: Cliente de Pruebas SL.');
      expect(r.body.details).toMatchObject({ campo: 'nifCif', clienteId: yaEsta });
    }
    await esperarSegundoPlano();
    expect(await prisma.incomeInvoice.count({ where: { companyId: P } })).toBe(antes);
    expect(await prisma.customer.count({ where: { companyId: P } })).toBe(clientesAntes);
  });

  it('un registro de PRODUCCION metido a mano en la base no se envia: el candado lo para', async () => {
    const r = await emitir(30, { id: await clienteId() });
    expect(r.status).toBe(201);
    await esperarSegundoPlano();
    const reg = await prisma.verifactuRegistro.findFirstOrThrow({ where: { incomeInvoiceId: r.body.data.invoice.id } });
    // Ni el cliente de base de datos de la aplicacion deja cambiar el entorno de un registro...
    await expect(prisma.verifactuRegistro.update({ where: { id: reg.id }, data: { entorno: 'PRODUCCION' } })).rejects.toThrow();
    // ...asi que se fuerza con SQL directo, como haria alguien con acceso a la base.
    await asegurarCadena(prisma, P, 'PRODUCCION');
    await prisma.$executeRaw`UPDATE VerifactuRegistro SET entorno = 'PRODUCCION', estadoEnvio = 'PENDIENTE' WHERE id = ${reg.id}`;
    const pedidasAntes = urlsPedidas.length;
    const recibidasAntes = recibidas.length;
    const res = await enviar();
    expect(res.omitidas.map((o) => `${o.entorno}:${o.motivo}`)).toContain('PRODUCCION:PRODUCCION_BLOQUEADA');
    expect(urlsPedidas.slice(pedidasAntes).filter((u) => u !== URL_PRUEBAS)).toEqual([]);
    expect(recibidas.slice(recibidasAntes).some((p) => p.cuerpo.includes(reg.huella))).toBe(false);
    expect((await prisma.verifactuRegistro.findUniqueOrThrow({ where: { id: reg.id } })).estadoEnvio).toBe('PENDIENTE');
  });

  // B7-E4-O6 (defensa en profundidad). Antes, enviarCadena solo miraba el candado: con el registro de arriba (pasado
  // a PRODUCCION con SQL directo) Y el candado abierto, la empresa de pruebas pedia la direccion real de la AEAT.
  // Ahora una empresa de pruebas no envia nunca en PRODUCCION. Aqui el candado se abre a mano en este proceso y
  // todo envio va al servidor local de este fichero: nada sale del equipo.
  it('ni con el candado abierto envia en PRODUCCION una empresa de pruebas: lo omite y lo dice', async () => {
    const reg = await prisma.verifactuRegistro.findFirstOrThrow({ where: { companyId: P, entorno: 'PRODUCCION', estadoEnvio: 'PENDIENTE' } });
    const cfg = config.verifactu as { produccion: boolean };
    expect(cfg.produccion).toBe(false);
    const pedidasAntes = urlsPedidas.length;
    const recibidasAntes = recibidas.length;
    let res: Awaited<ReturnType<typeof enviar>>;
    cfg.produccion = true;
    try {
      res = await enviar();
    } finally {
      cfg.produccion = false;
    }
    expect(res.omitidas.map((o) => `${o.entorno}:${o.motivo}`)).toContain('PRODUCCION:EMPRESA_DE_PRUEBAS');
    expect(urlsPedidas.slice(pedidasAntes).filter((u) => u !== URL_PRUEBAS)).toEqual([]);
    expect(recibidas.slice(recibidasAntes).some((p) => p.cuerpo.includes(reg.huella))).toBe(false);
    expect((await prisma.verifactuRegistro.findUniqueOrThrow({ where: { id: reg.id } })).estadoEnvio).toBe('PENDIENTE');
    expect(config.verifactu.produccion).toBe(false);
  });
});
