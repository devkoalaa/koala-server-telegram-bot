import { inspect } from "node:util";
import { config } from "./config.ts";

// Segredos fora do log. O grammY e o node-fetch põem a URL da chamada no erro,
// e a URL da API do Telegram leva o token do bot. Aqui todo console.* passa por
// um filtro que troca os segredos conhecidos por um marcador, e os erros que
// derrubariam o processo (que o Node imprimiria por conta própria, com a URL
// inteira) são impressos pelo mesmo caminho antes de sair.

const SEGREDOS = [
  [config.botToken, "<token-do-bot>"],
  [config.anthropicApiKey, "<chave-da-api>"],
  [config.garagemBotChave, "<chave-do-koala-bank>"],
].filter(([valor]) => typeof valor === "string" && valor.length >= 8) as [string, string][];

/** Texto do argumento de log, sem os segredos. */
export function semSegredos(valor: unknown): string {
  let texto = typeof valor === "string" ? valor : inspect(valor, { depth: 6, breakLength: 120 });
  for (const [segredo, marca] of SEGREDOS) texto = texto.split(segredo).join(marca);
  return texto;
}

for (const metodo of ["log", "info", "warn", "error"] as const) {
  const original = console[metodo].bind(console);
  console[metodo] = (...args: unknown[]) => original(...args.map(semSegredos));
}

// Sem estes dois, uma falha de rede na partida (ex.: setMyCommands) faria o
// Node imprimir o erro cru, com o token na URL. O processo continua saindo com
// erro, para o Docker reiniciar o container.
process.on("uncaughtException", (erro) => {
  console.error("Erro fatal:", erro);
  process.exit(1);
});
process.on("unhandledRejection", (motivo) => {
  console.error("Promessa rejeitada sem tratamento:", motivo);
  process.exit(1);
});
