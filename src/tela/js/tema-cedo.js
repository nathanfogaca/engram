// Aplica o último tema (e o modo leve) antes de a página desenhar (sem piscar o padrão). O app confirma depois.
try {
  const tema = localStorage.getItem("engram.tema");
  if (tema) document.documentElement.dataset.tema = tema;
  if (localStorage.getItem("engram.leve") === "1") document.documentElement.dataset.leve = "1";
} catch { /* sem armazenamento: fica o padrão até o app responder */ }
