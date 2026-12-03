#!/bin/bash
# Manuales (funciona igual en mac y en Windows con Git Bash; el trabajo lo hace manual.mjs).
#   manual.sh captura <archivo.jpg> <nombre>   comprime la captura y la deja en docs/manuales/fuente/capturas/<nombre>.jpg (CALIDAD=50)
#   manual.sh pdf administrador|cliente        renumera las figuras, genera el PDF y comprueba los 5 MB de Notion
# Para aligerar una captura que ya está en el manual (origen y destino pueden ser el mismo archivo):
#   CALIDAD=45 ESCALA=7/8 manual.sh captura docs/manuales/fuente/capturas/a-agenda.jpg a-agenda
set -e
case "$1" in
  captura|pdf) node "$(dirname "$0")/manual.mjs" "$@" ;;
  *) sed -n 2,6p "$0"; exit 1 ;;
esac
