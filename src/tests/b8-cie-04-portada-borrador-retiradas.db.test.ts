/**
 * B8-CIE-04: al deshacer el cierre, las cuentas anuales «listas» vuelven a borrador, pero su
 * PDF seguia siendo el mismo: el de una version forzada se habia rehecho SIN la portada
 * «BORRADOR: NO PRESENTAR» y se seguia descargando como documento limpio con cifras viejas.
 *
 * Ahora, tras deshacer, ponerPortadaBorrador rehace ese PDF con la portada y sus bloqueos (el de
 * «se deshizo el cierre» incluido), lo guarda con el mismo nombre y actualiza la huella. Desde
 * B8-CIE-04-R1 lo lanza el controlador después de la auditoría, no el propio deshacer. Las que ya eran borrador y las
 * presentadas no se tocan. Necesita MySQL; escribe en storage/ y lo borra al acabar.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { rm } from 'fs/promises';
import { prisma } from '../config/database';
import { annualAccountsService, filasPortadaBorrador } from '../services/annualAccountsService';
import { BLOQUEO_CIERRE_DESHECHO, deshacerCierreEjercicio, ejecutarCierreEjercicio, ponerPortadaBorrador } from '../services/cierreEjercicio.service';
import { leerArtefacto } from '../services/registroMercantil.helpers';
import * as pdfA from '../utils/pdf-a';
import { sha256 } from '../utils/zip';
import { borrarEmpresas } from './b7-c1-limpieza';
import { logger } from '../config/logger';

const E = `b8cie04-${Date.now()}`;
let fyId = '';
let n = 0;

async function asiento(fecha: string, lineas: Array<[string, number, number]>) {
  n += 1;
  await prisma.journalEntry.create({
    data: {
      companyId: E,
      fecha: new Date(`${fecha}T00:00:00Z`),
      numeroAsiento: `C04-${E}-${n}`,
      descripcion: `Asiento ${n}`,
      origen: 'AJUSTE_MANUAL',
      estado: 'POSTED',
      lineas: { create: lineas.map(([accountCode, debe, haber]) => ({ companyId: E, accountCode, accountName: accountCode, debe, haber })) },
    },
  });
}

describe('B8-CIE-04: portada de borrador en el PDF de las cuentas retiradas', () => {
  beforeAll(async () => {
    await prisma.company.create({ data: { id: E, name: 'B8 CIE04 SL', fsBaseUrl: '', fsApiKeyEnc: '', isActive: true } });
    await prisma.companyCierreConfig.create({ data: { companyId: E, exigirCuadreBancos: false, toleranciaCuadre: 0.01 } });
    await prisma.legalConfig.create({ data: { companyId: E, tipoSociedad: 'SL', pais: 'ES', denominacion: 'B8 CIE04 SL', nif: 'A58818501' } });
    fyId = (await prisma.fiscalYear.create({ data: { companyId: E, label: '2024', fechaInicio: '2024-01-01', fechaFin: '2024-12-31', estado: 'OPEN' } })).id;
    await asiento('2024-01-02', [['572', 10000, 0], ['100', 0, 10000]]);
    await asiento('2024-03-10', [['572', 1000, 0], ['700', 0, 1000]]);
    await asiento('2024-04-15', [['600', 400, 0], ['572', 0, 400]]);
  });

  afterAll(async () => {
    await borrarEmpresas([E]);
    await rm(`storage/registro-mercantil/${E}`, { recursive: true, force: true });
  });

  it('la portada es el aviso y un guion por bloqueo; sin bloqueos no hay portada', () => {
    expect(filasPortadaBorrador([])).toEqual([]);
    expect(filasPortadaBorrador(['Uno.', 'Dos.'])).toEqual([{ texto: 'BORRADOR: NO PRESENTAR' }, { texto: '- Uno.' }, { texto: '- Dos.' }, { texto: '' }]);
  });

  it('una version forzada como lista: al deshacer el cierre su PDF se rehace con la portada y cambia la huella', async () => {
    await ejecutarCierreEjercicio(E, 2024);
    const generada = await annualAccountsService.generar(fyId, 'PYME');
    // Una version que ya era borrador (anterior) y una presentada: no se rehacen.
    const borrador = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: generada.accountId } });
    expect(borrador.status).toBe('DRAFT');
    await annualAccountsService.forzarLista(generada.accountId, 'usuario-prueba');
    const lista = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: generada.accountId } });
    expect(lista.status).toBe('READY');
    expect(sha256(await leerArtefacto(lista.filePath))).toBe(lista.hash);
    const presentada = await prisma.annualAccounts.create({
      data: { companyId: E, fiscalYearId: fyId, filePath: 'x.pdf', hash: 'h-presentada', status: 'FILED', version: 0, isLatestVersion: false, dataJson: { bloqueos: [] } },
    });

    const espia = jest.spyOn(pdfA, 'generarPdfA');
    let filas: Array<string | pdfA.FilaPdf> = [];
    try {
      const r = await deshacerCierreEjercicio(E, 2024);
      expect(r.cuentasAnualesRetiradas).toEqual([{ id: generada.accountId, version: 1, estadoAnterior: 'READY', forzada: true }]);
      await ponerPortadaBorrador(r.cuentasAnualesRetiradas);
      expect(espia).toHaveBeenCalledTimes(1);
      filas = espia.mock.calls[0][1];
    } finally {
      espia.mockRestore();
    }
    // El PDF rehecho empieza por la portada, con el bloqueo del cierre deshecho entre sus motivos.
    expect(filas[0]).toEqual({ texto: 'BORRADOR: NO PRESENTAR' });
    expect(filas).toContainEqual({ texto: `- ${BLOQUEO_CIERRE_DESHECHO}` });

    const retirada = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: generada.accountId } });
    expect(retirada.status).toBe('DRAFT');
    expect(retirada.hash).not.toBe(lista.hash);
    // Mismo fichero (se sobrescribe) y lo que se descarga es lo que dice la huella.
    expect(retirada.filePath).toBe(lista.filePath);
    const pdf = await leerArtefacto(retirada.filePath);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(sha256(pdf)).toBe(retirada.hash);
    expect(await prisma.annualAccounts.findUniqueOrThrow({ where: { id: presentada.id } })).toMatchObject({ status: 'FILED', hash: 'h-presentada', filePath: 'x.pdf' });
  });

  it('si no se puede rehacer el PDF, el cierre queda deshecho igual', async () => {
    await ejecutarCierreEjercicio(E, 2024);
    const generada = await annualAccountsService.generar(fyId, 'PYME');
    await annualAccountsService.forzarLista(generada.accountId, 'usuario-prueba');
    const antes = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: generada.accountId } });
    const espia = jest.spyOn(pdfA, 'generarPdfA').mockRejectedValue(new Error('sin fuente'));
    try {
      const r = await deshacerCierreEjercicio(E, 2024);
      expect(r.anulados).toBe(3);
      await expect(ponerPortadaBorrador(r.cuentasAnualesRetiradas)).resolves.toBeUndefined();
      expect(espia).toHaveBeenCalledTimes(1);
    } finally {
      espia.mockRestore();
    }
    expect((await prisma.fiscalYear.findUniqueOrThrow({ where: { id: fyId } })).estado).toBe('OPEN');
    expect(await prisma.annualAccounts.findUniqueOrThrow({ where: { id: generada.accountId } })).toMatchObject({ status: 'DRAFT', hash: antes.hash });
  });

  // B8-CIE-04-R1: el PDF se rehacia dentro del deshacer, antes de anotar la auditoria y de
  // responder. Con el PDF o el almacen lentos, el cierre quedaba deshecho sin registro y la
  // pantalla recibia un error. El deshacer ya no rehace nada: devuelve lo retirado y sigue.
  it('deshacer no espera a rehacer los PDF: vuelve aunque generar el PDF no acabe nunca', async () => {
    await ejecutarCierreEjercicio(E, 2024);
    const generada = await annualAccountsService.generar(fyId, 'PYME');
    await annualAccountsService.forzarLista(generada.accountId, 'usuario-prueba');
    const espia = jest.spyOn(pdfA, 'generarPdfA').mockImplementation(() => new Promise<Buffer>(() => undefined));
    let reloj: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([
        deshacerCierreEjercicio(E, 2024),
        new Promise<'colgado'>((resolve) => { reloj = setTimeout(() => resolve('colgado'), 12_000); }),
      ]);
      expect(r).not.toBe('colgado');
      expect(r).toMatchObject({ anulados: 3, cuentasAnualesRetiradas: [expect.objectContaining({ id: generada.accountId, estadoAnterior: 'READY' })] });
      expect(espia).not.toHaveBeenCalled();
    } finally {
      clearTimeout(reloj);
      espia.mockRestore();
    }
  });

  // B8-CIE-04-R2: el fichero se sobrescribe con el mismo nombre ANTES de guardar su huella. Si
  // esa escritura en base fallaba, el PDF ya llevaba la portada y la huella guardada seguia siendo
  // la del PDF anterior, con solo un aviso sin datos. Se reintenta una vez y, si vuelve a fallar,
  // queda anotado como error con la huella del fichero que hay en el almacen.
  describe('B8-CIE-04-R2: la huella del PDF rehecho', () => {
    async function retiradaConPdfLimpio() {
      await ejecutarCierreEjercicio(E, 2024);
      const generada = await annualAccountsService.generar(fyId, 'PYME');
      await annualAccountsService.forzarLista(generada.accountId, 'usuario-prueba');
      const antes = await prisma.annualAccounts.findUniqueOrThrow({ where: { id: generada.accountId } });
      const r = await deshacerCierreEjercicio(E, 2024);
      return { id: generada.accountId, antes, retiradas: r.cuentasAnualesRetiradas };
    }

    it('si guardar la huella falla una vez, se reintenta y queda la del fichero', async () => {
      const { id, antes, retiradas } = await retiradaConPdfLimpio();
      const guardar = jest.spyOn(prisma.annualAccounts, 'updateMany').mockRejectedValueOnce(new Error('conexión perdida'));
      try {
        await ponerPortadaBorrador(retiradas);
        expect(guardar).toHaveBeenCalledTimes(2);
      } finally {
        guardar.mockRestore();
      }
      const fila = await prisma.annualAccounts.findUniqueOrThrow({ where: { id } });
      expect(fila.hash).not.toBe(antes.hash);
      expect(sha256(await leerArtefacto(fila.filePath))).toBe(fila.hash);
    });

    it('si falla también el reintento, queda anotado como error con la huella nueva', async () => {
      const { id, antes, retiradas } = await retiradaConPdfLimpio();
      const guardar = jest.spyOn(prisma.annualAccounts, 'updateMany').mockRejectedValue(new Error('conexión perdida'));
      const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
      try {
        await expect(ponerPortadaBorrador(retiradas)).resolves.toBeUndefined();
        const enAlmacen = sha256(await leerArtefacto(antes.filePath));
        expect(enAlmacen).not.toBe(antes.hash); // el fichero ya es el de la portada
        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0][1]).toMatchObject({ annualAccountsId: id, hashFichero: enAlmacen, hashGuardado: antes.hash });
      } finally {
        guardar.mockRestore();
        error.mockRestore();
      }
    });
  });
});
