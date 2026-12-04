// Primeiro de tudo: o filtro que tira segredos do log (ver log.ts).
import "./log.ts";
import { Bot, InlineKeyboard, type Context } from "grammy";
import { config } from "./config.ts";
import { askClaude, claudeBusy, splitMessage } from "./claude.ts";
import { backupMessage, dailySummaryMessage, logsMessage, statusMessage } from "./commands.ts";
import { rpMessage } from "./rp.ts";
import { cs2RecapMessage } from "./cs2recap.ts";
import { containerName, listContainers, restartContainer } from "./docker.ts";
import { trainingReminder, weeklySummary } from "./fitness.ts";
import {
  archiveProduct,
  dayMessage,
  foodEnabled,
  logFood,
  productsList,
  undoFood,
  undoProduct,
  type FoodImage,
} from "./food.ts";
import { doseReminder, dosesSummary, logDose, parseDose, undoDose } from "./doses.ts";
import { escapeHtml } from "./format.ts";
import {
  avisosOpenFinance,
  garagemAtivo,
  desfazerGasto,
  desfazerSaldo,
  informarSaldo,
  lancarGasto,
  lembreteSemana,
} from "./garagem.ts";
import { startNotifyServer } from "./notify-server.ts";
import {
  discardPendingReport,
  extractReport,
  pruneReportImages,
  reportMessage,
  saveReportImage,
  savePendingReport,
  scaleBusy,
} from "./scale.ts";
import { parseTime, startScheduler } from "./scheduler.ts";
import { startSiteChecks } from "./sites.ts";

const DEFAULT_LOG_LINES = 30;
const MAX_LOG_LINES = 200;

const COMMANDS = [
  { command: "status", description: "Estado do servidor, dos containers e dos sites" },
  { command: "backup", description: "Quando foi o último backup de cada banco e o tamanho" },
  { command: "logs", description: "Últimas linhas de log de um container — ex.: /logs koala-fit 50" },
  { command: "restart", description: "Reinicia um container, com confirmação — ex.: /restart koala-fit" },
  { command: "resumo", description: "Resumo do servidor (o mesmo que chega todo dia de manhã)" },
  { command: "semana", description: "Resumo da semana de treinos no Koala Fit" },
  { command: "dieta", description: "O que você comeu hoje e quanto falta para as metas" },
  { command: "produtos", description: "Produtos com rótulo cadastrado (marque o que acabou)" },
  { command: "rp", description: "Koala RP Lab (FiveM): quem está online e a versão" },
  { command: "cs2", description: "CS2 Recap: contas, uso, partidas e integrações" },
  { command: "claude", description: "Pergunta ao Claude sobre o código dos projetos (só leitura)" },
];

const bot = new Bot(config.botToken);

// The bot can restart containers, so anything not from the owner's chat is
// dropped without a reply — strangers can't even tell the bot is alive.
bot.use(async (ctx, next) => {
  if (ctx.chat?.id === config.allowedChatId) return next();
});

async function reply(ctx: Context, html: string, keyboard?: InlineKeyboard) {
  await ctx.reply(html, { parse_mode: "HTML", reply_markup: keyboard });
}

async function withErrors(ctx: Context, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err) {
    console.error(err);
    await reply(ctx, `❌ Erro: ${escapeHtml(err instanceof Error ? err.message : String(err))}`);
  }
}

async function containerPicker(action: "logs" | "restart"): Promise<InlineKeyboard> {
  const keyboard = new InlineKeyboard();
  for (const c of await listContainers()) {
    const name = containerName(c);
    keyboard.text(name, `${action}:${name}`).row();
  }
  return keyboard;
}

function confirmRestart(name: string): InlineKeyboard {
  return new InlineKeyboard().text("✅ Reiniciar", `restart-yes:${name}`).text("Cancelar", "cancel");
}

