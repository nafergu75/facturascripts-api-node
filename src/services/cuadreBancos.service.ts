import { listarCuentasBancarias } from './bancos.service';
import { generarExtractoBancario } from './extractos.service';
import { obtenerAsientosHastaFinDe, saldosDelEjercicio } from './contabilidadDatos.service';
import { obtenerCierreConfig } from './cierreConfig.service';
import { CuadreBancosEmpresa, DiferenciaCuentaBancaria } from '../domain/cuadreBancos.model';
import { prisma } from '../config/database';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Calcula el cuadre de bancos del ejercicio a 31-12: para cada cuenta bancaria compara
 * el saldo contable de su subcuenta 57x a 31-12 (suma de saldos deudores cuyo codigo
 * empieza por subcuentaCodigo, sin regularizacion ni cierre y con el saldo arrastrado
 * de años anteriores) con el saldo del extracto importado a 31-12. Devuelve la
 * diferencia por cuenta y si todas cuadran dentro de la tolerancia configurada.
 * Si el extracto de una cuenta empieza despues del 31-12, no hay saldo bancario con
 * el que comparar: se marca sinExtractoAFecha y no cuadra (falla hacia el lado seguro).
 */
export async function calcularCuadreBancos(
  companyId: string,
  ejercicio: number,
  toleranciaOverride?: number,
): Promise<CuadreBancosEmpresa> {
  const tolerancia = toleranciaOverride ?? (await obtenerCierreConfig(companyId)).toleranciaCuadre;

  const cuentas = await listarCuentasBancarias(companyId);
  const fin = `${ejercicio}-12-31`;
  const asientos = await obtenerAsientosHastaFinDe(companyId, ejercicio);
  const { balance } = saldosDelEjercicio(asientos, ejercicio);
  const inicios = new Map(
    (await prisma.bankAccount.findMany({ where: { companyId }, select: { id: true, fechaSaldoInicial: true } })).map((b) => [b.id, b.fechaSaldoInicial]),
  );

  const resultado: DiferenciaCuentaBancaria[] = [];
  for (const cuenta of cuentas) {
    let saldoContable = 0;
    for (const [sub, saldo] of balance) {
      if (sub.startsWith(cuenta.subcuentaCodigo)) saldoContable = round2(saldoContable + saldo);
    }
    const inicioExtracto = inicios.get(cuenta.id);
    if (inicioExtracto && inicioExtracto > fin) {
      resultado.push({
        cuentaBancariaId: cuenta.id,
        iban: cuenta.iban,
        subcuentaCodigo: cuenta.subcuentaCodigo,
        saldoContable,
        saldoExtracto: 0,
        diferencia: saldoContable,
        cuadra: false,
        sinExtractoAFecha: true,
      });
      continue;
    }
    const extracto = await generarExtractoBancario(companyId, cuenta.id, { hasta: fin });
    const diferencia = round2(saldoContable - extracto.saldoFinal);
    resultado.push({
      cuentaBancariaId: cuenta.id,
      iban: cuenta.iban,
      subcuentaCodigo: cuenta.subcuentaCodigo,
      saldoContable,
      saldoExtracto: extracto.saldoFinal,
      diferencia,
      cuadra: Math.abs(diferencia) <= tolerancia,
    });
  }

  const totalDiferencia = round2(resultado.reduce((a, c) => a + Math.abs(c.diferencia), 0));
  return {
    ejercicio,
    fecha: fin,
    tolerancia,
    cuentas: resultado,
    todasCuadran: resultado.every((c) => c.cuadra),
    totalDiferencia,
  };
}
