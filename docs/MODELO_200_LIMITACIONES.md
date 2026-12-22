# Modelo 200 (Impuesto sobre Sociedades): qué calcula la app y qué no

Hallazgo FIS-17 de la auditoría (AUDITORIA_FINAL.md). El borrador del 200 es una
ayuda para preparar la declaración en Sociedades WEB, no la declaración completa.
Esta limitación se enseña siempre en la pantalla del 200 con un aviso fijo
(frontend `web/lib/modelo200.ts` y `app/dashboard/fiscal/components/AvisoLimitaciones200.tsx`,
protegido por `web/tests/modelo200-limitaciones.test.mjs`).

Código del cálculo: `src/aeat/oficial/modelo200.ts` (`construirModelo200`).
Si cambia el cálculo, hay que revisar este documento y los textos del aviso.

## Qué calcula

| Casilla | Cómo sale |
|---|---|
| [00500] Resultado de la cuenta de PyG | De las cuentas anuales que calcula la app (modelo PYMES). |
| [00301] / [00302] | El gasto (o ingreso) por Impuesto sobre Sociedades contabilizado (partida 18 de la PyG). Es la única corrección al resultado que se aplica. |
| [00501] Resultado antes del impuesto | [00500] + [00301] − [00302]. |
| [00550] Base imponible previa | Igual a [00501]: no hay más correcciones. |
| [00547] Compensación de bases negativas | El total pendiente que escribe el usuario, con el límite del art. 26 LIS (70 % de la base previa, siempre hasta 1 millón; sin límite si es entidad de nueva creación). |
| [00552] Base imponible | [00550] − [00547]. Si sale negativa, la pantalla enseña la base negativa a compensar en años siguientes. |
| [00558] / [00562] Tipo y cuota íntegra | Según la cifra de negocios del año anterior (de la contabilidad o escrita a mano) o el tipo de entidad de nueva creación. Sin esa cifra, la cuota se enseña al 25 % como provisional. |
| [01766], [00601], [00603], [00605] | Retenciones y pagos fraccionados (modelo 202) escritos a mano. |
| [00621] Resultado | Cuota diferencial; en la rectificativa, con [01578] y [01584]. |

También se generan el balance y la PyG (páginas 3 a 8) y la página 1.

## Qué no calcula

- **Ajustes extracontables (página 13).** La base imponible previa es igual al
  resultado antes del impuesto ([00550] = [00501]). No se suman los gastos no
  deducibles (multas, sanciones, donativos, liberalidades...) ni se corrigen
  amortizaciones, deterioros, provisiones u otras diferencias entre la
  contabilidad y el impuesto. La app no guarda ajustes extracontables.
- **Bases imponibles negativas por año de origen (página 15).** Solo se usa el
  total pendiente que escribe el usuario. La app no comprueba ese importe ni
  lleva su control de un ejercicio a otro.
- **Bonificaciones y deducciones.** La cuota líquida es igual a la cuota íntegra
  ([00582] = [00592] = [00562]).
- **Reserva de capitalización y de nivelación (página 20 bis).**
- **Otras páginas que la pantalla marca como pendientes:** administradores y
  socios (02000), participaciones (02B00), estado de cambios en el patrimonio
  neto (09000-11000) y aplicación del resultado (20D00). Las de regímenes
  especiales no aplican a una S.L. o S.A. pyme normal.

Todo eso se completa en Sociedades WEB tras importar el fichero, o lo revisa el
asesor. Mientras no se haga, la cuota del borrador puede no ser la que
corresponde.

## Mejora pendiente (no hecha en FIS-17)

La auditoría propone permitir escribir el total de aumentos y disminuciones al
resultado contable, aunque sea sin detalle. FIS-17 solo documenta la limitación
y no cambia el cálculo.