bot.command(["start", "help"], (ctx) =>
  reply(
    ctx,
    [
      "<b>🐨 Koala Server</b>",
      "",
      ...COMMANDS.map((c) => `/${c.command} — ${escapeHtml(c.description)}`),
      "",
      "🍽️ Mande o que comeu ou bebeu, em texto ou foto (com ou sem descrição), para registrar no diário.",
      "💳 Mande o print da notificação de uma compra ou Pix (ou escreva o gasto) para lançar no Koala Bank na hora.",
      "🏦 Mande o print do saldo da conta para atualizar o Koala Bank sem esperar o banco.",
      "📦 Mande a foto da tabela nutricional de um produto para cadastrar; depois é só citar ele.",
      "⚖️ Mande o print do relatório da balança (de preferência como arquivo) para salvar no Koala Fit.",
    ].join("\n"),
  ),
);

bot.command("status", (ctx) => withErrors(ctx, async () => reply(ctx, await statusMessage())));

bot.command("backup", (ctx) => withErrors(ctx, async () => reply(ctx, await backupMessage())));

bot.command("rp", (ctx) => withErrors(ctx, async () => reply(ctx, await rpMessage())));

bot.command("cs2", (ctx) => withErrors(ctx, async () => reply(ctx, await cs2RecapMessage())));

bot.command("resumo", (ctx) => withErrors(ctx, async () => reply(ctx, await dailySummaryMessage())));

bot.command("semana", (ctx) => withErrors(ctx, async () => reply(ctx, await weeklySummary())));

