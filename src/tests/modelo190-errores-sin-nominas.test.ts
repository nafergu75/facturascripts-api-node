// A2 (bloque 7): al marcar el 190 como presentado, quien entra por Impuestos sin permiso de
// Nominas recibia la lista de errores con el nombre y el NIF de cada trabajador y de su conyuge.
import { HttpError, badRequest } from '../utils/http-errors';
import { sinErroresDePlantilla } from '../services/declaracionesAeat/erroresNominas';

const ERRORES = ['Ana Pérez García: el NIF del trabajador (12345678Z) no es válido.', 'Luis Ruiz: falta el NIF del cónyuge (87654321X).'];
const rechazo = () => badRequest(`Corrige esto antes de marcarlo como presentado: ${ERRORES.join(' ')}`, { errores: ERRORES });
const capturar = async (fn: () => Promise<unknown>) => fn().then(
  () => null,
  (e: HttpError) => e,
);

describe('errores del 190 al presentarlo', () => {
  it('sin Nominas: 400 con el numero de errores y a donde ir, sin nombres ni NIF', async () => {
    const e = await capturar(() => sinErroresDePlantilla('190', false, async () => { throw rechazo(); }));
    expect(e!.statusCode).toBe(400);
    const texto = JSON.stringify({ m: e!.message, d: e!.details });
    for (const dato of ['Ana', 'Pérez', '12345678Z', 'Luis', '87654321X']) expect(texto).not.toContain(dato);
    expect(e!.message).toMatch(/2 datos/);
    expect(e!.message).toMatch(/Nóminas/);
    expect(e!.details).toEqual({ erroresOcultos: 2 });
  });

  it('con Nominas: el detalle de siempre', async () => {
    const e = await capturar(() => sinErroresDePlantilla('190', true, async () => { throw rechazo(); }));
    expect(e!.details).toEqual({ errores: ERRORES });
    expect(e!.message).toContain('Ana Pérez García');
  });

  it('otro modelo, u otro error del 190 sin lista: pasa tal cual', async () => {
    const e = await capturar(() => sinErroresDePlantilla('303', false, async () => { throw rechazo(); }));
    expect(e!.details).toEqual({ errores: ERRORES });
    const otro = badRequest('El justificante no es válido.');
    expect(await capturar(() => sinErroresDePlantilla('190', false, async () => { throw otro; }))).toBe(otro);
  });

  it('si no falla, devuelve el resultado', async () => {
    expect(await sinErroresDePlantilla('190', false, async () => 7)).toBe(7);
  });
});
