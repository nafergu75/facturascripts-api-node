// Alta de una empresa con sus datos completos (POST /admin/empresas con `datos`):
// validacion de los datos y orden de la transaccion, sin BD (Prisma simulado).
// La prueba contra MySQL real esta en admin.db.test.ts.
jest.mock('../config/database', () => {
  const tx = {
    $queryRaw: jest.fn(async () => [] as Array<{ companyId: string }>),
    company: {
      create: jest.fn(async ({ data }: { data: { name: string; codigo: string | null } }) => ({
        id: 'E-NUEVA',
        name: data.name,
        codigo: data.codigo,
        isActive: true,
        createdAt: new Date('2026-10-07T10:00:00Z'),
      })),
      findFirst: jest.fn(async () => null as { name: string; isActive: boolean } | null),
    },
    user: { findUnique: jest.fn(async () => ({ id: 'u1' })) },
    membership: { create: jest.fn(async () => ({})) },
    legalConfig: { create: jest.fn(async () => ({})) },
    fiscalYear: { create: jest.fn(async () => ({})) },
    // D37: el rastro del alta se graba dentro de la transaccion.
    auditLog: { create: jest.fn(async () => ({})) },
  };
  return {
    prisma: {
    // authMiddleware mira en cada peticion si la sesion del token esta cerrada.
    revokedToken: { findUnique: jest.fn(async () => null) },
      user: { findUnique: jest.fn() },
      company: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
      __tx: tx,
    },
    connectDatabase: jest.fn(),
    disconnectDatabase: jest.fn(),
  };
});

import { Prisma as PrismaB2 } from '@prisma/client';
import request from 'supertest';
import { app } from '../app';
import { prisma } from '../config/database';
import { authService, huellaContrasena } from '../services/auth.service';
import { validarDatosAltaEmpresa, validarPrimerEjercicio } from '../services/admin.service';
import { anioEspana } from '../utils/fechas';
import { camposPendientesEmpresa } from '../services/legalConfig.service';

type Mock = jest.Mock;
const bd = prisma as unknown as {
  user: { findUnique: Mock };
  company: { findUnique: Mock };
  $transaction: Mock;
  __tx: {
    $queryRaw: Mock;
    company: { create: Mock; findFirst: Mock };
    user: { findUnique: Mock };
    membership: { create: Mock };
    legalConfig: { create: Mock };
    fiscalYear: { create: Mock };
    auditLog: { create: Mock };
  };
};
const tx = bd.__tx;

/** Los datos de una alta real: una S.A. valenciana sin el Registro Mercantil todavia. */
const IFBIO = {
  denominacion: 'IFBIOSOLUCIONES, S.A.',
  tipoSociedad: 'SA',
  pais: 'ES',
  nif: 'A10952364',
  domicilioSocial: 'Paseo Sierra de Espadán 6',
  codigoPostal: '46120',
  municipio: 'Alboraya',
  provincia: 'Valencia',
  telefono: '+34 960 00 00 00',
  email: 'administracion@ejemplo.es',
  web: 'www.ejemplo.es',
};

const NEWZELAND = {
  denominacion: 'NEWZELAND CENTER, S.L.',
  tipoSociedad: 'SL',
  pais: 'ES',
  nif: 'B98492259',
  domicilioSocial: 'Calle de Ejemplo 1',
  codigoPostal: '46001',
  municipio: 'Valencia',
  provincia: 'Valencia',
};

/** Error de validacion: codigo HTTP y campo senalado. */
const fallo = (datos: unknown): { status?: number; campo?: string; mensaje?: string } => {
  try {
    validarDatosAltaEmpresa(datos);
    return {};
  } catch (e) {
    const err = e as { statusCode?: number; details?: { campo?: string }; message: string };
    return { status: err.statusCode, campo: err.details?.campo, mensaje: err.message };
  }
};

