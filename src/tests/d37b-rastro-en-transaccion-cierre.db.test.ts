/**
 * D37 (pieza de cierre): el rastro de auditoría de las operaciones del cierre se graba DENTRO
 * de la transacción de la operación. Si el rastro no se puede grabar, la operación no queda
 * hecha; si se hace, deja exactamente una fila con la acción y el detalle de siempre.
 *
 * Antes el rastro lo escribía el controlador después de que el servicio ya había confirmado
 * el cambio, y un fallo al escribirlo se callaba: la operación quedaba hecha sin rastro.
 *
 * App REAL (token con su sesión, empresa de la ruta y authorize) y una empresa propia que se
 * borra al acabar. Necesita MySQL. Los casos van en orden: cada uno parte de lo que dejó el anterior.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import { randomBytes } from 'crypto';
import { prisma } from '../config/database';
import { authService } from '../services/auth.service';
import * as auditoria from '../services/auditoria.service';
import { hashPassword } from '../utils/password';
import { controlCif } from '../utils/nif';
import { borrarEmpresas } from './b7-c1-limpieza';
import { como, type Cliente } from './b7-e1-ayuda';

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

let E = '';
let R = '';
let admin = '';
let c: Cliente;

/** El rastro dentro de la transacción no se puede grabar (la tabla de auditoría falla). */
function rastroCaido() {
  return jest.spyOn(auditoria, 'registrarAuditoriaEnTransaccion').mockRejectedValue(new Error('rastro caído') as never);
}
const rastro = (accion: string) => prisma.auditLog.findMany({ where: { companyId: E, action: accion }, orderBy: { timestamp: 'asc' } });

describeBd('D37: el rastro del cierre va dentro de la transacción de la operación', () => {
  beforeAll(async () => {
    const siete = String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0');
    E = (await prisma.company.create({ data: { name: `D37b ${SUFIJO}`, fsBaseUrl: '', fsApiKeyEnc: '', isActive: true }, select: { id: true } })).id;
    R = `/companies/${E}`;
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: `D37b ${SUFIJO} SL`, nif: `B${siete}${controlCif(siete).cifra}` } });
    const email = `d37b-${SUFIJO}@test.local`;
    admin = (await prisma.user.create({ data: { email, passwordHash: await hashPassword(CONTRASENA), memberships: { create: { companyId: E, role: 'admin' } } }, select: { id: true } })).id;
    c = como((await authService.login({ email, password: CONTRASENA })).token);
  }, 120_000);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (!E) return;
    await prisma.auditLog.deleteMany({ where: { OR: [{ userId: admin }, { companyId: E }] } });
    await borrarEmpresas([E]);
    await prisma.user.deleteMany({ where: { id: admin } });
  }, 120_000);

  describe('ajustes del cuadre de bancos', () => {
    const config = () => prisma.companyCierreConfig.findUniqueOrThrow({ where: { companyId: E }, select: { exigirCuadreBancos: true, toleranciaCuadre: true } });

    it('si el rastro no se puede grabar, el ajuste no cambia', async () => {
      rastroCaido();
      const r = await c.put(`${R}/cuadre-bancos/config`, { exigirCuadreBancos: true, toleranciaCuadre: 500 });
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(await config()).toEqual({ exigirCuadreBancos: false, toleranciaCuadre: 0.01 });
      expect(await rastro('UPDATE_CIERRE_CONFIG')).toHaveLength(0);
    }, 60_000);

    it('con el rastro en pie cambia y deja una sola fila, con el antes y el después', async () => {
      const r = await c.put(`${R}/cuadre-bancos/config`, { toleranciaCuadre: 500 });
      expect(r.status).toBe(200);
      expect(await config()).toEqual({ exigirCuadreBancos: false, toleranciaCuadre: 500 });
      const filas = await rastro('UPDATE_CIERRE_CONFIG');
      expect(filas).toHaveLength(1);
      expect(filas[0]).toMatchObject({ userId: admin, resourceType: 'CIERRE_CONFIG', resourceId: E });
      expect(filas[0].meta).toEqual({
        antes: { exigirCuadreBancos: false, toleranciaCuadre: 0.01 },
        despues: { exigirCuadreBancos: false, toleranciaCuadre: 500 },
      });
      // Se deja como estaba para los casos del cierre.
      await prisma.companyCierreConfig.update({ where: { companyId: E }, data: { toleranciaCuadre: 0.01 } });
    }, 60_000);
  });
});
