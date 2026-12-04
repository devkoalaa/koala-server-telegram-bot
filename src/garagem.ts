import { config } from "./config.ts";
import { escapeHtml } from "./format.ts";

// Koala Bank (ex-Garagem, bank.devkoala.com): reserva de emergência, fundo da
// troca de carro e avisos do banco. O que o bot cobra é o que o plano manda
// guardar agora ("guardar" do resumo): a reserva até a meta e, só depois dela, o
// fundo da troca. O bot chama a API
// do app pela rede interna "db" com a chave GARAGEM_BOT_CHAVE. As contas ficam
// no app (public/calculo.js, servido em /api/resumo); aqui só formatamos.

const APP_URL = "https://bank.devkoala.com";

type Reserva = {
  /** Saldo do cofrinho Emergências; null sem dados do banco. */
  saldo: number | null;
  meta: number;
  falta: number;
  pct: number;
  cheia: boolean;
  /** Meta por semana. */
  semanal: number;
  /** O que entrou nesta semana, já sem o que saiu (negativo se saiu mais), e quanto falta para a reserva crescer a meta. */
  semana: { entrou: number; faltam: number };
  /** Quanto cabe tirar do saldo de hoje sem apertar as contas dos próximos 45 dias; null sem previsão. */
  cabe: number | null;
  /** Quanto separar agora: o que falta da semana, limitado ao que cabe. */
  sugerido: number;
  semanas: number | null;
  previsao: string | null;
};

/** O retrato de hoje, igual ao card Hoje do app (planoDeHoje). null sem dados do banco. */
type Hoje = {
  /** Fatura aberta do cartão e limite livre, já com os gastos lançados à mão. */
  aberta: { nome: string; total: number; vence: string } | null;
  limiteLivre: number | null;
  saldo: number;
  /** Dia do próximo pagamento (ou 7 dias, se não há previsão). */
  ate: string;
  dias: number;
  temPagamento: boolean;
  normalDia: number;
  abertas: { nome: string; valor: number; vence: string | null; tipo: string; separado: boolean; cofrinho: string | null; antes: boolean; atrasada: boolean }[];
  daConta: number;
  noCofrinho: number;
  guardar: { alvo: "reserva" | "fundo" | null; meta: number; faltamSemana: number; cabe: number; agora: number; depois: number };
  podeGastar: number;
  porDia: number;
  fatura: { nome: string; valor: number; vence: string; estimado: boolean; sobraDepois: number | null } | null;
};

type Resumo = {
  hoje: Hoje | null;
  /** Para onde vai o que se guarda agora. */
  guardar: "reserva" | "fundo" | null;
  reserva: Reserva;
  fundo: number;
  /** Cofrinho do Mercado Pago lido pelo Open Finance, quando escolhido no app. */
  cofrinho: { nome: string; saldo: number; lidoEm: string } | null;
  unoLiquido: number;
  poder: number;
  meta: number;
  pct: number;
  alvo: string | null;
  previsao: { meses: number | null; mes: string | null };
  semana: { valor: number; meta: number; faltam: number; seguidas: number };
  parcelas: { restantes: number; total: number; valor: number };
};

type Aporte = { id: string; data: string; valor: number; nota: string };

type Aviso =
  | { tipo: "entrada"; dados: { valor: number; data: string; de: string; conta: string } }
  | { tipo: "aporte"; dados: { valor: number; data: string; cofrinho: string } }
  | { tipo: "reserva"; dados: { valor: number; data: string; cofrinho: string } }
  | { tipo: "compra"; dados: { valor: number; data: string; loja: string; parcela: string | null; cartao: string } }
  | { tipo: "conexao"; dados: { status: string; contas: string[] } }
  | { tipo: "consentimento"; dados: { ate: string; contas: string[] } };

export const garagemAtivo = () => Boolean(config.garagemBotChave);