describe('validarDatosAltaEmpresa', () => {
  it('acepta una S.A. espanola sin Registro Mercantil y lo deja pendiente', () => {
    const d = validarDatosAltaEmpresa({ ...IFBIO, tipoSociedad: 'sa', pais: 'es', nif: 'a-10.952.364' });
    expect(d).toMatchObject({ ...IFBIO, nif: 'A10952364', tipoSociedad: 'SA', pais: 'ES' });
    expect(camposPendientesEmpresa(d as unknown as Record<string, unknown>)).toEqual([
      'Registro Mercantil (provincia)',
      'Tomo',
      'Folio',
      'Hoja',
      'Inscripción',
    ]);
  });

  it('acepta una S.L. con su CIF y guarda el Registro Mercantil si viene', () => {
    const d = validarDatosAltaEmpresa({
      ...NEWZELAND,
      registroMercantilProvincia: 'Valencia',
      registroTomo: '1234',
      registroFolio: '56',
      registroHoja: 'V-78901',
      registroInscripcion: '1ª',
    });
    expect(d.nif).toBe('B98492259');
    expect(d.registroHoja).toBe('V-78901');
    expect(camposPendientesEmpresa(d as unknown as Record<string, unknown>)).toEqual([]);
  });

  it('el pais es Espana si no se dice', () => {
    const { pais, ...sinPais } = NEWZELAND;
    void pais;
    expect(validarDatosAltaEmpresa(sinPais).pais).toBe('ES');
  });

  it('solo se queda con los campos del alta', () => {
    const d = validarDatosAltaEmpresa({ ...NEWZELAND, companyId: 'otra', id: 'x', logo: 'bytes', obligaLibroSocios: false, cnae: '4711' });
    for (const k of ['companyId', 'id', 'logo', 'obligaLibroSocios', 'cnae']) expect(d).not.toHaveProperty(k);
  });

  it('exige los datos minimos para facturar, cada uno con su campo', () => {
    for (const campo of ['denominacion', 'nif', 'domicilioSocial', 'codigoPostal', 'municipio', 'provincia']) {
      expect(fallo({ ...NEWZELAND, [campo]: '  ' })).toMatchObject({ status: 400, campo });
    }
    expect(fallo({ ...NEWZELAND, tipoSociedad: undefined })).toMatchObject({ status: 400, campo: 'tipoSociedad' });
  });

  it('rechaza un NIF espanol con el digito de control mal', () => {
    const r = fallo({ ...IFBIO, nif: 'A10952365' });
    expect(r).toMatchObject({ status: 400, campo: 'nif' });
    expect(r.mensaje).toMatch(/dígito de control/);
    expect(fallo({ ...IFBIO, nif: '1234' })).toMatchObject({ status: 400, campo: 'nif' });
  });

  it('el NIF tiene que cuadrar con la forma juridica', () => {
    expect(fallo({ ...IFBIO, nif: 'B98492259' }).mensaje).toMatch(/anónima empieza por A/);
    expect(fallo({ ...NEWZELAND, nif: 'A10952364' }).mensaje).toMatch(/limitada empieza por B/);
    expect(fallo({ ...NEWZELAND, tipoSociedad: 'SLU', nif: 'A10952364' })).toMatchObject({ status: 400, campo: 'nif' });
    expect(fallo({ ...NEWZELAND, tipoSociedad: 'AUTONOMO', nif: 'B98492259' }).mensaje).toMatch(/autónomo/);
    // Un autonomo con su DNI o su NIE, y sin Registro Mercantil aunque lo manden.
    const autonomo = validarDatosAltaEmpresa({ ...NEWZELAND, tipoSociedad: 'AUTONOMO', nif: '12345678Z', registroTomo: '1' });
    expect(autonomo.nif).toBe('12345678Z');
    expect(autonomo).not.toHaveProperty('registroTomo');
    expect(camposPendientesEmpresa(autonomo as unknown as Record<string, unknown>)).toEqual([]);
    expect(validarDatosAltaEmpresa({ ...NEWZELAND, tipoSociedad: 'AUTONOMO', nif: 'X1234567L' }).nif).toBe('X1234567L');
  });

  it('valida CP, email, pais y forma juridica con las reglas de Datos de la empresa', () => {
    expect(fallo({ ...IFBIO, codigoPostal: '4612' })).toMatchObject({ status: 400, campo: 'codigoPostal' });
    expect(fallo({ ...IFBIO, email: 'no-es-email' })).toMatchObject({ status: 400, campo: 'email' });
    expect(fallo({ ...IFBIO, pais: 'ESP' })).toMatchObject({ status: 400, campo: 'pais' });
    expect(fallo({ ...IFBIO, pais: '' })).toMatchObject({ status: 400, campo: 'pais' });
    expect(fallo({ ...IFBIO, tipoSociedad: 'XX' })).toMatchObject({ status: 400, campo: 'tipoSociedad' });
  });

  it('el pais tiene que ser un codigo ISO que exista', () => {
    // "SP" pensando en Espana la habria dado de alta como extranjera, sin comprobar el NIF.
    for (const pais of ['SP', 'EP', 'UK', 'EU']) expect(fallo({ ...IFBIO, pais })).toMatchObject({ status: 400, campo: 'pais' });
    expect(validarDatosAltaEmpresa({ ...IFBIO, pais: 'es' }).pais).toBe('ES');
  });

  it('en Espana el codigo postal tiene que existir y ser de la provincia', () => {
    // 64120 en vez de 46120 (Alboraya): no existe ningun CP que empiece por 64.
    expect(fallo({ ...IFBIO, codigoPostal: '64120' })).toMatchObject({ status: 400, campo: 'codigoPostal' });
    for (const cp of ['00000', '99999']) expect(fallo({ ...IFBIO, codigoPostal: cp })).toMatchObject({ status: 400, campo: 'codigoPostal' });
    const otraProvincia = fallo({ ...IFBIO, codigoPostal: '03120' });
    expect(otraProvincia).toMatchObject({ status: 400, campo: 'codigoPostal' });
    expect(otraProvincia.mensaje).toMatch(/es de Alicante, no de Valencia/);
    expect(validarDatosAltaEmpresa({ ...IFBIO, provincia: 'València' }).codigoPostal).toBe('46120');
  });

  it('valida el telefono y la web si vienen', () => {
    expect(fallo({ ...IFBIO, telefono: 'llámame' })).toMatchObject({ status: 400, campo: 'telefono' });
    expect(fallo({ ...IFBIO, telefono: '123' })).toMatchObject({ status: 400, campo: 'telefono' });
    expect(fallo({ ...IFBIO, web: 'no es una web' })).toMatchObject({ status: 400, campo: 'web' });
    expect(validarDatosAltaEmpresa({ ...IFBIO, telefono: '(+34) 961-234-567', web: 'https://ejemplo.es/inicio' }).telefono).toBe('(+34) 961-234-567');
    // Vacios: no pasa nada, son opcionales.
    const sinContacto = validarDatosAltaEmpresa({ ...IFBIO, telefono: '', email: '', web: '' });
    expect(sinContacto.telefono).toBeNull();
    expect(sinContacto.email).toBeNull();
  });

  it('rechaza textos demasiado largos o que no son texto', () => {
    expect(fallo({ ...IFBIO, domicilioSocial: 'x'.repeat(192) })).toMatchObject({ status: 400, campo: 'domicilioSocial' });
    expect(fallo({ ...IFBIO, codigoPostal: 46120 })).toMatchObject({ status: 400, campo: 'codigoPostal' });
    expect(fallo('IFBIO')).toMatchObject({ status: 400 });
    expect(fallo([IFBIO])).toMatchObject({ status: 400 });
  });

  it('fuera de Espana: identificacion libre, sin provincia ni CP de 5 cifras y con datos registrales libres', () => {
    const d = validarDatosAltaEmpresa({
      denominacion: 'Atlas Trading SARL',
      tipoSociedad: 'OTRA',
      pais: 'ma',
      nif: 'ice 001234567000089',
      domicilioSocial: 'Bd Zerktouni 10',
      codigoPostal: '20000-A',
      municipio: 'Casablanca',
      datosRegistrales: 'RC 123456 Casablanca',
      registroTomo: '99',
    });
    expect(d).toMatchObject({ pais: 'MA', nif: 'ICE001234567000089', datosRegistrales: 'RC 123456 Casablanca' });
    expect(d).not.toHaveProperty('registroTomo');
    expect(camposPendientesEmpresa(d as unknown as Record<string, unknown>)).toEqual([]);
  });

  it('en Espana no guarda los datos registrales de texto libre (van por partes)', () => {
    expect(validarDatosAltaEmpresa({ ...NEWZELAND, datosRegistrales: 'algo' })).not.toHaveProperty('datosRegistrales');
  });
});

