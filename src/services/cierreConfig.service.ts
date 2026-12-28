import { CierreConfig } from '../domain/cuadreBancos.model';
import { prisma } from '../config/database';
import { registrarAuditoriaEnTransaccion } from './auditoria.service';

const DEFECTO: CierreConfig = { exigirCuadreBancos: true, toleranciaCuadre: 0.01 };

export async function obtenerCierreConfig(companyId: string): Promise<CierreConfig> {
  const row = await prisma.companyCierreConfig.findUnique({ where: { companyId } });
  if (!row) return { ...DEFECTO };
  return { exigirCuadreBancos: row.exigirCuadreBancos, toleranciaCuadre: row.toleranciaCuadre };
}

/**
 * D37: el cambio y su rastro (UPDATE_CIERRE_CONFIG) se graban en la misma transacción: si el
 * rastro no se puede grabar, el ajuste no cambia. `rastro.antes` es lo que había (lo lee quien
 * llama, fuera de la transacción); sin él, el rastro lleva solo el después.
 */
export async function actualizarCierreConfig(
  companyId: string,
  patch: Partial<CierreConfig>,
  rastro: { userId?: string; antes?: CierreConfig } = {},
): Promise<CierreConfig> {
  const actual = await obtenerCierreConfig(companyId);
  const nueva: CierreConfig = {
    exigirCuadreBancos: patch.exigirCuadreBancos ?? actual.exigirCuadreBancos,
    toleranciaCuadre:
      patch.toleranciaCuadre !== undefined && Number.isFinite(patch.toleranciaCuadre)
        ? patch.toleranciaCuadre
        : actual.toleranciaCuadre,
  };
  return prisma.$transaction(async (tx) => {
    const row = await tx.companyCierreConfig.upsert({
      where: { companyId },
      create: { companyId, ...nueva },
      update: nueva,
    });
    const despues: CierreConfig = { exigirCuadreBancos: row.exigirCuadreBancos, toleranciaCuadre: row.toleranciaCuadre };
    await registrarAuditoriaEnTransaccion(tx, {
      userId: rastro.userId ?? 'SYSTEM',
      companyId,
      action: 'UPDATE_CIERRE_CONFIG',
      resourceType: 'CIERRE_CONFIG',
      resourceId: companyId,
      meta: rastro.antes ? { antes: rastro.antes, despues } : { despues },
    });
    return despues;
  });
}