bot.command("dieta", (ctx) =>
  withErrors(ctx, async () => {
    await ctx.reply(await dayMessage(), { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  }),
);

async function productsKeyboard(): Promise<{ html: string; keyboard?: InlineKeyboard }> {
  const { html, products } = await productsList();
  if (products.length === 0) return { html };
  const keyboard = new InlineKeyboard();
  for (const p of products) keyboard.text(`🗑️ Acabou: ${p.name}`, `product-archive:${p.id}`).row();
  return { html, keyboard };
}

// /dose fica fora do menu (COMMANDS) e do /help de propósito: é discreto.
bot.command("dose", (ctx) =>
  withErrors(ctx, async () => {
    const arg = ctx.match.trim();
    if (!arg) return reply(ctx, await dosesSummary());
    const parsed = parseDose(arg);
    if (!parsed) return reply(ctx, "Uso: <code>/dose 2,5</code> e, se quiser, observações depois (local, efeitos).");
    const messageId = ctx.message!.message_id;
    await ctx.reply(await logDose(parsed.doseMg, parsed.notes, messageId), {
      parse_mode: "HTML",
      reply_parameters: { message_id: messageId },
      reply_markup: new InlineKeyboard().text("↩️ Desfazer", `dose-undo:${messageId}`),
    });
  }),
);

bot.callbackQuery(/^dose-undo:(\d+)$/, (ctx) =>
  withErrors(ctx, async () => {
    const undone = await undoDose(Number(ctx.match[1]));
    await ctx.answerCallbackQuery({ text: undone ? "Desfeito" : "Já não estava registrada" });
    await ctx.editMessageText(undone ? "↩️ Dose desfeita." : "↩️ Nada a desfazer.");
  }),
);

bot.command("produtos", (ctx) =>
  withErrors(ctx, async () => {
    const { html, keyboard } = await productsKeyboard();
    await reply(ctx, html, keyboard);
  }),
);

bot.callbackQuery(/^product-archive:([0-9a-f-]{36})$/, (ctx) =>
  withErrors(ctx, async () => {
    const name = await archiveProduct(ctx.match[1]);
    await ctx.answerCallbackQuery({ text: name ? `${name} saiu da lista` : "Já tinha saído da lista" });
    const { html, keyboard } = await productsKeyboard();
    await ctx.editMessageText(html, { parse_mode: "HTML", reply_markup: keyboard });
  }),
);

bot.callbackQuery(/^product-undo:([0-9a-f-]{36})$/, (ctx) =>
  withErrors(ctx, async () => {
    const undone = await undoProduct(ctx.match[1]);
    await ctx.answerCallbackQuery({ text: undone ? "Desfeito" : "Já não estava cadastrado" });
    await ctx.editMessageText(undone ? "↩️ Cadastro desfeito: a lista de produtos voltou a ser a de antes." : "↩️ Nada a desfazer.");
  }),
);

// ---------- Koala Bank: só avisos automáticos e gastos lidos de print (sem comandos) ----------

const SEM_GARAGEM = "⚠️ Garagem não configurado: falta GARAGEM_BOT_CHAVE no .env do bot.";

bot.command("claude", async (ctx) => {
  const prompt = ctx.match.trim();
  if (!prompt) {
    return reply(ctx, "Uso: <code>/claude sua pergunta</code>\nEx.: /claude como o koala-fit calcula a sequência?");
  }
  if (claudeBusy()) return reply(ctx, "⏳ Ainda estou com a pergunta anterior, espera ela terminar.");

  await reply(ctx, "🤖 Pensando… (pode levar alguns minutos)");
  // Not awaited: grammY processes updates one at a time, so blocking here for
  // minutes would freeze every other command until Claude answers.
  askClaude(prompt)
    .then(async (answer) => {
      for (const part of splitMessage(answer)) {
        await ctx.reply(part, { link_preview_options: { is_disabled: true } });
      }
    })
    .catch((err) => reply(ctx, `❌ Claude falhou: ${escapeHtml(err instanceof Error ? err.message : String(err))}`))
    .catch((err) => console.error("Falha ao responder /claude:", err));
});

// ---------- Imagens: comida ou relatório da balança ----------

const FOOD_MEDIA_TYPES: Record<string, FoodImage["mediaType"]> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
};
// Limite da API do Claude por imagem.
const MAX_FOOD_IMAGE_BYTES = 5 * 1024 * 1024;

type LoadingMessage = {
  /** Troca o texto da mensagem de status (HTML), opcionalmente com botões. */
  edit: (html: string, keyboard?: InlineKeyboard) => Promise<unknown>;
  /** Apaga o "digitando…" mantido enquanto o trabalho roda. */
  done: () => void;
};

/**
 * Mensagem de "carregando" respondendo à do usuário, que depois é editada com
 * o resultado. Mantém o "digitando…" do Telegram aceso (ele some sozinho em
 * ~5 s) até done().
 */
async function loadingMessage(ctx: Context, replyTo: number, text: string): Promise<LoadingMessage> {
  const chatId = ctx.chat!.id;
  const msg = await ctx.reply(text, { reply_parameters: { message_id: replyTo } });
  const typing = setInterval(() => ctx.replyWithChatAction("typing").catch(() => {}), 4_500);
  await ctx.replyWithChatAction("typing").catch(() => {});
  return {
    edit: (html, keyboard) =>
      ctx.api.editMessageText(chatId, msg.message_id, html, {
        parse_mode: "HTML",
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      }),
    done: () => clearInterval(typing),
  };
}

/**
 * Lê o relatório da balança. Usa a mensagem de status recebida (quando a
 * imagem veio do diário alimentar) ou cria uma, e a edita com o resultado.
 */
async function readScaleReport(
  ctx: Context,
  url: string,
  filePath: string,
  messageId: number,
  fromPhoto: boolean,
  existing?: LoadingMessage,
) {
  if (scaleBusy()) {
    const busy = "⏳ Ainda estou lendo o relatório anterior, espera ele terminar.";
    if (existing) return existing.edit(busy);
    return reply(ctx, busy);
  }
  const status = existing ?? (await loadingMessage(ctx, messageId, "⚖️ Lendo o relatório da balança…"));
  if (existing) await existing.edit("⚖️ Isso é um relatório da balança. Lendo…");
  try {
    const id = await saveReportImage(url, filePath, messageId);
    const report = await extractReport(id);
    await status.edit(
      reportMessage(report, fromPhoto),
      new InlineKeyboard().text("✅ Salvar", `scale-save:${id}`).text("❌ Descartar", `scale-discard:${id}`),
    );
  } catch (err) {
    await status
      .edit(`❌ Não consegui ler o relatório: ${escapeHtml(err instanceof Error ? err.message : String(err))}`)
      .catch((e) => console.error("Falha ao responder relatório da balança:", e));
  } finally {
    status.done();
  }
}

/**
 * Registra comida a partir de texto e/ou imagem. Responde na hora com
 * "Analisando…" e edita essa mesma mensagem com o resultado quando a API do
 * Claude termina. Se o Claude disser que a imagem é um relatório da balança,
 * a mesma mensagem segue para o fluxo da balança.
 */
async function registerFood(
  ctx: Context,
  text: string,
  image: FoodImage | null,
  messageId: number,
  onScaleReport?: (status: LoadingMessage) => Promise<unknown>,
) {
  const status = await loadingMessage(ctx, messageId, image ? "📷 Analisando a foto…" : "🤔 Analisando…");
  try {
    const result = await logFood(text, image, messageId);
    if (result.kind === "scale_report") {
      if (onScaleReport) return await onScaleReport(status);
      await status.edit("⚖️ Isso parece um relatório da balança.");
    } else if (result.kind === "balance") {
      // Print do saldo da conta: atualiza o Koala Bank sem esperar o Open Finance.
      if (!garagemAtivo()) await status.edit(SEM_GARAGEM);
      else {
        const b = result.balance;
        await status.edit(await informarSaldo(b.amount, b.date, b.time), new InlineKeyboard().text("↩️ Desfazer", "saldo-undo"));
      }
    } else if (result.kind === "purchase") {
      // Print de notificação de compra (ou gasto contado em texto): vai para o Koala Bank.
      if (!garagemAtivo()) {
        await status.edit(SEM_GARAGEM);
      } else {
        const p = result.purchase;
        const gasto = await lancarGasto(
          { valor: p.amount, nome: p.merchant, meio: p.method === "account" ? "conta" : "cartao", parcelas: p.installments, data: p.date, hora: p.time },
          `tg:${messageId}`,
        );
        await status.edit(gasto.html, new InlineKeyboard().text("↩️ Desfazer", `gasto-undo:${gasto.id}`));
      }
    } else if (result.kind === "other") {
      await status.edit(result.html);
    } else if (result.kind === "product") {
      await status.edit(result.html, new InlineKeyboard().text("↩️ Desfazer", `product-undo:${result.productId}`));
    } else {
      await status.edit(result.html, new InlineKeyboard().text("↩️ Desfazer", `food-undo:${messageId}`));
    }
  } catch (err) {
    await status
      .edit(`❌ Não consegui registrar: ${escapeHtml(err instanceof Error ? err.message : String(err))}`)
      .catch((e) => console.error("Falha ao responder registro de comida:", e));
  } finally {
    status.done();
  }
}

// A photo, or an image sent as a file (keeps full resolution). With the
// Claude API configured, photos and captioned images go through the food
// diary first; an image file without caption is still treated as a scale
// report straight away (the help text asks for scale prints as files).
bot.on(["message:photo", "message:document"], async (ctx) => {
  const doc = ctx.message.document;
  if (doc && !doc.mime_type?.startsWith("image/")) {
    return reply(ctx, "Mande uma imagem (foto ou arquivo): comida para o diário ou o relatório da balança.");
  }
  const caption = ctx.message.caption ?? "";
  const messageId = ctx.message.message_id;

  await withErrors(ctx, async () => {
    const file = await ctx.getFile();
    if (!file.file_path) throw new Error("O Telegram não devolveu o arquivo");
    const filePath = file.file_path;
    const url = `https://api.telegram.org/file/bot${config.botToken}/${filePath}`;

    if (!foodEnabled() || (doc && !caption.trim())) {
      // Not awaited, like /claude: reading takes a while and would block other updates.
      void readScaleReport(ctx, url, filePath, messageId, !doc).catch((err) =>
        console.error("Falha no relatório da balança:", err),
      );
      return;
    }

    const mediaType = FOOD_MEDIA_TYPES[filePath.split(".").pop()?.toLowerCase() ?? ""] ?? "image/jpeg";
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download da imagem falhou (HTTP ${res.status})`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > MAX_FOOD_IMAGE_BYTES) {
      return reply(ctx, "Imagem grande demais (máx. 5 MB). Mande como foto, não como arquivo.");
    }
    // Not awaited, like /claude: the API takes a few seconds and would block other updates.
    void registerFood(ctx, caption, { data, mediaType }, messageId, (status) =>
      readScaleReport(ctx, url, filePath, messageId, !doc, status),
    ).catch((err) => console.error("Falha no registro de comida:", err));
  });
});

bot.callbackQuery("saldo-undo", (ctx) =>
  withErrors(ctx, async () => {
    await desfazerSaldo();
    await ctx.answerCallbackQuery({ text: "Desfeito" });
    await ctx.editMessageText("↩️ Desfeito: o Koala Bank voltou a usar o saldo lido do banco.");
  }),
);

bot.callbackQuery(/^gasto-undo:(g\d+)$/, (ctx) =>
  withErrors(ctx, async () => {
    const removido = await desfazerGasto(ctx.match[1]);
    await ctx.answerCallbackQuery({ text: removido ? "Desfeito" : "Já não estava lançado" });
    await ctx.editMessageText(removido ? "↩️ Desfeito: o gasto saiu do Koala Bank." : "↩️ Nada a desfazer.");
  }),
);

bot.callbackQuery(/^food-undo:(\d+)$/, (ctx) =>
  withErrors(ctx, async () => {
    const removed = await undoFood(Number(ctx.match[1]));
    await ctx.answerCallbackQuery({ text: removed > 0 ? "Desfeito" : "Já não estava registrado" });
    await ctx.editMessageText(
      removed > 0 ? `↩️ Desfeito: ${removed === 1 ? "o item saiu" : `os ${removed} itens saíram`} do diário.` : "↩️ Nada a desfazer.",
    );
  }),
);

bot.callbackQuery(/^scale-save:(.+)$/, (ctx) =>
  withErrors(ctx, async () => {
    const saved = await savePendingReport(ctx.match[1]);
    await ctx.answerCallbackQuery();
    const note = saved ? "✅ Salvo no Koala Fit." : "⌛ Esse relatório expirou (o bot reiniciou). Mande a imagem de novo.";
    const msg = ctx.callbackQuery.message;
    // Acrescenta o resultado ao próprio relatório; as entities mantêm a
    // formatação original, já que o texto novo só entra no fim.
    if (msg && "text" in msg && msg.text) {
      await ctx.editMessageText(`${msg.text}\n\n${note}`, {
        entities: msg.entities,
        reply_markup: saved ? new InlineKeyboard().url("📈 Ver evolução", "https://fit.devkoala.com/evolucao") : undefined,
      });
    } else {
      await ctx.editMessageReplyMarkup();
      await reply(ctx, note);
    }
  }),
);

bot.callbackQuery(/^scale-discard:(.+)$/, async (ctx) => {
  discardPendingReport(ctx.match[1]);
  await ctx.answerCallbackQuery();
  await ctx.editMessageText("Relatório descartado — nada foi salvo.");
});

bot.command("logs", (ctx) =>
  withErrors(ctx, async () => {
    const [name, lines] = ctx.match.trim().split(/\s+/).filter(Boolean);
    if (!name) return reply(ctx, "Escolha o container:", await containerPicker("logs"));
    const tail = Math.min(Number(lines) || DEFAULT_LOG_LINES, MAX_LOG_LINES);
    await reply(ctx, await logsMessage(name, tail));
  }),
);

bot.command("restart", (ctx) =>
  withErrors(ctx, async () => {
    const name = ctx.match.trim();
    if (!name) return reply(ctx, "Qual container reiniciar?", await containerPicker("restart"));
    await reply(ctx, `Reiniciar <b>${escapeHtml(name)}</b>?`, confirmRestart(name));
  }),
);

bot.callbackQuery(/^logs:(.+)$/, (ctx) =>
  withErrors(ctx, async () => {
    await ctx.answerCallbackQuery();
    await reply(ctx, await logsMessage(ctx.match[1], DEFAULT_LOG_LINES));
  }),
);

bot.callbackQuery(/^restart:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(`Reiniciar <b>${escapeHtml(ctx.match[1])}</b>?`, {
    parse_mode: "HTML",
    reply_markup: confirmRestart(ctx.match[1]),
  });
});

bot.callbackQuery(/^restart-yes:(.+)$/, (ctx) =>
  withErrors(ctx, async () => {
    const name = ctx.match[1];
    await ctx.answerCallbackQuery({ text: "Reiniciando…" });
    await ctx.editMessageText(`🔄 Reiniciando <b>${escapeHtml(name)}</b>…`, { parse_mode: "HTML" });
    await restartContainer(name);
    await reply(ctx, `✅ <b>${escapeHtml(name)}</b> reiniciado.`);
  }),
);

bot.callbackQuery("cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText("Cancelado.");
});

// Por último, depois de todos os comandos: texto solto (sem comando) = algo que comeu ou bebeu, ou uma pergunta sobre a dieta.
bot.on("message:text", async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith("/")) return reply(ctx, "Comando desconhecido. Veja /help.");
  if (!foodEnabled()) {
    return reply(ctx, "⚠️ Diário alimentar não configurado: falta ANTHROPIC_API_KEY no .env do bot.");
  }
  void registerFood(ctx, text, null, ctx.message.message_id).catch((err) =>
    console.error("Falha no registro de comida:", err),
  );
});

bot.catch((err) => console.error("Erro não tratado:", err.error));

// Registers the "/" menu (with descriptions) straight from the code, so it
// never drifts from what the bot actually handles. It's scoped to the owner's
// chat only, and the global menu is cleared so nobody else sees the list.
await bot.api.deleteMyCommands();
await bot.api.setMyCommands(COMMANDS, { scope: { type: "chat", chat_id: config.allowedChatId } });

async function sendToOwner(text: string, html = true) {
  await bot.api.sendMessage(config.allowedChatId, text, {
    parse_mode: html ? "HTML" : undefined,
    link_preview_options: { is_disabled: true },
  });
}

startNotifyServer(config.notifyPort, sendToOwner, dailySummaryMessage);
startSiteChecks((html) => sendToOwner(html));

if (garagemAtivo()) {
  // Avisos do Open Finance que o Garagem preparou (Pix recebido, cofrinho do
  // fundo, conexão com o banco). O banco só atualiza 1 vez por dia, então
  // 10 minutos de atraso aqui não fazem diferença.
  setInterval(() => {
    avisosOpenFinance()
      .then((message) => (message ? sendToOwner(message) : undefined))
      .catch((err) => console.error("Avisos do Garagem falharam:", err));
  }, 10 * 60_000);
}

startScheduler([
  {
    name: "lembrete da dose semanal",
    ...parseTime(config.doseReminderTime),
    run: async () => {
      const message = await doseReminder();
      if (message) await sendToOwner(message);
    },
  },
  {
    name: "resumo diário",
    ...parseTime(config.dailySummaryTime),
    run: async () => sendToOwner(await dailySummaryMessage()),
  },
  {
    name: "lembrete de treino",
    ...parseTime(config.trainingReminderTime),
    run: async () => {
      const message = await trainingReminder();
      if (message) await sendToOwner(message);
    },
  },
  {
    name: "resumo semanal",
    ...parseTime(config.weeklySummaryTime),
    weekday: 0,
    run: async () => sendToOwner(await weeklySummary()),
  },
  {
    name: "lembrete de guardar da semana (reserva de emergência)",
    ...parseTime(config.garagemReminderTime),
    weekday: 5,
    run: async () => {
      if (!garagemAtivo()) return;
      const message = await lembreteSemana();
      if (message) await sendToOwner(message);
    },
  },
  {
    name: "limpeza de relatórios da balança",
    hour: 3,
    minute: 30,
    run: async () => {
      const removed = await pruneReportImages();
      if (removed > 0) console.log(`Relatórios da balança apagados: ${removed}`);
    },
  },
]);

const stop = () => bot.stop();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

await bot.start({
  onStart: (me) => console.log(`Bot @${me.username} rodando`),
});