describe('POST /admin/empresas con datos', () => {
  const token = authService.generateToken({ huellaContrasena: huellaContrasena('sal:hash'), userId: 'u1', email: 'u1@test.local', roles: [], companies: [], esAdminGlobal: true });
  const alta = (body: object) => request(app).post('/admin/empresas').set('Authorization', `Bearer ${token}`).send(body);

  beforeEach(() => {
    // authMiddleware lee el usuario en cada peticion: administrador global vigente.
    bd.user.findUnique.mockResolvedValue({ id: 'u1', isActive: true, isGlobalAdmin: true, passwordHash: 'sal:hash', memberships: [] });
    tx.$queryRaw.mockResolvedValue([]);
    tx.company.findFirst.mockResolvedValue(null);
  });

  // B2 (bloque 7): el alta repite la transaccion entera si choca con otra a la vez, y no
  // repite lo que pudo llegar a confirmarse. clearMocks no vacia la cola de ...Once: cada caso
  // consume exactamente los rechazos que encola.
  describe('choque con otra escritura a la vez', () => {
    const conflicto = () => new PrismaB2.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock', { code: 'P2034', clientVersion: 'test' });
    const directa = () => new PrismaB2.PrismaClientKnownRequestError('Raw query failed', { code: 'P2010', clientVersion: 'test', meta: { code: '1213', message: 'Deadlock found when trying to get lock' } });
    const corte = () => new PrismaB2.PrismaClientKnownRequestError('Server has closed the connection.', { code: 'P1017', clientVersion: 'test' });
    let azar: jest.SpiedFunction<typeof Math.random>;
    beforeEach(() => {
      azar = jest.spyOn(Math, 'random').mockReturnValue(0); // esperas minimas entre intentos
    });
    afterEach(() => azar.mockRestore());

    it.each([['P2034', conflicto], ['P2010 con 1213 (consulta directa)', directa]])('un choque %s: se repite y la empresa se crea una sola vez', async (_n, error) => {
      bd.$transaction.mockRejectedValueOnce(error());
      const res = await alta({ datos: IFBIO });
      expect(res.status).toBe(201);
      expect(bd.$transaction).toHaveBeenCalledTimes(2);
      expect(tx.company.create).toHaveBeenCalledTimes(1);
      expect(tx.membership.create).toHaveBeenCalledTimes(1);
      expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    });

    it.each([['P2034', conflicto, 'P2034'], ['P2010 con 1213', directa, 'P2010']])('si sigue chocando (%s) tras seis intentos: 503 «vuelve a intentarlo» y nada creado', async (_n, error, codigoBD) => {
      for (let i = 0; i < 6; i++) bd.$transaction.mockRejectedValueOnce(error());
      const res = await alta({ datos: IFBIO });
      expect(res.status).toBe(503);
      expect(res.body.details).toMatchObject({ codigo: 'FALLO_BD', codigoBD });
      expect(res.body.message).toMatch(/ocupada/);
      expect(bd.$transaction).toHaveBeenCalledTimes(6);
      expect(tx.company.create).not.toHaveBeenCalled();
    });

    it('un corte de conexion no se repite: pudo llegar a guardarse', async () => {
      bd.$transaction.mockRejectedValueOnce(corte());
      const res = await alta({ datos: IFBIO });
      expect(res.status).toBe(503);
      expect(res.body.details).toMatchObject({ codigoBD: 'P1017' });
      expect(bd.$transaction).toHaveBeenCalledTimes(1);
    });

    it('repetir el alta que si se guardo no crea una segunda empresa: 409 por el NIF, sin reintentos', async () => {
      tx.$queryRaw.mockResolvedValue([{ companyId: 'E-PRIMERA' }]);
      tx.company.findFirst.mockResolvedValue({ name: 'IFBIOSOLUCIONES, S.A.', isActive: true });
      const res = await alta({ datos: IFBIO });
      expect(res.status).toBe(409);
      expect(bd.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.company.create).not.toHaveBeenCalled();
    });
  });

  it('crea empresa, acceso de administrador y datos legales en una transaccion; el nombre es la denominacion', async () => {
    const res = await alta({ datos: IFBIO });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      id: 'E-NUEVA',
      nombre: 'IFBIOSOLUCIONES, S.A.',
      denominacion: 'IFBIOSOLUCIONES, S.A.',
      nif: 'A10952364',
      pais: 'ES',
      usuarios: 1,
      completo: false,
    });
    expect(res.body.data.pendientes).toEqual(['Registro Mercantil (provincia)', 'Tomo', 'Folio', 'Hoja', 'Inscripción']);

    expect(bd.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.membership.create).toHaveBeenCalledWith({ data: { userId: 'u1', companyId: 'E-NUEVA', role: 'admin' } });
    const guardado = tx.legalConfig.create.mock.calls[0][0].data;
    expect(guardado).toMatchObject({
      ...IFBIO,
      companyId: 'E-NUEVA',
      obligaLibroSocios: true,
      obligaLibroContratos: false,
    });
    expect(guardado).not.toHaveProperty('registroTomo');
    // El NIF se comprueba dentro de la transaccion y ANTES de crear nada.
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.company.create.mock.invocationCallOrder[0]);
  });

  it('el nombre corto y el codigo se pueden elegir; la unipersonal lleva libro de contratos', async () => {
    const res = await alta({ nombre: 'Newzeland', codigo: 'NWZ', datos: { ...NEWZELAND, tipoSociedad: 'SLU' } });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ nombre: 'Newzeland', codigo: 'NWZ', denominacion: 'NEWZELAND CENTER, S.L.' });
    expect(tx.legalConfig.create.mock.calls[0][0].data).toMatchObject({ obligaLibroSocios: true, obligaLibroContratos: true });
  });

  it('si otra empresa ya tiene ese NIF responde 409 con su nombre y no crea nada', async () => {
    tx.$queryRaw.mockResolvedValueOnce([{ companyId: 'E-VIEJA' }]);
    tx.company.findFirst.mockResolvedValueOnce({ name: 'Ifbio antigua', isActive: false });
    const res = await alta({ datos: { ...IFBIO, nif: 'a-10952364' } });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/NIF A10952364: «Ifbio antigua» \(desactivada\)/);
    expect(res.body.details).toEqual({ campo: 'nif' });
    expect(tx.company.create).not.toHaveBeenCalled();
    expect(tx.legalConfig.create).not.toHaveBeenCalled();
  });

  it('los datos legales sueltos de una empresa que ya no existe no bloquean el alta', async () => {
    tx.$queryRaw.mockResolvedValueOnce([{ companyId: 'E-BORRADA' }]);
    tx.company.findFirst.mockResolvedValueOnce(null);
    expect((await alta({ datos: IFBIO })).status).toBe(201);
  });

  it('un dato mal responde 400 con el campo y no abre la transaccion', async () => {
    const res = await alta({ datos: { ...IFBIO, nif: 'A10952365' } });
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ campo: 'nif' });
    expect(bd.$transaction).not.toHaveBeenCalled();

    const sinNombre = await alta({ nombre: 'x', datos: IFBIO });
    expect(sinNombre.status).toBe(400);
    expect(sinNombre.body.details).toEqual({ campo: 'nombre' });
    const codigoMalo = await alta({ codigo: "x'; --", datos: IFBIO });
    expect(codigoMalo.body.details).toEqual({ campo: 'codigo' });
  });

  it('la contabilidad va en EUR en Espana y en USD en una empresa de EE. UU. (divisas-iva)', async () => {
    expect((await alta({ datos: IFBIO })).status).toBe(201);
    expect(tx.legalConfig.create.mock.calls[0][0].data).toMatchObject({ pais: 'ES', monedaCuenta: 'EUR' });

    const res = await alta({
      datos: {
        denominacion: 'Atlas Trading LLC',
        tipoSociedad: 'OTRA',
        pais: 'US',
        nif: '12-3456789',
        domicilioSocial: '1 Main St',
        codigoPostal: '10001',
        municipio: 'New York',
      },
    });
    expect(res.status).toBe(201);
    expect(tx.legalConfig.create.mock.calls[1][0].data).toMatchObject({ pais: 'US', monedaCuenta: 'USD' });
  });

  it('sin datos sigue creando solo la empresa, como antes, y la marca como incompleta', async () => {
    const res = await alta({ nombre: 'Solo nombre SL' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ nombre: 'Solo nombre SL', nif: null, completo: false });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.legalConfig.create).not.toHaveBeenCalled();
    expect((await alta({})).status).toBe(400);
  });
});

