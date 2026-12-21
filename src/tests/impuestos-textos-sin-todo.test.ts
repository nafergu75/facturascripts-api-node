/**
 * SOB-14: las fichas de cada modelo (advertencias, notas, recomendaciones) son
 * textos que lee la persona en la pantalla de impuestos. No deben llevar
 * marcas de programador como «TODO»: lo pendiente se dice en castellano.
 */
import { fichaModelo } from '../services/impuestosTextos';

const MODELOS = ['303', '390', '347', '349', '111', '190', '115', '180', '202', '130', '200'];

function textosDe(codigo: string): string[] {
  const f = fichaModelo(codigo);
  return [f.titulo, f.textoExplicativo, ...(f.advertencias ?? []), ...(f.notasConfiguracion ?? []), ...(f.recomendaciones ?? [])].filter(
    (t): t is string => typeof t === 'string',
  );
}

describe('SOB-14 fichas de modelos sin TODO', () => {
  it.each(MODELOS)('el modelo %s no ensena «TODO» a la persona', (codigo) => {
    const conTodo = textosDe(codigo).filter((t) => /\b(TODO|FIXME)\b/.test(t));
    expect(conTodo).toEqual([]);
  });

  it('el 200 sigue avisando de lo que la app aun no calcula', () => {
    const textos = textosDe('200').join(' ');
    expect(textos).toMatch(/25 ?%/);
    expect(textos).toMatch(/microempresas/);
    expect(textos).toMatch(/pendiente/);
  });
});
