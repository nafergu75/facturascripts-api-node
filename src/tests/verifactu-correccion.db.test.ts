/**
 * F5-03 / F5-08 (bloque 6) sobre BD real, sin AEAT: las respuestas de la AEAT
 * se simulan escribiendo en el registro lo mismo que escribe el trabajador de
 * envio (estadoEnvio, codigoError, descripcionError, respondidoEn).
 *  - un alta RECHAZADO queda visible con su codigo y su texto y se subsana con
 *    Subsanacion=S y RechazoPrevio=X, encadenada en la misma huella;
 *  - una subsanacion rechazada de un alta que la AEAT tiene lleva RechazoPrevio=S;
 *  - registro de anulacion encadenado (normal y con SinRegistroPrevio=S), con
 *    XML valido contra el XSD;
 *  - la verificacion de la cadena no encuentra nada en una cadena sana y anota
 *    CADENA_ROTA cuando alguien toca un registro con SQL a mano.
 *
 * Necesita MySQL.
 */
jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn() } }));

import { describe, it, expect, beforeAll } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { controlCif } from '../utils/nif';
import { hoyEspana } from '../utils/fechas';
import { listarSeries } from '../services/series.service';
import { incomeInvoicesService, type CrearFacturaIngresoDTO } from '../services/income-invoices.service';
import { comprobarCadena } from '../services/verifactu/cadena';
import { cadenaAlta, cadenaAnulacion, huella } from '../services/verifactu/huella';
import { generarAnulacion, generarSubsanacion, registrosParaPantalla } from '../services/verifactu/correccion.service';
import { verificarCadenas, BITACORA_CADENA_ROTA } from '../services/verifactu/verificacion.service';
import type { RegistroContenido } from '../services/verifactu/tipos';
import { marcarEmpresaPruebas } from './ayuda-empresa-pruebas';
import { validarXsd } from './ayuda-xsd';

jest.setTimeout(120_000);

const SUFIJO = `${Date.now()}${randomBytes(3).toString('hex')}`;
const E = `vfcor-${SUFIJO}`;
const ROTA = `vfcor-rota-${SUFIJO}`;
const HOY = hoyEspana();
const cif = () => {
  const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
  return `B${siete}${controlCif(siete).cifra}`;
};
const clientes: Record<string, string> = {};

const emitir = (companyId = E) =>
  incomeInvoicesService.crearIngreso({
    companyId,
    customer: { id: clientes[companyId] },
    fechaEmision: HOY,
    lineas: [{ descripcion: 'Servicio de consultoría', cantidad: 1, precioUnitario: 100, tipoIva: 21 }],
  } as CrearFacturaIngresoDTO);

const registrosDe = (incomeInvoiceId: string) => prisma.verifactuRegistro.findMany({ where: { incomeInvoiceId }, orderBy: { numeroEnCadena: 'asc' } });
const cadenaDe = (companyId: string) => prisma.verifactuRegistro.findMany({ where: { companyId, entorno: 'PRUEBAS' }, orderBy: { numeroEnCadena: 'asc' } });

/** Lo que escribe el trabajador de envio al recibir la linea de la AEAT. */
const responder = (id: string, estadoEnvio: string, codigoError: string | null = null, descripcionError: string | null = null) =>
  prisma.verifactuRegistro.update({ where: { id }, data: { estadoEnvio, codigoError, descripcionError, respondidoEn: new Date() } });

const subsanar = (facturaId: string, descripcionOperacion?: string) =>
  prisma.$transaction((tx) => generarSubsanacion(tx, { companyId: E, facturaId, descripcionOperacion, usuarioId: 'u-test' }));
const anular = (facturaId: string, companyId = E) => prisma.$transaction((tx) => generarAnulacion(tx, { companyId, facturaId, usuarioId: 'u-test' }));

const errorDe = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return { status: (e as { statusCode?: number }).statusCode, codigo: ((e as { details?: { codigo?: string } }).details ?? {}).codigo };
  }
  throw new Error('no ha fallado');
};

beforeAll(async () => {
  for (const id of [E, ROTA]) {
    await prisma.company.create({ data: { id, name: `Empresa ${id}`, fsBaseUrl: 'http://localhost:8080', fsApiKeyEnc: 'k' } });
    await prisma.legalConfig.create({ data: { companyId: id, tipoSociedad: 'SL', denominacion: `Corrección ${id === E ? 'Principal' : 'Rota'} SL`, nif: cif(), municipio: 'Valencia' } });
    await listarSeries(id);
    clientes[id] = (await prisma.customer.create({ data: { companyId: id, nombreFiscal: 'Cliente Nacional SL', nifCif: 'B12345674', pais: 'ES', cp: '46001' } })).id;
    await prisma.verifactuConfig.create({ data: { companyId: id, estado: 'PRUEBAS', entorno: 'PRUEBAS' } });
    await marcarEmpresaPruebas(prisma, id);
  }
});

