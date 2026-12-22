# Recargo de equivalencia: la app no lo factura

Hallazgo F5-07 de la auditoría (AUDITORIA_FINAL.md). Limitación conocida y
aceptada: el 11-10-2026 el usuario decidió no implementarlo porque ninguna de
sus empresas vende a minoristas en recargo de equivalencia (CLAUDE.md,
«Decisiones del usuario (11-10, tarde)»).

## Qué quiere decir

Un comerciante minorista en recargo de equivalencia no liquida el IVA de sus
ventas: su proveedor le cobra en la factura el IVA más un recargo y es el
proveedor quien lo ingresa. Si una empresa de la app vende a un cliente así,
la factura tendría que llevar ese recargo. La app no lo hace:

- **Facturas emitidas**: `IncomeInvoice` y sus líneas no tienen campos de
  recargo (`prisma/schema.prisma`). La factura y su PDF solo llevan base, IVA
  y retención.
- **VERI*FACTU**: el desglose del registro de alta no lleva recargo
  (`src/services/verifactu/alta.ts`).
- **Contabilidad y 303**: las facturas de la app no generan apunte de recargo
  repercutido, porque no lo tienen, y el 303 y el 390 no rellenan sus casillas
  de recargo (en el 390, la página de recargo sale vacía). El motor heredado de
  FacturaScripts (`src/services/contabilidadReglas.service.ts`, cuentas 4775xx)
  sabe contabilizar el recargo de las líneas de FacturaScripts, pero no se
  aplica a las facturas emitidas con la app.
- **Ajustes fiscales**: la casilla «Recargo de equivalencia» de la empresa se
  ve pero no se puede activar (`AJUSTES_NO_DISPONIBLES` en
  `src/services/ajustesFiscales.service.ts`). Se refiere a que la propia
  empresa esté en el régimen, que tampoco se aplica.
- **Ficha de cliente**: `Customer` no guarda si el cliente está en recargo.

Lo que sí existe y no cambia: el lector de facturas reconoce el recargo en las
facturas de proveedor y lo avisa, y Carmen explica qué es el régimen.

## Aviso en la app

Como la ficha de cliente no tiene ese dato, la pantalla de nueva factura
(frontend `web/app/dashboard/facturas/nueva/page.tsx`) enseña un aviso junto
al cliente, sin bloquear, cuando:

- la empresa es española,
- la factura no es una rectificativa,
- el cliente es de España (o no tiene país) y su NIF es de una persona física
  (DNI, NIE, K/L/M) o de una entidad en atribución de rentas (E, J), que son
  las únicas que pueden estar en el régimen.

El texto y la regla están en `web/lib/recargoEquivalencia.ts` y los protege
`web/tests/recargo-equivalencia.test.mjs`.

## Si un cliente está en recargo

Esa venta hay que facturarla fuera de la app (o consultarlo con la gestoría)
hasta que se implemente. Implementarlo bien supone, como mínimo: un campo en
la ficha de cliente, el recargo por línea según el tipo de IVA, el PDF, el
desglose de VERI*FACTU, el asiento a la subcuenta de recargo repercutido y las
casillas del 303 y el 390. Es trabajo de días, no de minutos.
