#!/usr/bin/env bash
# Da (o quita) el MODO ADMINISTRADOR GLOBAL a un usuario en la base de datos de
# produccion. Un administrador global ve y gestiona todas las empresas, tiene
# todos los permisos y ve la pantalla "Administracion" del panel.
#
# Desde Git Bash, en una copia del backend con el esquema nuevo:
#   bash scripts/hacer-admin-global.sh tu@email.com             (dar)
#   bash scripts/hacer-admin-global.sh tu@email.com --quitar    (quitar)
#
# DAR, a quien no lo era, hace todo esto en una sola transaccion (D30):
#   - lo marca como administrador global;
#   - le pone una contrasena provisional NUEVA (la que tenia deja de valer), que
#     se ensena UNA sola vez por pantalla y que la app obliga a cambiar al entrar;
#   - cierra todas sus sesiones;
#   - lo anota en la auditoria (sin la contrasena).
# Si algo falla no queda nada a medias. Si ya lo era, no toca nada (para
# cambiarle la contrasena esta scripts/rescatar-admin.ts).
# QUITAR no cambia la contrasena, queda en la auditoria y se niega si es el
# unico administrador global activo.
#
# Usa la DATABASE_URL que dejo configurar-vercel-prod.sh en .env.vercel-prod.local
# (sin mostrarla). Antes de cambiar nada ensena el NOMBRE y el HOST de la base y
# a quien afecta, y pide confirmacion. La logica esta en
# src/services/adminGlobalScript.service.ts (la lanza scripts/hacer-admin-global.ts).
set -euo pipefail
export LC_ALL=C

cd "$(dirname "$0")/.."

uso() { echo "Uso: bash scripts/hacer-admin-global.sh <email> [--quitar]"; }

QUITAR=0
EMAIL=""
for arg in "$@"; do
  case "$arg" in
    --quitar) QUITAR=1 ;;
    -h | --help) uso; exit 0 ;;
    -*) echo "Opcion desconocida: $arg"; uso; exit 1 ;;
    *)
      [ -z "$EMAIL" ] || { echo "Indica un solo email."; uso; exit 1; }
      EMAIL="$arg"
      ;;
  esac
done
[ -n "$EMAIL" ] || { uso; exit 1; }

# Email estricto ANTES de usarlo: letras, numeros y . _ % + - antes de la @, y
# un dominio con punto. Sin comillas, espacios, barras ni punto y coma.
EMAIL_RE='^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$'
if [[ ! "$EMAIL" =~ $EMAIL_RE ]] || [ "${#EMAIL}" -gt 191 ]; then
  echo "Ese email no tiene un formato valido. Abortado: no se ha cambiado nada."
  exit 1
fi

FICHERO="${ENV_PROD:-.env.vercel-prod.local}"
[ -f "$FICHERO" ] || { echo "No existe $FICHERO: ejecuta antes scripts/configurar-vercel-prod.sh."; exit 1; }

DATABASE_URL="$(grep -m1 '^DATABASE_URL=' "$FICHERO" | cut -d= -f2- || true)"
[ -n "$DATABASE_URL" ] || { echo "Falta DATABASE_URL en $FICHERO. Abortado."; exit 1; }
export DATABASE_URL
trap 'unset DATABASE_URL' EXIT

export PRISMA_HIDE_UPDATE_MESSAGE=1

# Lee, pregunta y escribe el mismo proceso (sin SQL suelto): entre ensenar a quien
# afecta y cambiarlo no hay otra orden por medio.
ARGS=("$EMAIL")
[ "$QUITAR" = 0 ] || ARGS+=(--quitar)
npx ts-node --transpile-only scripts/hacer-admin-global.ts "${ARGS[@]}"