describe('rechazo y subsanación', () => {
  it('alta rechazada: visible con código y texto, se subsana con RechazoPrevio=X encadenada en la misma huella', async () => {
    const f = await emitir();
    const [alta] = await registrosDe(f.id);
    await expect(errorDe(subsanar(f.id))).resolves.toMatchObject({ status: 409, codigo: 'VERIFACTU_SIN_RESPUESTA' });

    await responder(alta.id, 'RECHAZADO', '1105', 'El NIF del destinatario no está identificado.');
    await prisma.incomeInvoice.update({ where: { id: f.id }, data: { verifactuEstado: 'RECHAZADO' } });
    const pantalla = await registrosParaPantalla(prisma, E, f.id);
    expect(pantalla.subsanable).toBe(true);
    expect(pantalla.registros[0]).toMatchObject({ estadoEnvio: 'RECHAZADO', codigoError: '1105', descripcionError: 'El NIF del destinatario no está identificado.' });
    expect(JSON.stringify(pantalla)).not.toMatch(/<sf:|huella/i);

    const s = await subsanar(f.id, 'Servicio de consultoría (corregido)');
    expect(s).toMatchObject({ tipo: 'ALTA', subsanacion: true, rechazoPrevio: 'X', estadoEnvio: 'PENDIENTE', numeroEnCadena: alta.numeroEnCadena + 1, registroAnteriorId: alta.id, huellaAnterior: alta.huella });
    expect(s).toMatchObject({ idEmisor: alta.idEmisor, numSerie: alta.numSerie, fechaExpedicion: alta.fechaExpedicion, tipoFactura: alta.tipoFactura, cuotaTotal: alta.cuotaTotal, importeTotal: alta.importeTotal });
    expect(s.huella).toBe(
      huella(cadenaAlta({ idEmisor: s.idEmisor, numSerie: s.numSerie, fecha: s.fechaExpedicion, tipoFactura: s.tipoFactura!, cuotaTotal: s.cuotaTotal!, importeTotal: s.importeTotal!, huellaAnterior: alta.huella, fechaHoraHuso: s.fechaHoraHuso })),
    );
    const c = s.contenido as unknown as RegistroContenido;
    expect(c.descripcionOperacion).toBe('Servicio de consultoría (corregido)');
    expect(c.encadenamiento).toEqual({ registroAnterior: { idEmisor: alta.idEmisor, numSerie: alta.numSerie, fecha: alta.fechaExpedicion, huella: alta.huella } });
    expect(s.xml).toContain('<sf:Subsanacion>S</sf:Subsanacion><sf:RechazoPrevio>X</sf:RechazoPrevio>');
    expect((await validarXsd(s.xml!, 'SuministroInformacion.xsd')).errores).toEqual([]);

    const [original] = await registrosDe(f.id);
    expect(original.corregidoPorId).toBe(s.id);
    expect((await prisma.incomeInvoice.findUnique({ where: { id: f.id } }))!.verifactuEstado).toBe('PENDIENTE');
    const cabeza = await prisma.verifactuCadena.findFirst({ where: { companyId: E, entorno: 'PRUEBAS' } });
    expect(cabeza).toMatchObject({ ultimoRegistroId: s.id, ultimaHuella: s.huella, numRegistros: s.numeroEnCadena });
    expect(comprobarCadena(await cadenaDe(E))).toEqual([]);
    // Ya corregido: no se genera otra.
    await expect(errorDe(subsanar(f.id))).resolves.toMatchObject({ status: 409 });
    expect((await registrosParaPantalla(prisma, E, f.id)).subsanable).toBe(false);
  });

  it('subsanación rechazada de un alta que la AEAT tiene (aceptada con errores): RechazoPrevio=S', async () => {
    const f = await emitir();
    const [alta] = await registrosDe(f.id);
    await responder(alta.id, 'ACEPTADO_CON_ERRORES', '2001', 'NIF no censado.');
    const s1 = await subsanar(f.id);
    expect(s1).toMatchObject({ subsanacion: true, rechazoPrevio: null });
    expect(s1.xml).toContain('<sf:Subsanacion>S</sf:Subsanacion>');
    expect(s1.xml).not.toContain('RechazoPrevio');
    await responder(s1.id, 'RECHAZADO', '1100', 'Valor o tipo incorrecto.');
    const s2 = await subsanar(f.id);
    expect(s2).toMatchObject({ subsanacion: true, rechazoPrevio: 'S' });
    expect((await validarXsd(s2.xml!, 'SuministroInformacion.xsd')).errores).toEqual([]);
    expect(comprobarCadena(await cadenaDe(E))).toEqual([]);
  });

  it('un alta aceptada sin errores no se subsana; la descripción se valida', async () => {
    const f = await emitir();
    const [alta] = await registrosDe(f.id);
    await responder(alta.id, 'ACEPTADO');
    await expect(errorDe(subsanar(f.id))).resolves.toMatchObject({ status: 409, codigo: 'VERIFACTU_NO_SUBSANABLE' });
    await responder(alta.id, 'RECHAZADO', '1100', 'x');
    await expect(errorDe(subsanar(f.id, '   '))).resolves.toMatchObject({ status: 422 });
    await expect(errorDe(subsanar(f.id, 'x'.repeat(501)))).resolves.toMatchObject({ status: 422 });
  });
});

