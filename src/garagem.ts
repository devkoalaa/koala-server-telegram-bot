import { config } from "./config.ts";
import { escapeHtml } from "./format.ts";

// Koala Bank (ex-Garagem, bank.devkoala.com): reserva de emergência, fundo da
// troca de carro e avisos do banco. O que o bot cobra é o que o plano manda
// guardar agora ("guardar" do resumo): a reserva até a meta e, só depois dela, o
// fundo da troca. O bot chama a API
// do app pela rede interna "db" com a chave GARAGEM_BOT_CHAVE. As contas ficam
// no app (public/calculo.js, servido em /api/resumo); aqui só formatamos.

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

/**
 * Informa ao Koala Bank o saldo da conta lido de um print. Ele vale no lugar do
 * saldo do Open Finance até o banco atualizar de novo.
 */
export async function informarSaldo(valor: number, data: string | null, hora: string | null): Promise<string> {
  const r = await chamar<{ saldo: { valor: number; em: number }; resumo: Resumo }>("POST", "/api/saldo", data && hora ? { valor, data, hora } : { valor });
  const h = r.resumo.hoje;
  const quando = new Intl.DateTimeFormat("pt-BR", { timeZone: config.timeZone, hour: "2-digit", minute: "2-digit" }).format(new Date(r.saldo.em));
  const linhas = [`🏦 <b>Saldo da conta: ${brl(r.saldo.valor)}</b> (às ${quando})`, "Atualizado no Koala Bank. Vale até o banco atualizar de novo."];
  if (h) {
    linhas.push(
      "",
      h.podeGastar < 0
        ? `⚠️ Faltam ${brl(-h.podeGastar)} para as contas até ${diaMes(h.ate)}.`
        : `Pode gastar ${brl(h.podeGastar)} até ${diaMes(h.ate)} (${brl(h.porDia)} por dia).`,
    );
    const g = h.guardar;
    if (g.agora > 0) linhas.push(`Cabe separar ${brl(g.agora)} para a reserva agora${g.depois > 0 ? ` (faltam ${brl(g.faltamSemana)} na semana)` : ""}.`);
    else if (g.faltamSemana > 0) linhas.push("Hoje não cabe separar para a reserva sem apertar as contas.");
  }
  return linhas.join("\n");
}

export async function desfazerSaldo(): Promise<void> {
  await chamar("DELETE", "/api/saldo");
}

export async function desfazerGasto(id: string): Promise<boolean> {
  const r = await chamar<{ removido: boolean }>("DELETE", `/api/gastos/${encodeURIComponent(id)}`);
  return r.removido;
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
    "Quando separar o dinheiro, registre no app, em Adicionar → Guardar.",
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
      else linhas.push(`Faltam ${brl(s.faltam)} para fechar a semana do fundo. Guardou? Registre no app, em Adicionar → Guardar.`);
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
