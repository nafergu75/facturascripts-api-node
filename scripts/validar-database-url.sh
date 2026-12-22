#!/usr/bin/env bash
# Comprueba una DATABASE_URL de produccion (TiDB) antes de subirla a Vercel (CFG-VPROD).
#
# Uso:  printf '%s' "$URL" | bash scripts/validar-database-url.sh
#
# La URL entra por stdin (no por argumento: se veria en la lista de procesos).
# Nunca se muestra: puede llevar la contrasena. Sale con 0 si es valida y con 1,
# y un mensaje por stderr, si no lo es.
set -uo pipefail

# Se lee TODO stdin, saltos de linea incluidos (read devuelve 1 al llegar al final).
IFS= read -r -d '' URL || true

error() {
  echo "ERROR: DATABASE_URL no valida: $1 (${#URL} caracteres; no se muestra). Abortado." >&2
  echo "       Corrige la linea DATABASE_URL de .env.vercel-prod.local (o borrala y vuelve a pegarla)." >&2
  exit 1
}

[ -n "$URL" ] || error "esta vacia"
# Espacios, tabuladores, saltos de linea o retornos de carro (fichero CRLF) en
# cualquier sitio, tambien al principio o al final: una URL valida no los lleva.
[[ "$URL" != *[[:space:][:cntrl:]]* ]] || error "contiene espacios o saltos de linea (revisa el final)"
[[ "$URL" == mysql://* ]] || error "no empieza por mysql://"
# Caso real: la URL pegada varias veces seguidas en la misma linea.
resto="${URL#*mysql://}"
[[ "$resto" != *mysql://* ]] || error "contiene mysql:// mas de una vez (parece pegada varias veces)"
[[ "$URL" =~ [?\&]sslaccept=strict(\&|$) ]] || error "no lleva sslaccept=strict (TLS obligatorio en TiDB)"
exit 0