describe('anulación', () => {
  it('registro de anulación encadenado, con la huella de anulación y XML válido', async () => {
    const f = await emitir();
    const [alta] = await registrosDe(f.id);
    await expect(errorDe(anular(f.id))).resolves.toMatchObject({ status: 409, codigo: 'VERIFACTU_SIN_RESPUESTA' });
    await responder(alta.id, 'ACEPTADO');
    const antes = await prisma.verifactuCadena.findFirst({ where: { companyId: E, entorno: 'PRUEBAS' } });
    const a = await anular(f.id);
    expect(a).toMatchObject({
      tipo: 'ANULACION',
      sinRegistroPrevio: false,
      rechazoPrevio: null,
      tipoFactura: null,
      cuotaTotal: null,
      importeTotal: null,
      idEmisor: alta.idEmisor,
      numSerie: alta.numSerie,
      fechaExpedicion: alta.fechaExpedicion,
      numeroEnCadena: antes!.numRegistros + 1,
      registroAnteriorId: antes!.ultimoRegistroId,
      huellaAnterior: antes!.ultimaHuella,
      estadoEnvio: 'PENDIENTE',
    });
    expect(a.huella).toBe(huella(cadenaAnulacion({ idEmisor: a.idEmisor, numSerie: a.numSerie, fecha: a.fechaExpedicion, huellaAnterior: antes!.ultimaHuella!, fechaHoraHuso: a.fechaHoraHuso })));
    expect(a.xml).toMatch(/^<sf:RegistroAnulacion /);
    expect((await validarXsd(a.xml!, 'SuministroInformacion.xsd')).errores).toEqual([]);
    expect((await registrosDe(f.id))[0].corregidoPorId).toBe(a.id);
    expect(comprobarCadena(await cadenaDe(E))).toEqual([]);
    // El alta despues de una anulacion se encadena con ella.
    const g = await emitir();
    const [altaG] = await registrosDe(g.id);
    expect(altaG).toMatchObject({ registroAnteriorId: a.id, huellaAnterior: a.huella });
    // Ya anulada: ni otra anulacion ni subsanacion.
    await responder(a.id, 'ACEPTADO');
    await expect(errorDe(anular(f.id))).resolves.toMatchObject({ status: 409, codigo: 'VERIFACTU_FACTURA_ANULADA' });
  });

  it('alta rechazada: SinRegistroPrevio=S; anulación rechazada: RechazoPrevio=S', async () => {
    const f = await emitir();
    const [alta] = await registrosDe(f.id);
    await responder(alta.id, 'RECHAZADO', '1100', 'x');
    const a1 = await anular(f.id);
    expect(a1).toMatchObject({ sinRegistroPrevio: true, rechazoPrevio: null });
    expect(a1.xml).toContain('<sf:SinRegistroPrevio>S</sf:SinRegistroPrevio>');
    expect((await validarXsd(a1.xml!, 'SuministroInformacion.xsd')).errores).toEqual([]);
    await responder(a1.id, 'RECHAZADO', '3002', 'No existe el registro.');
    const a2 = await anular(f.id);
    expect(a2).toMatchObject({ sinRegistroPrevio: true, rechazoPrevio: 'S' });
    expect((await validarXsd(a2.xml!, 'SuministroInformacion.xsd')).errores).toEqual([]);
    expect(comprobarCadena(await cadenaDe(E))).toEqual([]);
  });
});

describe('verificación de la cadena', () => {
  it('cadena sana: sin problemas ni bitácora', async () => {
    const r = await verificarCadenas({ companyId: E });
    expect(r).toMatchObject({ cadenas: 1, conProblemas: 0, problemas: 0 });
    expect(r.registros).toBeGreaterThan(5);
    expect(await prisma.verifactuBitacora.count({ where: { companyId: E, tipo: BITACORA_CADENA_ROTA } })).toBe(0);
  });

  it('un registro tocado con SQL a mano deja CADENA_ROTA en la bitácora', async () => {
    const f1 = await emitir(ROTA);
    await emitir(ROTA);
    expect(await verificarCadenas({ companyId: ROTA })).toMatchObject({ conProblemas: 0 });
    const [r1] = await registrosDe(f1.id);
    // Fuera de la app (la extension de inmutabilidad no ve el SQL a mano).
    await prisma.$executeRaw`UPDATE \`VerifactuRegistro\` SET importeTotal = '999.00' WHERE id = ${r1.id}`;
    const r = await verificarCadenas({ companyId: ROTA });
    expect(r).toMatchObject({ cadenas: 1, conProblemas: 1 });
    const b = await prisma.verifactuBitacora.findFirst({ where: { companyId: ROTA, tipo: BITACORA_CADENA_ROTA }, orderBy: { createdAt: 'desc' } });
    const detalle = b!.detalle as { entorno: string; problemas: string[] };
    expect(detalle.entorno).toBe('PRUEBAS');
    expect(detalle.problemas.join(' ')).toMatch(/huella del registro 1 no coincide/);
  });
});
