// Gera cobrança Pix ou cartão (pacote, recarga ou comissão) no Asaas do dono.
// Cartão só na página hospedada do Asaas (invoiceUrl); nunca coletamos cartão aqui.
// Valor sempre validado no servidor; só o vendedor do item paga a comissão.
const { sbAdmin, asaas, userFromToken } = require("./_ajuda");

const RECEBIDOS = ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"];

function respostaPagamento(res, payment, formaPag, cents, creditos, sobraCents, qr) {
  if (formaPag === "cartao") {
    if (!payment.invoiceUrl)
      return res.status(502).json({ error: "O Asaas não devolveu a página de pagamento no cartão. Tente no Pix ou fale com o suporte." });
    return res.status(200).json({
      payment_id: payment.id,
      valor_cents: cents,
      creditos,
      sobra_cents: sobraCents,
      forma: "cartao",
      invoice_url: payment.invoiceUrl,
    });
  }
  return res.status(200).json({
    payment_id: payment.id,
    valor_cents: cents,
    creditos,
    sobra_cents: sobraCents,
    forma: "pix",
    copia_e_cola: qr.payload,
    qr_imagem: qr.encodedImage ? "data:image/png;base64," + qr.encodedImage : null,
    expira_em: qr.expirationDate || null,
  });
}

