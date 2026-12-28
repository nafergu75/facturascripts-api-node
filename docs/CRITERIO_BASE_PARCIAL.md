# Criterio de la base con deducción parcial del IVA

**Estado: pendiente de confirmación escrita de la asesoría.** La aplicación
sigue este criterio desde el bloque 5 y el bloque 7 no lo cambia: solo lo deja
en una función y lo prueba. Antes de presentar un 303 o un 390 con facturas de
deducción parcial conviene tener la confirmación por escrito.

## Qué se decide

Una línea de una factura de gasto puede llevar un porcentaje de IVA deducible
menor de 100 (50 en un turismo o en su renting, art. 95.Tres.2.ª LIVA; 0 si no
es deducible). Son los límites de los artículos 95 y 96 LIVA, no la prorrata.

Con esos límites (**afectación**):

| Dónde | Qué lleva |
|---|---|
| Casillas de deducción del 303 y del 390 | La base **proporcional** a la parte deducible y la cuota deducible |
| Casilla [232] del 390 | La base de la parte **no** deducible |
| Cuenta 472 | Solo la cuota deducible |
| Cuenta de gasto o de inmovilizado de la línea | La base más la cuota no deducible |
| Libro de facturas recibidas | La base y la cuota **enteras** de la factura (art. 64 RIVA), con una nota de cuánta cuota no es deducible |

La base no se cuenta dos veces: base deducible + [232] = base de la factura.

## Ejemplos (los que fijan los tests)

Turismo, bien de inversión: base 30.000,00 €, cuota 6.300,00 €, deducible al 50 %.

- 303: [30] 15.000,00 y [31] 3.150,00.
- 390: [50]/[51] y [613]/[614] = 15.000,00 / 3.150,00; [232] = 15.000,00.
- Asiento: 472 por 3.150,00; el resto de la cuota, a la cuenta del bien.

Renting del turismo (gasto corriente): base 1.000,00 €, cuota 210,00 €, al 50 %.

- 303: [28] 500,00 y [29] 105,00.
- 390: [48]/[49] y [605]/[606] = 500,00 / 105,00; [232] = 500,00.

Que vaya a [605]/[606] o a [613]/[614] depende solo de si la línea es un bien
de inversión (cuenta del grupo 21, 22 o 23 y 3.005,06 € o más por unidad).

## Prorrata: no es esto

En la prorrata (arts. 102 a 106 LIVA) la base va **entera** y solo se reduce la
cuota. **La aplicación no aplica la prorrata**: ni en el 303, ni en el 390, ni
en los asientos. Calcula el porcentaje para informar ([118] del 390) y, si lo
hay, no entrega el fichero. La función del reparto tiene el modo `prorrata`
para que la diferencia entre los dos criterios quede escrita y probada; ningún
cálculo de la aplicación lo usa.

## Dónde está en el código

Una sola función, `repartoDeduccionParcial` (`src/domain/iva-deducible.model.ts`),
en céntimos enteros y con signo (los abonos son simétricos). La usan:

- el 303: casillas oficiales y pantalla (`src/services/impuestosCalculo.service.ts`);
- el 390: casillas de deducción (por el mismo camino que el 303) y [232]
  (`src/services/borradoresAeat.service.ts`);
- el libro de facturas recibidas, para la cuota no deducible de su nota
  (`src/services/tax-documents.service.ts`).

El redondeo es uno solo (`parteDeducibleCentimos`) y lo no deducible es siempre
el complemento exacto, para que [29] y el saldo de la 472 cuadren al céntimo.

Tests: `src/tests/reparto-deduccion-parcial.test.ts` y
`src/tests/iva-no-deducible.test.ts`.

## Lo que queda fuera (a decidir)

- Retirado (D21): `GET /tax/export/modelo-303?format=json` daba un resumen
  sacado del libro, con la cuota soportada entera, que con deducción parcial no
  coincidía con el 303 oficial. Ahora esa dirección solo da el fichero oficial
  (`format=txt`); sin él responde 400.
- En la pantalla del 303, el desglose de facturas recibidas va con importes
  enteros y el total con lo deducible: no suman igual cuando hay deducción
  parcial.
- La [232] se calcula con las facturas del ejercicio por fecha de IVA; la nota
  del libro, con las filas del libro. Pueden diferir en facturas autoliquidadas
  o en importaciones.

Qué preguntar a la asesoría: si con el límite del 50 % de un turismo confirma
base proporcional en las casillas de deducción y el resto en la [232], como el
ejemplo del manual de IVA de la AEAT; y si en el libro de facturas recibidas
quiere además la base deducible por separado.
