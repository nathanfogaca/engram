#!/usr/bin/env bash
# Instala (ou atualiza) o Engram no Linux pelo terminal:
#   curl -fsSL https://nathanfogaca.github.io/engram/instalar.sh | bash
#
# - Ubuntu, Debian, Mint e parentes (têm apt): baixa o .deb e instala com o apt.
# - Arch, Manjaro, Fedora, openSUSE e as demais: baixa o AppImage para ~/.local/bin/engram,
#   instala o FUSE 2 se faltar (o AppImage precisa dele; no Arch, também gtk3, nss e alsa-lib) e cria o
#   atalho no menu de aplicativos.
#
# Para forçar um dos dois: ENGRAM_FORMATO=appimage (ou deb) antes do "bash".
# Para tirar: curl -fsSL https://nathanfogaca.github.io/engram/instalar.sh | bash -s -- --remover
set -euo pipefail

BAIXAR="https://github.com/nathanfogaca/engram/releases/latest/download"
ICONE="https://nathanfogaca.github.io/engram/img/engram.png"
APP="$HOME/.local/bin/engram"
ATALHO="${XDG_DATA_HOME:-$HOME/.local/share}/applications/engram.desktop"
FIGURA="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/256x256/apps/engram.png"

diz() { printf '\033[1;35m==>\033[0m %s\n' "$*"; }
para() { printf '\033[1;31mErro:\033[0m %s\n' "$*" >&2; exit 1; }
tem() { command -v "$1" > /dev/null 2>&1; }

# sudo só quando precisa, e só se não for root
adm() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }

baixa() { # baixa <endereço> <arquivo>
  if tem curl; then curl -fL --progress-bar -o "$2" "$1"
  elif tem wget; then wget -q --show-progress -O "$2" "$1"
  else para "preciso do curl ou do wget para baixar o Engram."; fi
}

tem_fuse2() {
  { tem ldconfig && ldconfig -p 2> /dev/null | grep -q 'libfuse\.so\.2'; } && return 0
  ls /usr/lib/libfuse.so.2 /usr/lib64/libfuse.so.2 /usr/lib/x86_64-linux-gnu/libfuse.so.2 /lib/x86_64-linux-gnu/libfuse.so.2 > /dev/null 2>&1
}

# No Arch e parentes: o FUSE 2 e as bibliotecas de tela que o app usa. Quem tem ambiente gráfico já tem quase
# todas; só instala o que faltar.
dependencias_do_arch() {
  local faltam=() p
  for p in fuse2 gtk3 nss alsa-lib; do pacman -Qq "$p" > /dev/null 2>&1 || faltam+=("$p"); done
  [ "${#faltam[@]}" -eq 0 ] && return 0
  diz "Instalando o que falta para o Engram abrir: ${faltam[*]} (pode pedir a sua senha)..."
  adm pacman -S --needed --noconfirm "${faltam[@]}"
}

instala_fuse2() {
  if tem pacman; then dependencias_do_arch; return; fi
  tem_fuse2 && return 0
  diz "O AppImage precisa do FUSE 2, que este sistema não tem. Instalando (pode pedir a sua senha)..."
  if tem dnf; then adm dnf install -y fuse-libs
  elif tem zypper; then adm zypper --non-interactive install libfuse2
  elif tem apt-get; then adm apt-get install -y libfuse2t64 || adm apt-get install -y libfuse2
  else
    printf '    Não sei instalar o FUSE 2 nesta distribuição. Instale o pacote "fuse2" ou "libfuse2" e abra o Engram de novo.\n'
  fi
}

pelo_deb() {
  local pasta; pasta="$(mktemp -d)"
  diz "Baixando o pacote .deb..."
  baixa "$BAIXAR/Engram-linux-x64.deb" "$pasta/Engram-linux-x64.deb"
  chmod 755 "$pasta"; chmod 644 "$pasta/Engram-linux-x64.deb"   # o apt lê o arquivo como o usuário _apt
  diz "Instalando com o apt (pode pedir a sua senha)..."
  adm apt-get install -y "$pasta/Engram-linux-x64.deb"
  rm -rf "$pasta"
  diz "Pronto. O Engram está no menu de aplicativos; pelo terminal, o comando é: engram"
}

pelo_appimage() {
  instala_fuse2
  mkdir -p "$(dirname "$APP")" "$(dirname "$ATALHO")" "$(dirname "$FIGURA")"
  diz "Baixando o AppImage para $APP..."
  baixa "$BAIXAR/Engram-linux-x64.AppImage" "$APP.baixando"
  chmod +x "$APP.baixando"
  mv -f "$APP.baixando" "$APP"
  baixa "$ICONE" "$FIGURA" 2> /dev/null || true
  cat > "$ATALHO" << FIM
[Desktop Entry]
Type=Application
Name=Engram
Comment=Palco de agentes de IA
Exec="$APP" %U
Icon=engram
Terminal=false
Categories=Development;
StartupWMClass=engram
FIM
  tem update-desktop-database && update-desktop-database "$(dirname "$ATALHO")" > /dev/null 2>&1 || true
  diz "Pronto. O Engram está no menu de aplicativos."
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) printf '    Pelo terminal, o comando é: engram\n' ;;
    *) printf '    Pelo terminal: %s\n    (a pasta ~/.local/bin não está no seu PATH)\n' "$APP" ;;
  esac
  printf '    As versões novas chegam sozinhas: o app avisa e se atualiza.\n'
}

remover() {
  if tem dpkg && dpkg -s engram > /dev/null 2>&1; then
    diz "Removendo o pacote engram (pode pedir a sua senha)..."
    adm apt-get remove -y engram
  fi
  rm -f "$APP" "$ATALHO" "$FIGURA"
  diz "Engram removido. Suas notas e configurações continuam em ~/.config/Engram e ~/.local/share/Engram."
}

principal() {
  [ "$(uname -s)" = Linux ] || para "este instalador é só para Linux."
  case "$(uname -m)" in x86_64 | amd64) ;; *) para "o Engram para Linux só existe para 64 bits (x86_64); este computador é $(uname -m)." ;; esac
  if [ "${1:-}" = "--remover" ]; then remover; return; fi

  local formato="${ENGRAM_FORMATO:-}"
  if [ -z "$formato" ]; then
    if tem apt-get && tem dpkg; then formato=deb; else formato=appimage; fi
  fi
  case "$formato" in
    deb) tem apt-get || para "este sistema não tem apt; use ENGRAM_FORMATO=appimage."; pelo_deb ;;
    appimage) pelo_appimage ;;
    *) para "ENGRAM_FORMATO precisa ser deb ou appimage." ;;
  esac
}

# tudo dentro de uma função: se o download do script cair no meio, nada roda pela metade
principal "$@"
