// Gera cobrança Pix (pacote de anúncios ou comissão) no Asaas do dono.
const { sbAdmin, asaas, userFromToken } = require("./_ajuda");

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "Método não permitido" });
    const user = await userFromToken(req);
    if (!user?.id) return res.status(401).json({ error: "Entre na sua conta para pagar." });
    const { item_id, tipo } = req.body || {};
    if (!["pacote", "comissao"].includes(tipo))
      return res.status(400).json({ error: "Anúncio agora é por pacote: 5 anúncios por R$ 15,00." });
    if (tipo === "comissao" && !item_id)
      return res.status(400).json({ error: "Pedido inválido." });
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
    let cents, descricao, externalRef;
    if (tipo === "pacote") {
      cents = 1500;
      descricao = "Pacote de 5 anúncios — Leilão de Produtos";
      externalRef = "leilao:pacote:" + user.id + ":" + require("crypto").randomUUID();
      await sbAdmin("/rest/v1/leilao_credit_purchases", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ user_id: user.id, external_ref: externalRef, amount_cents: cents, credits: 5 }),
      });
    } else {
      if (item.commission_status === "received")
        return res.status(200).json({ ja_pago: true, mensagem: "Comissão já recebida." });
      if (!item.commission_cents || item.commission_status !== "pending")
        return res.status(400).json({ error: "Sem comissão pendente neste item." });
      cents = item.commission_cents;
      descricao = "Comissão de venda — " + item.title;
      externalRef = "leilao:comissao:" + item.id;
      if (cents < 1500)
        return res.status(400).json({ error: "Comissão abaixo de R$ 15,00 não gera Pix automático. Fale com o suporte no WhatsApp para acertar." });
    }
    if (!cents || cents < 1) return res.status(400).json({ error: "Valor inválido." });
    const profiles = await sbAdmin("/rest/v1/leilao_profiles?id=eq." + user.id + "&select=name,email,cpf,whatsapp");
    const p = profiles?.[0] || {};
    const cpf = String(p.cpf || "").replace(/\D/g, "");
    if (!p.name || cpf.length !== 11)
      return res.status(400).json({ error: "Complete seu cadastro (nome e CPF) para pagar." });
    let customer = null;
    const found = await asaas("/customers?cpfCnpj=" + cpf + "&limit=1");
    if (found?.data?.length) customer = found.data[0];
    if (!customer) {
      customer = await asaas("/customers", {
        method: "POST",
        body: JSON.stringify({ name: p.name, cpfCnpj: cpf, email: p.email || user.email,
          mobilePhone: String(p.whatsapp || "").replace(/\D/g, "") || undefined, externalReference: user.id }),
      });
    }
    const due = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    const payment = await asaas("/payments", {
      method: "POST",
      body: JSON.stringify({ customer: customer.id, billingType: "PIX", value: cents / 100,
        dueDate: due, description: descricao.slice(0, 500), externalReference: externalRef }),
    });
    const qr = await asaas("/payments/" + payment.id + "/pixQrCode");
    return res.status(200).json({ payment_id: payment.id, valor_cents: cents,
      copia_e_cola: qr.payload,
      qr_imagem: qr.encodedImage ? "data:image/png;base64," + qr.encodedImage : null,
      expira_em: qr.expirationDate || null });
  } catch (e) {
    console.error("criar-cobranca:", e?.message || e);
    const m = String(e?.message || "");
    const codigo = (m.match(/^(CONFIG_FALTANDO:[A-Z_]+|BANCO_\d+|ASAAS_\d+)/) || [])[1] || "ERRO_INTERNO";
    const detalhe = codigo.startsWith("ASAAS_") ? m.slice(m.indexOf(":") + 1).slice(0, 160) : "";
    return res.status(500).json({ error: "Não consegui gerar o Pix agora (" + codigo + (detalhe ? ": " + detalhe : "") + "). Tente de novo em instantes." });
  }
};