module.exports = async (req, res) => {
  let compraRef = null;
  let pagamentoCriado = false;
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "Método não permitido" });
    const user = await userFromToken(req);
    if (!user?.id) return res.status(401).json({ error: "Entre na sua conta para pagar." });
    const { item_id, tipo, forma, valor_cents } = req.body || {};
    const formaPag = forma === "cartao" ? "cartao" : "pix";
    if (!["pacote", "recarga", "comissao"].includes(tipo))
      return res.status(400).json({ error: "Escolha o pacote de 5 anúncios por R$ 15,00 ou uma recarga de créditos a partir de R$ 15,00." });
    if (tipo === "comissao" && !item_id)
      return res.status(400).json({ error: "Pedido inválido." });

    // Perfil completo é conferido antes de registrar compra ou criar cliente,
    // para tentativa inválida não deixar compra pendente órfã.
    const profiles = await sbAdmin(
      "/rest/v1/leilao_profiles?id=eq." + encodeURIComponent(user.id) +
      "&select=name,email,cpf,whatsapp"
    );
    const p = profiles?.[0] || {};
    const cpf = String(p.cpf || "").replace(/\D/g, "");
    if (!p.name || cpf.length !== 11)
      return res.status(400).json({ error: "Complete seu cadastro (nome e CPF) para pagar." });

    let item = null;
    if (tipo === "comissao") {
      const items = await sbAdmin(
        "/rest/v1/leilao_items?id=eq." + encodeURIComponent(item_id) +
        "&select=id,seller_id,title,listing_fee_cents,fee_status,commission_cents,commission_status,status"
      );
      item = items?.[0];
      if (!item) return res.status(404).json({ error: "Item não encontrado." });
      if (item.seller_id !== user.id)
        return res.status(403).json({ error: "Só o vendedor do item paga essa cobrança." });
    }

    let cents, descricao, externalRef, creditos = null, sobraCents = 0;
    if (tipo === "pacote" || tipo === "recarga") {
      // Pacote fixo: 5 anúncios por R$ 15,00. Recarga livre validada aqui:
      // R$ 3,00 = 1 crédito inteiro; sobra menor que R$ 3,00 não vira crédito.
      if (tipo === "pacote") {
        cents = 1500;
        creditos = 5;
        descricao = "Pacote de 5 anúncios — Leilão de Produtos";
      } else {
        cents = Number(valor_cents);
        if (!Number.isInteger(cents) || cents < 1500 || cents > 500000)
          return res.status(400).json({ error: "Recarga mínima de R$ 15,00 e máxima de R$ 5.000,00." });
        creditos = Math.floor(cents / 300);
        sobraCents = cents - creditos * 300;
        descricao = "Recarga de " + creditos + " créditos de anúncio — Leilão de Produtos";
      }
      // Trava simples contra geração em massa de cobranças pendentes.
      const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const recentes = await sbAdmin(
        "/rest/v1/leilao_credit_purchases?user_id=eq." + encodeURIComponent(user.id) +
        "&status=eq.pending&created_at=gte." + encodeURIComponent(desde) +
        "&select=id&limit=31"
      );
      if ((recentes || []).length >= 30)
        return res.status(429).json({ error: "Muitas cobranças geradas hoje. Use uma cobrança já gerada ou fale com o suporte." });
      externalRef = "leilao:" + tipo + ":" + user.id + ":" +
        require("crypto").randomUUID();
    } else {
      if (item.commission_status === "received")
        return res.status(200).json({ ja_pago: true, mensagem: "Comissão já recebida." });
      if (!item.commission_cents || item.commission_status !== "pending")
        return res.status(400).json({ error: "Sem comissão pendente neste item." });
      cents = item.commission_cents;
      descricao = "Comissão de venda — " + item.title;
      externalRef = "leilao:comissao:" + item.id;
      if (cents < 1500 && formaPag === "pix")
        return res.status(400).json({ error: "Comissão abaixo de R$ 15,00 não gera Pix automático. Pague no cartão ou fale com o suporte no WhatsApp para acertar." });
    }
    if (!cents || cents < 1) return res.status(400).json({ error: "Valor inválido." });

    // Cliente no Asaas: primeiro pelo vínculo com a conta do leilão, depois
    // pelo CPF. Se já existir, atualiza nome/e-mail/telefone para a fatura
    // não mostrar dados velhos ou de outro cadastro com o mesmo CPF.
    const dadosCliente = {
      name: p.name,
      cpfCnpj: cpf,
      email: user.email || p.email,
      mobilePhone: String(p.whatsapp || "").replace(/\D/g, "") || undefined,
      externalReference: user.id,
    };
    let customer = null;
    const porVinculo = await asaas(
      "/customers?externalReference=" + encodeURIComponent(user.id) + "&limit=10"
    );
    customer = (porVinculo?.data || []).find(c => c.externalReference === user.id) || null;
    if (!customer) {
      const porCpf = await asaas("/customers?cpfCnpj=" + cpf + "&limit=10");
      customer = (porCpf?.data || []).find(c =>
        String(c.cpfCnpj || "").replace(/\D/g, "") === cpf) || null;
    }
    if (customer && customer.externalReference && customer.externalReference !== user.id) {
      // Mesmo CPF já vinculado a outra conta: não sobrescreve dados alheios.
      customer = null;
    }
    if (customer) {
      customer = await asaas("/customers/" + encodeURIComponent(customer.id), {
        method: "PUT",
        body: JSON.stringify(dadosCliente),
      });
    } else {
      customer = await asaas("/customers", {
        method: "POST",
        body: JSON.stringify(dadosCliente),
      });
    }

    const due = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    const billingType = formaPag === "cartao" ? "CREDIT_CARD" : "PIX";

    // Comissão tem referência única por item: reaproveita a cobrança aberta
    // em vez de criar outra e correr risco de pagamento em dobro.
    if (tipo === "comissao") {
      const existentes = await asaas(
        "/payments?externalReference=" + encodeURIComponent(externalRef) + "&limit=100"
      );
      const doItem = (existentes?.data || []).filter(pay =>
        pay.externalReference === externalRef &&
        Math.round(Number(pay.value) * 100) === cents);
      const paga = doItem.find(pay => RECEBIDOS.includes(pay.status));
      if (paga)
        return res.status(200).json({
          ja_pago: true,
          mensagem: "Pagamento da comissão já identificado. Aguarde a confirmação automática ou atualize a página.",
        });
      let aberta = doItem.find(pay => ["PENDING", "OVERDUE"].includes(pay.status));
      if (aberta && aberta.customer !== customer.id) {
        await asaas("/payments/" + encodeURIComponent(aberta.id), { method: "DELETE" });
        aberta = null;
      }
      if (aberta) {
        if (aberta.billingType !== billingType || aberta.dueDate < due) {
          aberta = await asaas("/payments/" + encodeURIComponent(aberta.id), {
            method: "PUT",
            body: JSON.stringify({
              billingType,
              value: cents / 100,
              dueDate: due,
              description: descricao.slice(0, 500),
              externalReference: externalRef,
            }),
          });
        }
        const qr = formaPag === "pix"
          ? await asaas("/payments/" + aberta.id + "/pixQrCode") : null;
        return respostaPagamento(res, aberta, formaPag, cents, creditos, sobraCents, qr);
      }
    }

    if (tipo === "pacote" || tipo === "recarga") {
      compraRef = externalRef;
      await sbAdmin("/rest/v1/leilao_credit_purchases", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ user_id: user.id, external_ref: externalRef,
          amount_cents: cents, credits: creditos, purchase_type: tipo }),
      });
    }

    const payment = await asaas("/payments", {
      method: "POST",
      body: JSON.stringify({
        customer: customer.id,
        billingType,
        value: cents / 100,
        dueDate: due,
        description: descricao.slice(0, 500),
        externalReference: externalRef,
      }),
    });
    pagamentoCriado = true;
    let qr = null;
    if (formaPag === "pix") {
      try { qr = await asaas("/payments/" + payment.id + "/pixQrCode"); }
      catch (_) { qr = await asaas("/payments/" + payment.id + "/pixQrCode"); }
    }
    return respostaPagamento(res, payment, formaPag, cents, creditos, sobraCents, qr);
  } catch (e) {
    // Se a cobrança não nasceu no Asaas, não deixa compra pendente órfã.
    if (compraRef && !pagamentoCriado) {
      await sbAdmin(
        "/rest/v1/leilao_credit_purchases?external_ref=eq." +
        encodeURIComponent(compraRef) + "&status=eq.pending",
        { method: "DELETE", headers: { Prefer: "return=minimal" } }
      ).catch(() => {});
    }
    console.error("criar-cobranca:", e?.message || e);
    const m = String(e?.message || "");
    const codigo = (m.match(/^(CONFIG_FALTANDO:[A-Z_]+|BANCO_\d+|ASAAS_\d+)/) || [])[1] || "ERRO_INTERNO";
    const detalhe = codigo.startsWith("ASAAS_") ? m.slice(m.indexOf(":") + 1).slice(0, 160) : "";
    return res.status(500).json({ error: "Não consegui gerar o pagamento agora (" + codigo + (detalhe ? ": " + detalhe : "") + "). Tente de novo em instantes." });
  }
};