async function chamar<T>(metodo: string, caminho: string, corpo?: unknown): Promise<T> {
  const resp = await fetch(config.garagemUrl + caminho, {
    method: metodo,
    headers: {
      authorization: `Bearer ${config.garagemBotChave}`,
      ...(corpo === undefined ? {} : { "content-type": "application/json" }),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await resp.json().catch(() => ({}))) as { erro?: string };
  if (!resp.ok) throw new Error(json.erro ?? `Garagem respondeu ${resp.status}`);
  return json as T;
}

const brl = (v: number) => {
  const centavos = Math.round(Math.abs(v) * 100);
  return (
    (v < 0 ? "−" : "") +
    "R$ " +
    (centavos / 100).toLocaleString("pt-BR", { minimumFractionDigits: centavos % 100 ? 2 : 0, maximumFractionDigits: 2 })
  );
};

const barra = (pct: number) => {
  const cheios = Math.round(pct * 10);
  return "▓".repeat(cheios) + "░".repeat(10 - cheios);
};

const diaMes = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

const hojeSP = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/** "1000", "1.000", "1.000,50", "R$ 1500", "1,5k" → número; null se não der. */
export function parseValor(texto: string): number | null {
  let s = texto.trim().toLowerCase().replace(/^r\$/, "");
  let mult = 1;
  if (s.endsWith("k")) {
    mult = 1000;
    s = s.slice(0, -1);
  }
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const valor = Math.round(Number(s) * mult * 100) / 100;
  return valor > 0 && valor < 1e7 ? valor : null;
}

/** "/guardar R$ 1.000 semana automotiva" → { valor: 1000, nota: "semana automotiva" } */
export function valorENota(args: string): { valor: number | null; nota: string } {
  const partes = args.trim().split(/\s+/).filter(Boolean);
  if (partes[0]?.toLowerCase() === "r$") partes.shift();
  if (partes.length === 0) return { valor: null, nota: "" };
  return { valor: parseValor(partes[0]), nota: partes.slice(1).join(" ").slice(0, 200) };
}

const num = (v: number) => v.toLocaleString("pt-BR", { maximumFractionDigits: 2 });

/** "R$ 301 de R$ 5.000 (6%)" */
const reservaLinha = (rv: Reserva) => `<b>${brl(rv.saldo ?? 0)}</b> de ${brl(rv.meta)} (${Math.round(rv.pct * 100)}%)`;

/**
 * O que fazer pela reserva nesta semana, numa frase. null quando não há o que
 * cobrar (reserva completa, sem dados do banco ou sem meta por semana).
 */
function pedidoReserva(rv: Reserva): string | null {
  if (rv.saldo === null || rv.cheia || rv.semanal <= 0) return null;
  if (rv.semana.faltam <= 0) return `A meta da semana da reserva já está batida ✅ (${brl(Math.max(0, rv.semana.entrou))} guardados).`;
  if (rv.sugerido <= 0) return "Hoje não cabe separar nada para a reserva sem apertar as contas: elas vêm primeiro.";
  const cabeMenos = rv.sugerido < rv.semana.faltam;
  return (
    `Separe <b>${brl(rv.sugerido)}</b> no cofrinho <b>Emergências</b>` +
    (cabeMenos ? ` (faltam ${brl(rv.semana.faltam)} na semana, mas é o que cabe hoje sem apertar as contas).` : " pra fechar a semana da reserva.")
  );
}

/** /reserva: como está a reserva de emergência. */
export async function reservaMessage(): Promise<string> {
  const r = await chamar<Resumo>("GET", "/api/resumo");
  const rv = r.reserva;
  if (rv.saldo === null) {
    return ["<b>🛟 Reserva de emergência</b>", "", "Sem dados do banco agora. Veja a conexão do Open Finance no app.", "", `<a href="${APP_URL}/#/reserva">Abrir o Koala Bank</a>`].join("\n");
  }
  const linhas = ["<b>🛟 Reserva de emergência</b>", "", `${barra(rv.pct)} ${reservaLinha(rv)}`];
  if (rv.cheia) linhas.push("✅ Completa. Só mexa nela para emergência de verdade.");
  else {
    linhas.push(`Faltam ${brl(rv.falta)}`);
    if (rv.semanal > 0) {
      linhas.push(
        `No ritmo do plano (${brl(rv.semanal)} por semana): <b>${rv.previsao}</b>${rv.semanas ? `, em ${rv.semanas} semana${rv.semanas > 1 ? "s" : ""}` : ""}`,
        "",
        `Semana: ${brl(rv.semana.entrou)} de ${brl(rv.semanal)}`,
      );
      const pedido = pedidoReserva(rv);
      if (pedido) linhas.push(pedido);
    }
    linhas.push("", "<i>O banco mostra os movimentos do cofrinho com um dia de atraso.</i>");
  }
  linhas.push("", `<a href="${APP_URL}/#/reserva">Abrir o Koala Bank</a>`);
  return linhas.join("\n");
}

export async function registrarAporte(valor: number, nota: string): Promise<{ aporte: Aporte; html: string }> {
  const aporte = await chamar<Aporte>("POST", "/api/aportes", { valor, data: hojeSP(), nota });
  const r = await chamar<Resumo>("GET", "/api/resumo");
  const s = r.semana;
  const bateuAgora = valor > 0 && s.valor >= s.meta && s.valor - valor < s.meta;

  const linhas = [
    valor > 0
      ? `💰 <b>Guardado: ${brl(valor)}</b>${nota ? ` — ${escapeHtml(nota)}` : ""}`
      : `↩️ <b>Retirada: ${brl(-valor)}</b>${nota ? ` — ${escapeHtml(nota)}` : ""}`,
    "",
    `${barra(r.pct)} ${Math.round(r.pct * 100)}% da meta`,
    `Poder de compra: <b>${brl(r.poder)}</b> de ${brl(r.meta)}`,
    r.previsao.mes ? `Previsão: <b>${r.previsao.mes}</b>` : "Previsão: mais de 10 anos no ritmo atual",
  ];
  if (r.guardar === "fundo" && bateuAgora) {
    linhas.push("", `✅ <b>Meta da semana batida!</b>${s.seguidas > 1 ? ` ${s.seguidas} semanas seguidas 🔥` : ""}`);
  } else if (r.guardar === "fundo" && valor > 0 && s.faltam > 0) {
    linhas.push("", `Faltam ${brl(s.faltam)} para fechar a semana.`);
  } else if (r.guardar === "reserva" && valor > 0) {
    linhas.push("", `<i>Isto foi para o fundo da troca. A prioridade agora é a reserva de emergência: ${brl(r.reserva.saldo ?? 0)} de ${brl(r.reserva.meta)}.</i>`);
  }
  if (r.cofrinho) {
    linhas.push("", `<i>Quando o movimento aparecer no cofrinho ${escapeHtml(r.cofrinho.nome)}, ele é ligado a este lançamento.</i>`);
  }
  return { aporte, html: linhas.join("\n") };
}

type Gasto = { id: string; data: string; valor: number; nome: string; meio: "cartao" | "conta"; parcelas: number };

/**
 * Lança no Koala Bank um gasto lido de um print (ou contado em texto). Vale na
 * hora para as previsões e sai sozinho quando o banco mostrar o mesmo gasto.
 * "chave" identifica a mensagem: o mesmo print mandado duas vezes não duplica.
 */
export async function lancarGasto(
  g: { valor: number; nome: string; meio: "cartao" | "conta"; parcelas: number; data: string; hora: string },
  chave: string,
): Promise<{ id: string; html: string }> {
  const r = await chamar<{ gasto: Gasto; repetido: boolean; resumo: Resumo }>("POST", "/api/gastos", { ...g, chave });
  const x = r.gasto;
  const h = r.resumo.hoje;
  const linhas = [
    `${x.meio === "cartao" ? "💳" : "💸"} <b>${brl(x.valor)}</b> ${x.meio === "cartao" ? "no cartão" : "da conta"} — ${escapeHtml(x.nome || "Gasto")}` +
      (x.parcelas > 1 ? ` (${x.parcelas}x de ${brl(Math.round((x.valor / x.parcelas) * 100) / 100)})` : "") +
      ` · ${diaMes(x.data)} ${g.hora}`,
    r.repetido ? "Esse gasto já estava lançado; não dupliquei." : "Lançado no Koala Bank. Quando o banco mostrar, este lançamento sai sozinho.",
  ];
  if (h) {
    linhas.push("");
    if (x.meio === "cartao") {
      if (h.aberta) linhas.push(`${escapeHtml(h.aberta.nome)}: ~${brl(h.aberta.total)} · vence ${diaMes(h.aberta.vence)}`);
      if (h.limiteLivre !== null) linhas.push(`Limite livre: ${brl(h.limiteLivre)}`);
    } else {
      linhas.push(`Na conta: ${brl(h.saldo)}`);
    }
    linhas.push(
      h.podeGastar < 0
        ? `⚠️ Faltam ${brl(-h.podeGastar)} para as contas até ${diaMes(h.ate)}.`
        : `Pode gastar ${brl(h.podeGastar)} até ${diaMes(h.ate)} (${brl(h.porDia)} por dia).`,
    );
  }
  return { id: x.id, html: linhas.join("\n") };
}

export async function desfazerGasto(id: string): Promise<boolean> {
  const r = await chamar<{ removido: boolean }>("DELETE", `/api/gastos/${encodeURIComponent(id)}`);
  return r.removido;
}

export async function desfazerAporte(id: string): Promise<void> {
  await chamar("DELETE", `/api/aportes/${encodeURIComponent(id)}`);
}

export async function pagarParcela(pagas: 1 | -1): Promise<{ restantes: number; total: number }> {
  return chamar("POST", "/api/parcela", { pagas });
}

export async function fundoMessage(): Promise<string> {
  const r = await chamar<Resumo>("GET", "/api/resumo");
  const s = r.semana;
  const semana =
    s.faltam === 0
      ? `✅ ${brl(s.valor)} — semana batida`
      : `${brl(s.valor)} de ${brl(s.meta)} · faltam ${brl(s.faltam)}`;
  return [
    "<b>🚗 Garagem — fundo da troca</b>",
    "",
    `${barra(r.pct)} <b>${Math.round(r.pct * 100)}%</b>`,
    `Poder de compra: <b>${brl(r.poder)}</b>`,
    r.cofrinho
      ? `  cofrinho ${escapeHtml(r.cofrinho.nome)} ${brl(r.fundo)} + Uno líquido ${brl(r.unoLiquido)}`
      : `  fundo ${brl(r.fundo)} + Uno líquido ${brl(r.unoLiquido)}`,
    `Meta: ${brl(r.meta)}${r.alvo ? ` — ${escapeHtml(r.alvo)}` : ""}`,
    r.previsao.mes
      ? `Previsão: <b>${r.previsao.mes}</b>${r.previsao.meses ? ` (${r.previsao.meses} meses)` : ""}`
      : "Previsão: mais de 10 anos no ritmo atual",
    "",
    ...(r.guardar === "fundo"
      ? [`Semana: ${semana}`, s.seguidas > 0 ? `Sequência: ${s.seguidas} semana${s.seguidas > 1 ? "s" : ""} 🔥` : "Sequência: começa nesta semana"]
      : [`⏸ Em espera: primeiro a reserva de emergência (${brl(r.reserva.saldo ?? 0)} de ${brl(r.reserva.meta)}). Veja em /reserva.`]),
    `Parcelas do Uno: faltam ${r.parcelas.restantes} de ${r.parcelas.total}`,
    "",
    `<a href="${APP_URL}">Abrir o Koala Bank</a>`,
  ].join("\n");
}

/**
 * Lembrete de sexta: só quando a semana do que o plano manda guardar ainda não
 * fechou. Com a reserva incompleta, é dela; o fundo da troca só volta depois.
 */
export async function lembreteSemana(): Promise<string | null> {
  const r = await chamar<Resumo>("GET", "/api/resumo");
  if (r.guardar === "reserva") {
    const rv = r.reserva;
    // Sem saldo lido, semana batida ou sem folga nas contas: nada a cobrar.
    if (rv.saldo === null || rv.semana.faltam <= 0 || rv.sugerido <= 0) return null;
    return [
      `🛟 <b>Faltam ${brl(rv.semana.faltam)} para a meta da semana</b> da reserva de emergência.`,
      rv.semana.entrou > 0
        ? `Já entrou ${brl(rv.semana.entrou)} de ${brl(rv.semanal)}.`
        : rv.semana.entrou < 0
          ? `Nesta semana saíram ${brl(-rv.semana.entrou)} a mais do que entraram.`
          : "Ainda não apareceu nada nesta semana.",
      ...(rv.sugerido < rv.semana.faltam ? [`Sem apertar as contas, cabe separar <b>${brl(rv.sugerido)}</b> agora.`] : []),
      "",
      `Reserva: ${reservaLinha(rv)}${rv.previsao ? ` · completa em ${rv.previsao} nesse ritmo` : ""}`,
      "<i>Se você já guardou hoje, ignore: o banco mostra com um dia de atraso.</i>",
    ].join("\n");
  }
  if (r.guardar !== "fundo") return null;
  const s = r.semana;
  if (s.faltam === 0) return null;
  return [
    `💰 <b>Faltam ${brl(s.faltam)} para fechar a semana</b> do fundo da troca.`,
    s.seguidas > 0
      ? `Você está com ${s.seguidas} semana${s.seguidas > 1 ? "s" : ""} seguida${s.seguidas > 1 ? "s" : ""}, não deixa cair! 🔥`
      : s.valor > 0
        ? `Já entrou ${brl(s.valor)} de ${brl(s.meta)}.`
        : "Ainda não entrou nada nesta semana.",
    "",
    `Responda com <code>/guardar ${num(s.faltam)}</code> quando separar o dinheiro.`,
  ].join("\n");
}

/**
 * Avisos novos do Open Finance (o Garagem sincroniza com o banco e guarda os
 * avisos; aqui buscamos e montamos uma mensagem só). null quando não há nada.
 */
export async function avisosOpenFinance(): Promise<string | null> {
  const { avisos } = await chamar<{ avisos: Aviso[] }>("POST", "/api/avisos/pegar");
  if (avisos.length === 0) return null;
  const r = await chamar<Resumo>("GET", "/api/resumo");
  const s = r.semana;
  const blocos: string[] = [];

  const entradas = avisos.filter((a) => a.tipo === "entrada");
  if (entradas.length) {
    const linhas = entradas.map(
      ({ dados: d }) => `💸 Caiu <b>${brl(d.valor)}</b> no ${escapeHtml(d.conta)} — Pix de ${escapeHtml(d.de)} (${diaMes(d.data)})`,
    );
    if (r.guardar === "reserva") {
      const pedido = pedidoReserva(r.reserva);
      if (pedido) linhas.push(pedido, `Reserva: ${reservaLinha(r.reserva)}`);
    } else if (r.guardar === "fundo") {
      if (s.faltam === 0) linhas.push("A semana do fundo já está batida ✅");
      else if (r.cofrinho) linhas.push(`Separe <b>${brl(s.faltam)}</b> no cofrinho <b>${escapeHtml(r.cofrinho.nome)}</b> pra fechar a semana.`);
      else linhas.push(`Guardou? Registre com <code>/guardar ${num(s.faltam)}</code>.`);
    }
    blocos.push(linhas.join("\n"));
  }

  const naReserva = avisos.filter((a) => a.tipo === "reserva");
  if (naReserva.length) {
    const rv = r.reserva;
    const linhas = naReserva.map(({ dados: d }) =>
      d.valor > 0
        ? `🛟 <b>${brl(d.valor)}</b> entrou na reserva de emergência (${diaMes(d.data)})`
        : `↩️ <b>${brl(-d.valor)}</b> saiu da reserva de emergência (${diaMes(d.data)})`,
    );
    if (rv.saldo !== null) {
      linhas.push("", `${barra(rv.pct)} ${reservaLinha(rv)}`);
      if (rv.cheia) linhas.push("✅ Reserva completa!");
      else if (rv.semanal > 0) linhas.push(rv.semana.faltam <= 0 ? "Meta da semana batida ✅" : `Semana: ${brl(rv.semana.entrou)} de ${brl(rv.semanal)}`);
    }
    blocos.push(linhas.join("\n"));
  }

  const aportes = avisos.filter((a) => a.tipo === "aporte");
  if (aportes.length) {
    const linhas = aportes.map(({ dados: d }) =>
      d.valor > 0
        ? `🐷 <b>${brl(d.valor)}</b> entrou no cofrinho ${escapeHtml(d.cofrinho)} (${diaMes(d.data)})`
        : `↩️ <b>${brl(-d.valor)}</b> saiu do cofrinho ${escapeHtml(d.cofrinho)} (${diaMes(d.data)})`,
    );
    linhas.push(
      "Registrado no fundo da troca automaticamente.",
      "",
      `${barra(r.pct)} ${Math.round(r.pct * 100)}% da meta` + (r.guardar === "fundo" ? ` · semana ${s.faltam === 0 ? "batida ✅" : `faltam ${brl(s.faltam)}`}` : ""),
    );
    blocos.push(linhas.join("\n"));
  }

  const compras = avisos.filter((a) => a.tipo === "compra");
  if (compras.length) {
    const linhas = compras.map(
      ({ dados: d }) =>
        `💳 <b>${brl(d.valor)}</b> no cartão — ${escapeHtml(d.loja)}${d.parcela ? ` (parcela ${d.parcela})` : ""} · ${diaMes(d.data)}`,
    );
    linhas.push("Isso estava no dinheiro livre da semana? Veja em “Esta semana” no Koala Bank.");
    blocos.push(linhas.join("\n"));
  }

  for (const a of avisos) {
    if (a.tipo === "conexao") {
      blocos.push(
        `⚠️ A conexão do Open Finance (${escapeHtml(a.dados.contas.join(", "))}) está com problema: ${escapeHtml(a.dados.status)}.\nReconecte em meu.pluggy.ai.`,
      );
    } else if (a.tipo === "consentimento") {
      const dias = Math.max(0, Math.ceil((Date.parse(a.dados.ate) - Date.now()) / 864e5));
      blocos.push(
        `🔑 A autorização do Open Finance (${escapeHtml(a.dados.contas.join(", "))}) vence em ${dias} dia${dias === 1 ? "" : "s"} (${diaMes(a.dados.ate.slice(0, 10))}).\nRenove em meu.pluggy.ai.`,
      );
    }
  }

  return blocos.length ? blocos.join("\n\n") : null;
}

const diaSemana = (iso: string) => new Intl.DateTimeFormat("pt-BR", { weekday: "short", timeZone: "UTC" }).format(new Date(iso + "T12:00:00Z")).replace(".", "");

/** Bloco "Hoje": quanto dá para gastar e o que fazer, na ordem. */
function blocoHoje(h: Hoje): string[] {
  const ate = `${diaSemana(h.ate)}, ${diaMes(h.ate)}`;
  const destino = h.guardar.alvo === "fundo" ? "o fundo da troca" : "a reserva";
  const deOnde = (i: Hoje["abertas"][number]) => (i.separado ? `no cofrinho ${escapeHtml(i.cofrinho ?? "")}` : i.antes ? "sai da conta" : "sai dos próximos pagamentos");
  const quando = (i: Hoje["abertas"][number]) => (i.atrasada ? `venceu ${diaMes(i.vence!)}` : i.vence ? `vence ${diaMes(i.vence)}` : "sem dia");
  const linhas = [
    "<b>📍 Hoje</b>",
    h.podeGastar < 0
      ? `⚠️ <b>Faltam ${brl(-h.podeGastar)}</b> para as contas até ${ate}.`
      : `Pode gastar <b>${brl(h.podeGastar)}</b> até ${ate}${h.temPagamento ? " (próximo pagamento)" : ""}: ${brl(h.porDia)} por dia, seu normal é ${brl(h.normalDia)}.`,
    `Na conta ${brl(h.saldo)} · contas até lá ${brl(h.daConta)}${h.noCofrinho ? ` (+ ${brl(h.noCofrinho)} já em cofrinho)` : ""} · separar ${brl(h.guardar.agora)}`,
    "",
    "<b>O que fazer</b>",
  ];
  const contas = h.abertas.filter((i) => i.tipo !== "fatura");
  for (const i of contas.filter((c) => c.antes)) linhas.push(`• Pagar ${escapeHtml(i.nome)}: ${brl(i.valor)} · ${quando(i)} · ${deOnde(i)}`);
  const g = h.guardar;
  if (g.agora > 0) linhas.push(`• Separar <b>${brl(g.agora)}</b> para ${destino}${g.depois > 0 ? ` (os outros ${brl(g.depois)} da semana, no próximo pagamento)` : ""}`);
  else if (g.faltamSemana > 0) linhas.push(`• Nada para separar hoje: ${h.temPagamento ? `espere o pagamento de ${ate}` : "as contas vêm primeiro"}`);
  else if (g.alvo && g.meta > 0) linhas.push("• Meta da semana de guardar batida ✅");
  for (const i of contas.filter((c) => !c.antes)) linhas.push(`• Depois: ${escapeHtml(i.nome)}: ${brl(i.valor)} · ${quando(i)} · ${deOnde(i)}`);
  if (h.fatura) {
    const f = h.fatura;
    const situacao = f.sobraDepois === null ? "" : f.sobraDepois < 0 ? ` · ⚠️ faltam ${brl(-f.sobraDepois)}` : " · coberta pelos próximos pagamentos";
    linhas.push(`• ${escapeHtml(f.nome)}: ${f.estimado ? "~" : ""}${brl(f.valor)} · vence ${diaMes(f.vence)}${situacao}`);
  }
  return linhas;
}

type Agora = {
  fundo: Resumo;
  agenda: { tipo: string; titulo: string; detalhe?: string; valor?: number; dias?: number }[];
  plano: { esperado: number; linhas: { rotulo: string; valor: number; falta: number }[]; sobra: number; sobraPara: "reserva" | "fundo" | null };
};

/** /agora: o que fazer e para onde vai o próximo pagamento. */
export async function agoraMessage(): Promise<string> {
  const { agenda, plano, fundo } = await chamar<Agora>("GET", "/api/agora");
  const prazo = (d?: number) =>
    d === undefined ? "" : d < 0 ? ` · venceu há ${-d} dia(s)` : d === 0 ? " · vence hoje" : ` · vence em ${d} dia${d === 1 ? "" : "s"}`;
  const [agora, ...resto] = agenda;
  const topo = fundo.hoje ? [...blocoHoje(fundo.hoje), ""] : [];
  const linhas = agora
    ? [
        ...topo,
        "<b>👉 Passo do plano</b>",
        `<b>${escapeHtml(agora.titulo)}</b>${agora.valor ? ` — ${brl(agora.valor)}` : ""}${prazo(agora.dias)}`,
        ...(agora.detalhe ? [escapeHtml(agora.detalhe)] : []),
      ]
    : [...topo, "<b>👉 Passo do plano</b>", "Tudo em dia 🎉"];
  if (resto.length) {
    linhas.push("", "<b>Depois</b>", ...resto.map((i) => `• ${escapeHtml(i.titulo)}${i.valor ? ` — ${brl(i.valor)}` : ""}${prazo(i.dias)}`));
  }
  linhas.push("", `<b>💰 Próximo pagamento</b> (média ${brl(plano.esperado)})`);
  for (const l of plano.linhas) linhas.push(`• ${escapeHtml(l.rotulo)}: ${brl(l.valor)}${l.falta > 0.5 ? ` (faltam ${brl(l.falta)})` : ""}`);
  if (plano.sobra > 0) linhas.push(`• Fica na conta, para o dia a dia: ${brl(plano.sobra)}`);
  linhas.push("", `<a href="${APP_URL}">Abrir o Koala Bank</a>`);
  return linhas.join("\n");
}
