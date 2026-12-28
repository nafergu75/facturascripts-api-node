import { CierreConfig, MENSAJE_TOLERANCIA_CUADRE, toleranciaCuadreValida } from '../domain/cuadreBancos.model';
import { badRequest } from '../utils/http-errors';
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
  // D14: el margen nuevo va de 0 a 5 euros. Solo se mira el que se escribe: con un margen
  // antiguo fuera de rango se puede seguir encendiendo o apagando la comprobación.
  if (patch.toleranciaCuadre !== undefined && !toleranciaCuadreValida(patch.toleranciaCuadre)) {
    throw badRequest(MENSAJE_TOLERANCIA_CUADRE, { campo: 'toleranciaCuadre' });
  }
  const actual = await obtenerCierreConfig(companyId);
  const nueva: CierreConfig = {
    exigirCuadreBancos: patch.exigirCuadreBancos ?? actual.exigirCuadreBancos,
    toleranciaCuadre: patch.toleranciaCuadre ?? actual.toleranciaCuadre,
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