describe('primer ejercicio de una empresa nueva', () => {
  const token = authService.generateToken({ huellaContrasena: huellaContrasena('sal:hash'), userId: 'u1', email: 'u1@test.local', roles: [], companies: [], esAdminGlobal: true });
  const alta = (body: object) => request(app).post('/admin/empresas').set('Authorization', `Bearer ${token}`).send(body);

  beforeEach(() => {
    bd.user.findUnique.mockResolvedValue({ id: 'u1', isActive: true, isGlobalAdmin: true, passwordHash: 'sal:hash', memberships: [] });
    tx.$queryRaw.mockResolvedValue([]);
    tx.company.findFirst.mockResolvedValue(null);
    tx.fiscalYear.create.mockClear();
  });

  it('por defecto el año en curso (hora de España); admite el anterior y el siguiente', () => {
    const nochevieja = new Date('2026-12-31T23:30:00Z'); // ya es 2027 en España
    expect(validarPrimerEjercicio(undefined, nochevieja)).toBe(2027);
    const hoy = new Date('2026-12-19T10:00:00Z');
    expect(validarPrimerEjercicio(undefined, hoy)).toBe(2026);
    expect(validarPrimerEjercicio('', hoy)).toBe(2026);
    expect(validarPrimerEjercicio(2025, hoy)).toBe(2025);
    expect(validarPrimerEjercicio('2027', hoy)).toBe(2027);
    expect(() => validarPrimerEjercicio(2024, hoy)).toThrow(/2025, 2026 o 2027/);
    expect(() => validarPrimerEjercicio(2028, hoy)).toThrow(/2025, 2026 o 2027/);
    expect(() => validarPrimerEjercicio('dos mil', hoy)).toThrow();
    for (const raro of ['0x7EA', '2.026e3', '2026.0', [2026], true]) expect(() => validarPrimerEjercicio(raro, hoy)).toThrow();
    expect(() => validarPrimerEjercicio(2026.5, hoy)).toThrow();
  });

  it('el alta abre el ejercicio del año en curso dentro de la transaccion', async () => {
    const anio = anioEspana();
    const res = await alta({ datos: IFBIO });
    expect(res.status).toBe(201);
    expect(res.body.data.primerEjercicio).toBe(anio);
    expect(tx.fiscalYear.create).toHaveBeenCalledWith({
      data: { companyId: 'E-NUEVA', label: String(anio), fechaInicio: `${anio}-01-01`, fechaFin: `${anio}-12-31`, estado: 'OPEN' },
    });
  });

  it('se puede elegir el año siguiente, y un año fuera de rango da 400 sin abrir la transaccion', async () => {
    const siguiente = anioEspana() + 1;
    const res = await alta({ datos: IFBIO, primerEjercicio: siguiente });
    expect(res.status).toBe(201);
    expect(tx.fiscalYear.create.mock.calls[0][0].data).toMatchObject({ label: String(siguiente), fechaInicio: `${siguiente}-01-01` });

    bd.$transaction.mockClear();
    const mal = await alta({ datos: IFBIO, primerEjercicio: siguiente + 5 });
    expect(mal.status).toBe(400);
    expect(mal.body.details).toMatchObject({ campo: 'primerEjercicio' });
    expect(bd.$transaction).not.toHaveBeenCalled();
  });
});
