// Webhook do Asaas: confirma taxa/comissão automaticamente.
// Segurança: não confia no aviso — busca o pagamento direto no Asaas com a
// chave do dono e só confirma se estiver recebido, com valor e referência
// batendo com o banco. Repetição do aviso não confirma duas vezes.
const { sbAdmin, asaas } = require("./_ajuda");

module.exports = async (req, res) => {
  try {
    if (req.method !== "POST") return res.status(405).json({ error: "Método não permitido" });
    const paymentId = req.body?.payment?.id;
    if (!paymentId) return res.status(200).json({ ok: true, ignorado: true });

    const payment = await asaas("/payments/" + encodeURIComponent(paymentId));
    const recebido = ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(payment.status);
    const estornado = payment.status === "REFUNDED";
    // Recusado/chargeback em disputa nunca credita nem desfaz sozinho.
    // Estorno total confirmado desfaz crédito/comissão de forma idempotente.
    if (!recebido && !estornado)
      return res.status(200).json({ ok: true, status: payment.status, ignorado: true });

    const ref = String(payment.externalReference || "");
    const mp = ref.match(/^leilao:(pacote|recarga):([0-9a-f-]{36}):([0-9a-f-]{36})$/);
    if (mp) {
      const pagoCentsPacote = Math.round(Number(payment.value) * 100);
      const rpc = estornado ? "leilao_refund_credit_purchase" : "leilao_credit_package";
      const ok = await sbAdmin("/rest/v1/rpc/" + rpc, {
        method: "POST",
        body: JSON.stringify({ p_external_ref: ref,
          p_payment_id: payment.id, p_paid_cents: pagoCentsPacote }),
      });
      return res.status(200).json({ ok: true, creditos: ok === true, tipo: mp[1], estornado });
    }
    const m = ref.match(/^leilao:(taxa|comissao):([0-9a-f-]{36})$/);
    if (!m) return res.status(200).json({ ok: true, ignorado: true });
    const [, tipo, itemId] = m;

    const items = await sbAdmin(
      "/rest/v1/leilao_items?id=eq." + itemId +
      "&select=id,seller_id,title,duration_days,status,listing_fee_cents,fee_status,commission_cents,commission_status"
    );
    const item = items?.[0];
    if (!item) return res.status(200).json({ ok: true, ignorado: true });

    const pagoCents = Math.round(Number(payment.value) * 100);
    const now = new Date().toISOString();
    if (estornado) {
      if (tipo === "comissao") {
        if (item.commission_status !== "received" || pagoCents < item.commission_cents)
          return res.status(200).json({ ok: true, ignorado: "estorno_comissao_nao_aplicavel" });
        const linhas = await sbAdmin(
          "/rest/v1/leilao_items?id=eq." + itemId + "&commission_status=eq.received", {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({ commission_status: "pending", commission_received_at: null }),
        });
        if (linhas?.length) {
          await sbAdmin("/rest/v1/leilao_notifications", {
            method: "POST", headers: { Prefer: "return=minimal" },
            body: JSON.stringify({ user_id: item.seller_id, item_id: item.id, kind: "refund",
              message: 'O pagamento da comissão de "' + item.title + '" foi estornado e a comissão voltou a ficar pendente.' }),
          }).catch(() => {});
        }
        return res.status(200).json({ ok: true, estornado: "comissao" });
      }
      if (item.fee_status === "confirmed" && pagoCents >= item.listing_fee_cents) {
        await sbAdmin("/rest/v1/leilao_items?id=eq." + itemId + "&fee_status=eq.confirmed", {
          method: "PATCH", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ fee_status: "pending", fee_confirmed_at: null }),
        });
        await sbAdmin("/rest/v1/leilao_notifications", {
          method: "POST", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ user_id: item.seller_id, item_id: item.id, kind: "refund",
            message: 'O pagamento da taxa de "' + item.title + '" foi estornado. Fale com o suporte para regularizar.' }),
        }).catch(() => {});
      }
      return res.status(200).json({ ok: true, estornado: "taxa" });
    }
    if (tipo === "taxa") {
      if (item.fee_status === "confirmed") return res.status(200).json({ ok: true, ja: true });
      if (pagoCents < item.listing_fee_cents)
        return res.status(200).json({ ok: true, valor_menor: true });
      // Pagou a taxa, o item entra no ar sozinho e a contagem começa
      // (decisão do dono em 2026-12-30). Item já recusado/cancelado não volta.
      const patch = { fee_status: "confirmed", fee_confirmed_at: now };
      const entraNoAr = item.status === "pending";
      if (entraNoAr) {
        patch.status = "live";
        patch.approved_at = now;
        patch.starts_at = now;
        patch.ends_at = new Date(Date.now() + item.duration_days * 864e5).toISOString();
      }
      // PATCH condicional: se o Admin recusou/cancelou entre a leitura
      // e agora, nenhuma linha muda e o item não ressuscita.
      const cond = entraNoAr
        ? "&status=eq.pending&fee_status=neq.confirmed"
        : "&fee_status=neq.confirmed";
      const linhas = await sbAdmin("/rest/v1/leilao_items?id=eq." + itemId + cond, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(patch),
      });
      if (!linhas?.length)
        return res.status(200).json({ ok: true, ignorado: "item_nao_aguardando" });
      if (entraNoAr) {
        await sbAdmin("/rest/v1/leilao_notifications", {
          method: "POST",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            user_id: item.seller_id,
            item_id: item.id,
            kind: "approved",
            message:
              'Seu item "' + item.title + '" entrou no ar. A contagem de ' +
              item.duration_days + " dia(s) começou.",
          }),
        }).catch(() => {});
      }
    } else {
      if (item.commission_status === "received") return res.status(200).json({ ok: true, ja: true });
      if (!item.commission_cents || pagoCents < item.commission_cents)
        return res.status(200).json({ ok: true, valor_menor: true });
      const linhas = await sbAdmin(
        "/rest/v1/leilao_items?id=eq." + itemId + "&commission_status=eq.pending", {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ commission_status: "received", commission_received_at: now }),
      });
      if (!linhas?.length)
        return res.status(200).json({ ok: true, ignorado: "comissao_nao_pendente" });
    }
    return res.status(200).json({ ok: true, confirmado: tipo });
  } catch (e) {
    // 500 faz o Asaas tentar de novo depois; detalhe só no log
    console.error("asaas-webhook:", e?.message || e);
    return res.status(500).json({ error: "Erro interno. Tente de novo." });
  }
};
